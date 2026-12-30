// What a replicated volume is judged by before it is mounted where syncthing sees it.
//
// A volume can come back without its data and still carry syncthing's marker: a repair of its
// filesystem puts the files of a lost directory in lost+found and leaves the rest as it was. With
// the marker there syncthing goes on by itself, and a file it takes from another holder makes the
// volume look used. So the volume is judged here, with its folder paused: a paused folder is no
// source of its data to any holder, and takes and sends nothing. What is found is stored before
// the volume is mounted in place. A folder whose volume lost its data is then unpaused, by the
// one write that unpauses a held folder as a receiver and drops its own index when the data is
// gone (syncthingFolderWrites.patchFolder); every other is left paused for the syncthing monitor.

const log = require('../../lib/log');
const syncthingService = require('../syncthingService');
const appQueryService = require('../appQuery/appQueryService');
const primaryRole = require('../appLifecycle/primaryRole');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appReconciler = require('./appReconciler');
const syncthingFolderWrites = require('./syncthingFolderWrites');
const { checkDirectoryHasSyncScopedContent, linesOnVolume } = require('./volumeContents');
const { DataHold } = require('../appManagement/dataHolds');
const globalState = require('../utils/globalState');

const MOUNT = Object.freeze({});
const WAIT = Object.freeze({ wait: true });
const MOUNT_WHILE_PAUSED = Object.freeze({ whilePaused: true });
// its data is held for a volume without it: once mounted, the folder is unpaused as a receiver
const MOUNT_WHILE_PAUSED_THEN_RECEIVE = Object.freeze({ whilePaused: true, held: true });

/**
 * @param {string} appId Docker app identifier, which is the syncthing folder id.
 * @returns {Promise<object|null|undefined>} The component's folder, undefined when syncthing has
 *   none for it, null while syncthing does not answer.
 */
async function folderOf(appId) {
  const folders = await syncthingService.getConfigFolders().catch(() => null);
  return Array.isArray(folders) ? folders.find((folder) => folder.id === appId) : null;
}

/**
 * Whether a component's volume is looked at before anything uses it: its data is replicated, or
 * neither its specification nor syncthing says that it is not.
 * @param {string} appId Docker app identifier.
 * @returns {Promise<boolean>}
 */
async function needed(appId) {
  return (await appQueryService.replicates(appId)) ?? (await folderOf(appId)) !== undefined;
}

/**
 * Pauses a folder that is not paused yet, as the mount check does for a volume that is away, and
 * has its component kept stopped: its copy comes back as a receiver, and sends again only once it
 * is whole.
 * @param {string} appId Docker app identifier.
 * @param {object} folder The folder as syncthing has it.
 * @returns {Promise<boolean>} Whether the folder is paused.
 */
async function pausedFirst(appId, folder) {
  if (folder.paused) return true;
  const answer = await primaryRole.pauseForVolumeAway(appId);
  if (answer.status !== 'success') {
    log.error(`volumeLook - the folder of ${appId} could not be paused (${answer.data?.message}); its volume is not mounted until it is`);
    return false;
  }
  appReconciler.setControllerDesired(appId, 'stopped', 'its volume is looked at before its folder is used');
  return true;
}

/**
 * Holds the data of a component whose volume was repaired. What the copy holds of its own is its
 * app's when its folder sends, or did until the volume went (receiveOnlySyncthingAppsCache).
 * @param {string} appId Docker app identifier.
 * @param {object} folder The folder as syncthing had it before this look paused it.
 * @returns {Promise<{wait?: boolean, whilePaused?: boolean}>}
 */
async function holdRepaired(appId, folder) {
  const entry = globalState.receiveOnlySyncthingAppsCache.get(appId);
  if (folder.type === 'sendreceive' || entry?.restarted === true || entry?.heldWhileSending === true) {
    await appsRuntimeState.setChangesAreTheApps(appId, true);
  }
  log.warn(`volumeLook - the filesystem of ${appId} was repaired; holding it until no file another holder has is missing`);
  if (!(await appsRuntimeState.holdData(appId, DataHold.VOLUME_REPAIRED))) return WAIT;
  appReconciler.enqueue(appId);
  return MOUNT_WHILE_PAUSED;
}

/**
 * Whether a volume holds its data, asked before anything can have written to it since it came back.
 *
 *   it holds data, or cannot be read        | mounted: syncthing takes neither for a deletion
 *   syncthing does not answer               | waits
 *   syncthing has no folder for it          | mounted: nothing of it is replicated yet
 *   it holds no data, its container runs    | mounted: the container has had its volume all along,
 *                                           | and what the volume lacks is its app's doing
 *   it holds no data, docker does not say   | waits
 *   it holds no data, its container is down | its folder is paused first, and judged as every paused
 *                                           | folder is (syncthingFolderWrites.judgePausedVolume):
 *                                           | the loss is stored, and the volume mounted while the
 *                                           | folder stays paused
 *   its filesystem was repaired             | its folder is paused first, whatever it holds and
 *                                           | whatever its container does. One that holds data has
 *                                           | its data held before the pause (holdRepaired): every
 *                                           | unpause of a folder paused here is judged, and with no
 *                                           | hold stored a mounted volume that holds data is
 *                                           | unpaused as its folder is written
 *
 * Syncthing's marker says nothing of the data: a repair can keep it and lose the files, and an s:
 * component would start, and write, on a volume that has lost both. Nor does this node's index: a
 * paused folder's cannot be read, and an app without data is told from a copy that lost its data
 * by what the other holders list, once the folder receives again.
 *
 * @param {string} appId Docker app identifier.
 * @param {string} at Where the volume is mounted.
 * @param {boolean} repaired Whether the volume's filesystem was repaired.
 * @returns {Promise<{wait?: boolean, whilePaused?: boolean, held?: boolean}>} `held` once the
 *   component's data is held for a volume without it. Under any other hold the folder is left
 *   paused: unpaused here, before syncthing's marker is made, it would be halted and go on listing
 *   what the volume held.
 */
async function judgeData(appId, at, repaired) {
  const lines = await linesOnVolume(at);
  const disk = lines ? await checkDirectoryHasSyncScopedContent(at, lines, { countDirs: false, limit: 1 }) : null;
  const holdsData = !disk || disk.hasContent || !disk.readable;
  if (holdsData && !repaired) return MOUNT;

  const folder = await folderOf(appId);
  if (folder === null) {
    log.warn(`volumeLook - what the volume of ${appId} holds cannot be settled while syncthing does not answer; not used until it does`);
    return WAIT;
  }
  if (!folder) return MOUNT;
  if (!holdsData && !repaired) {
    const actual = await appReconciler.dockerActual(appId);
    if (!actual.reachable || actual.indeterminate) return WAIT;
    if (actual.running || actual.paused) return MOUNT;
  }
  // from here a volume that holds data is a repaired one
  if (holdsData && (await holdRepaired(appId, folder)).wait) return WAIT;
  if (!(await pausedFirst(appId, folder))) return WAIT;
  if (holdsData) return MOUNT_WHILE_PAUSED;

  const verdict = await syncthingFolderWrites.judgePausedVolume(appId, { at });
  if (verdict === syncthingFolderWrites.Unpause.WAIT) return WAIT;
  appReconciler.enqueue(appId);
  const heldFor = verdict === syncthingFolderWrites.Unpause.AS_RECEIVER ? await syncthingFolderWrites.dataHoldReason(appId) : false;
  if (heldFor === DataHold.VOLUME_LOST_ITS_DATA) return MOUNT_WHILE_PAUSED_THEN_RECEIVE;
  // a repaired volume without data that is not held for the loss is held as a repaired one
  return repaired ? holdRepaired(appId, folder) : MOUNT_WHILE_PAUSED;
}

/**
 * Whether a volume may be mounted in place, asked with it mounted where syncthing has no folder:
 * once what it lacks, if anything, is on record and its folder can send none of it.
 * @param {string} appId Docker app identifier.
 * @param {string} at Where the volume is mounted.
 * @returns {Promise<{wait?: boolean, whilePaused?: boolean, held?: boolean}>} Rejects when what is
 *   recorded of a repair cannot be read or written.
 */
async function judge(appId, at) {
  const repaired = await appsRuntimeState.isFilesystemRepaired(appId);
  const judged = await judgeData(appId, at, repaired);
  if (repaired && !judged.wait) await appsRuntimeState.setFilesystemRepaired(appId, false);
  return judged;
}

/**
 * judge, for a volume found mounted by a process that has not looked at it: what mounted it was
 * another process, or an old @reboot job. Nothing mounts it afterwards, so a folder whose data is
 * held for a volume without it is unpaused here.
 * @param {string} appId Docker app identifier.
 * @param {string} at Where the volume is mounted.
 * @returns {Promise<{wait?: boolean, whilePaused?: boolean, held?: boolean}>} As judge gives it.
 */
async function judgeMounted(appId, at) {
  const judged = await judge(appId, at);
  if (judged.held) await receives(appId);
  return judged;
}

/**
 * Unpauses the folder of a mounted volume whose data is held for want of it. The write that
 * unpauses it judges it afresh: it comes back as a receiver without its own index. Refused, the
 * folder stays paused, and the syncthing monitor's next pass makes the same write.
 * @param {string} appId Docker app identifier.
 * @returns {Promise<void>}
 */
async function receives(appId) {
  const answer = await syncthingFolderWrites.patchFolder(appId, { paused: false }).catch((error) => ({ status: 'error', data: { message: error.message } }));
  if (answer?.status !== 'success') log.warn(`volumeLook - the folder of ${appId} stays paused for the syncthing monitor to unpause (${answer?.data?.message})`);
}

/**
 * Mounts a volume with its folder held paused: no write of FluxOS's reaches the folder meanwhile.
 * A folder whose data is held for a volume without it is unpaused once the volume is mounted.
 * @template T
 * @param {string} appId Docker app identifier.
 * @param {function(): Promise<T>} mount Resolves with `{ error }`.
 * @param {{held?: boolean}} [judged] What judge answered for the volume.
 * @returns {Promise<T|null>} null, and no mount, when the folder is not paused
 */
async function mountWhilePaused(appId, mount, judged = {}) {
  const mounted = await syncthingFolderWrites.exclusive([appId], async () => ((await folderOf(appId))?.paused ? mount() : null));
  if (judged.held && mounted && !mounted.error) await receives(appId);
  return mounted;
}

module.exports = {
  needed, judge, judgeMounted, mountWhilePaused,
};
