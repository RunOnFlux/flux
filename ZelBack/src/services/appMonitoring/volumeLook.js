// What a replicated volume is judged by before it is mounted where syncthing sees it.
//
// A volume can come back without its data and still carry syncthing's marker: a repair of its
// filesystem puts the files of a lost directory in lost+found and leaves the rest as it was. With
// the marker there syncthing goes on by itself, and a file it takes from another holder makes the
// volume look used. So the finding is made here, stored, and the folder set to receive, all before
// the volume is mounted in place. What syncthing takes after that does no harm: the hold's heal
// reverts the deletions it counts (appsRuntimeState.recordVolumeLostItsData).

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
const { getFolderSyncCompletion, indexedDataMissing } = require('./syncthingFolderStateMachine');

const MOUNT = Object.freeze({});
const HELD = Object.freeze({ held: true });
const WAIT = Object.freeze({ wait: true });
const MOUNT_WHILE_PAUSED = Object.freeze({ whilePaused: true });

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
 * Whether a volume holds its data, asked before anything can have written to it since it came back.
 *
 *   it holds data, or cannot be read        | mounted: syncthing takes neither for a deletion
 *   syncthing does not answer               | waits
 *   the folder is paused                    | mounted while it is, once syncthingFolderWrites has
 *                                           | judged it: its index cannot be read, and an s:
 *                                           | component starts before the monitor's first pass
 *   no data is listed, or none of it was    | mounted: an app without data, or a joining copy
 *   ever here                               |
 *   its data is gone                        | held and set to receive, then mounted
 *
 * Syncthing's marker says nothing of the data: a repair can keep it and lose the files, and an s:
 * component would start, and write, on a volume that has lost both.
 *
 * @param {string} appId Docker app identifier.
 * @param {string} at Where the volume is mounted.
 * @returns {Promise<{wait?: boolean, whilePaused?: boolean, held?: boolean}>}
 */
async function judgeData(appId, at) {
  const lines = await linesOnVolume(at);
  if (!lines) return MOUNT;
  const disk = await checkDirectoryHasSyncScopedContent(at, lines, { countDirs: false, limit: 1 });
  if (disk.hasContent || !disk.readable) return MOUNT;

  const folder = await folderOf(appId);
  if (folder === null) {
    log.warn(`volumeLook - the volume of ${appId} holds none of its data and syncthing does not answer; not used until it does`);
    return WAIT;
  }
  if (!folder) return MOUNT;
  if (folder.paused) {
    const verdict = await syncthingFolderWrites.judgePausedVolume(appId, { at });
    if (verdict === syncthingFolderWrites.Unpause.WAIT) return WAIT;
    // held now, or an app without data: the reconciler reads which
    appReconciler.enqueue(appId);
    return MOUNT_WHILE_PAUSED;
  }
  const status = await getFolderSyncCompletion(appId);
  // a paused folder has no state
  if (!status?.state) return WAIT;
  const { missing } = await indexedDataMissing(appId, at, status, async () => lines);
  if (missing === null) return WAIT;
  // A figure syncthing did not give is not one that says nothing was here.
  const neverHere = status.localFiles === 0 && status.localBytes === 0 && !status.receiveOnlyChangedDeletes;
  if (!missing || neverHere) return MOUNT;

  log.error(`volumeLook - the volume of ${appId} came back without its data; holding it until the data is back from a peer`);
  // Mounted before the finding is stored, a FluxOS restart would lose it with nothing left to make it again.
  if (!(await appsRuntimeState.recordVolumeLostItsData(appId))) return WAIT;
  return receives(appId);
}

/**
 * Has the reconciler look at a component whose data is now held, and its folder receive.
 * @param {string} appId Docker app identifier.
 * @returns {Promise<{wait?: boolean, held?: boolean}>}
 */
async function receives(appId) {
  appReconciler.enqueue(appId);
  const answer = await primaryRole.demoteForSafety(appId);
  if (answer.status === 'success' || answer.data?.httpStatus === 404) return HELD;
  log.error(`volumeLook - the folder of ${appId} could not be set to receive (${answer.data?.message}); its volume is not mounted until it is`);
  return WAIT;
}

/**
 * Holds the data of a component whose volume was repaired. What the copy holds of its own is its
 * app's when its folder sends, or did until the volume went (receiveOnlySyncthingAppsCache).
 * @param {string} appId Docker app identifier.
 * @returns {Promise<{wait?: boolean, held?: boolean}>}
 */
async function holdRepaired(appId) {
  const folder = await folderOf(appId);
  if (folder === null) return WAIT;
  if (!folder) return MOUNT;
  const entry = globalState.receiveOnlySyncthingAppsCache.get(appId);
  if (folder.type === 'sendreceive' || entry?.restarted === true || entry?.heldWhileSending === true) {
    await appsRuntimeState.setChangesAreTheApps(appId, true);
  }
  log.warn(`volumeLook - the filesystem of ${appId} was repaired; holding it until no file another holder has is missing`);
  if (!(await appsRuntimeState.holdData(appId, DataHold.VOLUME_REPAIRED))) return WAIT;
  return receives(appId);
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
  const judged = await judgeData(appId, at);
  if (!repaired || judged.wait) return judged;
  const held = judged.held ? judged : await holdRepaired(appId);
  if (!held.wait) await appsRuntimeState.setFilesystemRepaired(appId, false);
  return held.wait ? held : { ...held, ...(judged.whilePaused && { whilePaused: true }) };
}

/**
 * judge, for a volume found mounted by a process that has not looked at it: what mounted it was
 * another process, or an old @reboot job. A container that runs has had its volume all along, and
 * what the volume lacks is its app's doing.
 * @param {string} appId Docker app identifier.
 * @param {string} at Where the volume is mounted.
 * @returns {Promise<{wait?: boolean}>} As judge gives it; waits while docker does not say.
 */
async function judgeMounted(appId, at) {
  const actual = await appReconciler.dockerActual(appId);
  if (!actual.reachable || actual.indeterminate) return WAIT;
  return actual.running || actual.paused ? MOUNT : judge(appId, at);
}

/**
 * Mounts a volume with its folder held paused: no write of FluxOS's reaches the folder meanwhile.
 * @template T
 * @param {string} appId Docker app identifier.
 * @param {function(): Promise<T>} mount
 * @returns {Promise<T|null>} null, and no mount, when the folder is not paused
 */
function mountWhilePaused(appId, mount) {
  return syncthingFolderWrites.exclusive([appId], async () => ((await folderOf(appId))?.paused ? mount() : null));
}

module.exports = {
  needed, judge, judgeMounted, mountWhilePaused,
};
