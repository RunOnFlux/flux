const log = require('../../lib/log');
const serviceHelper = require('../serviceHelper');
const syncthingService = require('../syncthingService');
const globalState = require('../utils/globalState');
const folderStates = require('./folderStates');
const syncthingDroppedDevices = require('./syncthingDroppedDevices');
const syncthingIgnorePolicy = require('../appSystem/syncthingIgnorePolicy');
const fluxEventBus = require('../utils/fluxEventBus');
const { appsFolder } = require('../utils/appConstants');
const { OWNED_FOLDER_SETTINGS } = require('./syncthingMonitorHelpers');
const volumeService = require('../utils/volumeService');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { DataHold, HOLDS } = require('../appManagement/dataHolds');
const sharedVolumes = require('../appLifecycle/sharedVolumes');
const dockerService = require('../dockerService');
const volumeContents = require('./volumeContents');
const appQueryService = require('../appQuery/appQueryService');
const fileMounts = require('../appSystem/fileMounts');
const { SYNCTHING_FOLDER_MARKER } = require('../appSystem/volumeReservedNames');

// Every write FluxOS makes to an app folder's syncthing config goes through this
// module, one at a time per folder.
//
// Syncthing does not apply a folder write atomically. A PATCH reads the folder
// when the request arrives and queues the whole folder, with the fields sent
// applied over it, for writing; each queued change waits for the one before it
// to take effect, and a type change restarts the folder. A second write that
// arrives while the first is queued carries the folder as it was and writes it
// back, undoing the first even when the two sent different fields. A PUT fills
// every field it does not send from syncthing's default folder, not from the
// folder's current config - the default type is sendreceive.
//
// So a folder has at most one write in flight from FluxOS, and the write that
// completes is the one that lands. A write syncthing did not answer may still be
// queued inside it, and can land after the next one here.

// How long a primary start waits for a type change syncthing did not answer to
// show in its config. Syncthing applies a type change by restarting the folder;
// the start claim keeps peers off the component for the whole wait.
const FOLDER_TYPE_SETTLE_MS = 60 * 1000;
const FOLDER_TYPE_POLL_MS = 1000;

// How long a scan this module asks for may take. Syncthing answers a scan once
// it is done; a scan before a type change that has not finished by then leaves
// the type unchanged.
const FOLDER_SCAN_TIMEOUT_MS = 10 * 60 * 1000;

// folder id -> the promise that settles when the last write queued for it ends
const lastWrite = new Map();

// folder id -> { seq, type } of the last type syncthing accepted for it here
const recordedTypes = new Map();
let recordSeq = 0;

// The folders an operation of this process paused and has not unpaused since: a
// backup's, a restore's or a resize's own pause, and a write's that names one. A paused
// folder that is not among them is one whose volume is to be looked at before it is
// unpaused: paused before this process started (a planned shutdown, a syncthing started
// paused), or paused because its volume went away (pauseForVolumeAway).
const pausedHere = new Set();

/**
 * Records a pause or an unpause syncthing accepted for a folder.
 * @param {string} folderId
 * @param {boolean|undefined} paused As written; undefined when the write said neither.
 */
function recordPause(folderId, paused) {
  if (paused === true) pausedHere.add(folderId);
  else if (paused === false) pausedHere.delete(folderId);
}

/**
 * Runs `write` once every write already queued for any of `folderIds` has ended,
 * and holds those folders until it ends. The place in the queue is taken on the
 * call, before anything is awaited.
 * @template T
 * @param {string[]} folderIds
 * @param {() => Promise<T>} write
 * @returns {Promise<T>}
 */
async function exclusive(folderIds, write) {
  const before = folderIds.map((id) => lastWrite.get(id));
  let end;
  const ended = new Promise((resolve) => { end = resolve; });
  folderIds.forEach((id) => lastWrite.set(id, ended));
  try {
    await Promise.all(before);
    return await write();
  } finally {
    end();
    folderIds.forEach((id) => {
      if (lastWrite.get(id) === ended) lastWrite.delete(id);
    });
  }
}

/**
 * A folder has turned writable: the event, and the reconciler's look at the
 * containers that mount its volume. One that waits for the volume to catch up
 * waits no longer once its folder sends (sharedVolumes.volumeIsCatchingUp), so it
 * is looked at once the set of writable folders holds the folder.
 * @param {string} folderId
 */
function turnedWritable(folderId) {
  globalState.receivingFolderIds.delete(folderId);
  fluxEventBus.publish('syncthing:folderWritable', { folder: folderId });
  // never rejects, and reads the set only after docker has answered
  sharedVolumes.recheckContainersSharing(folderId);
  // its own component too: an s: one is not started while its folder receives
  sharedVolumes.recheck(folderId);
  // a copy that sends is no longer coming back
  appsRuntimeState.clearComingBack(folderId)
    .catch((error) => log.warn(`Syncthing folder ${folderId} sends, and that its copy was coming back could not be cleared: ${error.message}`));
}

/**
 * Says a folder was found receiving, by a pass that read it so from syncthing: from
 * then until it is written or found sending, an `s:` component of it is not started
 * (globalState.receivingFolderIds).
 * @param {string} folderId
 */
function foundReceiving(folderId) {
  globalState.receivingFolderIds.add(folderId);
}

/**
 * Records a type syncthing accepted for a folder: the set of writable folders
 * peers are told about, and the event a folder turning writable publishes.
 * @param {string} folderId
 * @param {string} type
 */
function recordType(folderId, type) {
  recordSeq += 1;
  recordedTypes.set(folderId, { seq: recordSeq, type });
  const writable = globalState.promotedFolderIds;
  if (type === 'sendreceive') {
    const turns = !writable?.has(folderId);
    writable?.add(folderId);
    if (turns) turnedWritable(folderId);
    else globalState.receivingFolderIds.delete(folderId);
    // What a folder holds that the cluster's index does not is a receive-only
    // question, and promotion answers it: everything this node holds is now
    // published.
    folderStates.sending(folderId);
    // A folder that sends has been seeded; peers read that from the folder itself.
    globalState.seedMarks.delete(folderId);
  } else {
    writable?.delete(folderId);
    if (type === 'receiveonly') globalState.receivingFolderIds.add(folderId);
  }
}

/**
 * The device ids each folder is shared with, as syncthing holds them now.
 * @returns {Promise<Map<string, Set<string>>|null>} folder id -> device ids, or null
 *   when syncthing's folders cannot be read
 */
async function sharedDevices() {
  const folders = await Promise.resolve().then(() => syncthingService.getConfigFolders()).catch(() => null);
  if (!Array.isArray(folders)) return null;
  return new Map(folders.map((folder) => [folder.id, new Set((folder.devices || []).map(({ deviceID }) => deviceID))]));
}

/**
 * The devices a write takes out of folders that already existed.
 * @param {Map<string, Set<string>>|null} before sharedDevices() read before the write
 * @param {object[]} folders The folders as written, each with its id and devices
 * @returns {Array<{folder: string, device: string}>}
 */
function devicesRemoved(before, folders) {
  if (!before) return [];
  return folders.flatMap((folder) => {
    const had = before.get(folder.id);
    if (!had || !Array.isArray(folder.devices)) return [];
    const kept = new Set(folder.devices.map(({ deviceID }) => deviceID));
    return [...had].filter((device) => !kept.has(device)).map((device) => ({ folder: folder.id, device }));
  });
}

/**
 * The devices a write adds to folders that already existed, each with the folders
 * it was added to.
 * @param {Map<string, Set<string>>|null} before sharedDevices() read before the write
 * @param {object[]} folders The folders as written, each with its id and devices
 * @returns {Map<string, string[]>} device id -> folder ids
 */
function devicesAdded(before, folders) {
  const added = new Map();
  if (!before) return added;
  folders.forEach((folder) => {
    const had = before.get(folder.id);
    if (!had || !Array.isArray(folder.devices)) return;
    folder.devices.forEach(({ deviceID }) => {
      if (had.has(deviceID)) return;
      added.set(deviceID, [...(added.get(deviceID) || []), folder.id]);
    });
  });
  return added;
}

/**
 * Has each device added back to a folder this node had taken it out of send its
 * index of that folder again, on a release that would not. A device added to a
 * folder for the first time is left as it is.
 *
 * Before v2.1.2 a daemon that drops a device from a folder keeps the index sequence it
 * had reached for it, and a device added back to that folder while it stays connected
 * resumes from there: what the folder gained in between never reaches it, and the
 * folder stops moving between the two until they reconnect. Pausing the device and
 * resuming it reconnects them, and the connection starts each folder's index exchange
 * afresh. Every folder shared with the device stops moving data for that reconnect.
 *
 * Each device is resumed whether or not its pause answered. A failure is logged and
 * leaves the write as it landed. Each device's record of being taken out of the
 * folder ends here, reconnected or not: it is in the folder again.
 * @param {Map<string, string[]>} added devicesAdded()
 * @returns {Promise<void>}
 */
async function reconnectAddedDevices(added) {
  const back = await syncthingDroppedDevices.addedBack(added);
  if (!back.size) return;
  await reconnect(back);
  await syncthingDroppedDevices.cleared(back);
}

/**
 * @param {Map<string, string[]>} back device id -> folder ids it was added back to
 * @returns {Promise<void>}
 */
async function reconnect(back) {
  let refetches;
  try {
    refetches = await syncthingService.refetchesDroppedDevices();
  } catch (error) {
    log.warn(`syncthing folder writes - cannot read syncthing's version, so a device added back to a folder is not reconnected: ${error.message}`);
    return;
  }
  if (refetches) return;
  // eslint-disable-next-line no-restricted-syntax
  for (const [device, folderIds] of back) {
    // eslint-disable-next-line no-await-in-loop
    const paused = await Promise.resolve().then(() => syncthingService.systemPause(device)).then(() => true, (error) => {
      log.warn(`syncthing folder writes - could not pause device ${device} to reconnect it: ${error.message}`);
      return false;
    });
    // eslint-disable-next-line no-await-in-loop
    const resumed = await Promise.resolve().then(() => syncthingService.systemResume(device)).then(() => true, (error) => {
      log.error(`syncthing folder writes - could not resume device ${device} after pausing it to reconnect it: ${error.message}`);
      return false;
    });
    if (paused && resumed) {
      log.info(`syncthing folder writes - reconnected device ${device}, added back to ${folderIds.join(', ')}`);
      fluxEventBus.publish('syncthing:deviceReconnected', { device, folders: folderIds });
    }
  }
}

/**
 * Replaces the set of writable folders peers are told about with what a monitor
 * pass observed, and publishes the event for each folder it adds. A pass can read
 * a folder's new type after syncthing applied it and before its writer recorded
 * it, so the folder turns writable here and its writer then finds it already
 * held. The first set after a start publishes nothing: a folder found sending
 * then did not turn writable.
 * @param {Set<string>} writable
 */
function publishWritable(writable) {
  const previous = globalState.promotedFolderIds;
  globalState.promotedFolderIds = writable;
  if (previous) {
    writable.forEach((folderId) => {
      if (!previous.has(folderId)) turnedWritable(folderId);
    });
  }
}

// RESTART COVER - why a write to a sending folder is followed by two full scans.
//
// Syncthing restarts a folder whenever its config changes: a type change, a
// device added or removed, an unpause. The restarted folder finds changes two
// ways, and syncthing's own guarantee rests on the second:
//   - its watcher (inotify), which reports a change seconds after it happens;
//   - full scans, which find everything on disk. Syncthing treats the watcher as
//     best-effort and the scans as the guarantee: a full scan that starts once
//     the watcher is running covers everything written before it, and the
//     watcher covers everything after.
// On a restart syncthing starts the watcher in the background and runs its first
// full scan straight away, without waiting for the watcher. When that scan
// finishes first, a file written in between is seen by neither, and nothing
// finds it until the next periodic rescan - rescanIntervalS, fifteen minutes
// here (syncthingMonitorConstants). On a primary that is a write the standbys do
// not receive for up to fifteen minutes, and lose if the primary dies within
// them.
//
// Every config write goes through this module, so every restart is known here,
// and the scan that restores the guarantee is made here, in two steps:
//   1. A full scan. Syncthing runs a scan request inside the restarted folder's
//      own loop, and the folder starts its watcher before it enters that loop,
//      so this scan answering proves the restarted folder is running and its
//      watcher has been starting for at least one full scan. On its own it can
//      still run before the watcher is up, exactly as the folder's first scan can.
//   2. A second full scan, requested once the first has answered. It starts
//      after the watcher has had that scan's time to come up, so it finds every
//      file written since the restart, and the watcher reports every write after
//      it starts.
// What is left is a watcher that takes longer to come up than a full scan of the
// same folder takes to run - both walk the same tree - and that case the
// periodic rescan still covers.
//
// Nothing waits for the scans. They write no config, so the next write to the
// folder - a safety demotion included - waits only for the write before it. And
// the guarantee does not depend on what the app does meanwhile: a file written
// before the second scan starts is found by it, and one written after is the
// watcher's. So a write returns once syncthing has it, and an app restarts on its
// folder at once.
//
// One cover runs per folder. A restart while one runs is covered by one more,
// after it: each scans the whole folder. A later write that restarts the folder
// cuts a scan short, which is logged and counted as unfinished, and is covered
// by the cover that follows. A receiving folder is not covered - nothing written
// there leaves this node - nor is a paused one, which syncthing does not scan.
//
// A scan that fails or does not finish is logged and counted, and the write still
// stands: a primary that could not start its app is worse than a gap the
// periodic rescan closes. A folder whose volume has gone is not scanned at all,
// and the cover ends there.
async function coverRestart(folderId) {
  for (const step of ['first', 'second']) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await syncthingService.scanFolder(folderId, { timeoutMs: FOLDER_SCAN_TIMEOUT_MS });
    } catch (error) {
      if (error.code === 'VOLUME_NOT_MOUNTED') {
        log.warn(`the ${step} scan covering the restart of ${folderId} was not asked for: its volume is not mounted`);
        fluxEventBus.count('syncthing:restartCover', folderId, 'volumeNotMounted');
        return;
      }
      log.warn(`the ${step} scan covering the restart of ${folderId} did not finish: ${error.message}; a file written as it restarted reaches peers at the next periodic rescan`);
      fluxEventBus.count('syncthing:restartCover', folderId, 'unfinished');
      return;
    }
  }
  fluxEventBus.count('syncthing:restartCover', folderId, 'covered');
}

// folder id -> { again, done } for the cover running on it
const covers = new Map();

async function coverUntilQuiet(folderId, cover) {
  try {
    do {
      // eslint-disable-next-line no-param-reassign
      cover.again = false;
      // eslint-disable-next-line no-await-in-loop
      await coverRestart(folderId);
    } while (cover.again);
  } finally {
    covers.delete(folderId);
  }
}

/**
 * Covers a folder's restart in the background: starts a cover, or has the one
 * running on the folder followed by one more.
 * @param {string} folderId
 * @returns {void}
 */
function coverInBackground(folderId) {
  const running = covers.get(folderId);
  if (running) {
    running.again = true;
    return;
  }
  const cover = { again: false };
  covers.set(folderId, cover);
  cover.done = coverUntilQuiet(folderId, cover).catch((error) => {
    log.error(`covering the restart of ${folderId} failed: ${error.message}`);
  });
}

/**
 * Resolves once no cover runs on the folder.
 * @param {string} folderId
 * @returns {Promise<void>}
 */
function whenCovered(folderId) {
  return covers.get(folderId)?.done ?? Promise.resolve();
}

// Whether a write that syncthing accepted leaves the folder sending and running,
// so its restart needs covering. A write that pauses the folder stops it.
function leavesSending(folderId, fields) {
  if (fields.paused === true) return false;
  return Boolean(globalState.promotedFolderIds?.has(folderId));
}

// A planned shutdown leaves every folder paused, so the next start sends nothing
// before the election has decided; from its start, no write unpauses one.
const SHUTDOWN_REFUSAL = Object.freeze({ status: 'error', data: { message: 'this node is shutting down: its folders stay paused' } });

// A folder sends what its directory holds, and an app directory with no volume
// mounted on it holds nothing of the app's: sending it offers every file as
// deleted. No write makes a folder send while its directory is not a mountpoint.
const UNMOUNTED_REFUSAL = Object.freeze({ status: 'error', data: { message: 'its volume is not mounted: the folder does not send' } });

/**
 * @param {string} folderId
 * @returns {Promise<boolean>} whether the folder's app directory has its volume mounted
 */
function volumeMounted(folderId) {
  return volumeService.isPathMounted(`${appsFolder}${folderId}`);
}

// A component whose data is held (appsRuntimeState.dataHold) has a directory that is
// not the app's data: a restore stopped part way through replacing it, or its volume
// lost it. Until the hold is released, no write makes its folder send. The one hold
// under which the folder sends (HOLDS `sends`) refuses nothing.
const dataHeldRefusal = (reason) => ({ status: 'error', data: { message: `${HOLDS[reason].told}: the folder does not send` } });
const DATA_HOLD_UNREAD_REFUSAL = Object.freeze({ status: 'error', data: { message: 'whether its data is held could not be read: the folder does not send' } });

/**
 * @param {string} folderId
 * @returns {Promise<string|false|null>} why the data of the folder's component is held
 *   (an DataHold), false when nothing holds it, or null when the
 *   record cannot be read
 */
async function dataHoldReason(folderId) {
  try {
    return (await appsRuntimeState.dataHold(folderId))?.reason ?? false;
  } catch (error) {
    log.warn(`Syncthing folder ${folderId}: whether its data is held could not be read (${error.message})`);
    return null;
  }
}

/**
 * What a refusal asks: a record that cannot be read holds the folder, so nothing
 * it guards happens on a record nobody read.
 * @param {string} folderId
 * @returns {Promise<boolean>} whether the data of the folder's component may be held
 */
async function dataMayBeHeld(folderId) {
  return (await dataHoldReason(folderId)) !== false;
}

// What a folder found paused may be unpaused as (judgePausedVolume).
const Unpause = Object.freeze({
  // as the write says
  AS_WRITTEN: 'asWritten',
  // its component's data is held: only as a folder that receives
  AS_RECEIVER: 'asReceiver',
  // not yet: it stays paused, and is asked again
  WAIT: 'wait',
});
const NOT_JUDGED_REFUSAL = Object.freeze({ status: 'error', data: { message: 'what its volume holds is not established: the folder stays paused' } });

/**
 * @param {string} folderId Which is the component's docker name.
 * @returns {Promise<boolean|null>} Whether the component's container runs; false when
 *   it has none; null when docker does not say
 */
async function containerRuns(folderId) {
  try {
    return (await dockerService.dockerContainerInspect(folderId))?.State?.Running === true;
  } catch (error) {
    if (dockerService.isContainerNotFound(error)) return false;
    log.warn(`Syncthing folder ${folderId}: whether its container runs could not be read (${error.message})`);
    return null;
  }
}

/**
 * What a paused folder may be unpaused as, asked before the write that unpauses it.
 *
 * Nothing reads a paused folder's index, so whether its volume lost its data cannot be
 * asked of syncthing, and once the folder is unpaused syncthing writes to the volume:
 * a look at the disk after that finds a file and takes the volume for whole. So the
 * volume is looked at first, and a hold is stored before the unpause:
 *
 *   its data is already held, by a hold       | as a receiver
 *   under which the folder does not send      |
 *   this process paused it                    | as the write says: its index was read
 *                                             | until the pause, and what its volume holds
 *                                             | since is the doing of the operation that
 *                                             | paused it (a restore's archive, a resize's
 *                                             | copy). Not asked of a volume looked at
 *                                             | before it is mounted in place: that
 *                                             | volume was away, whoever paused its folder
 *   its container runs                        | as the write says: a container that runs
 *                                             | has had its volume all along, and what the
 *                                             | volume lacks is the app's doing
 *   its volume is not mounted                 | not yet: what it holds cannot be looked at,
 *                                             | and a paused folder is no source of its
 *                                             | data to any peer
 *   its volume holds data, or cannot be read  | as the write says
 *   its volume holds no data                  | the component's data is held, as held
 *                                             | while its index is unread
 *                                             | (appsRuntimeState.recordVolumeLostItsData),
 *                                             | then as a receiver, by the write that
 *                                             | unpauses it, on what its own index lists
 *                                             | (comeBackOnOwnIndexNow): one that lists
 *                                             | data comes back without that index, and the
 *                                             | data the others list is taken again; one
 *                                             | that lists nothing is released
 *   the hold, docker, or the store of the     | not yet
 *   hold does not answer                      |
 *
 * @param {string} folderId
 * @param {object} [options]
 * @param {string} [options.at] Where the volume is mounted, when that is not the
 *   folder's own path: a volume looked at before it is mounted in place.
 * @returns {Promise<string>} An Unpause.
 */
async function judgePausedVolume(folderId, { at } = {}) {
  const volume = at ?? `${appsFolder}${folderId}`;
  const verdict = await (async () => {
    const held = await dataHoldReason(folderId);
    if (held === null) return Unpause.WAIT;
    // one held from memory alone is not yet on record: a FluxOS restart would lose it
    if (held && !HOLDS[held].sends) return appsRuntimeState.holdIsStored(folderId) ? Unpause.AS_RECEIVER : Unpause.WAIT;
    if (at === undefined && pausedHere.has(folderId)) return Unpause.AS_WRITTEN;
    const runs = await containerRuns(folderId);
    if (runs === null) return Unpause.WAIT;
    if (runs) return Unpause.AS_WRITTEN;
    if (!(await volumeService.isPathMounted(volume))) return Unpause.WAIT;
    if ((await volumeContents.volumeHoldsData(volume)) !== false) return Unpause.AS_WRITTEN;
    log.error(`Syncthing folder ${folderId} is paused and its volume holds no data; its data is held until its index has been read`);
    return (await appsRuntimeState.recordVolumeLostItsData(folderId, { indexUnread: true })) ? Unpause.AS_RECEIVER : Unpause.WAIT;
  })();
  fluxEventBus.count('syncthing:pausedFolder', folderId, verdict);
  return verdict;
}

/**
 * @param {string} folderId
 * @returns {Promise<boolean>} whether the folder sends once unpaused: it is set to
 *   send, or its config cannot be read
 */
async function sendsOnceUnpaused(folderId) {
  const config = await folderConfig(folderId);
  return config === null || config.type === 'sendreceive';
}

/**
 * @param {string} folderId
 * @returns {Promise<object|null>} the refusal that keeps the folder from sending, or null
 */
async function sendRefusal(folderId) {
  if (!(await volumeMounted(folderId))) return UNMOUNTED_REFUSAL;
  const held = await dataHoldReason(folderId);
  if (held === null) return DATA_HOLD_UNREAD_REFUSAL;
  return held && !HOLDS[held].sends ? dataHeldRefusal(held) : null;
}

/**
 * The hold on a folder's component for a volume that lost its data, for a write that
 * brings the folder back. Its folder is unpaused without its own index: what the index
 * lists is not on the volume, and a folder unpaused with it shows that list to its
 * peers until it has scanned. One held while its index could not be read (`indexUnread`)
 * has that index read first (comeBackOnOwnIndexNow).
 * @param {string} folderId
 * @returns {Promise<{indexUnread: boolean}|false|null>} false when the component is not
 *   held for a lost volume, null when the hold cannot be read
 */
async function lostVolumeHold(folderId) {
  try {
    const hold = await appsRuntimeState.dataHold(folderId);
    return hold?.reason === DataHold.VOLUME_LOST_ITS_DATA ? { indexUnread: hold.indexUnread === true } : false;
  } catch (error) {
    log.warn(`Syncthing folder ${folderId}: whether its data is held could not be read (${error.message})`);
    return null;
  }
}

// Folders whose own index is to be dropped and has not been: dropOwnIndex was asked
// for, or a caller that could not yet ask said so (oweIndexDrop), and syncthing has
// not had the folder removed since. Any removal drops the index, whoever makes it.
const indexDropOwed = new Set();

/**
 * Says a folder's own index is to be dropped, for a caller that cannot ask for the
 * drop yet.
 * @param {string} folderId
 * @returns {void}
 */
function oweIndexDrop(folderId) {
  indexDropOwed.add(folderId);
}

/**
 * @param {string} folderId
 * @returns {boolean} Whether the folder's own index is still to be dropped.
 */
function owesIndexDrop(folderId) {
  return indexDropOwed.has(folderId);
}

/**
 * Ends what this module records of a folder syncthing no longer holds.
 * @param {string} folderId
 */
function forgetFolder(folderId) {
  indexDropOwed.delete(folderId);
  globalState.promotedFolderIds?.delete(folderId);
  globalState.receivingFolderIds.delete(folderId);
  recordedTypes.delete(folderId);
  pausedHere.delete(folderId);
}

/**
 * deleteFolder's write, for a caller that holds the folder.
 * @param {string} folderId
 * @returns {Promise<object>} syncthing's response
 */
async function removeNow(folderId) {
  const response = await syncthingService.adjustConfigFolders('delete', undefined, folderId);
  if (response?.status === 'success') {
    forgetFolder(folderId);
    syncthingIgnorePolicy.forgetLines(folderId);
    await syncthingDroppedDevices.folderRemoved(folderId);
  }
  return response;
}

// An index is not dropped over a volume that is not mounted.
const INDEX_KEPT_UNMOUNTED_REFUSAL = Object.freeze({ status: 'error', data: { message: 'its volume is not mounted: its index is kept' } });
const FOLDER_UNREAD_REFUSAL = Object.freeze({ status: 'error', data: { message: 'its folder could not be read from syncthing: its index is kept' } });
const RELEASE_UNREAD_REFUSAL = Object.freeze({ status: 'error', data: { message: 'which release its syncthing runs could not be read: the folder is left as it is' } });

/**
 * Removes a folder from syncthing ahead of a put that adds it again, for a caller that
 * holds the folder. Syncthing then holds no record of the folder, nor of any device's
 * list of it, and each device the put shares it with sends its whole list. What this
 * module has recorded of the folder's type and pause stands for the put to set.
 * @param {string} folderId
 * @returns {Promise<object>} syncthing's response
 */
async function removeForPutAnew(folderId) {
  const removed = await syncthingService.adjustConfigFolders('delete', undefined, folderId);
  if (removed?.status === 'success') {
    syncthingIgnorePolicy.forgetLines(folderId);
    await syncthingDroppedDevices.folderRemoved(folderId);
  }
  return removed ?? FOLDER_UNREAD_REFUSAL;
}

/**
 * Removes a folder from syncthing and adds it again as `folder` (removeForPutAnew), for
 * a caller that holds the folder.
 * @param {string} folderId
 * @param {object} folder The whole folder as it is to stand.
 * @returns {Promise<object>} syncthing's response to the put, or to a removal it refused
 */
async function putAnewNow(folderId, folder) {
  const removed = await removeForPutAnew(folderId);
  if (removed.status !== 'success') return removed;
  const put = await syncthingService.adjustConfigFolders('put', [folder]);
  if (put?.status === 'success') {
    fluxEventBus.publish('syncthing:folderPutAnew', { folder: folderId });
  } else {
    log.error(`Syncthing folder ${folderId} was removed to be put anew and not put back: ${put?.data?.message}; the monitor's next pass adds it`);
    forgetFolder(folderId);
  }
  return put ?? FOLDER_UNREAD_REFUSAL;
}

/**
 * dropOwnIndex's writes, for a caller that holds the folder.
 * @param {string} folderId
 * @param {object} [fields] What the caller's own write changes of the folder, put
 *   back with it; never its type or its pause.
 * @returns {Promise<object>} syncthing's response to the put, or the refusal
 */
async function dropOwnIndexNow(folderId, fields = {}) {
  if (globalState.shutdownInProgress) return SHUTDOWN_REFUSAL;
  if (!(await volumeMounted(folderId))) return INDEX_KEPT_UNMOUNTED_REFUSAL;
  // by its id, which is what the removal names
  const folders = await Promise.resolve().then(() => syncthingService.getConfigFolders()).catch(() => null);
  const folder = Array.isArray(folders) ? folders.find((known) => known.id === folderId) : null;
  if (!folder) return FOLDER_UNREAD_REFUSAL;
  const removed = await removeNow(folderId);
  if (removed?.status !== 'success') return removed ?? FOLDER_UNREAD_REFUSAL;
  const put = await syncthingService.adjustConfigFolders('put', [{ ...folder, ...fields, type: 'receiveonly', paused: false }]);
  if (put?.status === 'success') {
    recordType(folderId, 'receiveonly');
    fluxEventBus.publish('syncthing:ownIndexDropped', { folder: folderId });
  } else {
    log.error(`Syncthing folder ${folderId} was removed to drop its index and not put back: ${put?.data?.message}; the monitor's next pass adds it`);
  }
  return put ?? FOLDER_UNREAD_REFUSAL;
}

// The marker name a folder is given while its own index is read: a name under a
// directory that is not there, so syncthing finds no marker and can make none.
// Syncthing halts a folder without its marker: it scans, pulls and sends nothing, and
// its index reads as it stood. The volume's own marker stays where it is. The name ends
// in the type the folder had, which it is set back to when its index lists nothing.
//
// The name also keeps how the folder leaves it. A syncthing that does not hear a
// device's whole list again once the device has left a folder
// (syncthingService.refetchesDroppedDevices) dropped every other device's records when
// the folder was brought up alone, and neither a patch nor a reconnect brings them
// back, whichever release runs by then: a folder such a daemon brought up is named
// under `anew`, and the write that takes it off the name removes the folder and puts it
// (putAnewNow), which ends what syncthing remembers of every device. A folder under
// the other names is patched.
//
// Syncthing below 2.1.2 only: the `anew` names, putAnewNow and removeForPutAnew go one
// release after no node runs such a syncthing, since a folder can stand under an
// `anew` name across the upgrade itself.
const INDEX_READ_MARKER = `${SYNCTHING_FOLDER_MARKER}/own-index-read`;
const INDEX_READ_TYPES = Object.freeze(['sendreceive', 'receiveonly']);

/**
 * @param {string} type The type the folder had: 'sendreceive' or 'receiveonly'.
 * @param {boolean} anew Whether the folder leaves the name by a removal and a put.
 * @returns {string} The marker name of an index read.
 */
function indexReadMarkerName(type, anew) {
  return `${INDEX_READ_MARKER}/${anew ? 'anew/' : ''}${type}`;
}

/**
 * @param {string|undefined} markerName
 * @returns {{type: string, anew: boolean}|null} What a marker name of an index read
 *   keeps; null for any other name
 */
function indexReadKept(markerName) {
  const kept = [true, false].flatMap((anew) => INDEX_READ_TYPES.map((type) => ({ type, anew })))
    .find(({ type, anew }) => indexReadMarkerName(type, anew) === markerName);
  return kept ?? null;
}

// How long a folder brought up alone is given to answer as a halted folder.
const OWN_INDEX_ANSWER_MS = 5000;
const OWN_INDEX_POLL_MS = 100;

// What a folder's own index lists of its owner's (ownIndexLists).
const OwnIndex = Object.freeze({ DATA: 'data', NOTHING: 'nothing' });

const SENT_UNREAD_REFUSAL = Object.freeze({ status: 'error', data: { message: 'whether it sent before its volume went away could not be read: the folder is left as it is' } });
const OWN_INDEX_UNREAD_REFUSAL = Object.freeze({ status: 'error', data: { message: 'what its own index lists could not be read: the folder stays shared with no other holder' } });

/**
 * @param {object|null|undefined} folder A folder as syncthing holds it.
 * @returns {boolean} Whether the folder was brought up alone to have its own index read
 *   (comeBackOnOwnIndexNow) and has not been brought back since.
 */
function awaitsOwnIndexRead(folder) {
  return indexReadKept(folder?.markerName) !== null;
}

/**
 * What the own index of a folder brought up alone lists of its owner's, read while
 * syncthing has the folder halted for its marker.
 *
 * It lists data when it holds any byte in files, any empty file that is not a file
 * mount's own (fileMounts.emptyFilesIndexed), or any change of this node's own that a
 * receiving folder recorded against the cluster's files: a deletion, or a file replaced
 * by a directory, a link or an empty file. A folder that scans while it is shared with
 * no other device drops the deletions it had recorded, so only a halted one is read.
 * @param {string} folderId
 * @returns {Promise<string|null>} An OwnIndex; null when the folder does not answer as
 *   halted, a figure is missing, or which of its empty files are file mounts' is not known
 */
async function ownIndexLists(folderId) {
  let status = null;
  for (let waited = 0; waited <= OWN_INDEX_ANSWER_MS && !status; waited += OWN_INDEX_POLL_MS) {
    // eslint-disable-next-line no-await-in-loop
    const read = await Promise.resolve().then(() => syncthingService.getDbStatusInFileBytes(folderId)).catch(() => null);
    if (read?.state === 'error') status = read;
    // eslint-disable-next-line no-await-in-loop
    else await serviceHelper.delay(OWN_INDEX_POLL_MS);
  }
  if (!status) return null;
  const ownChanges = [status.receiveOnlyChangedFiles, status.receiveOnlyChangedDirectories, status.receiveOnlyChangedSymlinks, status.receiveOnlyChangedDeletes];
  if (!Number.isFinite(status.localFileBytes) || !Number.isInteger(status.localFiles) || !ownChanges.every(Number.isInteger)) return null;
  if (status.localFileBytes > 0 || ownChanges.some((count) => count > 0)) return OwnIndex.DATA;
  if (status.localFiles === 0) return OwnIndex.NOTHING;
  const names = await appQueryService.fileMountNames(folderId);
  const fileMountsEmpty = names && await fileMounts.emptyFilesIndexed(folderId, names);
  if (!fileMountsEmpty) return null;
  return status.localFiles > fileMountsEmpty.local ? OwnIndex.DATA : OwnIndex.NOTHING;
}

/**
 * Brings back a folder whose component's data is held for a volume found without any
 * file while its index could not be read (judgePausedVolume; the hold's `indexUnread`),
 * on what its own index lists. For a caller that holds the folder.
 *
 * The folder is brought up alone: unpaused, set to receive, shared with no device but
 * this node's own, under a marker name that is not there. No other holder is shown its
 * list, and the list reads as it stood before the pause. Then:
 *
 *   it lists data     | the volume lost it: the hold stands as one whose finding is
 *                     | made, and the folder's own index is dropped (dropOwnIndexNow)
 *   it lists nothing  | the volume holds all its index lists: the hold is released, and
 *                     | the folder is given back its devices, its marker name, the type
 *                     | it had and its pause as it was found, with what the caller's
 *                     | write sets over them: as a folder nothing held. The type it
 *                     | had is the one it sent with where it was set to receive only
 *                     | because its volume was away (pauseForVolumeAway). One under
 *                     | an `anew` marker name is removed and put so instead: it comes
 *                     | back without the deletions it had recorded
 *   it is not read    | the folder stays alone and held, and the next write asks again
 *
 * A folder set back paused is one this process paused with its index read (pausedHere):
 * the write that unpauses it is not judged on its volume again.
 *
 * A FluxOS that stops part way leaves the folder under the marker name, and the next
 * write goes on from the hold as it then reads (patchNow, putFolders): one that
 * nothing holds any more is given back its marker name and the type that name keeps.
 * @param {string} folderId
 * @param {object} folder The folder as syncthing holds it.
 * @param {object} [fields] What the caller's own write changes of the folder.
 * @returns {Promise<object>} syncthing's response to the last write made, with what the
 *   index was read as (`ownIndex`, an OwnIndex), or the refusal
 */
async function comeBackOnOwnIndexNow(folderId, folder, fields = {}) {
  if (globalState.shutdownInProgress) return SHUTDOWN_REFUSAL;
  if (!(await volumeMounted(folderId))) return INDEX_KEPT_UNMOUNTED_REFUSAL;
  const alone = awaitsOwnIndexRead(folder);
  // the devices it had before it was brought up alone, where the caller names none
  const devices = fields.devices ?? (alone ? undefined : folder.devices);
  // under the name that keeps the type it had, which is the one it sent with where it
  // was set to receive only because its volume was away; one brought up before keeps
  // that name
  let { markerName } = folder;
  if (!alone) {
    let sent = folder.type === 'sendreceive';
    try {
      sent = sent || await appsRuntimeState.cameBackFromSending(folderId);
    } catch (error) {
      log.warn(`Syncthing folder ${folderId}: whether it sent before its volume went away could not be read (${error.message}); it is left as it is`);
      return SENT_UNREAD_REFUSAL;
    }
    // read before the write that takes the devices out: unread, the folder stays paused and held
    let keepsSequences;
    try {
      keepsSequences = !(await syncthingService.refetchesDroppedDevices());
    } catch (error) {
      log.warn(`Syncthing folder ${folderId}: which release its syncthing runs could not be read (${error.message}); it is left as it is`);
      return RELEASE_UNREAD_REFUSAL;
    }
    markerName = indexReadMarkerName(sent ? 'sendreceive' : 'receiveonly', keepsSequences);
  }
  if (!alone || folder.paused !== false) {
    const onlyThisNode = [{ deviceID: await syncthingService.getDeviceId() }];
    const up = await syncthingService.adjustConfigFolders('patch', {
      paused: false, type: 'receiveonly', devices: onlyThisNode, markerName,
    }, folderId);
    if (up?.status !== 'success') return up ?? FOLDER_UNREAD_REFUSAL;
    recordType(folderId, 'receiveonly');
    recordPause(folderId, false);
  }
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_OWN_INDEX_READ, folderId);
  const lists = await ownIndexLists(folderId);
  if (lists === null) {
    log.warn(`Syncthing folder ${folderId} was brought up alone and what its own index lists could not be read; it stays so until it is`);
    fluxEventBus.count('syncthing:ownIndexRead', folderId, 'unread');
    return OWN_INDEX_UNREAD_REFUSAL;
  }
  const back = { ...fields, ...(devices ? { devices } : {}), markerName: SYNCTHING_FOLDER_MARKER };
  if (lists === OwnIndex.DATA) {
    log.error(`Syncthing folder ${folderId}: its own index lists data its volume does not hold; it comes back without that index`);
    await appsRuntimeState.recordOwnIndexRead(folderId);
    fluxEventBus.count('syncthing:ownIndexRead', folderId, 'listsData');
    return { ...await dropOwnIndexNow(folderId, back), ownIndex: OwnIndex.DATA };
  }
  const before = await sharedDevices();
  const added = devicesAdded(before, [{ id: folderId, devices: back.devices }]);
  const kept = indexReadKept(markerName);
  // read before the release clears it; unread, the folder comes back as the write found it
  const sentBeforeItsVolumeWent = await appsRuntimeState.cameBackFromSending(folderId).catch(() => false);
  await appsRuntimeState.releaseDataHold(folderId);
  log.info(`Syncthing folder ${folderId}: its own index lists nothing of its owner's, so its volume lost nothing; its data is no longer held`);
  fluxEventBus.count('syncthing:ownIndexRead', folderId, 'listsNothing');
  fluxEventBus.count(HOLDS[DataHold.VOLUME_LOST_ITS_DATA].counter, folderId, 'nothingListed');
  // a copy released as it stands is not coming back
  await appsRuntimeState.clearComingBack(folderId)
    .catch((error) => log.warn(`Syncthing folder ${folderId} is released, and that its copy was coming back could not be cleared: ${error.message}`));
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_OWN_INDEX_SET_BACK, folderId);
  const asItWas = {
    type: kept.type === 'sendreceive' || sentBeforeItsVolumeWent ? 'sendreceive' : 'receiveonly',
    // a folder found alone was unpaused by the write that brought it up
    paused: !alone && folder.paused === true,
    ...back,
  };
  const response = kept.anew
    ? await putAnewNow(folderId, { ...folder, ...asItWas })
    : await syncthingService.adjustConfigFolders('patch', asItWas, folderId);
  if (response?.status === 'success') {
    // a folder left paused sends nothing yet: the write that unpauses it records its type
    if (!asItWas.paused) recordType(folderId, asItWas.type);
    recordPause(folderId, asItWas.paused);
    await reconnectAddedDevices(added);
  }
  // the reconciler looks at its component: nothing holds it now
  sharedVolumes.recheck(folderId);
  return response ? { ...response, ownIndex: OwnIndex.NOTHING } : FOLDER_UNREAD_REFUSAL;
}

/**
 * patchFolder's write, for a caller that holds the folder.
 * @param {string} folderId
 * @param {object} fields
 * @param {object} [found] The folder as syncthing holds it, where the caller has read
 *   it; read here for a write that unpauses.
 * @returns {Promise<object>} syncthing's response, or the refusal
 */
async function patchNow(folderId, fields, found) {
  if (globalState.shutdownInProgress && fields.paused === false) return SHUTDOWN_REFUSAL;
  const current = found ?? (fields.paused === false ? await folderConfig(folderId) : undefined);
  // an unpause of a folder that is paused, or whose config cannot be read, is judged first
  const unpauses = fields.paused === false && current?.paused !== false;
  if (unpauses && (await judgePausedVolume(folderId)) === Unpause.WAIT) return NOT_JUDGED_REFUSAL;
  // an unpause sends from a folder that is set to send as surely as setting it to send
  if (fields.type === 'sendreceive'
    || (fields.type === undefined && fields.paused === false && await sendsOnceUnpaused(folderId))) {
    const refusal = await sendRefusal(folderId);
    if (refusal) return refusal;
  }
  // A folder that receives, held for a lost volume, is unpaused on what its own index
  // lists where that is still unread, and without its own index otherwise. One found
  // under the marker name of an index read, and not paused, goes on from there: read,
  // dropped where the hold has its index as read, or given its marker name back where
  // nothing holds it for a lost volume.
  const leftAlone = awaitsOwnIndexRead(current) && fields.paused !== true && (unpauses || current.paused === false);
  const lost = unpauses || leftAlone ? await lostVolumeHold(folderId) : false;
  if (lost === null) return DATA_HOLD_UNREAD_REFUSAL;
  if (lost?.indexUnread) return current ? comeBackOnOwnIndexNow(folderId, current, fields) : FOLDER_UNREAD_REFUSAL;
  // The marker name of an index read is left only by a write that has read the hold.
  const leavesIndexRead = awaitsOwnIndexRead(current) && (unpauses || leftAlone);
  const written = leavesIndexRead ? { ...fields, markerName: SYNCTHING_FOLDER_MARKER } : fields;
  if (lost) return dropOwnIndexNow(folderId, written);
  // One left alone that nothing holds was released as it stood: it is given back the
  // type its marker name keeps, where it may send.
  if (leftAlone && written.type === undefined && indexReadKept(current.markerName).type === 'sendreceive' && !(await sendRefusal(folderId))) {
    written.type = 'sendreceive';
  }
  const before = written.devices ? await sharedDevices() : null;
  if (written.devices) await syncthingDroppedDevices.dropped(devicesRemoved(before, [{ id: folderId, devices: written.devices }]));
  const added = devicesAdded(before, [{ id: folderId, devices: written.devices }]);
  let response;
  if (leavesIndexRead && indexReadKept(current.markerName).anew) {
    response = await putAnewNow(folderId, { ...current, ...written });
  } else {
    response = await syncthingService.adjustConfigFolders('patch', written, folderId);
  }
  if (response.status === 'success' && written.type) recordType(folderId, written.type);
  if (response.status === 'success') recordPause(folderId, written.paused);
  if (response.status === 'success') await reconnectAddedDevices(added);
  return response;
}

/**
 * @param {string} folderId
 * @returns {Promise<object|null>} The folder as syncthing holds it; null when it holds
 *   none of that id, or its folders cannot be read
 */
async function folderById(folderId) {
  const folders = await Promise.resolve().then(() => syncthingService.getConfigFolders()).catch(() => null);
  return (Array.isArray(folders) && folders.find((known) => known.id === folderId)) || null;
}

/**
 * Has the own index of a folder read, where its component's data is held for a volume
 * found without any file while that index could not be read (comeBackOnOwnIndexNow),
 * behind the writes already queued for the folder. A paused folder whose index lists
 * nothing is left paused, as it was found and typed, its hold released.
 * @param {string} folderId
 * @returns {Promise<object|null>} syncthing's response, with what the index was read as
 *   (`ownIndex`, an OwnIndex), or the refusal; null where no such hold has an index to read
 */
function comeBackOnOwnIndex(folderId) {
  return exclusive([folderId], async () => {
    const lost = await lostVolumeHold(folderId);
    if (lost === null) return DATA_HOLD_UNREAD_REFUSAL;
    if (!lost?.indexUnread) return null;
    const found = await folderById(folderId);
    return found ? comeBackOnOwnIndexNow(folderId, found) : FOLDER_UNREAD_REFUSAL;
  });
}

/**
 * Has a folder left under the marker name of an index read go on from where it stands
 * (patchNow), behind the writes already queued for it.
 * @param {string} folderId
 * @returns {Promise<object|null>} syncthing's response or the refusal; null for a
 *   folder that is not under that marker name
 */
function finishOwnIndexRead(folderId) {
  return exclusive([folderId], async () => {
    const found = await folderById(folderId);
    return awaitsOwnIndexRead(found) ? patchNow(folderId, {}, found) : null;
  });
}

/**
 * Creates or replaces whole folders. Every field a folder leaves out takes
 * syncthing's default, so each carries its type.
 * @param {object[]} folders Complete folder configs
 * @returns {Promise<object>} syncthing's response
 */
async function putFolders(folders) {
  const untyped = folders.filter((folder) => !folder.type).map((folder) => folder.id);
  if (untyped.length) {
    return Promise.reject(new Error(`folder config without a type would be written as syncthing's default: ${untyped.join(', ')}`));
  }
  const held = await syncthingService.getConfigFolders().catch(() => null);
  const pausedNow = (folder) => !Array.isArray(held) || held.find((known) => known.id === folder.id)?.paused === true;
  const notJudged = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const folder of folders.filter((candidate) => candidate.paused === false && pausedNow(candidate))) {
    // eslint-disable-next-line no-await-in-loop
    if ((await judgePausedVolume(folder.id)) === Unpause.WAIT) notJudged.push(folder.id);
  }
  if (notJudged.length) {
    return Promise.reject(new Error(`folder config would unpause what is not yet judged: ${notJudged.join(', ')}`));
  }
  const sending = folders.filter((folder) => folder.type === 'sendreceive');
  const refused = (await Promise.all(sending.map(async (folder) => {
    const refusal = await sendRefusal(folder.id);
    return refusal ? `${folder.id} (${refusal.data.message})` : null;
  }))).filter(Boolean);
  if (refused.length) {
    return Promise.reject(new Error(`folder config would send what may not be sent: ${refused.join(', ')}`));
  }
  const response = await exclusive(folders.map((folder) => folder.id), async () => {
    if (globalState.shutdownInProgress) return SHUTDOWN_REFUSAL;
    // before anything is removed: a put that cannot see what it replaces is not made
    if (!Array.isArray(held)) return FOLDER_UNREAD_REFUSAL;
    const before = await sharedDevices();
    await syncthingDroppedDevices.dropped(devicesRemoved(before, folders));
    // A paused folder that comes back held for a lost volume comes back on what its own
    // index lists where that is unread (comeBackOnOwnIndexNow), and is otherwise removed
    // first, so the put adds it as a folder syncthing has no records of. One left under
    // the marker name of an index read goes on from there as it is put.
    const dropped = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const folder of folders.filter((candidate) => candidate.paused !== true)) {
      const current = Array.isArray(held) ? held.find((known) => known.id === folder.id) : undefined;
      const unpauses = folder.paused === false && pausedNow(folder);
      if (unpauses || (awaitsOwnIndexRead(current) && current.paused === false)) {
        // eslint-disable-next-line no-await-in-loop
        const lost = await lostVolumeHold(folder.id);
        if (lost === null) return DATA_HOLD_UNREAD_REFUSAL;
        if (lost?.indexUnread) {
          // eslint-disable-next-line no-await-in-loop
          const back = current ? await comeBackOnOwnIndexNow(folder.id, current, folder.devices ? { devices: folder.devices } : {}) : FOLDER_UNREAD_REFUSAL;
          if (back?.status !== 'success') return back ?? FOLDER_UNREAD_REFUSAL;
        } else if (lost) {
          // eslint-disable-next-line no-await-in-loop
          const removed = await removeNow(folder.id);
          if (removed?.status !== 'success') return removed ?? FOLDER_UNREAD_REFUSAL;
          dropped.push(folder.id);
        }
      }
    }
    // A folder the put takes off an `anew` marker name of an index read, whatever its
    // pause, is removed first: read now, after the writes above. A put over folders
    // that cannot be read is refused, since any of them may be under such a name; a
    // folder removed above is then added by the monitor's next pass.
    const now = await Promise.resolve().then(() => syncthingService.getConfigFolders()).catch(() => null);
    if (!Array.isArray(now)) return FOLDER_UNREAD_REFUSAL;
    const anew = folders
      .filter((folder) => indexReadKept(now.find((known) => known.id === folder.id)?.markerName)?.anew && !awaitsOwnIndexRead(folder))
      .map((folder) => folder.id);
    // eslint-disable-next-line no-restricted-syntax
    for (const folderId of anew) {
      // eslint-disable-next-line no-await-in-loop
      const removed = await removeForPutAnew(folderId);
      if (removed.status !== 'success') return removed;
    }
    const put = await syncthingService.adjustConfigFolders('put', folders);
    if (put.status === 'success') {
      anew.forEach((folderId) => fluxEventBus.publish('syncthing:folderPutAnew', { folder: folderId }));
      dropped.forEach((folderId) => fluxEventBus.publish('syncthing:ownIndexDropped', { folder: folderId }));
      folders.forEach((folder) => recordType(folder.id, folder.type));
      // a field a whole folder leaves out is written as syncthing's default: not paused
      folders.forEach((folder) => recordPause(folder.id, folder.paused === true));
      await reconnectAddedDevices(devicesAdded(before, folders));
    } else {
      anew.forEach((folderId) => {
        log.error(`Syncthing folder ${folderId} was removed to be put anew and not put back: ${put?.data?.message}; the monitor's next pass adds it`);
        forgetFolder(folderId);
      });
    }
    return put;
  });
  if (response.status === 'success') {
    folders.filter((folder) => leavesSending(folder.id, folder)).forEach((folder) => coverInBackground(folder.id));
  }
  return response;
}

/**
 * Changes the given fields of an existing folder; syncthing keeps the rest.
 * @param {string} folderId
 * @param {object} fields
 * @returns {Promise<object>} syncthing's response - 404 for a folder it does not know
 */
async function patchFolder(folderId, fields) {
  const response = await exclusive([folderId], () => patchNow(folderId, fields));
  if (response.status === 'success' && leavesSending(folderId, fields)) coverInBackground(folderId);
  return response;
}

/**
 * @param {string} folderId
 * @returns {Promise<object>} syncthing's response
 */
function deleteFolder(folderId) {
  return exclusive([folderId], () => removeNow(folderId));
}

/**
 * Pauses a folder whose volume has gone away, and sets it to receive. Paused, it is no
 * source of its data to any peer, and its index is kept: what it lists may still be
 * on the volume, and may be the only record that those files exist. The pause is not
 * one of pausedHere, so the folder is unpaused only once its volume has been looked at
 * (judgePausedVolume).
 *
 * The copy is recorded as coming back (receiveOnlySyncthingAppsCache), from the start:
 * it sends only once its own copy is whole, and a count it had reached before its
 * volume went is of a sync state that no longer stands. The record is made here and
 * nowhere else for a volume that is away, from the folder's type as it was before this
 * write and the record it had. It is stored with the component's state too
 * (appsRuntimeState.recordComingBack), for a FluxOS that starts before the copy sends,
 * with whether the folder sent until this write: a folder whose volume comes back with
 * all its index lists is set back to the type it had (comeBackOnOwnIndexNow).
 * @param {string} folderId
 * @returns {Promise<object>} syncthing's response - 404 for a folder it does not know
 */
function pauseForVolumeAway(folderId) {
  return exclusive([folderId], async () => {
    // read before the write; a folder that cannot be read is paused all the same
    const typeBefore = (await folderConfig(folderId))?.type ?? null;
    const recordBefore = globalState.receiveOnlySyncthingAppsCache.get(folderId) ?? null;
    const response = await syncthingService.adjustConfigFolders('patch', { type: 'receiveonly', paused: true }, folderId);
    if (response.status !== 'success') return response;
    recordType(folderId, 'receiveonly');
    // The record says whether the folder was sending when its volume went: its component
    // ran until then, so what it has changed is its app's. A folder paused again while it
    // still receives keeps what its record said.
    const heldWhileSending = typeBefore === 'sendreceive' || recordBefore?.restarted === true || recordBefore?.heldWhileSending === true;
    globalState.receiveOnlySyncthingAppsCache.set(folderId, { numberOfExecutions: 0, heldWhileSending });
    // stored as well: a FluxOS started before the copy sends again reads it there
    await appsRuntimeState.recordComingBack(folderId, { fromSending: typeBefore === 'sendreceive' })
      .catch((error) => log.error(`Syncthing folder ${folderId} is paused for a volume that is away, and that its copy is coming back could not be stored: ${error.message}`));
    fluxEventBus.count('syncthing:volumeAway', folderId, 'paused');
    return response;
  });
}

/**
 * Drops this node's own index of a folder: the folder is removed from syncthing and
 * put back as a receiver that is not paused, with the config it had.
 *
 * For a folder whose volume was found without the data its index lists. Syncthing
 * drops a folder's database with the folder, and gives the folder a new index id when
 * it is added again: every peer then drops what it knew of this node's copy, and reads
 * it as holding nothing. With no record of the lost files the folder marks none as a
 * deletion of its own, takes them again as any file it lacks, and can send none of the
 * loss whatever type it is later given. The peers' indexes are sent to it afresh.
 *
 * Refused over a volume that is not mounted: an index dropped there takes with it what
 * may be the only record of files that are still on the volume, and syncthing makes
 * its marker for a folder it has no records of wherever it can write.
 *
 * The drop is owed (owesIndexDrop) from here until syncthing has had the folder
 * removed, by this call or by any other write.
 * @param {string} folderId
 * @returns {Promise<object>} syncthing's response to the put, or the refusal
 */
function dropOwnIndex(folderId) {
  indexDropOwed.add(folderId);
  return exclusive([folderId], () => dropOwnIndexNow(folderId));
}

/**
 * Pauses every folder syncthing holds, each in its turn behind the writes
 * already queued for it.
 * @returns {Promise<{paused: string[], failed: string[]}>} Folder ids
 */
async function pauseAllFolders() {
  const folders = await syncthingService.getConfigFolders();
  const results = await Promise.all(folders.map(async (folder) => {
    const response = await patchFolder(folder.id, { paused: true }).catch((error) => ({ status: 'error', data: { message: error.message } }));
    return { id: folder.id, paused: response.status === 'success' };
  }));
  return {
    paused: results.filter((result) => result.paused).map((result) => result.id),
    failed: results.filter((result) => !result.paused).map((result) => result.id),
  };
}

/**
 * A mark to take before reading syncthing's folder config.
 * @returns {number}
 */
function mark() {
  return recordSeq;
}

/**
 * The types written here since `since`, which a folder config read after the
 * mark may not show yet.
 * @param {number} since A mark()
 * @returns {Array<[string, string]>} [folderId, type] pairs
 */
function typesRecordedSince(since) {
  return [...recordedTypes]
    .filter(([, recorded]) => recorded.seq > since)
    .map(([folderId, recorded]) => [folderId, recorded.type]);
}

/**
 * Whether a folder's configured type becomes `folderType` within `settleMs`.
 * @param {string} folderPath
 * @param {string} folderType
 * @param {number} settleMs
 * @returns {Promise<boolean>}
 */
async function folderTypeSettles(folderPath, folderType, settleMs) {
  const deadline = Date.now() + settleMs;
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await serviceHelper.delay(FOLDER_TYPE_POLL_MS);
    // eslint-disable-next-line no-await-in-loop
    const folders = await syncthingService.getConfigFolders().catch(() => null);
    if (folders?.find((f) => f.path === folderPath)?.type === folderType) return true;
  }
  return false;
}

/**
 * A folder's config as syncthing holds it.
 * @param {string} folderId
 * @returns {Promise<object|null>} null when syncthing holds no such folder or
 *   cannot be read
 */
async function folderConfig(folderId) {
  const folderPath = `${appsFolder}${folderId}`;
  const folders = await syncthingService.getConfigFolders().catch(() => null);
  if (!Array.isArray(folders)) return null;
  return folders.find((f) => f.path === folderPath) ?? null;
}

/**
 * Has syncthing hear a device's index of a folder again: the device leaves the folder and
 * comes back, held against every other write so the monitor's device list cannot land
 * between the two. Syncthing answers a config write once the folder has restarted, and
 * the restart is what drops the device's records. A device left out by a failure comes
 * back with the monitor's next write.
 * @param {string} folderId
 * @param {string} deviceId
 * @returns {Promise<boolean>} True when both writes landed.
 */
function refetchDeviceIndex(folderId, deviceId) {
  return exclusive([folderId], async () => {
    const folder = await folderConfig(folderId);
    if (!folder) return false;
    const without = folder.devices.filter(({ deviceID }) => deviceID !== deviceId);
    if (without.length === folder.devices.length) return false;
    const left = await patchNow(folderId, { devices: without });
    if (left.status !== 'success') return false;
    const back = await patchNow(folderId, { devices: folder.devices });
    return back.status === 'success';
  });
}

/**
 * Scans a folder whose type is about to change, and answers whether syncthing
 * confirmed the scan finished. The folder is not held while it scans: a scan
 * writes no config.
 * @param {string} folderId
 * @param {string} folderType The type it is about to change to
 * @returns {Promise<boolean>} True when the folder is already that type, or the
 *   scan finished.
 */
async function scannedBeforeChange(folderId, folderType) {
  try {
    const folderPath = `${appsFolder}${folderId}`;
    const folder = (await syncthingService.getConfigFolders()).find((f) => f.path === folderPath);
    if (!folder || folder.type === folderType) return true;
    await syncthingService.scanFolder(folderId, { timeoutMs: FOLDER_SCAN_TIMEOUT_MS });
    return true;
  } catch (error) {
    // Nothing on a volume that is not mounted is this node's to announce, and a
    // folder over it is safest receiving.
    if (error.code === 'VOLUME_NOT_MOUNTED' && folderType === 'receiveonly') {
      log.warn(`${folderId} becomes receiveonly unscanned: its volume is not mounted`);
      return true;
    }
    log.warn(`scan of ${folderId} before it becomes ${folderType} did not finish: ${error.message}; its type is unchanged`);
    return false;
  }
}

/**
 * Changes a folder's type, reading it first and writing only when it differs.
 *
 * A write syncthing did not answer is not a refusal: it may still apply. With
 * `settleMs`, such a write succeeds if the folder shows the type within that
 * time, and the folder is held for that time. A write syncthing answered with an
 * error fails at once.
 * @param {string} folderId - Syncthing folder ID (e.g., appId)
 * @param {string} folderType - 'receiveonly' or 'sendreceive'
 * @param {object} [options]
 * @param {number} [options.settleMs]
 * @param {boolean} [options.scanFirst] Scan the folder before a change, so what
 *   this node wrote is announced as its own version before the folder receives.
 *   A scan syncthing does not confirm finished leaves the type unchanged.
 * @param {() => boolean} [options.abandonIf] Asked once the folder is held; true
 *   writes nothing and fails the change.
 * @param {boolean} [options.unpause] Unpause the folder in the same write; a
 *   paused folder of the type is then written too.
 * @returns {Promise<boolean>} - true if the folder has the type
 */
async function changeSyncthingFolderType(folderId, folderType, {
  settleMs = 0, scanFirst = false, abandonIf = () => false, unpause = false,
} = {}) {
  if (scanFirst && !(await scannedBeforeChange(folderId, folderType))) return false;
  let covered = false;
  const changed = await exclusive([folderId], async () => {
    try {
      if (abandonIf()) return false;
      // asked of a folder already sending too: one whose volume went away, or
      // whose data a restore left part replaced, is not kept sending, and a start
      // over it waits
      if (folderType === 'sendreceive') {
        const refusal = await sendRefusal(folderId);
        if (refusal) {
          log.warn(`Syncthing folder ${folderId} is not made to send: ${refusal.data.message}`);
          return false;
        }
      }
      const folders = await syncthingService.getConfigFolders();

      // Syncthing syncs the entire appId folder (includes all subdirectories)
      const folderPath = `${appsFolder}${folderId}`;
      const folder = folders.find((f) => f.path === folderPath);

      if (!folder) {
        log.error(`Syncthing folder not found for path: ${folderPath}`);
        return false;
      }

      // The election asserts a folder's type on every pass, so an unchanged
      // folder is the common case and says nothing worth logging.
      if (folder.type === folderType && !(unpause && folder.paused)) {
        return true;
      }

      log.info(`Changing syncthing folder ${folderId} to ${folderType} mode${unpause ? ', unpaused' : ''}`);

      const patchData = { type: folderType, ...OWNED_FOLDER_SETTINGS, ...(unpause ? { paused: false } : {}) };
      const updateResponse = await patchNow(folder.id, patchData);

      if (updateResponse.status === 'success') {
        log.info(`Successfully changed syncthing folder ${folderId} to ${folderType} mode`);
        covered = leavesSending(folderId, patchData);
        return true;
      }
      if (settleMs > 0 && updateResponse.data?.httpStatus === null) {
        log.warn(`Syncthing did not answer the change of folder ${folderId} to ${folderType} mode, waiting up to ${settleMs}ms for it to apply`);
        if (await folderTypeSettles(folderPath, folderType, settleMs)) {
          log.info(`Syncthing folder ${folderId} is in ${folderType} mode`);
          recordType(folderId, folderType);
          recordPause(folderId, patchData.paused);
          covered = leavesSending(folderId, patchData);
          return true;
        }
      }
      log.error(`Failed to change syncthing folder type: ${JSON.stringify(updateResponse)}`);
      return false;
    } catch (error) {
      log.error(`Error changing syncthing folder type for ${folderId}: ${error.message}`);
      return false;
    }
  });
  if (covered) coverInBackground(folderId);
  return changed;
}

module.exports = {
  FOLDER_TYPE_SETTLE_MS,
  changeSyncthingFolderType,
  exclusive,
  folderConfig,
  pauseAllFolders,
  putFolders,
  patchFolder,
  dataMayBeHeld,
  dataHoldReason,
  judgePausedVolume,
  Unpause,
  awaitsOwnIndexRead,
  OwnIndex,
  comeBackOnOwnIndex,
  finishOwnIndexRead,
  refetchDeviceIndex,
  deleteFolder,
  pauseForVolumeAway,
  foundReceiving,
  dropOwnIndex,
  oweIndexDrop,
  owesIndexDrop,
  mark,
  publishWritable,
  typesRecordedSince,
  whenCovered,
};
