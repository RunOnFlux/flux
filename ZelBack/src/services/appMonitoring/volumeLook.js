// What a replicated volume is judged by before it is mounted where syncthing sees it.
//
// A volume can come back without its data and still carry syncthing's marker: a repair of its
// filesystem puts the files of a lost directory in lost+found and leaves the rest as it was. With
// the marker there syncthing goes on by itself, and a file it takes from another holder makes the
// volume look used. So the finding is made here, stored, and the folder set to receive, all before
// the volume is mounted in place. What syncthing takes after that does no harm: the hold's heal
// reverts the deletions it counts (appsRuntimeState.recordVolumeLostItsData).

const fs = require('node:fs').promises;
const path = require('node:path');
const log = require('../../lib/log');
const serviceHelper = require('../serviceHelper');
const syncthingService = require('../syncthingService');
const primaryRole = require('../appLifecycle/primaryRole');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appReconciler = require('./appReconciler');
const syncthingFolderWrites = require('./syncthingFolderWrites');
const { hasStfolder } = require('./syncthingMonitorHelpers');
const { checkDirectoryHasSyncScopedContent, getFolderSyncCompletion, indexedDataMissing } = require('./syncthingFolderStateMachine');

const MOUNT = Object.freeze({});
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
 * Whether a component's volume is looked at before it is mounted in place: syncthing has a folder
 * for it, or does not say.
 * @param {string} appId Docker app identifier.
 * @returns {Promise<boolean>}
 */
async function needed(appId) {
  return (await folderOf(appId)) !== undefined;
}

/**
 * The ignore lines on a volume, which are the ones syncthing goes by once it is mounted. Syncthing
 * is not asked: it reads them from the folder's own path, where the volume is not mounted yet.
 * @param {string} at Where the volume is mounted.
 * @returns {Promise<string[]|null>} null when they could not be read
 */
async function linesOn(at) {
  const file = path.join(at, '.stignore');
  const text = await fs.readFile(file, 'utf8').catch(async (error) => {
    if (error.code === 'ENOENT') return '';
    const read = await serviceHelper.runCommand('cat', { runAsRoot: true, params: [file], logError: false });
    return read.error ? null : read.stdout;
  });
  return text === null ? null : text.split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * Whether a volume may be mounted in place, asked with it mounted where syncthing has no folder.
 *
 *   it carries no marker                    | mounted: syncthing halts the folder itself
 *   it holds data, or cannot be read        | mounted: syncthing takes neither for a deletion
 *   syncthing does not answer               | waits
 *   the folder is paused                    | mounted while it is: syncthing does nothing with it,
 *                                           | and the monitor looks before it unpauses it
 *   no data is listed, or none of it was    | mounted: an app without data, or a joining copy
 *   ever here                               |
 *   its data is gone                        | held and set to receive, then mounted
 *
 * @param {string} appId Docker app identifier.
 * @param {string} at Where the volume is mounted.
 * @returns {Promise<{wait?: boolean, whilePaused?: boolean}>}
 */
async function judge(appId, at) {
  if (!(await hasStfolder(at))) return MOUNT;
  const lines = await linesOn(at);
  if (!lines) return MOUNT;
  const disk = await checkDirectoryHasSyncScopedContent(at, lines, { countDirs: false, limit: 1 });
  if (disk.hasContent || !disk.readable) return MOUNT;

  const folder = await folderOf(appId);
  if (folder === null) {
    log.warn(`volumeLook - the volume of ${appId} holds none of its data and syncthing does not answer; not mounted until it does`);
    return WAIT;
  }
  if (!folder) return MOUNT;
  if (folder.paused) return MOUNT_WHILE_PAUSED;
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
  appReconciler.enqueue(appId);
  const receives = await primaryRole.demoteForSafety(appId);
  if (receives.status === 'success' || receives.data?.httpStatus === 404) return MOUNT;
  log.error(`volumeLook - the folder of ${appId} could not be set to receive (${receives.data?.message}); its volume is not mounted until it is`);
  return WAIT;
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

module.exports = { needed, judge, mountWhilePaused };
