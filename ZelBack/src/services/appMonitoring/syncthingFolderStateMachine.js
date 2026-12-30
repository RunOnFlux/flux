// Syncthing Folder State Machine - Manages folder sync transitions
const fs = require('node:fs');
const log = require('../../lib/log');
const dockerService = require('../dockerService');
const appReconciler = require('./appReconciler');
const syncthingService = require('../syncthingService');
const appQueryService = require('../appQuery/appQueryService');
const serviceHelper = require('../serviceHelper');
const { appsFolder } = require('../utils/appConstants');
const appTamperingDetectionService = require('../appTamperingDetectionService');
const { socketAddressesMatch, extractIp } = require('../utils/socketAddressUtils');
const fluxEventBus = require('../utils/fluxEventBus');
const { silenceVerdict, SilenceVerdict, peerDeviceId } = require('./peerFolderLiveness');
const {
  LEADER_CONFIRM_COUNT,
  MONITOR_INTERVAL_MS,
  SYNC_COMPLETE_PERCENTAGE,
  OPERATION_DELAY_MS,
  STALL_NUDGE_AFTER_MS,
  STALL_NUDGE_MAX_INTERVAL_MS,
  STALL_REMOVE_MIN_WINDOW_MS,
  STALL_REMOVE_MIN_NUDGES,
  ACTIVE_FOLDER_STATES,
} = require('./syncthingMonitorConstants');

const { isPathMounted } = require('../utils/volumeService');
const globalState = require('../utils/globalState');
const folderStates = require('./folderStates');
const localChangeCheck = require('./localChangeCheck');
const syncthingFolderWrites = require('./syncthingFolderWrites');
const messageHelper = require('../messageHelper');
const fileMounts = require('../appSystem/fileMounts');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { DataHold, HOLDS } = require('../appManagement/dataHolds');
const operationRegistry = require('../utils/operationRegistry');
const { checkDirectoryHasContent, checkDirectoryHasSyncScopedContent, isSyncedPayloadName } = require('./volumeContents');
const syncthingIgnorePolicy = require('../appSystem/syncthingIgnorePolicy');
const primaryRole = require('../appLifecycle/primaryRole');
const { componentStateOnOtherHolders, PeerComponent } = require('./peerComponent');

const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);

// Per-folder mount-safety observation log gate: a persistent condition writes
// one line when first seen (re-logged at most every OBSERVATION_RELOG_MS while
// it lasts) and one recovery line when it clears - never a line per monitor
// pass. Process-lifetime state, bounded by the folder ids ever observed; it
// only dedupes log lines, so a stale entry for a removed app costs nothing.
// appId -> { observation, lastLoggedMs }
const mountSafetyObservations = new Map();
const OBSERVATION_RELOG_MS = 5 * 60 * 1000;

/**
 * Sets the type of an r: folder. A g: folder's type is its primary role's
 * (primaryRole.js), and this state machine decides only whether it is ready.
 * @param {Object} syncthingFolder
 * @param {string} containerDataFlags
 * @param {string} type
 */
function decideType(syncthingFolder, containerDataFlags, type) {
  // eslint-disable-next-line no-param-reassign
  if (!containerDataFlags.includes('g')) syncthingFolder.type = type;
}

/**
 * Logs a mount-safety observation only when it changes for the folder (with a
 * periodic re-log while a non-ok observation persists) and logs recovery when
 * the folder returns to ok.
 * @param {string} appId - App/folder identifier
 * @param {string} observation - Stable key for the observed condition ('ok' when healthy)
 * @param {Function} [logFn] - Log method for the observation line (unused for 'ok')
 * @param {string} [message] - The observation line
 */
function noteSafetyObservation(appId, observation, logFn, message) {
  const now = monotonicMs();
  const previous = mountSafetyObservations.get(appId);
  if (previous && previous.observation === observation) {
    if (observation !== 'ok' && now - previous.lastLoggedMs >= OBSERVATION_RELOG_MS) {
      previous.lastLoggedMs = now;
      logFn(message);
    }
    return;
  }
  mountSafetyObservations.set(appId, { observation, lastLoggedMs: now });
  if (observation === 'ok') {
    if (previous && previous.observation !== 'ok') {
      log.info(`verifyFolderMountSafety - ${appId} recovered (was: ${previous.observation})`);
    }
    return;
  }
  logFn(message);
}

/**
 * What this folder holds that the cluster's index does not - how many bytes of it are
 * the owner's, and when any of it was last written.
 *
 * Both questions are answered from syncthing's own db/localchanged rather than from the
 * disk. db/status only COUNTS these entries, and a count cannot tell a customer's world
 * from the scaffolding FluxOS puts on every volume: `mkfs` leaves lost+found, the
 * primary mount leaves appdata, and an f: mount leaves a zero-length file because
 * docker would otherwise create a directory in its place. Counting those said "I am
 * holding something" on a volume holding nothing, on every node at once - and a guard
 * true everywhere defers everywhere, which is the standoff it exists to prevent.
 *
 * Asking syncthing rather than walking the volume also means two nodes comparing what
 * they hold are comparing the same view. A private opinion about a filesystem syncthing
 * also has an opinion about diverges in the window before a scan, and the election would
 * then turn on which of the two a node happened to consult.
 *
 * Directories are excluded by TYPE, not by size: syncthing still reports the legacy
 * synthetic size of 128 for some of them, which a size test would read as content.
 *
 * READ TO THE END OF THE PAGES, because the total is what decides which copy of the
 * owner's data survives. One page is a PREFIX of a folder larger than it, and two
 * nodes each totalling their own prefix produce numbers that no longer order by how
 * much each holds - a node holding more can report less, and lose the seed to the
 * node it should have outranked. Only the entry list can answer this: db/status
 * totals the scaffolding along with the data, so its figure never reaches zero on a
 * volume that holds nothing of the owner's.
 *
 * @param {string} folderId
 * @returns {Promise<{bytes: number, newestModified: number}|null>} null when it cannot
 *   be established, which every caller must read as "holds data" - the alternative is
 *   to treat unreadable as empty and seed over data nobody could see.
 */
async function localHoldings(folderId) {
  const lines = await syncthingIgnorePolicy.heldLines(folderId);
  if (!lines) return null;
  let bytes = 0;
  let newestModified = 0;
  // Folded as each page arrives, so what this costs does not follow how many files
  // the app chose to write.
  const fold = (entries) => {
    // eslint-disable-next-line no-restricted-syntax
    for (const entry of entries) {
      const name = typeof entry?.name === 'string' ? entry.name : '';
      const topLevel = name.split('/')[0];
      const owned = entry?.type === 'FILE_INFO_TYPE_FILE'
        && entry.deleted !== true
        && isSyncedPayloadName(topLevel, lines);
      // An entry with no bytes contributes no timestamp either. The f: mount leaves a
      // zero-length file that FluxOS touches at volume creation, so its mtime is the
      // moment the volume was built - which would make a node holding nothing look more
      // recently written than one holding the owner's world.
      const size = owned ? Number(entry.size) || 0 : 0;
      if (size > 0) {
        bytes += size;
        const modified = Date.parse(entry.modified);
        if (Number.isFinite(modified) && modified > newestModified) newestModified = modified;
      }
    }
  };

  let outcome;
  try {
    outcome = await syncthingService.eachDbLocalChanged(folderId, fold);
  } catch (error) {
    log.warn(`localHoldings - ${folderId}: could not read local changes (${error.message}); treating as holding data`);
    return null;
  }
  if (!outcome?.read) {
    log.warn(`localHoldings - ${folderId}: db/localchanged returned no file list; treating as holding data`);
    return null;
  }
  if (outcome.truncated) {
    // A floor rather than a total, and it is enough: a folder this large outranks a
    // normal one on the pages already counted, and the ranking only has to stop a
    // near-empty volume seeding over a full one.
    log.warn(`localHoldings - ${folderId}: local changes span more than ${outcome.pages} pages; ${bytes} bytes is a floor, not the total`);
  }
  return { bytes, newestModified };
}

/**
 * Whether this node's copy of a folder holds nothing of the owner's: nothing a removal
 * could lose, and nothing a promotion could publish.
 *
 * Each read is the proof of a different failure, and they run cheapest first. The index
 * says what syncthing has seen, the local changes what this node holds that the cluster
 * does not, and the disk what neither has scanned. A file only the disk shows is handed
 * to syncthing, so the next pass answers it from the index without walking. An index
 * that lists an empty file of the owner's holds something: only a file mount's own empty
 * file, which the node makes, is nothing.
 *
 * Anything that cannot be established answers false.
 * @param {string} folderId
 * @param {object} [options]
 * @param {object} [options.status] The sync status the caller decided on.
 * @param {object} [options.holdings] The local holdings the caller read.
 * @returns {Promise<boolean>}
 */
async function folderHoldsNothing(folderId, options = {}) {
  const status = options.status === undefined ? await getFolderSyncCompletion(folderId) : options.status;
  if (!status || status.globalBytes !== 0 || status.ownedEmptyFiles !== 0 || status.state !== 'idle') return false;
  const holdings = options.holdings === undefined ? await localHoldings(folderId) : options.holdings;
  if (!holdings || holdings.bytes !== 0) return false;
  const lines = await syncthingIgnorePolicy.heldLines(folderId);
  if (!lines) return false;
  const volume = `${appsFolder}${folderId}`;
  if (!(await isPathMounted(volume))) return false;
  const disk = await checkDirectoryHasSyncScopedContent(volume, lines, { countDirs: false, limit: 1, bytesOnly: true });
  if (disk.hasContent) {
    await syncthingService.scanFolder(folderId)
      .catch((error) => log.warn(`folderHoldsNothing - ${folderId}: could not ask syncthing to scan: ${error.message}`));
    return false;
  }
  return disk.readable;
}

/**
 * Verify that a Syncthing folder's mount is properly initialized
 * This is CRITICAL to prevent data loss when mounts are not ready after reboot
 * @param {string} appId - App ID (e.g., fluxwp_myapp)
 * @param {string} folderPath - Syncthing folder path
 * @returns {Promise<{isSafe: boolean, reason: string, isMounted: boolean, hasContent: boolean}>}
 */
async function verifyFolderMountSafety(appId, folderPath) {
  const result = {
    isSafe: true,
    reason: 'ok',
    isMounted: false,
    hasContent: false,
    fileCount: 0,
  };

  try {
    // Check 1: Does the base app directory exist?
    const baseDir = `${appsFolder}${appId}`;
    const baseDirExists = await fs.promises.stat(baseDir).then((stats) => stats.isDirectory()).catch(() => false);

    if (!baseDirExists) {
      result.isSafe = false;
      result.reason = 'base_directory_missing';
      noteSafetyObservation(appId, result.reason, log.warn, `verifyFolderMountSafety - ${appId} base directory does not exist: ${baseDir}`);
      // A teardown FluxOS began takes the directory down with the image, and a
      // volume FluxOS owes the component has none yet; a record that cannot be
      // read decides nothing.
      const fluxOsOwn = await Promise.all([appsRuntimeState.getVolumeImage(appId), appsRuntimeState.isVolumeOwed(appId)])
        .then(([image, owed]) => image?.removedByFluxOs === true || owed)
        .catch((error) => {
          log.warn(`verifyFolderMountSafety - whether the volume of ${appId} is FluxOS's own doing could not be read (${error.message}); not recorded`);
          return null;
        });
      if (fluxOsOwn === false) {
        await appTamperingDetectionService.recordEvent(appId, 'mount_vanished', `Base directory missing: ${baseDir}`);
      }
      return result;
    }

    // Check 2: Is the base directory a mount point? (for loop-mounted volumes)
    result.isMounted = await isPathMounted(baseDir);

    // Check 3: Does the folder have actual content?
    const contentCheck = await checkDirectoryHasContent(folderPath);
    result.hasContent = contentCheck.hasContent;
    result.fileCount = contentCheck.fileCount;

    // An unmounted app dir is NEVER safe to sync, whatever it contains.
    // Content on the bare dir means writes already leaked onto the host
    // filesystem (e.g. a sync pull while the volume was unmounted) - letting
    // content buy a pass here is exactly how a stale sendreceive folder kept
    // broadcasting deletions to the healthy master (observed live 2026-07-01).
    if (!result.isMounted) {
      result.isSafe = false;
      result.reason = result.hasContent ? 'unmounted_with_content' : 'empty_unmounted_directory';
      noteSafetyObservation(appId, result.reason, log.error, `verifyFolderMountSafety - CRITICAL: ${appId} directory is not a mountpoint (${result.fileCount} file(s) present)! Missing loop mount.`);
      if (result.hasContent) {
        await appTamperingDetectionService.recordEvent(appId, 'mount_vanished', `App dir not mounted but holds ${result.fileCount} file(s) - data leaked onto the host filesystem`);
      }
      return result;
    }

    // Mounted but empty is legitimate (a folder the app never writes to, a
    // fresh volume awaiting its first sync) - note it once, allow it, and let
    // the sync machinery decide what emptiness means for this folder
    if (!result.hasContent) {
      noteSafetyObservation(appId, 'mounted_empty', log.warn, `verifyFolderMountSafety - ${appId} is mounted but has no content (0 files). Potential data loss risk.`);
    } else {
      noteSafetyObservation(appId, 'ok');
    }

    return result;
  } catch (error) {
    log.error(`verifyFolderMountSafety - Error checking ${appId}: ${error.message}`);
    result.isSafe = false;
    result.reason = 'check_failed';
    return result;
  }
}

/**
 * Whether syncthing's account of this node's own copy is of a whole copy with no bytes
 * in it: its index holds no file bytes, differs from the cluster's in nothing (no file,
 * directory, symlink or deletion changed here), and needs nothing from the cluster.
 * What files it lists are empty ones.
 *
 * A sending folder tells the other holders to take only what this node's own index
 * holds that theirs does not: an entry the disk no longer has, or one changed or
 * deleted here. The cluster's index does not say which that is: it also counts
 * entries of other holders that this node's ignore lines leave out. A figure
 * syncthing did not give answers false.
 * @param {object} syncStatus getFolderSyncCompletion's answer
 * @returns {boolean}
 */
function ownCopyIsWholeWithoutBytes(syncStatus) {
  return Number.isInteger(syncStatus.localFiles) && [
    syncStatus.localBytes, syncStatus.needBytes, syncStatus.receiveOnlyChangedFiles, syncStatus.receiveOnlyChangedDirectories,
    syncStatus.receiveOnlyChangedSymlinks, syncStatus.receiveOnlyChangedDeletes,
  ].every((figure) => figure === 0);
}

// verifySendReceiveFolderSafety's reason for a mounted volume that holds none of the
// data syncthing's index lists for it. Whoever is given it holds the component's data
// (appsRuntimeState.recordVolumeLostItsData): the finding is made once, of a volume
// nothing has written to since, and a file that arrives afterwards does not undo it.
const VOLUME_WITHOUT_ITS_DATA = 'phantom_index_empty_disk';

/**
 * Whether the data syncthing's index lists for a folder is missing from a volume.
 * @param {string} appId - App ID (also the syncthing folder id)
 * @param {string} folderPath - Where the volume is mounted, which need not be the folder's own path
 * @param {object} syncStatus getFolderSyncCompletion's answer
 * @param {function(): Promise<string[]|null>} [readLines] The folder's ignore lines, null when
 *   they are not known; syncthing's when not given.
 * @returns {Promise<{missing: boolean|null, unreadable?: boolean}>} missing is null when it
 *   could not be established; unreadable when that is because the volume could not be read
 */
async function indexedDataMissing(appId, folderPath, syncStatus, readLines = () => syncthingIgnorePolicy.heldLines(appId)) {
  // Nothing indexed is nothing to lose. An index of empty files holds no bytes and is not that.
  if (syncStatus.globalBytes === 0 && !(syncStatus.globalFiles > 0)) return { missing: false };
  // Syncthing counts an empty file as a file, so a copy without bytes can still list
  // files. The ones a volume holds before its app has written anything are its file
  // mounts', which the node makes and the specification names; any other is the
  // owner's data. Which they are is not known: the folder is left as it stands, as it
  // is when its lines are not known.
  let fileMountNames = null;
  if (ownCopyIsWholeWithoutBytes(syncStatus)) {
    if (syncStatus.localFiles === 0) return { missing: false };
    fileMountNames = await appQueryService.fileMountNames(appId);
    const nodesOwn = fileMountNames && await fileMounts.emptyFilesIndexed(appId, fileMountNames);
    if (!nodesOwn) return { missing: null };
    if (syncStatus.localFiles <= nodesOwn.local) return { missing: false };
  }

  // The index claims files, so it is answered by files on disk, on the same terms:
  // any file below a directory the app mounts, and where file mounts are kept one with
  // bytes, or, of an index of empty files alone, one the specification does not name.
  // The directories and the file mounts' empty files that FluxOS builds the volume from
  // survive a wipe, so counting them would answer every volume the same way and decide
  // nothing.
  // Which names the index counts is not known until syncthing has said which lines
  // it holds: the folder is left as it stands, as it is when the volume cannot be read.
  const lines = await readLines();
  if (!lines) return { missing: null };
  const dataCheck = await checkDirectoryHasSyncScopedContent(folderPath, lines, { countDirs: false, fileMountNames });
  if (!dataCheck.hasContent && !dataCheck.readable) return { missing: null, unreadable: true };
  return { missing: !dataCheck.hasContent };
}

/**
 * Full safety check for a folder that is (or is about to be) sendreceive.
 * On top of the mount check, detects a stale ("phantom") index over an empty
 * volume: the cluster's index claims data, the disk holds none, and this node's
 * own index is not that of an empty, whole copy (ownCopyIsWholeWithoutBytes, listing
 * no file but its file mounts' empty ones).
 * In sendreceive, syncthing treats those missing files as local deletions and
 * broadcasts them, gutting the healthy peers (the deletion-propagation
 * failure mode observed live 2026-07-01). A legitimately empty folder
 * (globalBytes 0, e.g. a cold-start seed) does not trip this, and neither does a
 * copy that holds nothing beside a holder whose only data is in an entry this
 * node ignores.
 *
 * A caller deciding on a sync status passes the status it decided on, and the
 * disk is judged against that one: read again, a status that changed or failed
 * in between would pair one reading's "synced" with another's "nothing to
 * check". Read here only when the caller has none.
 * @param {string} appId - App ID (also the syncthing folder id)
 * @param {string} folderPath - Syncthing folder path
 * @param {object} [options]
 * @param {object} [options.syncStatus] The status the caller decided on.
 * @returns {Promise<{isSafe: boolean, reason: string, isMounted: boolean, hasContent: boolean, undecided?: boolean}>}
 *   undecided when the mount is good and whether the disk holds what the index lists
 *   could not be established: the folder is safe to leave as it stands, and nothing says
 *   its data is there.
 */
async function verifySendReceiveFolderSafety(appId, folderPath, { syncStatus: decidedOn } = {}) {
  const result = await verifyFolderMountSafety(appId, folderPath);
  if (!result.isSafe) return result;

  const syncStatus = decidedOn === undefined ? await getFolderSyncCompletion(appId) : decidedOn;
  if (!syncStatus) return { ...result, undecided: true };
  const { missing, unreadable } = await indexedDataMissing(appId, folderPath, syncStatus);
  // An empty reading is acted on only where it is an answer. A volume no process on
  // this node could read says nothing about what it holds, and demoting on it stops a
  // running app over the node's own blindness - so it is reported as the fault it is,
  // and the folder is left as it stands.
  if (unreadable) {
    noteSafetyObservation(appId, 'volume_unreadable', log.error, `verifySendReceiveFolderSafety - ${appId} volume could not be read even as root; the index claims ${syncStatus.globalBytes} bytes in ${syncStatus.globalFiles} files and nothing on this node can confirm or deny it.`);
    await appTamperingDetectionService.recordEvent(appId, 'volume_unreadable', 'Volume could not be read as root; mount safety undecidable');
  }
  if (missing === null) return { ...result, undecided: true };
  if (missing) {
    result.isSafe = false;
    result.reason = VOLUME_WITHOUT_ITS_DATA;
    log.error(`verifySendReceiveFolderSafety - CRITICAL: ${appId} index claims ${syncStatus.globalBytes} bytes in ${syncStatus.globalFiles} files but the disk holds none of them - stale index over an empty volume; sendreceive would broadcast deletions.`);
  }
  return result;
}

/**
 * Whether a folder's volume holds the data syncthing's index lists for it, as
 * verifySendReceiveFolderSafety finds it.
 *
 * What syncthing counts of a receiving folder's own changes does not answer this: a
 * file the app deleted and a file lost with the volume are counted alike.
 * @param {string} appId - App ID (also the syncthing folder id)
 * @param {string} folderPath - Syncthing folder path
 * @param {object} [syncStatus] The status the caller decided on; read here when not given.
 * @returns {Promise<boolean|null>} false when the check found a mounted volume without
 *   the data (VOLUME_WITHOUT_ITS_DATA); null while neither can be established
 */
async function volumeHoldsItsData(appId, folderPath, syncStatus) {
  const safety = await verifySendReceiveFolderSafety(appId, folderPath, { syncStatus });
  if (safety.isSafe) return safety.undecided ? null : true;
  return safety.reason === VOLUME_WITHOUT_ITS_DATA ? false : null;
}

/**
 * Whether a folder held from sending can send what it holds with no peer's help: its
 * data is found on its volume and it needs nothing from the cluster. False while any
 * of it cannot be established.
 * @param {string} appId - App ID (also the syncthing folder id)
 * @param {string} folderPath - Syncthing folder path
 * @returns {Promise<boolean>}
 */
async function ownCopyIsWhole(appId, folderPath) {
  const syncStatus = await getFolderSyncCompletion(appId);
  if (syncStatus?.state !== 'idle' || syncStatus.needBytes || syncStatus.needFiles) return false;
  return (await volumeHoldsItsData(appId, folderPath, syncStatus)) === true;
}

/**
 * Reads a folder's sync completion, and says which way it failed.
 *
 * "Syncthing says there is no such folder" is a finding about the data. "Syncthing
 * did not answer" is a finding about syncthing, and the caller that refuses a
 * backup must not report the second as the first - telling an operator their
 * instance has never synced, when what happened is that a daemon was restarting,
 * is a false statement about their data at the moment they are trying to protect
 * it.
 *
 * Only an HTTP status proves syncthing replied at all, and performRequest keeps
 * it in the error message, so that is what separates the two. Anything that is
 * not a plain 404 - a transport failure, a 500, an unreadable api key - is
 * unknown rather than absent, because none of them are the folder telling us
 * anything.
 *
 * A paused folder is neither. Syncthing answers for one with no state and every
 * count at zero whatever the folder holds, and refuses every other read of its
 * index, so nothing is known of its data until it is unpaused.
 *
 * @param {string} folderId - The Syncthing folder ID
 * @returns {Promise<{status: Object|null, reason: 'ok'|'absent'|'paused'|'unknown'}>}
 */
async function probeFolderSyncCompletion(folderId) {
  try {
    // Bytes in FILES: before syncthing v2.1.2 every directory adds a synthetic 128,
    // so a folder of empty directories would read as holding data.
    const {
      globalFileBytes: globalBytes = 0, globalFiles = 0, inSyncFileBytes: inSyncBytes = 0, state,
      localFileBytes: localBytes = null, needFileBytes: needBytes = null, localFiles, needFiles, needTotalItems,
      receiveOnlyChangedFiles, receiveOnlyChangedDirectories, receiveOnlyChangedSymlinks,
      receiveOnlyChangedDeletes, receiveOnlyChangedBytes,
    } = await syncthingService.getDbStatusInFileBytes(folderId);
    if (state === '') return { status: null, reason: 'paused' };

    const syncPercentage = globalBytes > 0 ? (inSyncBytes / globalBytes) * 100 : 100;
    // An index with no bytes can still list files of the owner's: empty ones. The
    // empty files a file mount is made as are the node's own and are left out. Null
    // when the specification or syncthing does not say which they are.
    let ownedEmptyFiles = 0;
    if (globalBytes === 0 && globalFiles > 0) {
      const names = await appQueryService.fileMountNames(folderId);
      const fileMountsEmpty = names && await fileMounts.emptyFilesIndexed(folderId, names);
      ownedEmptyFiles = fileMountsEmpty === null ? null : Math.max(0, globalFiles - fileMountsEmpty.global);
    }
    // What the cluster's index describes of the owner's: bytes, or empty files.
    const describesData = globalBytes > 0 || ownedEmptyFiles > 0;
    // Every byte is here, and of an index of empty files every file.
    const holdsAllOfIt = syncPercentage === SYNC_COMPLETE_PERCENTAGE && (globalBytes > 0 || needFiles === 0);

    const status = {
      syncPercentage,
      // What the global index holds in files, in bytes.
      globalBytes,
      // How many of the indexed entries are FILES, empty ones included.
      globalFiles,
      // Of an index that holds no bytes, how many of those files are the owner's and
      // not a file mount's; 0 for an index with bytes, null when it cannot be said.
      ownedEmptyFiles,
      inSyncBytes,
      // What this node's own index holds in files, in bytes, under its own ignore
      // lines; null when syncthing gave no local figure.
      localBytes,
      // How many FILES this node's own index lists, empty ones included; undefined
      // when syncthing gave no such figure.
      localFiles,
      // What this node has yet to take of the cluster's files, in bytes; null when
      // syncthing gave no need figure.
      needBytes,
      // What this node has yet to take of the cluster's files, by their number;
      // undefined when syncthing gave no such figure.
      needFiles,
      // What it has yet to take of every kind, deletes included; undefined when
      // syncthing gave no such figure.
      needTotalItems,
      state,
      // local additions/modifications in a receiveonly folder; invisible to the
      // completion metrics above (they only count cluster data). Each of the five
      // change figures is as syncthing gave it, undefined when it gave none.
      receiveOnlyChangedFiles,
      // Directories are counted apart from files. A directory whose owner or mode
      // differs from the cluster's is a local change like any other.
      receiveOnlyChangedDirectories,
      // The rest of what syncthing counts of this node's changes, which with the two
      // above is what a check of them is stamped with: a pull moves none of them.
      receiveOnlyChangedSymlinks,
      receiveOnlyChangedDeletes,
      receiveOnlyChangedBytes,
      // A global index that describes nothing of the owner's (no bytes, and no file
      // but a file mount's empty one) means "unknown / not yet synced", never "done":
      // a node holding the only copy before its peers reconnect reads it so, and
      // syncPercentage defaults to 100 there (vacuous). Gating on what the index
      // describes stops the promotion gate from reverting (which would delete the
      // only copy) or promoting unverified data against an empty global; such a
      // folder falls through to the wait branch instead. The leader/cold-start path
      // (the legitimate empty-folder seed) is exempt and handled separately above.
      isSynced: describesData && holdsAllOfIt,
    };

    return { status, reason: 'ok' };
  } catch (error) {
    // A 404 is syncthing answering that it holds no such folder. Anything else -
    // transport, a refused key, a malformed reply - leaves the folder's state
    // unknown, which is a different claim and must never read as absence.
    if (error.httpStatus === 404) {
      log.warn(`No syncthing folder ${folderId}`);
      return { status: null, reason: 'absent' };
    }
    log.warn(`Could not read sync status for folder ${folderId}: ${error.message}`);
    return { status: null, reason: 'unknown' };
  }
}

/**
 * The folder's sync status, or null when it cannot be read for any reason.
 *
 * Callers that only need "do I have a usable reading" keep this contract: both
 * failures are equally unusable to them, and both must be treated conservatively.
 * Callers that report the failure to a person want probeFolderSyncCompletion.
 *
 * @param {string} folderId - The Syncthing folder ID
 * @returns {Promise<Object|null>} Sync status object or null if unavailable
 */
async function getFolderSyncCompletion(folderId) {
  const { status } = await probeFolderSyncCompletion(folderId);
  return status;
}


/**
 * Determines if this node should be the designated leader for starting an app first.
 * Uses deterministic leader election to prevent race conditions.
 *
 * @param {Array<Object>} allPeersList - List of ALL peers including the current node
 * @param {string} localSocketAddr - The current node's IP address
 * @returns {boolean} True if this node is the designated leader
 */
// Lowest IP among the holders - the deterministic pick every node computes
// identically. Identity only: it says nothing about whether that node still exists.
function lowestIpHolder(allPeersList) {
  const sorted = [...(allPeersList || [])].sort((a, b) => {
    if (a.ip < b.ip) return -1;
    if (a.ip > b.ip) return 1;
    return 0;
  });
  return sorted[0]?.ip ?? null;
}

/**
 * Whether a claim can be compared with the others.
 *
 * Both fields cross the network from an endpoint that takes no authentication, so they
 * are input and not measurements, and the ranking needs them to be finite numbers.
 * Subtracting one that is not gives NaN, which sort() reads as EQUAL - so the
 * comparison returns before the address tiebreak below it and the winner becomes
 * whichever candidate the peer list happened to carry first. That list is a database
 * read ordered by when each node received the broadcasts, so it differs per node: the
 * ranking stops being the same computation everywhere and two nodes elect two leaders.
 * A claim that cannot be compared therefore counts as no answer, which is the case the
 * address order exists for. An empty object reaches this, and an older peer sends one.
 *
 * COMPARABLE IS THE WHOLE REQUIREMENT, and nothing here asks whether the numbers are
 * plausible. A figure no local measurement could produce still orders against the rest
 * - a negative one sorts last, which is where a claim to hold less than nothing
 * belongs - and refusing it would collapse the entire field to the address order over
 * one peer's answer. Ranking cannot establish honesty either way; see bestHolder.
 *
 * @param {object} claim - a candidate's { bytes, newestModified }, or nothing
 * @returns {boolean}
 */
function isRankableClaim(claim) {
  return Number.isFinite(claim?.bytes) && Number.isFinite(claim.newestModified);
}

/**
 * The candidate that should seed, given what each one says it holds.
 *
 * Ordering by address is only defensible when nothing is at stake - a true cold start,
 * where every candidate holds nothing and any of them is as good a seed as another. The
 * moment one holds the owner's data, an address comparison can publish an empty folder
 * over a full one, and the full one's files then become local changes that a later
 * revert deletes. So when anyone claims data, the claim decides: the largest copy
 * first, most recently written to separate equal sizes, address only to break a tie
 * between equals.
 *
 * A size and a timestamp cannot express containment, so no ordering of them is right in
 * every case: when a smaller copy holds writes the largest one never saw, seeding the
 * largest loses them. The order is chosen for the direction it fails in - size first
 * means a near-empty volume never publishes over a full one, which is the loss that
 * cannot be recovered from. Recency decides only where the byte counts are identical,
 * which is the one case it can be read as the same content written at different times.
 *
 * Every candidate must have answered, in numbers, for the ranking to be used. A peer
 * too old for the endpoint, unreachable this pass, or answering something that cannot
 * be compared cannot be ranked - and ranking the ones that did answer would put a
 * silent holder last and hand the seed to an empty node. Unless the whole field can be
 * compared, this falls back to the address order, which is what the fleet did before
 * any of them could answer.
 *
 * THE CLAIMS ARE SELF-REPORTED AND UNAUTHENTICATED. They are read from a peer's own
 * /apps/promotedfolders, which takes no authentication, and a running claim establishes
 * only that its sender is a confirmed node - never that the app was placed on it. So
 * this is a better answer among honest candidates and it is not a defence: a candidate
 * that overstates what it holds wins, and no ceiling derived here changes that, because
 * whatever this node can derive the candidate can claim. What the field is required to
 * be is COMPARABLE, so that every node ranks it identically; what it cannot be made is
 * trustworthy. The consensus-grounded election named in the RESIDUAL LIMITATION below
 * is what closes that.
 *
 * WHICH OF THE TWO RULES APPLIES IS DECIDED FROM ONE NODE'S OWN ANSWERS, AND THAT IS
 * NOT CLOSED HERE. `everyoneAnswered` is true or false according to what reached THIS
 * node, so a candidate silent here and answering elsewhere puts two nodes on two rules
 * over one field, and two rules elect two winners - both of which flip the same folder
 * to sendreceive. The address order does not have this property, which is why it is
 * still the fallback rather than a legacy path: every node computes it from the same
 * input.
 *
 * Narrowing it costs more than it saves. A node that stands down whenever a candidate
 * is silent to it is a node that will not seed while a peer is merely dead, and
 * holderIsGone exists because a dead holder must never strand an app with no writable
 * copy anywhere. What bounds the divergence today is the connectivity floor the caller
 * applies before a win counts: a node that cannot see the fleet does not confirm a
 * leadership streak. What remains is the case where both nodes saw a whole field and
 * were handed different numbers by the same peer.
 *
 * So this ranks better among peers that agree; it does not make them agree. An agreed
 * view of the field is the only thing that would, and that is the redesign below.
 *
 * @param {Array<object>} allPeersList - holders in the election
 * @param {object} claims - socket address -> { bytes, newestModified }, absent = no answer
 * @returns {string|null} the address that should seed
 */
function bestHolder(allPeersList, claims) {
  const everyoneAnswered = allPeersList.every((peer) => isRankableClaim(claims[peer.ip]));
  const anyoneHolds = allPeersList.some((peer) => (claims[peer.ip]?.bytes || 0) > 0);
  if (!everyoneAnswered || !anyoneHolds) return lowestIpHolder(allPeersList);

  const ranked = [...allPeersList].sort((a, b) => {
    const left = claims[a.ip];
    const right = claims[b.ip];
    if (right.bytes !== left.bytes) return right.bytes - left.bytes;
    if (right.newestModified !== left.newestModified) return right.newestModified - left.newestModified;
    if (a.ip < b.ip) return -1;
    if (a.ip > b.ip) return 1;
    return 0;
  });
  return ranked[0]?.ip ?? null;
}

function isDesignatedLeader(allPeersList, localSocketAddr, deferToRunningPeers = true, claims = {}) {
  if (!allPeersList || allPeersList.length === 0) {
    return false; // Be conservative - wait for peers to broadcast
  }

  // Defer to a peer that is ALREADY running rather than seed - UNLESS this is a safe
  // cold start (deferToRunningPeers=false: no peer serves the data AND this node holds
  // none of its own). runningSince is broadcast on PLACEMENT, not liveness, so on a fresh
  // multi-node deploy every holder carries it before anyone has started; deferring on
  // runningSince alone would make every node defer to every other and NOBODY would seed
  // (the cold-start standoff - the app never starts). On a true cold start we fall through
  // to the deterministic election below and let exactly one node (lowest IP) seed.
  const runningPeers = allPeersList.filter((peer) => peer.runningSince && !socketAddressesMatch(peer.ip, localSocketAddr));
  if (deferToRunningPeers && runningPeers.length > 0) {
    return false; // defer - a real source is serving, or we hold data to protect
  }

  // Special case: single peer deployment
  if (allPeersList.length === 1 && socketAddressesMatch(allPeersList[0].ip, localSocketAddr)) {
    return true;
  }

  // Deterministic leader election by IP only. IP is globally consistent - every node
  // sees every peer's IP identically - and clock-free, so all nodes independently agree
  // on the same lowest-IP seed. broadcastedAt is NOT a safe key here: it is the latest
  // re-broadcast time and propagates with per-node delay, so on a fresh cluster each
  // node can momentarily order the timestamps differently and every node elects itself
  // (split-brain). The lowest IP is the single, agreed cold-start seed.
  const leader = bestHolder(allPeersList, claims);
  const isLeader = socketAddressesMatch(leader, localSocketAddr);

  return isLeader && allPeersList.some((peer) => socketAddressesMatch(peer.ip, localSocketAddr));
}

/**
 * Whether this node can show that a holder is gone, rather than merely silent to
 * it. Same question the promotion check asks, one step earlier: the election picks
 * by identity and has no liveness in it, so a holder that dies keeps being elected
 * by everyone else and they defer to it until its location broadcast expires -
 * 125 minutes, with the app down throughout.
 *
 * Answered from this node's own connectivity, which is the only half it can know:
 * a node still trading pings with the fleet is watching one holder fall over, a
 * node whose peers have all gone quiet is the one that fell over and must keep
 * deferring - the holder is very likely still serving on the other side of the
 * split.
 *
 * "Gone" means silent, and only silent. A holder that answers - even to say it
 * cannot answer this question - is alive, and dropping a live holder out of the
 * election is the one thing this must never do: every survivor would then pick the
 * next IP and promote alongside a holder that is still writing.
 *
 * And silence alone is still not enough: gone requires evidence. The verdict
 * needs this node's own syncthing to have been asked about the holder's device
 * and answered that it is not connected. A device this node cannot ask about
 * proves nothing, and a proof of nothing keeps the holder.
 *
 * @param {string} appId
 * @param {string} holderIp
 * @returns {Promise<boolean>}
 */
async function holderIsGone(appId, holderIp, liveness) {
  const answer = await liveness.read(holderIp);
  if (answer.reachable) return false;

  const verdict = await silenceVerdict(appId, holderIp, liveness);
  if (verdict === SilenceVerdict.CONNECTION_ALIVE) {
    log.info(`holderIsGone - ${extractIp(holderIp)}'s API is silent, but this node's syncthing still holds a live connection to it for ${appId}; it is restarting, not gone`);
    fluxEventBus.publish('syncthing:holderRetained', { folder: appId, holder: holderIp, reason: 'connectionAlive' });
    return false;
  }
  if (verdict === SilenceVerdict.NO_EVIDENCE) {
    log.info(`holderIsGone - ${extractIp(holderIp)} is unreachable, but this node's own syncthing has never been connected to it or cannot be asked, for ${appId}; gone requires evidence, keeping it`);
    fluxEventBus.publish('syncthing:holderRetained', { folder: appId, holder: holderIp, reason: 'noEvidence' });
    return false;
  }
  if (verdict === SilenceVerdict.RESTARTING) {
    log.info(`holderIsGone - ${extractIp(holderIp)} is unreachable, but it announced a shutdown and may still come back from it, for ${appId}; keeping it`);
    fluxEventBus.publish('syncthing:holderRetained', { folder: appId, holder: holderIp, reason: 'restarting' });
    return false;
  }
  if (verdict === SilenceVerdict.LOCALLY_ISOLATED) {
    const { responding, total } = liveness.localConnectivity();
    log.info(`holderIsGone - ${extractIp(holderIp)} is unreachable, but only ${responding} of this node's ${total} peers are answering; treating this node as the isolated one`);
    return false;
  }
  return true;
}

/**
 * The holder list with the elected leader removed when this node can show it is
 * gone. One holder per pass: if the next-lowest is also gone, the following pass
 * drops that one too, so a run of failures converges without a loop here. Every
 * survivor drops the same holder and then picks the same lowest IP of what is
 * left, so they agree without coordinating, and the promotion check still catches
 * any second node that acts on it.
 *
 * @param {string} appId
 * @param {Array<Object>} allPeersList
 * @param {string} localSocketAddr
 * @param {Object} liveness This pass's peer view
 * @returns {Promise<Array<Object>>}
 */
async function holderListExcludingDead(appId, allPeersList, localSocketAddr, liveness) {
  const leader = lowestIpHolder(allPeersList);
  if (!leader || socketAddressesMatch(leader, localSocketAddr)) return allPeersList;
  if (!await holderIsGone(appId, leader, liveness)) return allPeersList;
  log.warn(`holderListExcludingDead - elected holder ${leader} is gone and this node's own connectivity is healthy; re-electing without it`);
  fluxEventBus.publish('syncthing:holderExcluded', { folder: appId, holder: leader });
  return allPeersList.filter((peer) => !socketAddressesMatch(peer.ip, leader));
}

/**
 * The peer that keeps this elected node from seeding a folder this pass, or null.
 * A peer that already holds the writable copy never gets this far: it ends the
 * cold start, and the election names no seed.
 *
 * Two answers block, for different reasons, and the difference is the whole point
 * of asking:
 *
 *   UNREACHABLE blocks only while this node cannot show that the silence is the
 *   peer's and not its own. "That peer is dead" and "I have been cut off" look
 *   identical from the failed request, and they need opposite answers: the first
 *   means promote, the second means do not. The node cannot prove a peer is alive
 *   without agreement, but it can answer whether IT is - a node still exchanging
 *   pings with the rest of the fleet is watching one node fall over, while a node
 *   whose peers have all gone quiet is the one that fell over. Once that is
 *   established the peer is treated as gone, because a dead node must never strand
 *   an app with no writable copy anywhere.
 *
 *   UNREADY does block, with no bound and none needed. The peer is alive and
 *   saying it cannot answer yet, which is a live node that may already be holding.
 *   It resolves itself: the peer finishes its first monitor pass and answers, or
 *   it stops responding and becomes the unreachable case above. A peer that stays
 *   alive and permanently unreadable is the one case that waits indefinitely, and
 *   waiting is right there - promoting because we gave up is exactly the second
 *   writer this exists to prevent, and a stalled app is visible where diverged
 *   data is not.
 *
 *   UNANSWERABLE does NOT block, and must not. A peer that predates this endpoint
 *   is alive and cannot be asked, ever - it will not finish a pass and start
 *   answering, so the unbounded wait UNREADY earns by resolving itself is not
 *   earned here. Blocking on it would hold promotion open until somebody upgrades
 *   that node: on a cold start every other holder defers to the same lowest IP, so
 *   one un-upgraded peer would stop the app starting anywhere. This check simply
 *   cannot cover a peer that cannot answer, and the honest reading of that is that
 *   the folder gets the behaviour it had before this check existed - decided by the
 *   election alone - rather than a guess dressed as a guarantee. Peers that CAN
 *   answer are still checked, so the cover grows as the fleet upgrades and is
 *   complete once it has.
 *
 * It narrows the window rather than closing it: two nodes that both ask before
 * either promotes still both promote. Closing that needs the consensus-grounded
 * election the residual-limitation note above describes.
 *
 * @param {string} appId Folder id
 * @param {Array} peers App location entries
 * @param {string} localSocketAddr This node's socket address
 * @param {Object} liveness This pass's peer view
 * @returns {Promise<{ip: string, reason: string}|null>} The blocking peer, or null.
 */
async function findPeerBlockingPromotion(appId, peers, localSocketAddr, liveness) {
  const others = (peers || []).filter((peer) => peer?.ip && !socketAddressesMatch(peer.ip, localSocketAddr));
  if (!others.length) return null;

  const answers = await Promise.all(others.map(
    async (peer) => ({ ip: peer.ip, ...await liveness.read(peer.ip) }),
  ));

  const unready = answers.find((answer) => answer.reachable && answer.answerable && !answer.ready);
  if (unready) return { ip: unready.ip, reason: 'has not determined its folder state yet' };
  // Unlike an old peer, whose silence on this question is its version, a call
  // another node answered, or a reply that cannot show it is this peer's, says
  // nothing about the peer at all - and that peer may be the one holding the
  // copy.
  const misrouted = answers.find((answer) => answer.misrouted);
  if (misrouted) return { ip: misrouted.ip, reason: 'is answered by a different node when this node calls it' };
  const unproven = answers.find((answer) => answer.unproven);
  if (unproven) return { ip: unproven.ip, reason: 'answered without proving it is that node' };

  // Recorded, not blocked - see UNANSWERABLE above. Worth a line of its own so a
  // promotion made without full cover is visible as that, and so the remedy reads
  // as "upgrade that node" rather than "debug its monitor".
  const unanswerable = answers.find((answer) => answer.reachable && !answer.answerable);
  if (unanswerable) {
    log.info(`findPeerBlockingPromotion - ${appId}: ${extractIp(unanswerable.ip)} is alive but cannot be asked which folders it holds; promoting on the election alone, as this node would have before this check existed`);
  }

  const unreachable = answers.find((answer) => !answer.reachable);
  if (unreachable) {
    // Whose silence is it? A node still trading pings with the fleet is watching a
    // peer die; a node whose own peers have gone quiet is the one that is cut off,
    // and must not promote over a holder that is very likely still running on the
    // other side of the split.
    const { connected, responding, total } = liveness.localConnectivity();
    if (!connected) {
      return {
        ip: unreachable.ip,
        reason: `is unreachable, and only ${responding} of this node's ${total} peers are answering - it cannot tell that peer apart from its own isolation`,
      };
    }
  }
  return null;
}

// How long a seed decision may take, from this node's read of its peers to it
// recording that it seeds. A rival this read missed marked its intent after the read
// began, and reads a full pass after that intent - so it sees this node's decision
// unless the decision took longer than a pass. Past the budget this node decides
// nothing and tries again on the next pass.
const SEED_DECISION_BUDGET_MS = MONITOR_INTERVAL_MS;

/**
 * This node's place in deciding which holder seeds a folder, published to its peers
 * through /apps/promotedfolders (globalState.seedMarks).
 * @param {string} appId Folder id
 * @param {string} stage 'intent' | 'deciding' | 'decided'
 * @param {{bytes: number, newestModified: number}|null} holdings What this node holds
 */
function markSeed(appId, stage, holdings) {
  globalState.seedMarks.set(appId, {
    stage,
    bytes: holdings?.bytes ?? null,
    newestModified: holdings?.newestModified ?? null,
  });
}

/**
 * Whether claim `a` ranks before claim `b` to seed a folder: most bytes, then most
 * recently written, then lowest address - bestHolder's order. Both rivals compare the
 * same two claims, each as its owner published it, so they reach the same answer. A
 * claim that is not a finite number ranks below every one that is.
 * @param {{address: string, bytes: *, newestModified: *}} a
 * @param {{address: string, bytes: *, newestModified: *}} b
 * @returns {boolean}
 */
function seedClaimRanksFirst(a, b) {
  const number = (value) => (Number.isFinite(value) ? value : -1);
  if (number(a.bytes) !== number(b.bytes)) return number(a.bytes) > number(b.bytes);
  if (number(a.newestModified) !== number(b.newestModified)) return number(a.newestModified) > number(b.newestModified);
  return a.address < b.address;
}

/**
 * The peer that stops this node seeding a folder now, read fresh from every holder
 * that answers: one that has decided to seed it, or one that also intends to and
 * ranks first. Null when none does.
 *
 * Two holders can each be elected to seed - each decides from its own view of the
 * claims - and confirm on the same pass. Each marks itself deciding before this read,
 * so the one that marks first is seen by the other's read; two that see each other
 * compare the same two claims and agree. A holder that cannot be read is not counted
 * here: two holders that cannot reach each other is a partition, which only an
 * election agreed across the fleet can settle.
 * @param {string} appId Folder id
 * @param {Array} peers App location entries
 * @param {string} localSocketAddr This node's socket address
 * @param {Object} liveness This pass's peer view
 * @param {{address: string, bytes: *, newestModified: *}} own This node's claim
 * @param {object} [options]
 * @param {boolean} [options.writer] This node writes the app's other g:
 *   components. Only a peer whose folder already sends stops it then: a seed mark
 *   is an intent to seed, and a node that does not write the app cannot act on
 *   one - it never starts the component, so its folder never sends.
 * @returns {Promise<{ip: string, reason: string, outcome: string}|null>}
 */
async function findSeedRival(appId, peers, localSocketAddr, liveness, own, { writer = false } = {}) {
  const others = (peers || []).filter((peer) => peer?.ip && !socketAddressesMatch(peer.ip, localSocketAddr));
  const answers = await Promise.all(others.map(
    async (peer) => ({ ip: peer.ip, ...await liveness.reread(peer.ip) }),
  ));
  const answered = answers.filter((answer) => answer.reachable && answer.answerable);
  const decided = answered.find((answer) => (!writer && answer.seeding?.[appId]?.stage === 'decided')
    || (answer.ready && answer.folders.includes(appId)));
  if (decided) return { ip: decided.ip, reason: 'has already decided to seed it', outcome: 'yieldedToDecided' };
  if (writer) return null;
  const rival = answered.find((answer) => {
    const mark = answer.seeding?.[appId];
    return (mark?.stage === 'intent' || mark?.stage === 'deciding')
      && seedClaimRanksFirst({ address: answer.ip, bytes: mark.bytes, newestModified: mark.newestModified }, own);
  });
  if (rival) return { ip: rival.ip, reason: 'also intends to seed it and ranks first', outcome: 'yieldedToRank' };
  return null;
}

/**
 * Check if any remote peers have this folder in sendreceive mode and fully synced
 * @param {string} folderId - Syncthing folder ID
 * @returns {Promise<boolean>} True if at least one peer has folder in sendreceive and synced
 */
async function checkIfPeersAreSynced(folderId) {
  try {
    // Get all Syncthing folders
    const config = await syncthingService.getConfig();

    const folder = config.folders?.find((f) => f.id === folderId);
    if (!folder) {
      return false;
    }

    // Check if folder exists in sendreceive on at least one device
    if (folder.type === 'sendreceive') {
      // We ourselves are in sendreceive, peers must be synced
      return true;
    }

    return Boolean(await findSyncedPeer(folderId));
  } catch (error) {
    log.error(`checkIfPeersAreSynced - Error checking peers for ${folderId}: ${error.message}`);
    return false;
  }
}

/**
 * The first connected peer that demonstrably holds everything in this folder.
 *
 * Unlike checkIfPeersAreSynced this never answers from our OWN folder mode: a
 * caller about to delete its local copy needs a peer that holds the data, and
 * "we are sendreceive" says nothing about where else the data lives.
 * @param {string} folderId - Syncthing folder ID
 * @returns {Promise<{deviceID: string, globalBytes: number}|null>} The peer, or
 *   null when no peer can be shown to hold this folder.
 */
async function findSyncedPeer(folderId, { exclude = new Set() } = {}) {
  try {
    // getConfig takes no request and answers with the config itself, not a
    // {status, data} envelope - the same call its sibling checkIfPeersAreSynced
    // makes twenty lines up. Called the old way, this returned early on every
    // invocation and findSyncedPeer answered null without ever asking a device,
    // which reads as "no peer holds this data" and is the answer that keeps an
    // app rather than removing it. Six unit tests caught it; nothing in the
    // stacking rebase did, because both spellings parse.
    const config = await syncthingService.getConfig();

    const folder = config?.folders?.find((f) => f.id === folderId);
    if (!folder) {
      return null;
    }

    const { devices = [] } = folder;
    if (devices.length === 0) {
      return null;
    }

    // What the folder holds is one figure for the whole cluster, the same
    // whichever peer is asked about, so it is read once. Syncthing reports
    // completion 100 for an empty folder, so a peer of a folder with no file
    // bytes is never a source: one that synced empty or wrong data from a bad
    // seed would otherwise count as holding it, and the caller would remove the
    // good local copy in its favour. Bytes in FILES: before syncthing v2.1.2 a
    // folder of empty directories carries bytes of its own.
    // A folder of the owner's empty files holds no bytes and is something a peer
    // can hold: there a peer is a source when it needs none of the items.
    const { status: held } = await probeFolderSyncCompletion(folderId);
    const globalBytes = held?.globalBytes ?? 0;
    const emptyFilesOnly = globalBytes <= 0 && held?.ownedEmptyFiles > 0;
    if (globalBytes <= 0 && !emptyFilesOnly) {
      log.warn(`findSyncedPeer - ${folderId}: the folder holds nothing of the owner's; no peer is a synced source`);
      return null;
    }

    // Every folder's device list BEGINS with this node's own device - see
    // syncthingMonitorHelpers, `const devices = [{ deviceID: myDeviceId }]` -
    // and this walk had no self-exclusion, so it asked /rest/db/completion
    // about the local device first. Our own copy trivially reports completion
    // 100 with globalBytes > 0.
    //
    // What separates "a peer holds it" from "I hold it" today is only that
    // syncthing does not report remoteState 'valid' for the local device: an
    // incidental property of a field read defensively below, with a default,
    // rather than an intention. Every other device walk in this codebase
    // excludes local explicitly. If that assumption were ever wrong,
    // canSafelyRemoveApp would return safe for a single-copy stateful app on
    // the strength of the copy it is about to delete.
    const localDeviceId = await syncthingService.getDeviceId().catch(() => null);

    // Get device completion status for each remote device
    // eslint-disable-next-line no-restricted-syntax
    for (const device of devices) {
      // A device id this node could not establish excludes nothing, which is
      // the safe direction: the completion checks below still have to pass.
      if (localDeviceId && device.deviceID === localDeviceId) {
        // eslint-disable-next-line no-continue
        continue;
      }
      // A peer the caller has ruled out - one that is shutting down holds the data
      // only until its syncthing stops, seconds from now.
      if (exclude.has(device.deviceID)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        const {
          completion = 0, remoteState = 'unknown', needItems, needDeletes,
        } = await syncthingService.getDbCompletion({
          folder: folderId,
          device: device.deviceID,
        });
        // Completion is of bytes, and 100 for any peer of an index that holds none.
        if (emptyFilesOnly && !(needItems === 0 && needDeletes === 0)) {
          // eslint-disable-next-line no-continue
          continue;
        }
        // A peer is a safe source only if it is CONNECTED (remoteState 'valid') and
        // reports 100%. db/completion is computed from the peer's last-known index,
        // so a dead or offline peer still reports completion 100. Trusting that
        // stale figure turns a source-node reboot into followers deleting their
        // partial copies. remoteState is the connectivity discriminator ('valid' iff
        // connected); when absent, there is no evidence and the peer must not be
        // trusted.
        if (remoteState === 'valid' && completion === 100) {
          log.info(`findSyncedPeer - Found synced peer for ${folderId}: device ${device.deviceID.substring(0, 7)}... at ${completion}% (${globalBytes} bytes, connected)`);
          return { deviceID: device.deviceID, globalBytes };
        }
        if (completion === 100) {
          log.warn(`findSyncedPeer - ${folderId}: device ${device.deviceID.substring(0, 7)}... reports 100% but is not connected (remoteState ${remoteState}); stale index, not a synced source`);
        }
      } catch (deviceError) {
        // a failed completion read silently skipping the device would read as
        // "peer not synced" with zero diagnostics - fail-safe, but loud
        log.warn(`findSyncedPeer - ${folderId}: completion read for device ${device.deviceID.substring(0, 7)}... failed: ${deviceError.message}`);
      }
    }

    return null;
  } catch (error) {
    log.error(`findSyncedPeer - Error checking peers for ${folderId}: ${error.message}`);
    return null;
  }
}

/**
 * Nudge a folder's devices: pause then resume each device the folder is shared
 * with. The reconnect forces a fresh index exchange, which re-arms a dormant
 * puller (failed-pull retry backoff, or the inert no-retry state where a failed
 * pull never retries again - verified live; recovery takes ~30s). This is the
 * surgical version of the only useful thing a syncthing process restart did,
 * without dropping every other folder's transfers node-wide.
 * @param {string} folderId - Syncthing folder ID
 */
async function nudgeFolderDevices(folderId) {
  try {
    const config = await syncthingService.getConfig();
    const folder = config.folders?.find((f) => f.id === folderId);
    if (!folder) return;
    // eslint-disable-next-line no-restricted-syntax
    for (const device of folder.devices || []) {
      let paused = false;
      try {
        // eslint-disable-next-line no-await-in-loop
        await syncthingService.systemPause(device.deviceID);
        paused = true;
        // eslint-disable-next-line no-await-in-loop
        await serviceHelper.delay(OPERATION_DELAY_MS);
      } catch (error) {
        log.warn(`nudgeFolderDevices - ${folderId}: pause of device ${device.deviceID.substring(0, 7)} failed: ${error.message}`);
      } finally {
        // Resume is mandatory once a pause landed: the pause dropped this device's
        // connection (device-level, source-confirmed), so leaving it paused keeps
        // it disconnected and silently degrades every folder shared with it until
        // some unrelated later nudge happens to resume it. A failed resume is the
        // genuinely dangerous outcome - log it loudly.
        if (paused) {
          try {
            // eslint-disable-next-line no-await-in-loop
            await syncthingService.systemResume(device.deviceID);
          } catch (error) {
            log.error(`nudgeFolderDevices - ${folderId}: RESUME of device ${device.deviceID.substring(0, 7)} FAILED - device left paused (its connection stays suspended): ${error.message}`);
          }
        }
      }
    }
  } catch (error) {
    log.warn(`nudgeFolderDevices - ${folderId}: ${error.message}`);
  }
}

// How long a scan asked for a held folder may take. Syncthing has scanned the folder
// once already as it was unpaused, so this one checks files rather than reads them.
const HELD_SCAN_TIMEOUT_MS = 10 * 60 * 1000;
// folder id -> the hold time a scan asked for that folder is running for
const heldScans = new Map();

/**
 * Syncthing's status of a held folder once it describes the disk as the hold found
 * it, else null. Syncthing counts local changes only in a receiving folder and only
 * once it has scanned it, and it scans no paused folder; and a component still
 * running can write after a scan has read its files. So the counts hold once a scan
 * asked for with the folder receiving (sending, under a hold that hands the copy over:
 * a folder set to send tells the others of its own changes only once it has scanned as
 * a sender) and unpaused, and the component's container not
 * running, has finished: the first pass that finds it so asks syncthing for one and
 * returns, syncthing's answer marks the hold scanned, and the status is read after the
 * hold says so. A read that fails, or a hold that carries no time, says null.
 * @param {string} appId Folder id.
 * @param {{reason: string, at: (number|null), scanned: boolean}} hold appsRuntimeState.dataHold's answer
 * @returns {Promise<object|null>} getFolderSyncCompletion's answer, idle
 */
async function statusScannedSinceHold(appId, hold) {
  let folder;
  try {
    folder = await syncthingService.getConfigFolders(appId);
  } catch (error) {
    log.warn(`healHeldFolder - ${appId}: whether syncthing has scanned it since it was held could not be read: ${error.message}`);
    return null;
  }
  const type = HOLDS[hold.reason].sends ? 'sendreceive' : 'receiveonly';
  if (folder?.type !== type || folder.paused === true || hold.at == null) return null;
  if (!hold.scanned) {
    if (!heldScans.has(appId)) {
      const actual = await appReconciler.dockerActual(appId);
      if (!actual.reachable || actual.indeterminate || actual.running) return null;
      heldScans.set(appId, hold.at);
      syncthingService.scanFolder(appId, { timeoutMs: HELD_SCAN_TIMEOUT_MS })
        .then(() => appsRuntimeState.setHoldScanned(appId, hold))
        .catch((error) => log.warn(`healHeldFolder - ${appId}: the scan asked for since it was held did not finish: ${error.message}`))
        .finally(() => heldScans.delete(appId));
    }
    return null;
  }
  const status = await getFolderSyncCompletion(appId);
  return status?.state === 'idle' ? status : null;
}

/**
 * Reverts a held folder's local changes to the copy the cluster holds, and says so as
 * every revert is said: `syncthing:localChangesReverted`, with what was counted of them.
 * @param {string} appId Folder id.
 * @param {object} syncStatus The status the changes were counted in.
 * @param {string} why What the changes are, for the log.
 * @returns {Promise<void>}
 */
async function revertHeld(appId, syncStatus, why) {
  log.warn(`healHeldFolder - ${appId} ${why}`);
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_HELD_REVERT, appId);
  try {
    await syncthingFolderWrites.exclusive([appId], async () => messageHelper.dataOrThrow(await syncthingService.dbRevert(appId)));
    fluxEventBus.publish('syncthing:localChangesReverted', {
      folder: appId,
      files: syncStatus.receiveOnlyChangedFiles || 0,
      directories: syncStatus.receiveOnlyChangedDirectories || 0,
      deletes: syncStatus.receiveOnlyChangedDeletes || 0,
    });
  } catch (error) {
    log.error(`healHeldFolder - ${appId}: reverting what it holds of its own failed: ${error.message}`);
  }
}

/**
 * Releases a healed folder's hold, and has the reconciler look at the component: the
 * hold may be all that kept it stopped, and a component that runs on policy is started
 * by nothing else until the reconciler's next sweep.
 * @param {string} appId Folder id.
 * @param {string} counter The hold's counter.
 * @param {string} outcome What is counted: healed, or released with nothing to heal from.
 * @param {string} why For the log.
 * @returns {Promise<boolean>} true once the hold is released
 */
async function releaseHeld(appId, counter, outcome, why) {
  try {
    await appsRuntimeState.releaseDataHold(appId);
  } catch (error) {
    log.error(`healHeldFolder - ${appId} ${why}, but its hold could not be released: ${error.message}; it stays held`);
    return false;
  }
  fluxEventBus.count(counter, appId, outcome);
  log.info(`healHeldFolder - ${appId} ${why}; its data is no longer held`);
  appReconciler.enqueue(appId);
  return true;
}

/**
 * What the other holders of a folder say of it, for a copy held for a lost volume. That
 * copy's own index was dropped, so it knows of the others' lists only what they have
 * sent since, which may be a part of them: what it still lacks, and whether any data is
 * left anywhere, is asked of each other holder, who answers from its own syncthing and
 * its own volume as it is asked (askedFolders, appQueryService.promotedFolderHoldings).
 *
 * Each other device of the folder is answered for by the peer of the app's locations
 * whose device it is. A device no such peer answers for, a peer whose FluxOS gives no
 * answer, one that answers for named folders and not for this one, and a folder paused
 * or unread there are not heard. A peer whose volume is gone for good (`volumeGone`)
 * holds nothing, and is heard as that.
 *
 * A peer on a release that does not answer for named folders (its answer carries no
 * `asked`: peerFolderLiveness `answersNamedFolders`) is heard by what that release does
 * say and by this node's own syncthing, once this node holds its whole list:
 *   - it is a source when its answer has the folder as one it sends or holds, and so
 *     not as one it holds out or has not looked at: its own check of its volume;
 *   - what this copy needs of it, and whether it lists any data, is then in this node's
 *     own index, which the heal reads.
 * Its list is whole when the sequence this node holds of it (db/completion) is above
 * zero and where it stood on the pass before, its device connected: syncthing's API
 * does not say where a peer's list ends, and a list in transit moves.
 *
 *   notSources           - the devices that are no source of the data: every one but
 *                          those whose folder runs and whose node looked at its volume,
 *                          for this node's asking, and found the data its index lists.
 *                          What a holder lists is no proof that its volume holds it.
 *   everyOneNeedsNothing - every other holder's syncthing reads this node's copy as
 *                          connected and needing no item and no deletion.
 *   everyOneListsNothing - every other holder's index of the cluster lists none of the
 *                          owner's data.
 *
 * What a holder says of this node's copy, and of its own as a source, counts only once
 * this node held a part of that holder's list on an earlier pass. A holder sends its
 * list to a copy with a new index only once it has dropped the rows it held of the old
 * one, so an answer asked for after that is about the index this node has now; a
 * scanned folder lists at least its `appdata` directory, so every holder that has
 * looked at its folder since sends a part. The sequence this node holds of each
 * device's list is kept on the folder's entry. An index that lists nothing, and a volume that is gone,
 * need no such proof: a holder still on this node's old rows lists data, and says so.
 * @param {string} appId Folder id.
 * @param {Array<{ip: string}>} peers The app's locations.
 * @param {string} localSocketAddr This node's socket address.
 * @param {object} liveness The pass's answers from its peers (peerFolderLiveness).
 * @param {object} cache The folder's entry.
 * @returns {Promise<{notSources: Set<string>, everyOneNeedsNothing: boolean, everyOneListsNothing: boolean}|null>}
 *   null when this node's own syncthing does not say which devices the folder has
 */
async function otherHoldersOf(appId, peers, localSocketAddr, liveness, cache) {
  const entry = cache;
  try {
    const folder = (await syncthingService.getConfig())?.folders?.find((f) => f.id === appId);
    if (!folder) return null;
    const localDeviceId = await syncthingService.getDeviceId();
    const devices = (folder.devices ?? []).map(({ deviceID }) => deviceID).filter((deviceID) => deviceID !== localDeviceId);
    const peerOf = new Map();
    await Promise.all((peers ?? [])
      .filter((peer) => peer?.ip && !socketAddressesMatch(peer.ip, localSocketAddr))
      .map(async (peer) => {
        const deviceID = await peerDeviceId(peer.ip);
        if (deviceID) peerOf.set(deviceID, peer.ip);
      }));
    const heldBefore = entry.listsHeld ?? {};
    const listsHeld = {};
    const holders = await Promise.all(devices.map(async (deviceID) => {
      const answer = peerOf.has(deviceID) ? await liveness.read(peerOf.get(deviceID)) : null;
      const read = await syncthingService.getDbCompletion({ folder: appId, device: deviceID }).catch(() => null);
      listsHeld[deviceID] = read?.sequence > 0 ? read.sequence : 0;
      const onEarlierRelease = answer?.answerable === true && answer.ready === true && answer.answersNamedFolders === false;
      return {
        deviceID,
        gone: Boolean(answer?.volumeGone?.includes(appId)),
        said: answer?.asked?.[appId] ?? null,
        // on this pass and on the one before
        listHeld: listsHeld[deviceID] > 0 && heldBefore[deviceID] > 0,
        earlierRelease: onEarlierRelease ? {
          listWhole: listsHeld[deviceID] > 0 && heldBefore[deviceID] === listsHeld[deviceID] && read.remoteState === 'valid',
          holdsTheFolder: (answer.folders.includes(appId) || Object.hasOwn(answer.holding, appId))
            && !answer.heldOut.includes(appId) && !answer.notLookedAt.includes(appId),
        } : null,
      };
    }));
    entry.listsHeld = listsHeld;
    const isSource = ({ said, listHeld, earlierRelease }) => (earlierRelease
      ? earlierRelease.listWhole && earlierRelease.holdsTheFolder
      : listHeld && said?.own?.running === true && said.own.diskHoldsItsData === true);
    const needsNothing = ({
      gone, said, listHeld, earlierRelease,
    }) => gone || earlierRelease?.listWhole === true
      || (listHeld && said?.asker?.remoteState === 'valid' && said.asker.needItems === 0 && said.asker.needDeletes === 0);
    const listsNothing = ({ gone, said, earlierRelease }) => gone || earlierRelease?.listWhole === true || said?.global?.listsData === false;
    return {
      notSources: new Set(holders.filter((holder) => !isSource(holder)).map(({ deviceID }) => deviceID)),
      everyOneNeedsNothing: holders.every(needsNothing),
      everyOneListsNothing: holders.every(listsNothing),
    };
  } catch (error) {
    log.warn(`otherHoldersOf - ${appId}: what its other holders say could not be read: ${error.message}`);
    return null;
  }
}

/**
 * Counts a pass in which a copy held for a lost volume was not released for want of
 * the other holders' word.
 * @param {string} appId Folder id.
 * @param {string} counter The hold's counter.
 * @returns {boolean} false: the hold stands
 */
function waitsToBeHeard(appId, counter) {
  fluxEventBus.count(counter, appId, 'held');
  fluxEventBus.count(counter, appId, 'holderNotHeard');
  return false;
}

/**
 * The heal every hold ends in: the folder's own changes reverted to the copy a
 * connected peer holds, and the hold released once the folder is synced, a peer holds
 * the data and no change of its own is left. With no such peer nothing is reverted
 * and nothing released.
 *
 * A copy held for a lost volume takes for that peer only a source among the other
 * holders, and is released only once every other holder reads it as needing nothing
 * (otherHoldersOf): its own index, dropped, may list a part of what the others hold.
 * @param {string} appId Folder id.
 * @param {object} syncStatus statusScannedSinceHold's answer.
 * @param {string} counter The hold's counter.
 * @param {object} [others] otherHoldersOf's answer, for a copy held for a lost volume.
 * @returns {Promise<boolean>} true once the hold is released
 */
async function healFromAPeer(appId, syncStatus, counter, others) {
  const localChanges = receiveOnlyChanges(syncStatus);
  const aPeerHasData = Boolean(await findSyncedPeer(appId, others ? { exclude: others.notSources } : undefined));
  if (aPeerHasData === true && localChanges > 0) {
    await revertHeld(appId, syncStatus, `holds ${localChanges} local changes that are not the app's data; reverting to the copy its peers hold`);
  }
  if (!(syncStatus?.isSynced && aPeerHasData === true && localChanges === 0)) {
    fluxEventBus.count(counter, appId, 'held');
    return false;
  }
  if (others && !others.everyOneNeedsNothing) return waitsToBeHeard(appId, counter);
  return releaseHeld(appId, counter, 'healed', 'has synced from a peer that holds the data');
}

/**
 * The heal of a volume that lost its data. In a cluster whose index lists nothing no
 * holder has the data to heal from, and nothing is left for a send to delete. What
 * this copy wrote since may be the only data there is, so a copy that holds bytes is
 * released as it is, for the election to decide; one that holds none sheds its changes
 * first, so no deletion goes to a holder that later brings the data back. Otherwise
 * it heals from a peer.
 *
 * This copy's own index was dropped, and lists nothing until the other holders have
 * sent theirs again: that no holder has the data is every other holder's word, each of
 * the index it holds itself (otherHoldersOf), and never this index's alone.
 * @param {string} appId Folder id.
 * @param {object} syncStatus statusScannedSinceHold's answer.
 * @param {string} counter The hold's counter.
 * @param {object|null} others otherHoldersOf's answer; null when it could not be read.
 * @returns {Promise<boolean>} true once the hold is released
 */
async function healLostVolume(appId, syncStatus, counter, others) {
  if (!others) return waitsToBeHeard(appId, counter);
  if (!(syncStatus.globalBytes === 0 && syncStatus.ownedEmptyFiles === 0)) return healFromAPeer(appId, syncStatus, counter, others);
  if (!others.everyOneListsNothing) return waitsToBeHeard(appId, counter);
  const localChanges = receiveOnlyChanges(syncStatus);
  const holdings = await localHoldings(appId);
  if (!holdings) {
    fluxEventBus.count(counter, appId, 'held');
    return false;
  }
  if (holdings.bytes === 0 && localChanges > 0) {
    await revertHeld(appId, syncStatus, `holds ${localChanges} local changes and no data, in a cluster that lists none; reverting them`);
    fluxEventBus.count(counter, appId, 'held');
    return false;
  }
  return releaseHeld(appId, counter, 'nothingListed', 'holds none of the data it had and no holder lists any');
}

// A heal's answer for a copy that is to be removed from this node: every other answer
// is whether the hold was released.
const HANDED_OVER = 'handedOver';

/**
 * A connected holder that needs nothing more of this folder, as this node's syncthing
 * accounts for it: no item and no deletion. Counted in items, since an empty file, a
 * directory or a deletion is no bytes. Asked of a folder that sends and has scanned as a
 * sender: until then its own changes are not among what the others are counted to need.
 * @param {string} folderId
 * @returns {Promise<string|null>} The holder's device id, or null when none can be shown.
 */
async function findHolderNeedingNothing(folderId) {
  try {
    const folder = (await syncthingService.getConfig())?.folders?.find((f) => f.id === folderId);
    const localDeviceId = await syncthingService.getDeviceId();
    // eslint-disable-next-line no-restricted-syntax
    for (const { deviceID } of folder?.devices ?? []) {
      if (deviceID === localDeviceId) {
        // eslint-disable-next-line no-continue
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const answer = await syncthingService.getDbCompletion({ folder: folderId, device: deviceID }).catch(() => null);
      // 'valid' only while the holder is connected: an offline one keeps its last figures
      if (answer?.remoteState === 'valid' && answer.needItems === 0 && answer.needDeletes === 0) return deviceID;
    }
    return null;
  } catch (error) {
    log.warn(`findHolderNeedingNothing - ${folderId}: ${error.message}`);
    return null;
  }
}

/**
 * The heal of a copy that is being handed over: it sends, its component stopped. One
 * that has caught up after all is released, an ordinary holder again. Otherwise, once a
 * connected holder needs nothing more of the folder, what only this copy held is on
 * that holder, and the app is to be removed from this node. Until either, it waits:
 * with its only other holder away, for as long as that holder is.
 * @param {string} appId Folder id.
 * @param {object} syncStatus statusScannedSinceHold's answer.
 * @param {string} counter The hold's counter.
 * @returns {Promise<boolean|string>} true once the hold is released; HANDED_OVER once
 *   the app is to be removed from this node
 */
async function healHandingOver(appId, syncStatus, counter) {
  if (syncStatus.isSynced && syncStatus.needFiles === 0) {
    if (!(await releaseHeld(appId, counter, 'caughtUp', 'has taken the data it could not take'))) return false;
    // Its folder has sent what it held of its own.
    await appsRuntimeState.setChangesAreTheApps(appId, false).catch((error) => log.warn(`healHeldFolder - ${appId}: its changes stay on record as its app's: ${error.message}`));
    return true;
  }
  const holder = await findHolderNeedingNothing(appId);
  if (!holder) {
    fluxEventBus.count(counter, appId, 'held');
    return false;
  }
  fluxEventBus.count(counter, appId, HANDED_OVER);
  log.error(`healHeldFolder - ${appId} cannot take its data here, and device ${holder.substring(0, 7)} holds everything it held; its app is to be removed from this node`);
  return HANDED_OVER;
}

// syncthing's FlagLocalReceiveOnly: the cluster's version of an item is this node's own change.
const ONLY_OUR_CHANGE = 8;
const FILES_ASKED_AT_ONCE = 8;
const OWN_CHANGES_PAGE = 1000;

/**
 * Every change of its own a receiving folder holds, as syncthing counted them at its last scan.
 * @param {string} appId Folder id.
 * @returns {Promise<object[]|null>} null when they could not be read to the end
 */
async function ownChanges(appId) {
  try {
    const changes = [];
    for (let page = 1; ; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const batch = (await syncthingService.getDbLocalChanged(appId, page, OWN_CHANGES_PAGE))?.files;
      // syncthing answers no list for a folder that has none
      if (!Array.isArray(batch)) return changes;
      changes.push(...batch);
      if (batch.length < OWN_CHANGES_PAGE) return changes;
    }
  } catch (error) {
    log.warn(`healHeldFolder - ${appId}: what it holds of its own could not be read: ${error.message}`);
    return null;
  }
}

/**
 * Whether another holder lists any of these items, which this node has as deleted.
 * @param {string} appId Folder id.
 * @param {string[]} names
 * @returns {Promise<boolean|null>} null when it could not be read
 */
async function listedElsewhere(appId, names) {
  try {
    for (let start = 0; start < names.length; start += FILES_ASKED_AT_ONCE) {
      // eslint-disable-next-line no-await-in-loop
      const items = await Promise.all(names.slice(start, start + FILES_ASKED_AT_ONCE).map((name) => syncthingService.getDbFile(appId, name)));
      // eslint-disable-next-line no-bitwise
      if (items.some((item) => item?.global && !item.global.deleted && !((item.global.localFlags ?? 0) & ONLY_OUR_CHANGE))) return true;
    }
    return false;
  } catch (error) {
    log.warn(`healHeldFolder - ${appId}: whether another holder has what is missing could not be read: ${error.message}`);
    return null;
  }
}

/**
 * The heal of a volume whose filesystem was repaired. A file the repair left out is counted as a
 * deletion of this node's own, as one the app deleted is; both come back from a holder that has
 * them. Everything else the folder holds of its own is what its app last wrote, and is held back
 * from the revert, which takes the whole folder.
 *
 * One step a pass, each decided on a scan finished since the last:
 *
 *   nothing missing that another holder lists | files held back are let back; with none, released
 *                                             | once the folder needs no file
 *   something is, and no peer has it all      | waits
 *   something is, beside files of the app's   | the files are held back
 *   something is, and nothing else is a file  | reverted
 *
 * What syncthing ignores changes only once the hold is stored as unscanned, so a FluxOS restart
 * between any two steps begins again with a scan: a revert asked for while files held back are
 * being let back would take them.
 * @param {string} appId Folder id.
 * @param {object} syncStatus getFolderSyncCompletion's answer
 * @param {string} counter
 * @param {{reason: string, at: number, keepsFiles: boolean}} hold
 * @returns {Promise<boolean>} true once the hold is released
 */
async function healRepairedVolume(appId, syncStatus, counter, hold) {
  const stays = (why) => {
    fluxEventBus.count(counter, appId, why);
    return false;
  };
  const letBack = async () => {
    if (await appsRuntimeState.setHoldUnscanned(appId, hold, false)) await syncthingIgnorePolicy.letBack(appId);
    return stays('held');
  };
  // Held back by a process that has ended: the converge has let them back since, unscanned.
  if (hold.keepsFiles && !syncthingIgnorePolicy.holdsBack(appId)) return letBack();

  const changes = await ownChanges(appId);
  if (!changes) return stays('held');
  const missing = await listedElsewhere(appId, changes.filter((item) => item.deleted).map((item) => item.name));
  if (missing === null) return stays('held');
  if (!missing) {
    if (syncthingIgnorePolicy.holdsBack(appId)) return letBack();
    // A file that was reverted is no deletion of this copy's, and is not here until it is pulled.
    if (syncStatus.needFiles !== 0) return stays('held');
    return releaseHeld(appId, counter, 'healed', 'lacks no file another holder has');
  }
  if (!(await findSyncedPeer(appId))) return stays('noSource');
  // A folder is never held back: that would hold back what is missing below it.
  const files = changes.filter((item) => !item.deleted && item.type !== 'FILE_INFO_TYPE_DIRECTORY').map((item) => item.name);
  if (files.length) {
    if (await appsRuntimeState.setHoldUnscanned(appId, hold, true)) await syncthingIgnorePolicy.holdBack(appId, files);
    return stays('held');
  }
  await revertHeld(appId, syncStatus, 'lacks files its peers hold since its volume was repaired; taking them back');
  return stays('held');
}

// How each hold heals, given a status that describes the disk as the hold found it.
const HEALS = Object.freeze({
  [DataHold.RESTORE_UNFINISHED]: healFromAPeer,
  [DataHold.VOLUME_LOST_ITS_DATA]: healLostVolume,
  [DataHold.HANDING_OVER]: healHandingOver,
  [DataHold.VOLUME_REPAIRED]: healRepairedVolume,
});

/**
 * healHeldFolder's pass, run holding the app.
 * @param {string} appId Folder id.
 * @param {object|null} [others] otherHoldersOf's answer, for a copy held for a lost volume.
 * @returns {Promise<boolean|string>} true once the hold is released; HANDED_OVER once
 *   the app is to be removed from this node
 */
async function healHolding(appId, others) {
  let hold;
  try {
    hold = await appsRuntimeState.dataHold(appId);
  } catch (error) {
    log.warn(`healHeldFolder - ${appId}: the hold on its data could not be read: ${error.message}`);
    return false;
  }
  if (!hold) return false;
  const { counter } = HOLDS[hold.reason];
  // held from the disk alone: nothing is healed before its own index has been read
  if (hold.reason === DataHold.VOLUME_LOST_ITS_DATA && hold.indexUnread) {
    fluxEventBus.count(counter, appId, 'held');
    return false;
  }
  // the hold is read from the store here, so an index still owed can go
  if (hold.reason === DataHold.VOLUME_LOST_ITS_DATA && primaryRole.owesIndexDrop(appId)) {
    await primaryRole.dropOwnIndex(appId);
    fluxEventBus.count(counter, appId, 'held');
    return false;
  }
  const syncStatus = await statusScannedSinceHold(appId, hold);
  if (!syncStatus) {
    fluxEventBus.count(counter, appId, 'held');
    return false;
  }
  // Every other heal reverts all the folder holds of its own.
  if (hold.reason !== DataHold.VOLUME_REPAIRED && syncthingIgnorePolicy.holdsBack(appId)) {
    await syncthingIgnorePolicy.letBack(appId);
    fluxEventBus.count(counter, appId, 'held');
    return false;
  }
  // What each heal goes by besides the status: the other holders' word, or the hold itself.
  const goesBy = { [DataHold.VOLUME_LOST_ITS_DATA]: others ?? null, [DataHold.VOLUME_REPAIRED]: hold }[hold.reason];
  try {
    return await HEALS[hold.reason](appId, syncStatus, counter, goesBy);
  } catch (error) {
    log.error(`healHeldFolder - ${appId}: ${error.message}; it stays held`);
    return false;
  }
}

/**
 * One pass over a folder whose data is held (appsRuntimeState.dataHold). Every local
 * change in it is the damage that set the hold: when a peer holds the data they are
 * reverted to the peers' copy, and once the folder is synced, a peer holds the data and
 * no local change is left, the hold is released. With no such peer nothing heals it;
 * what else releases it is the hold's own (DataHold). Nothing is
 * reverted or released on counts syncthing has not scanned since the hold, with the
 * component's container stopped.
 *
 * The peer is one findSyncedPeer shows holds the data, never this node: a folder
 * sending here says nothing about where else its data is.
 *
 * The heal is an operation on the app: it holds the app from its first read to the
 * release, so no restore sets a record it then clears. While another operation holds
 * the app it does not run, and the folder stays held. It holds the app under the
 * app's name, as a backup or restore does: a v1-3 app's folder id is the app's
 * docker name.
 * @param {string} appId Folder id.
 * @param {object|null} [others] otherHoldersOf's answer, for a copy held for a lost volume.
 * @returns {Promise<boolean|string>} true once the hold is released; HANDED_OVER once
 *   a copy being handed over is to be removed from this node
 */
async function healHeldFolder(appId, others) {
  const appName = appId.includes('_') ? appId.split('_')[1] : dockerService.getBaseAppName(appId);
  const lease = operationRegistry.acquire(appName, 'heal', 'healHeldFolder');
  if (!lease) {
    const reason = (await appsRuntimeState.dataHold(appId).catch(() => null))?.reason;
    if (reason) fluxEventBus.count(HOLDS[reason].counter, appId, 'held');
    return false;
  }
  try {
    return await healHolding(appId, others);
  } finally {
    operationRegistry.release(appName, lease);
  }
}

// Folders whose index a pass has just dropped: the pass leaves them there.
const indexJustDropped = new Set();

/**
 * primaryRole.holdForLostVolume, for a folder this pass is deciding: one whose index
 * is dropped is left out of the rest of the pass, which read it before the drop.
 * @param {string} appId Folder id.
 * @returns {Promise<boolean>} Whether the index was dropped.
 */
async function holdForLostVolume(appId) {
  const dropped = await primaryRole.holdForLostVolume(appId);
  if (dropped) indexJustDropped.add(appId);
  return dropped;
}

/**
 * @param {object} syncStatus getFolderSyncCompletion's answer
 * @returns {number} every receive-only local change the folder holds: files,
 *   directories, symlinks and deletions
 */
function receiveOnlyChanges(syncStatus) {
  return (syncStatus.receiveOnlyChangedFiles || 0) + (syncStatus.receiveOnlyChangedDirectories || 0)
    + (syncStatus.receiveOnlyChangedSymlinks || 0) + (syncStatus.receiveOnlyChangedDeletes || 0);
}

/**
 * Reverts a synced receiveonly folder's local changes to the cluster's version.
 *
 * A receiveonly folder never overwrites its own deviations: a file or directory
 * whose content, owner or mode differs locally stays that way, and every peer
 * keeps listing it as needed by this node. db/revert applies the cluster's
 * version and deletes local-only items that are not ignored, so it runs only
 * against a complete global index (isSynced).
 *
 * db/revert takes the whole folder, and deletes every change no other device holds.
 * A folder is reverted only when both say its changes are not the app's data:
 *  - none of them is the only copy of data another device wrote, and
 *  - another holder runs the app, when any of them is a change this node made itself.
 *    A holder running the app is authoritative, and a change it does not have is
 *    this node's alone. No holder running it, this node holds the app's data, its
 *    earlier writes as primary included, and a revert has nothing to restore them
 *    from. Whether a holder runs it is asked on every pass that would revert, so a
 *    folder kept while none did is reverted once one does.
 * A folder whose own changes are its app's is never reverted here: while its volume holds
 * its data a change made here is the app's, until that can be said the folder is neither
 * reverted nor promoted, and a volume found without its data has the component's data held
 * (appsRuntimeState.recordVolumeLostItsData), whose heal reverts it. That is a folder every
 * holder writes to (s:), and an r: folder that was sending when it was held from sending: its
 * component ran until then, where a joining copy's has not yet.
 * A kept folder's changes do not hold the node back from taking over: promoted, it
 * publishes them. Which changes the folder holds comes from localChangeCheck, and is
 * acted on only while the folder is still the one it was checked against. Until then,
 * and while whether another holder runs the app cannot be said, the folder is neither
 * reverted nor promoted. The revert is localChangeCheck's, of the changes checked and
 * no others.
 *
 * @param {string} appId - The Syncthing folder ID
 * @param {Object|null} syncStatus - A probeFolderSyncCompletion status
 * @param {Object} folderCache - The folder's entry in receiveOnlySyncthingAppsCache: it
 *   carries the check's answer, and `keepingChanges` marks a folder already said to be
 *   keeping its changes, so that is said once, when it starts
 * @param {Object} options
 * @param {Function} options.isCurrent - Whether `folderCache` is still the folder's entry
 * @param {Function|null} options.othersRunTheApp - What the app's other holders are doing
 *   with it, as a PeerComponent state; null when every holder runs it
 * @param {Function|null} [options.volumeHoldsItsData] - For a folder whose own changes
 *   are its app's, whether its volume holds its data (volumeHoldsItsData); null for any other
 * @returns {Promise<boolean>} True when the folder has local changes it does not
 *   keep: a revert was asked for, whether to revert cannot be said yet, or its data
 *   is now held
 */
async function revertLocalChangesIfSynced(appId, syncStatus, folderCache, { isCurrent, othersRunTheApp, volumeHoldsItsData: holdsItsData = null }) {
  const cache = folderCache;
  if (!syncStatus?.isSynced) return false;
  // a receive-only folder whose only local changes are deletions reads as synced
  if (receiveOnlyChanges(syncStatus) === 0) {
    delete cache.keepingChanges;
    delete cache.localChangeCheck;
    return false;
  }
  const files = syncStatus.receiveOnlyChangedFiles || 0;
  const directories = syncStatus.receiveOnlyChangedDirectories || 0;
  const deletes = syncStatus.receiveOnlyChangedDeletes || 0;
  const keep = (reason, why) => {
    if (cache.keepingChanges === reason) return false;
    cache.keepingChanges = reason;
    log.warn(`revertLocalChangesIfSynced - ${appId} ${why} (${files} files, ${directories} directories changed, ${deletes} deleted); keeping its changes, a revert would delete them`);
    fluxEventBus.publish('syncthing:localChangesKept', {
      folder: appId, files, directories, deletes, reason,
    });
    return false;
  };
  if (holdsItsData) {
    const held = await holdsItsData();
    if (held === null) {
      if (!cache.waitingOnData) log.info(`revertLocalChangesIfSynced - ${appId}: whether its volume holds its data cannot be said; neither reverting nor promoting until it can`);
      cache.waitingOnData = true;
      return true;
    }
    delete cache.waitingOnData;
    if (held) return keep('volumeHoldsItsData', 'holds changes of its app\'s and its volume holds its data');
    await holdForLostVolume(appId);
    return true;
  }
  const devices = (await syncthingService.getConfigFolders(appId).catch(() => null))?.devices;
  if (!Array.isArray(devices)) {
    log.warn(`revertLocalChangesIfSynced - ${appId}: could not read which devices share the folder; neither reverting nor promoting this pass`);
    return true;
  }
  const stamp = localChangeCheck.stampOf(syncStatus, devices);
  const answer = localChangeCheck.answerFor(cache, stamp);
  if (!answer) {
    localChangeCheck.request(appId, cache, stamp, isCurrent);
    return true;
  }
  if (answer.onlyCopy) {
    delete cache.waitingOnHolders;
    return keep('onlyCopy', `holds a local change to data from another device that no other device holds (${answer.onlyCopy})`);
  }
  if (answer.madeHere && othersRunTheApp) {
    const elsewhere = await othersRunTheApp();
    if (elsewhere === PeerComponent.NOT_RUNNING) {
      delete cache.waitingOnHolders;
      return keep('noHolderRunsTheApp', 'holds changes it made itself while no other holder runs the app');
    }
    if (elsewhere !== PeerComponent.RUNNING) {
      if (!cache.waitingOnHolders) log.info(`revertLocalChangesIfSynced - ${appId}: whether another holder runs the app cannot be said; neither reverting nor promoting until it can`);
      cache.waitingOnHolders = true;
      return true;
    }
  }
  delete cache.waitingOnHolders;
  delete cache.keepingChanges;
  localChangeCheck.revert(appId, cache, answer, isCurrent, { files, directories, deletes });
  return true;
}

/**
 * What a candidate holds of an app's g: components, for ranking the seed of one
 * of their folders: the bytes of all of them, and the newest write to any.
 *
 * An app whose g: components are seeded on different nodes cannot start: its
 * primary runs them all, and no node holds every copy. Ranked on the whole app,
 * every folder of it names the same node. A candidate missing a figure for any
 * of the folders has not answered.
 * @param {object|null|undefined} folderClaim What it holds of this folder.
 * @param {Array<object|null|undefined>} siblingClaims What it holds of each other g: folder.
 * @returns {object|null|undefined} The claim to rank; this folder's alone when the app has one g: component.
 */
function electedAppClaim(folderClaim, siblingClaims) {
  if (!siblingClaims.length) return folderClaim;
  const parts = [folderClaim, ...siblingClaims];
  if (!parts.every(isRankableClaim)) return null;
  return {
    bytes: parts.reduce((total, part) => total + part.bytes, 0),
    newestModified: Math.max(...parts.map((part) => part.newestModified)),
  };
}

/**
 * Which node writes an app's other g: components: this one, a peer whose folder
 * for one of them sends, or none.
 *
 * The app's primary runs all of its g: components, so a folder of one of them
 * that nothing has seeded - a component the spec has just added - is the
 * writer's to seed, wherever the address order falls. Seeded anywhere else, the
 * writer never holds a copy it may run it on, and the node that does is not the
 * primary.
 * @param {string[]} siblings Folder ids of the app's other g: components.
 * @param {object[]} electionList The holders in the election.
 * @param {string} localSocketAddr
 * @param {object} liveness Peer folder liveness.
 * @returns {Promise<{here: boolean, ip?: string}|null>}
 */
async function electedAppWriter(siblings, electionList, localSocketAddr, liveness) {
  const heldHere = await Promise.all(siblings.map((sibling) => appQueryService.holdsComponent(sibling)));
  if (heldHere.includes(true)) return { here: true };
  const others = electionList.filter((peer) => peer?.ip && !socketAddressesMatch(peer.ip, localSocketAddr));
  const answers = await Promise.all(others.map(
    async (peer) => ({ ip: peer.ip, ...await liveness.read(peer.ip) }),
  ));
  const writer = answers.find((answer) => answer.reachable && answer.ready
    && siblings.some((sibling) => (answer.folders || []).includes(sibling)));
  return writer ? { here: false, ip: writer.ip } : null;
}

/**
 * One pass over a receiving copy that is not synced. We must NEVER start on unsynced
 * data: going sendreceive would propagate an inconsistent state to peers. While bytes
 * are moving (block-granular accounting) or the folder state is active (e.g. a long
 * sync-preparing phase), syncthing is working - wait. Flat bytes while idle means no
 * blocks are arriving; the causes need DIFFERENT responses:
 *   - no CONNECTED synced source (offline source, partition): wait - syncthing
 *     resumes by itself when the source returns; acting destroys a healthy copy.
 *   - source available but the puller is dormant (failed-pull retry backoff up
 *     to ~1h, or the inert no-retry state): nudge - device pause/resume forces
 *     a reconnect + index re-exchange, which re-arms the puller in seconds.
 *   - sustained evidence (connected synced source, repeated nudges over a
 *     minimum window, zero progress): this node provably cannot ingest the
 *     data - remove locally, the data is preserved on the synced peer.
 * @param {object} params
 * @param {string} params.appId Folder id.
 * @param {object} params.cache The folder's entry, which carries the stall's progress.
 * @param {object} params.syncStatus getFolderSyncCompletion's answer, not synced.
 * @param {boolean} params.aPeerHasData Whether a connected peer holds the data.
 * @param {object} params.syncthingFolder The folder config the pass decided.
 * @param {() => Promise<boolean>} params.keepsItsOwnChanges Whether the copy holds changes
 *   that are the app's data, asked only when a removal is due.
 * @param {boolean} [params.handsOver] Whether a copy kept for its own changes is handed
 *   over when its removal is due, where without it it is nudged on.
 * @returns {Promise<{syncthingFolder: object, cache: object, cannotSync?: boolean, handOver?: boolean}>}
 *   handOver when the copy is to be handed over
 */
async function nudgeOrRemoveStalled({
  appId, cache: folderCache, syncStatus, aPeerHasData, syncthingFolder, keepsItsOwnChanges, handsOver = false,
}) {
  const cache = folderCache;
  const now = Date.now();
  if (cache.lastProgressBytes === undefined || syncStatus.inSyncBytes !== cache.lastProgressBytes) {
    cache.lastProgressBytes = syncStatus.inSyncBytes;
    cache.lastProgressAt = now;
    cache.nudgeCount = 0;
    cache.evidenceSince = null;
    cache.lastNudgeAt = null;
    // Cleared with the rest of the stall state, so a folder that stalls again
    // after a source came and went announces the second stall as well as the
    // first. A latch that is only ever set reports one stall per app lifetime.
    cache.waitingForSourceLogged = false;
    return { syncthingFolder, cache };
  }

  if (ACTIVE_FOLDER_STATES.includes(syncStatus.state)) {
    return { syncthingFolder, cache };
  }

  if (now - cache.lastProgressAt < STALL_NUDGE_AFTER_MS) {
    return { syncthingFolder, cache };
  }

  if (!aPeerHasData) {
    if (!cache.waitingForSourceLogged) {
      log.warn(`handleReceiveOnlyTransition - ${appId} idle with no sync progress and no CONNECTED synced peer; waiting (syncthing auto-resumes when a source returns)`);
      cache.waitingForSourceLogged = true;
    }
    return { syncthingFolder, cache };
  }

  cache.evidenceSince = cache.evidenceSince || now;
  const nudgeCount = cache.nudgeCount || 0;
  const nudgeInterval = Math.min(STALL_NUDGE_AFTER_MS * 2 ** nudgeCount, STALL_NUDGE_MAX_INTERVAL_MS);
  const nudgeDue = !cache.lastNudgeAt || now - cache.lastNudgeAt >= nudgeInterval;
  if (!nudgeDue) {
    return { syncthingFolder, cache };
  }

  // A removal keeps nothing of this copy: one whose changes are the app's data is
  // handed over first, or stays and is nudged on.
  const removalDue = nudgeCount >= STALL_REMOVE_MIN_NUDGES && now - cache.evidenceSince >= STALL_REMOVE_MIN_WINDOW_MS;
  const keptForItsOwnChanges = removalDue && await keepsItsOwnChanges();
  if (removalDue && !keptForItsOwnChanges) {
    log.error(`handleReceiveOnlyTransition - ${appId}: ${nudgeCount} nudges over ${Math.round((now - cache.evidenceSince) / 60000)}m with zero progress and a connected synced peer; this node cannot ingest the data - its app is to be removed locally (data preserved on peers)`);
    // The pass removes the whole app once its work on it has ended.
    cache.restarted = true;
    return { syncthingFolder, cache, cannotSync: true };
  }
  if (keptForItsOwnChanges && handsOver) {
    log.error(`handleReceiveOnlyTransition - ${appId}: ${nudgeCount} nudges over ${Math.round((now - cache.evidenceSince) / 60000)}m with zero progress and a connected synced peer, and it holds changes of its app's that no other holder has; it is handed over`);
    return { syncthingFolder, cache, handOver: true };
  }

  log.warn(`handleReceiveOnlyTransition - ${appId} idle with no sync progress for ${Math.round((now - cache.lastProgressAt) / 60000)}m and a connected synced peer; nudging the folder devices (pause/resume #${nudgeCount + 1})`);
  await nudgeFolderDevices(appId);
  cache.nudgeCount = nudgeCount + 1;
  cache.lastNudgeAt = now;
  return { syncthingFolder, cache };
}

/**
 * Handle receive-only to send-receive transition
 * @param {Object} params - Parameters
 * @param {string[]} [params.electedSiblings] Folder ids of the app's other g:
 *   components, for a g: folder; empty for any other.
 * @param {string|false} params.heldFor Why the data of the folder's component is held
 *   (an DataHold), as read for this pass; false when it is not.
 * @param {Function} [params.onHealed] Called once this pass releases that hold.
 * @param {boolean} [params.everyHolderWrites] Whether the folder is one every holder
 *   writes to (s:), which is reverted only when its volume has lost its data.
 * @param {Object} params.cache The folder's entry. `heldWhileSending` on it says the
 *   folder was sending when it was held from sending, and goes when it is promoted.
 * @returns {Promise<Object>} Updated folder config and cache
 */
async function handleReceiveOnlyTransition(params) {
  const {
    appId,
    cache,
    runningAppList,
    localSocketAddr,
    containerDataFlags,
    syncthingFolder,
    liveness,
    electedSiblings = [],
    receiveOnlySyncthingAppsCache,
    othersRunTheApp = null,
    heldFor = false,
    onHealed = () => {},
    everyHolderWrites = false,
  } = params;

  const folderPath = syncthingFolder.path || `${appsFolder}${appId}/appdata`;
  // A g: folder's own changes are judged by who runs the app (othersRunTheApp).
  const recordedAsTheApps = await appsRuntimeState.changesAreTheApps(appId).catch((error) => {
    log.warn(`handleReceiveOnlyTransition - ${appId}: whether its changes are its app's could not be read: ${error.message}; left as it is this pass`);
    return null;
  });
  if (recordedAsTheApps === null) {
    decideType(syncthingFolder, containerDataFlags, 'receiveonly');
    return { syncthingFolder, cache };
  }
  const ownChangesAreTheApps = everyHolderWrites || ((cache.heldWhileSending === true || recordedAsTheApps) && !containerDataFlags.includes('g'));
  // Sent, a change is the cluster's.
  const forgetHowItWasHeld = async () => {
    delete cache.heldWhileSending;
    if (!recordedAsTheApps) return;
    await appsRuntimeState.setChangesAreTheApps(appId, false).catch((error) => log.warn(`handleReceiveOnlyTransition - ${appId}: its changes stay on record as its app's: ${error.message}`));
  };
  // This process may have started after the record was written.
  if (heldFor) folderStates.dataHeld(appId, true);
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_HOLDINGS, appId);

  // Whether any CONNECTED peer genuinely holds the data. Gates the election (a true
  // cold start - nobody serving - must still elect one seed instead of standing off)
  // and is reused by the stall ladder below, so it is computed once per cycle here.
  const aPeerHasData = await checkIfPeersAreSynced(appId);
  // Read the local sync status once here (reused by the stall ladder below). The intent,
  // folded into deferToRunningPeers below, is that only a node holding NOTHING - no
  // global, no synced bytes, no receive-only local changes - cold-start SEEDs (promotes
  // an empty folder without a sync check); a node holding ANY data instead defers to a
  // connected source, and an unreadable status (null) counts as "holds data". Seeding or
  // promoting an empty global otherwise is the B1 hazard (promote unverified data, or
  // db/revert deletes the only copy). NOTE this intent holds only while a running peer
  // exists to defer to - see the RESIDUAL LIMITATION on the seed below for where it stops.
  const syncStatus = await getFolderSyncCompletion(appId);
  // "Seeding loses nothing": the cluster holds no index, this node has synced nothing
  // from it, and not one byte of what it does hold is the owner's. The last term used
  // to be receiveOnlyChangedFiles === 0, an ITEM count - see localHoldings for why a
  // freshly built volume is never item-free and what that cost.
  const holdings = await localHoldings(appId);
  // Published for the peers that ask before promoting one of their own. Recorded where
  // it is already computed rather than read again on demand: /apps/promotedfolders is
  // unauthenticated, so an on-demand read would be an amplifier into syncthing.
  //
  // WITHDRAWN BY THE SAME CONDITION THIS NODE STANDS DOWN ON. A read it cannot make is
  // not a smaller claim, it is no claim - and standDownOnUnknown below refuses to lead
  // on exactly that. Left up, the last good figure says 5.8 GB to every peer while this
  // node refuses to act on it: they rank it first and defer, it defers to its own
  // unknown, and nobody seeds for as long as the read keeps failing. Recorded as no
  // claim, it drops the field to the address order - the case that already exists for
  // a peer too old to answer at all - and the folder is not one this node has yet to
  // look at.
  folderStates.measured(appId, holdings);
  // A component whose data is held has a folder that is not the app's data, and
  // every local change in it - deletions included - is the damage that set the hold.
  // It is ready only once it has synced from a peer that holds the data and keeps no
  // local change of its own; until then it stays receiveonly and not ready, whatever
  // else this cycle would decide. A copy held for a lost volume that cannot take the
  // data is nudged, and in the end removed, as any copy that receives is; none of
  // its changes is the app's. One held for a repaired volume is nudged and stays: it
  // holds what its app last wrote, which no peer has.
  if (heldFor) {
    const lostVolume = heldFor === DataHold.VOLUME_LOST_ITS_DATA;
    const others = lostVolume ? await otherHoldersOf(appId, runningAppList, localSocketAddr, liveness, cache) : undefined;
    const healed = await healHeldFolder(appId, others);
    if (healed === HANDED_OVER) {
      // The pass removes the whole app once its work on it has ended.
      decideType(syncthingFolder, containerDataFlags, 'sendreceive');
      cache.restarted = true;
      return { syncthingFolder, cache, cannotSync: true };
    }
    if (healed !== true) {
      decideType(syncthingFolder, containerDataFlags, HOLDS[heldFor].sends ? 'sendreceive' : 'receiveonly');
      const repairedVolume = heldFor === DataHold.VOLUME_REPAIRED;
      if ((lostVolume || repairedVolume) && syncStatus && !syncStatus.isSynced) {
        // a copy held for a lost volume can take the data only from a holder shown to have it
        const aSourceHasData = lostVolume ? Boolean(others && await findSyncedPeer(appId, { exclude: others.notSources })) : aPeerHasData;
        return nudgeOrRemoveStalled({
          appId, cache, syncStatus, aPeerHasData: aSourceHasData, syncthingFolder, keepsItsOwnChanges: async () => repairedVolume,
        });
      }
      return { syncthingFolder, cache };
    }
    delete cache.listsHeld;
    onHealed();
    // A copy that was being handed over sends already: it is an ordinary holder from
    // the next pass on.
    if (HOLDS[heldFor].sends) {
      decideType(syncthingFolder, containerDataFlags, 'sendreceive');
      cache.restarted = true;
      return { syncthingFolder, cache };
    }
  }
  // Designated-leader election, debounced: require leadership to hold for
  // LEADER_CONFIRM_COUNT consecutive cycles, so a single transient peer-visibility blip
  // doesn't flip a follower to leader.
  //
  // Deferral is decided by whether a SOURCE EXISTS, and by nothing else. A node holding
  // data used to defer too, on the reasoning that its copy is unverified - but a
  // receive-only folder's local files are published with a ZEROED VERSION VECTOR
  // (syncthing's prepareFileInfoForIndex: "we do not want it to ever become the globally
  // best version"), so no peer can ever sync from them and no peer can even see them.
  // The only way that data reaches the cluster is this node being promoted. Making it
  // defer therefore defers to nobody: it strands the only copy, and when every holder
  // holds one it strands the app. Found live - an app with 5.8 GB of a customer's world
  // on one node, both instances down, neither able to promote.
  //
  // What that term did NOT do is stop an empty node seeding over a holder: an empty
  // folder was already eligible and still is. Ranking a holder above an empty node needs
  // information no node has - the location table carries runningSince and broadcastedAt,
  // nothing about who holds bytes - and closing it properly is the consensus-grounded
  // election described in the RESIDUAL LIMITATION below.
  //
  // The election picks by identity and carries no liveness, so a holder that dies
  // keeps winning and every survivor defers to it until its location broadcast
  // expires - 125 minutes with the app down. Dropped from the list here, before the
  // pick, when this node can show the holder is gone rather than merely silent to it.
  const electionList = await holderListExcludingDead(appId, runningAppList, localSocketAddr, liveness);
  // What each candidate says it holds for THIS folder - and for an app with more
  // than one g: component, for all of their folders (electedAppClaim) - from the
  // probe the pass has already paid for. This node answers for itself rather than
  // asking itself.
  //
  // Every claim is filed under the candidate's own address as the election list
  // carries it, because that is the string bestHolder looks it up by, and an object
  // key matches exactly where the addresses compare tolerantly. Being this node
  // decides where the answer comes from and nothing else - keyed from anywhere but
  // the list, a node stops finding its own claim the moment the two spellings of
  // its address differ, and the ranking degrades to the address order silently.
  const ownClaim = electedAppClaim(holdings, electedSiblings.map((sibling) => folderStates.claimOf(sibling)));
  const claims = {};
  // Candidates that hold this app and have not yet measured what they hold of it - an
  // install their monitor has not reached. Ranked now, one would read as holding
  // nothing and the field would fall to the address order over a holder that may hold
  // the owner's data, so nobody seeds this pass.
  const notLookedAt = [];
  // Candidates that cannot seed this app because a volume of theirs will not mount,
  // and so are left out of the choice. One whose volume image is still on it may hold
  // the owner's data, so nobody seeds over it unless another candidate holds data; one
  // whose image is gone holds nothing.
  const volumeHeldOut = [];
  const volumeGone = [];
  // Candidates that already hold this folder's writable copy. One is enough to end
  // the cold start: there is nothing left to seed, so the election names no seed
  // and this node goes on as a standby, receiveonly until it has synced and then
  // writable like every other holder. Each node decides from its own view of the
  // holder list and those views fill in at different moments, so the first-placed
  // node may already have seeded on a smaller view when this node's view names it.
  const writableHolders = [];
  await Promise.all(electionList.map(async (peer) => {
    if (socketAddressesMatch(peer.ip, localSocketAddr)) {
      if (ownClaim) claims[peer.ip] = ownClaim;
      return;
    }
    const answer = await liveness.read(peer.ip);
    if (answer?.reachable && answer.ready && (answer.folders ?? []).includes(appId)) {
      writableHolders.push(peer.ip);
      return;
    }
    const listed = (field) => answer?.ready && [appId, ...electedSiblings].some((folder) => (answer[field] ?? []).includes(folder));
    if (listed('notLookedAt')) {
      notLookedAt.push(peer.ip);
      return;
    }
    if (listed('heldOut')) {
      volumeHeldOut.push(peer.ip);
      return;
    }
    if (listed('volumeGone')) {
      volumeGone.push(peer.ip);
      return;
    }
    // Only a READY peer's claim counts - before its first monitor pass a node cannot
    // tell "I hold nothing" from "I have not looked". Defence in depth rather than
    // the thing that enforces it: a peer that has not determined its folder state
    // already blocks promotion outright further down, so no unready claim can reach
    // an outcome. Deliberately untested for that reason - a test would pass whether
    // this condition were here or not.
    if (answer?.ready && answer.holding && answer.holding[appId]) {
      const claim = electedAppClaim(answer.holding[appId], electedSiblings.map((sibling) => answer.holding[sibling]));
      if (claim) claims[peer.ip] = claim;
    }
  }));
  // A node that cannot read its OWN holdings must not outrank a peer that can show it
  // holds the owner's data. Without this it falls through to the address order and can
  // publish an unknown folder over a known world - the one direction this must never
  // take. Unknown is not empty, and it is not a claim either.
  const ownHoldingsUnknown = !holdings;
  const someoneElseHolds = Object.entries(claims)
    .some(([ip, claim]) => !socketAddressesMatch(ip, localSocketAddr) && (claim?.bytes || 0) > 0);
  const standDownOnUnknown = ownHoldingsUnknown && someoneElseHolds;
  // The writer of the app's other g: components seeds this folder when no peer
  // serves it, and no other node does. What a standby holds in it and never sent
  // is a local change against the app's primary, reverted as any standby's is.
  const appWriter = electedSiblings.length
    ? await electedAppWriter(electedSiblings, electionList, localSocketAddr, liveness)
    : null;
  if (notLookedAt.length) {
    fluxEventBus.count('syncthing:seedDecision', appId, 'holderNotLookedAt');
    if (!cache.waitingOnLook) log.info(`handleReceiveOnlyTransition - ${appId}: ${notLookedAt.join(', ')} has not yet measured what it holds; nobody seeds until it has`);
  }
  cache.waitingOnLook = notLookedAt.length > 0;
  const leftOut = [...volumeHeldOut, ...volumeGone];
  const candidates = electionList.filter((peer) => !leftOut.some((ip) => socketAddressesMatch(ip, peer.ip)));
  const candidateHolds = candidates.some((peer) => (claims[peer.ip]?.bytes || 0) > 0);
  const waitingOnVolume = volumeHeldOut.length > 0 && !candidateHolds;
  if (leftOut.length) fluxEventBus.count('syncthing:seedDecision', appId, 'holderCannotSeed');
  if (waitingOnVolume) {
    fluxEventBus.count('syncthing:seedDecision', appId, 'holderVolumeHeldOut');
    if (!cache.waitingOnVolume) log.info(`handleReceiveOnlyTransition - ${appId}: ${volumeHeldOut.join(', ')} cannot mount a volume that may hold the app's data and no other holder has data; nobody seeds until it mounts`);
  }
  cache.waitingOnVolume = waitingOnVolume;
  const electedLeader = !writableHolders.length && (appWriter
    ? appWriter.here && !aPeerHasData
    : !standDownOnUnknown && !notLookedAt.length && !waitingOnVolume
      && isDesignatedLeader(candidates, localSocketAddr, aPeerHasData, claims));
  // The floor holderIsGone asks of a silent holder, asked of this node before
  // its own win can count: a node whose peers have gone quiet is the one that
  // fell over, and a win it confirms in that state seeds the app on a
  // partition's minority side while the majority defers to its IP. Isolation
  // resets the streak rather than pausing it, so a heal is followed by
  // LEADER_CONFIRM_COUNT clean passes like any other blip.
  const { connected } = liveness.localConnectivity();
  cache.leaderStreak = electedLeader && connected ? (cache.leaderStreak || 0) + 1 : 0;
  const isLeader = electedLeader && cache.leaderStreak >= LEADER_CONFIRM_COUNT;
  // Announced on the pass this node is elected, so a rival that confirms on the same
  // pass as it can see it - see findSeedRival.
  const seedHoldings = electedSiblings.length ? ownClaim : holdings;
  const ownSeedClaim = {
    address: (runningAppList || []).find((peer) => socketAddressesMatch(peer?.ip, localSocketAddr))?.ip ?? localSocketAddr,
    bytes: seedHoldings?.bytes ?? null,
    newestModified: seedHoldings?.newestModified ?? null,
  };
  if (electedLeader && connected) markSeed(appId, 'intent', seedHoldings);
  else globalState.seedMarks.delete(appId);
  // Withdrawn on every unpromoted pass, so a lost election drops the claim
  // and the intent behind it. It is raised again only where the promotion is
  // APPLIED - the state machine records intent at the last gate, and the
  // monitor flips it once the folder batch lands in syncthing.
  // masterSlaveApps reads designatedLeader to skip the primary-selection
  // index stagger, so it has to mean "the folder is writable", not "won the
  // vote" and not "promotion decided".
  cache.designatedLeader = false;
  cache.designationPending = false;

  // RESIDUAL LIMITATION (architectural - this election is a heuristic, not consensus):
  // a confirmed leader is the cold-start seed and flips to sendreceive WITHOUT a sync
  // check - it cannot verify against a source because it IS the source. The
  // "hold data -> don't seed" protection is enforced ONLY through the running-peer proxy:
  // deferToRunningPeers makes us defer just when a peer carries runningSince (broadcast on
  // placement). So with NO running peer, a node holding data can still win the IP election
  // and seed; and a peer holding NEWER data while DISCONNECTED is not "serving" and an
  // empty local folder cannot know of it, so a fresh seed can win over that peer's data
  // when it returns. The root cause is that electing by gossip + lowest-IP guarantees
  // neither a single master under partition (split-brain - the reason this path is now
  // IP-only) nor that the seed holds the newest data. Reachability is low - every running
  // node broadcasts runningSince, so an empty runningPeers means this node is effectively
  // alone. Properly closing it needs a consensus-grounded election (a deterministic
  // candidate over the on-chain confirmed node set + a data-aware quorum lease that
  // subsumes the data-version check) - a separate, proposed redesign, out of scope here.
  const blocker = isLeader ? await findPeerBlockingPromotion(appId, runningAppList, localSocketAddr, liveness) : null;
  if (isLeader) {
    // Marked before the peers are read, so a rival deciding at the same moment
    // sees this node. Every way out below that does not seed goes back to intent.
    markSeed(appId, 'deciding', seedHoldings);
    const notSeeding = () => {
      markSeed(appId, 'intent', seedHoldings);
      decideType(syncthingFolder, containerDataFlags, 'receiveonly');
      return { syncthingFolder, cache };
    };
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_SEED_DECISION, appId);
    const decisionStartedAt = monotonicMs();
    const rival = await findSeedRival(appId, runningAppList, localSocketAddr, liveness, ownSeedClaim, { writer: appWriter?.here === true });
    if (rival) {
      fluxEventBus.count('syncthing:seedDecision', appId, rival.outcome);
      log.info(`handleReceiveOnlyTransition - ${appId} is elected to seed but ${rival.ip} ${rival.reason}; going on as a standby`);
      return notSeeding();
    }
    // The seed flip below runs WITHOUT a sync check, and that is only sound when
    // there is nothing to lose: an empty folder (the cold start this election
    // exists for) or a fully synced copy (a survivor taking over). A node can
    // reach a confirmed designation MID-SYNC - its source dropped out of the
    // election as provably gone and the list collapsed to itself - and promoting
    // there publishes a partial copy as the truth: the files it has not fetched
    // yet become deletions on every peer the moment a source returns. A leader
    // holding a partial copy therefore waits, receiveonly - either the sync
    // completes against a returning source, or the stall ladder decides the data
    // question. An unreadable status counts as partial: it cannot show there is
    // nothing to lose.
    //
    // PARTIAL AGAINST WHAT. "Files it has not fetched yet" presupposes a global index
    // that lists them; with globalBytes 0 nothing has ever been advertised as existing,
    // so this node's copy is not a fraction of something larger - it is everything the
    // cluster knows of. Blocking there kept the only copy receiveonly, where syncthing
    // publishes it with a zeroed version and no peer can take it either, which is how an
    // app ends up with 5.8 GB on one node and both instances down. A partial copy is one
    // that is missing part of a KNOWN global, and only that still waits.
    const holdsPartialOfAKnownGlobal = !syncStatus
      || ((syncStatus.globalBytes > 0 || syncStatus.ownedEmptyFiles > 0) && !syncStatus.isSynced);
    if (holdsPartialOfAKnownGlobal) {
      log.info(`handleReceiveOnlyTransition - ${appId} is the confirmed designated leader but holds a partial copy (${syncStatus ? `${syncStatus.syncPercentage.toFixed(2)}% synced` : 'sync status unreadable'}); staying receiveonly until synced`);
      return notSeeding();
    }
    log.info(`handleReceiveOnlyTransition - ${appId} is the designated leader (elected from ${runningAppList.length} peers, confirmed ${cache.leaderStreak}x), starting immediately`);

    if (blocker) {
      log.info(`handleReceiveOnlyTransition - ${appId} won the election but ${blocker.ip} ${blocker.reason}; staying receiveonly`);
      return notSeeding();
    }

    // A folder must pass the sendreceive safety verification BEFORE it ever
    // flips - the seed included. An empty cold-start folder passes (empty index
    // over an empty disk); an unmounted dir, or a stale index claiming bytes
    // over an empty volume, must never seed: sendreceive would broadcast the
    // missing files as deletions.
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_SEED_CHECK, appId);
    const seedSafety = await verifySendReceiveFolderSafety(appId, folderPath, { syncStatus });
    if (!seedSafety.isSafe) {
      log.warn(`handleReceiveOnlyTransition - ${appId} elected leader but not safe to seed (${seedSafety.reason}); staying receiveonly`);
      fluxEventBus.count('syncthing:seedRefused', appId, seedSafety.reason);
      if (seedSafety.reason === VOLUME_WITHOUT_ITS_DATA) await holdForLostVolume(appId);
      return notSeeding();
    }

    // A decision that took longer than a pass may have missed a rival that
    // marked its intent after this node's read - see SEED_DECISION_BUDGET_MS.
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_SEED_RECORD, appId);
    const decisionMs = monotonicMs() - decisionStartedAt;
    if (decisionMs > SEED_DECISION_BUDGET_MS) {
      fluxEventBus.count('syncthing:seedDecision', appId, 'overBudget');
      log.info(`handleReceiveOnlyTransition - ${appId}: deciding to seed took ${decisionMs}ms, longer than a pass (${SEED_DECISION_BUDGET_MS}ms); deciding again on the next pass`);
      return notSeeding();
    }
    markSeed(appId, 'decided', seedHoldings);
    fluxEventBus.count('syncthing:seedDecision', appId, 'seeded');

    // Every gate passed - but deciding the promotion is not applying it. The
    // designation masterSlaveApps reads has to mean "the folder IS writable",
    // and the type below reaches syncthing only when the monitor applies this
    // pass's folder batch - so the claim is recorded as intent here, and the
    // monitor raises designatedLeader once the apply lands. Raising it now
    // would let the container start against a folder still receiveonly for as
    // long as the apply takes.
    cache.designationPending = true;

    // A g: seed's folder sends once the election makes it primary; this pass
    // only names the seed.
    decideType(syncthingFolder, containerDataFlags, 'sendreceive');

    if (containerDataFlags.includes('r')) {
      log.info(`handleReceiveOnlyTransition - requesting start of ${appId} (leader)`);
      requestStart(appId, 'syncthing leader start');
    }

    cache.restarted = true;
    await forgetHowItWasHeld();
    return { syncthingFolder, cache };
  }

  // WHY THIS NODE IS NOT THE SOURCE. Only the promoting path used to say
  // anything, so every way of losing left the same picture - a receiveonly
  // folder, a stopped container and no source - with nothing to tell them
  // apart: a list this node is not in, an empty one (which reads as "wait for
  // peers to broadcast"), a deferral to a peer that is serving, or a win that
  // never confirms because connectivity keeps resetting the streak. On a cold
  // start where every copy loses for one of these reasons the app never starts
  // at all, and that is the case that most needs the reason recorded.
  //
  // Written on the EDGE - when the reason changes, and never again while it
  // holds. That an app is still unpromoted is already in the cycle's own sync
  // status line; what is missing is which gate it lost at, and that is a fact
  // about a transition. Repeating it on a timer would be twice a minute per
  // app for as long as the state lasts, which is unbounded in exactly the
  // standoff this exists to explain, and every one of those lines would carry
  // the same six values as the one before it.
  const selfInElection = electionList.some((peer) => socketAddressesMatch(peer.ip, localSocketAddr));
  const reason = `candidates=${electionList.length} self=${selfInElection} `
    + `elected=${electedLeader} connected=${connected} `
    + `streak=${cache.leaderStreak}/${LEADER_CONFIRM_COUNT} `
    + `peerHasData=${aPeerHasData}`
    + (writableHolders.length ? ` writableAt=${writableHolders.join(',')}` : '')
    + (electedSiblings.length ? ` appWriter=${appWriter ? (appWriter.here ? 'here' : appWriter.ip) : 'none'}` : '');
  if (reason !== cache.lastNotPromotedReason) {
    log.info(`handleReceiveOnlyTransition - ${appId} not promoted: ${reason}`);
    cache.lastNotPromotedReason = reason;
  }

  // A folder the cluster's index holds nothing of has no sync to wait for, so a holder
  // of a writable copy ends the wait rather than a sync. Every holder this node can
  // read has to show it: one answer that a peer published nothing says nothing about
  // the next peer, whose index may not have arrived.
  if (syncStatus?.globalBytes === 0 && syncStatus.ownedEmptyFiles === 0 && syncStatus.state === 'idle' && holdings
    && writableHolders.length && !notLookedAt.length && !leftOut.length) {
    const publishedNothing = await Promise.all(electionList
      .filter((peer) => !socketAddressesMatch(peer.ip, localSocketAddr))
      .map(async (peer) => {
        const answer = await liveness.read(peer.ip);
        if (!answer.reachable || !answer.answerable || !answer.ready) return false;
        return !writableHolders.includes(peer.ip) || answer.published?.[appId] === 0;
      }));
    if (publishedNothing.every(Boolean)) {
      // What this node holds is everything the cluster knows of. A receive-only folder
      // publishes it with a zeroed version, so no peer can take it until it sends. A g:
      // folder sends only from its primary, which the election decides.
      const holdsData = holdings.bytes > 0;
      const joins = holdsData
        ? !containerDataFlags.includes('g')
        : await folderHoldsNothing(appId, { status: syncStatus, holdings });
      if (joins) {
        log.info(`handleReceiveOnlyTransition - ${appId} joins a cluster whose index is empty, ${holdsData ? `publishing ${holdings.bytes} bytes` : 'holding nothing'}`);
        fluxEventBus.count('syncthing:emptyClusterJoin', appId, holdsData ? 'holdsData' : 'holdsNothing');
        decideType(syncthingFolder, containerDataFlags, 'sendreceive');
        if (containerDataFlags.includes('r')) {
          requestStart(appId, 'syncthing empty cluster join');
        }
        cache.restarted = true;
        await forgetHowItWasHeld();
        return { syncthingFolder, cache };
      }
    }
  }

  // Not the leader - syncStatus already read above
  decideType(syncthingFolder, containerDataFlags, 'receiveonly');
  cache.numberOfExecutions = (cache.numberOfExecutions || 0) + 1;

  if (syncStatus) {
    cache.statusUnreadableSince = null; // status readable again - reset the unreadable timer

    // Edge, not cycle. A folder that is actually moving changes these numbers
    // every pass and prints every pass; one parked at a value prints once and
    // then stays quiet, however long it stays parked. The execution count is
    // carried but not part of the comparison - it increments unconditionally,
    // so keying on it would make every line unique and print forever.
    const progress = `${syncStatus.syncPercentage.toFixed(2)}% `
      + `(${syncStatus.inSyncBytes}/${syncStatus.globalBytes} bytes), state: ${syncStatus.state}`;
    if (progress !== cache.lastProgressLogged) {
      log.info(
        `handleReceiveOnlyTransition - ${appId} sync status: ${progress}, `
        + `executions: ${cache.numberOfExecutions}`,
      );
      cache.lastProgressLogged = progress;
    }

    // Synced -> candidate for sendreceive. But completion metrics only count CLUSTER
    // data: local additions in a receiveonly folder leave needBytes 0 / completion 100,
    // and promoting would broadcast those local changes cluster-wide. Verify the folder
    // is clean first; if not, revert the local changes (db/revert undoes local edits in
    // a receiveonly folder) and promote on a later cycle once verifiably clean. Changes
    // no other device holds are kept, and promoted with the rest of this node's data.
    // The leader path above is exempt by design - the leader's local data IS the seed.
    if (await revertLocalChangesIfSynced(appId, syncStatus, cache, {
      isCurrent: () => receiveOnlySyncthingAppsCache.get(appId) === cache,
      othersRunTheApp,
      volumeHoldsItsData: ownChangesAreTheApps ? () => volumeHoldsItsData(appId, folderPath, syncStatus) : null,
    })) {
      return { syncthingFolder, cache };
    }
    if (syncStatus.isSynced) {
      // Same pre-flip verification as the seed above: completion metrics come
      // from the index, and an index can be stale - promotion requires the disk
      // to actually hold the data the index claims.
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_PROMOTION_CHECK, appId);
      const promoteSafety = await verifySendReceiveFolderSafety(appId, folderPath, { syncStatus });
      if (!promoteSafety.isSafe) {
        log.warn(`handleReceiveOnlyTransition - ${appId} is synced but not safe to promote (${promoteSafety.reason}); staying receiveonly`);
        fluxEventBus.count('syncthing:promotionRefused', appId, promoteSafety.reason);
        if (promoteSafety.reason === VOLUME_WITHOUT_ITS_DATA) await holdForLostVolume(appId);
        return { syncthingFolder, cache };
      }
      // A g: folder sends once the election makes this node primary; this pass
      // only records that the copy is whole.
      const singleWriter = containerDataFlags.includes('g');
      log.info(`handleReceiveOnlyTransition - ${appId} is synced (${syncStatus.syncPercentage.toFixed(2)}%), ${singleWriter ? 'ready to take over' : 'switching to sendreceive'}`);
      decideType(syncthingFolder, containerDataFlags, 'sendreceive');
      if (containerDataFlags.includes('r')) {
        log.info(`handleReceiveOnlyTransition - requesting start of ${appId} (synced)`);
        requestStart(appId, 'syncthing synced start');
      }
      cache.restarted = true;
      await forgetHowItWasHeld();
      return { syncthingFolder, cache };
    }

    const { handOver, ...stalled } = await nudgeOrRemoveStalled({
      appId,
      cache,
      syncStatus,
      aPeerHasData,
      syncthingFolder,
      // Where a folder's own changes are its app's, they are the app's data while its volume holds
      // what the index lists.
      keepsItsOwnChanges: async () => ownChangesAreTheApps && receiveOnlyChanges(syncStatus) > 0
        && (await volumeHoldsItsData(appId, folderPath, syncStatus)) !== false,
      handsOver: true,
    });
    // It cannot take the data, and what it holds of its app's is nowhere else: from
    // here its folder sends with its component stopped (DataHold.HANDING_OVER), and
    // the passes that follow end the hand-over (healHandingOver).
    if (handOver) {
      await appsRuntimeState.holdData(appId, DataHold.HANDING_OVER);
      appReconciler.enqueue(appId);
    }
    return stalled;
  } else {
    // Could not read the folder's sync status, so we can verify NOTHING - neither
    // that the local data is synced nor that any peer holds it. Never start on
    // unverified data, and never remove without positive evidence either: removal
    // justified by blindness would delete a possibly-good copy. Alert and wait -
    // an operator, or recovery of the status endpoint, resolves it.
    cache.statusUnreadableSince = cache.statusUnreadableSince || Date.now();
    const unreadableMs = Date.now() - cache.statusUnreadableSince;
    log.warn(`handleReceiveOnlyTransition - ${appId} sync status unreadable for ${Math.round(unreadableMs / 60000)}m; staying receiveonly (will not start on unverified data, will not remove without evidence)`);
  }

  return { syncthingFolder, cache };
}

/**
 * A copy with no recorded progress, or an r: copy whose folder syncthing does not
 * have. An r: copy has caught up only while its folder sends, so it catches up
 * before it runs: its folder receives and its container is stopped. Whether a g:
 * component runs is its election's: running here, it is the primary and its copy
 * is the source, so it is ready; stopped, it is a standby, ready once it shows it
 * has caught up.
 * @param {Object} params - Parameters
 * @returns {Promise<Object>} Updated folder config and cache
 */
async function handleNewApp(params) {
  const {
    appId,
    containerDataFlags,
    syncthingFolder,
    receiveOnlySyncthingAppsCache,
  } = params;

  decideType(syncthingFolder, containerDataFlags, 'receiveonly');
  if (containerDataFlags.includes('g')) {
    const running = await dockerService.dockerContainerInspect(appId)
      .then((inspect) => inspect?.State?.Running === true)
      .catch((error) => {
        log.warn(`handleNewApp - ${appId} could not be inspected, so it is taken as a standby: ${error.message}`);
        return false;
      });
    log.info(`handleNewApp - ${appId} has no recorded progress and ${running ? 'runs here as its primary, so it is ready' : 'is a standby, ready once it has caught up'}`);
    return { syncthingFolder, cache: running ? { restarted: true } : { restarted: false, numberOfExecutions: 1 } };
  }

  log.info(`handleNewApp - ${appId} has no recorded progress, receiving its data before it runs`);
  const cache = { numberOfExecutions: 1 };

  // Set before the stop, so the next pass does not process it as new again
  receiveOnlySyncthingAppsCache.set(appId, cache);

  appReconciler.setControllerDesired(appId, 'stopped', 'syncthing: receives its data before it runs');

  return { syncthingFolder, cache };
}

/**
 * Asks the reconciler to run a component.
 * @param {string} appId - App ID
 * @param {string} reason - Why, for the log and the event
 * @returns {void}
 */
function requestStart(appId, reason) {
  appReconciler.setControllerDesired(appId, 'running', reason);
}

/**
 * Ensure an r: component whose folder is syncing is desired running: requested
 * when it is not running, its container gone included (the reconciler makes it
 * again), adopted when it already runs and this process holds no opinion. A
 * docker that cannot say is asked again on the next pass.
 * @param {string} appId - App ID
 * @param {string} containerDataFlags - Container flags
 * @returns {Promise<void>}
 */
async function ensureContainerRunning(appId, containerDataFlags) {
  try {
    if (!containerDataFlags.includes('r')) return;
    const actual = await appReconciler.dockerActual(appId);
    if (!actual.reachable || actual.indeterminate) return;

    if (!actual.running) {
      log.info(`ensureContainerRunning - ${appId} is not running, requesting start`);
      requestStart(appId, 'syncthing r: ensure-running');
    } else if (!appReconciler.hasControllerOpinion(appId)) {
      await appReconciler.adoptControllerDesired(appId, 'running', 'syncthing r: running');
    }
  } catch (error) {
    log.error(`ensureContainerRunning - Error checking/starting ${appId}: ${error.message}`);
  }
}

/**
 * Main state machine for folder sync management
 * Manages the transition from receiveonly to sendreceive mode
 *
 * @param {Object} params - All required parameters
 * @param {string|false} params.heldFor Why the data of the folder's component is held
 *   (an DataHold), as the caller read it for this pass; false when it is not.
 * @param {boolean} [params.everyHolderWrites] Whether the folder is an s: folder
 *   coming back as an r: folder does, its `containerDataFlags` given as r:.
 * @returns {Promise<Object>} Updated folder config and cache, and `heldFor`: why the
 *   hold still stands once this pass is done, false once it does not
 */
async function manageFolderSyncState(params) {
  let heldFor = params.heldFor || false;
  const result = await decideFolderSyncState({ ...params, heldFor, onHealed: () => { heldFor = false; } });
  // a folder whose index this pass dropped is left there: it was read before the drop
  if (indexJustDropped.delete(params.appId)) return { ...result, heldFor, skipProcessing: true };
  return { ...result, heldFor };
}

async function decideFolderSyncState(params) {
  const {
    appId,
    identifier,
    syncFolder,
    containerDataFlags,
    syncthingAppsFirstRun,
    receiveOnlySyncthingAppsCache,
    appLocation,
    readAppLocation,
    localSocketAddr,
    syncthingFolder,
    installedAppName,
    liveness,
    electedSiblings = [],
    heldFor,
    onHealed,
    everyHolderWrites = false,
  } = params;

  // One per pass per folder, whatever the pass decides: a harness suite counts
  // passes from an event to know every holder has decided since it.
  fluxEventBus.count('syncthing:folderPass', appId, 'evaluated');

  // What the app's other holders are doing with its g: components. Every one of
  // them is asked about: a holder running any of them is its primary.
  const othersHold = () => componentStateOnOtherHolders(readAppLocation, localSocketAddr, {
    appIds: [appId, ...electedSiblings], identifier, appName: installedAppName, liveness, logPrefix: 'manageFolderSyncState',
  });
  // Whether a change only this node made, and no other device holds, is reverted
  // turns on whether another holder runs the app. Every holder of an r: folder runs it.
  const othersRunTheApp = containerDataFlags.includes('g') ? othersHold : null;

  // A folder whose component's data is held takes the transition on every pass,
  // whatever state it is in - sending, settled, just started - so only what
  // releases the hold lets it send; until then it receives.
  if (heldFor) {
    const existing = receiveOnlySyncthingAppsCache.get(appId);
    const cache = existing?.restarted === false ? existing : { restarted: false, numberOfExecutions: 0 };
    return handleReceiveOnlyTransition({
      appId,
      cache,
      runningAppList: await appLocation(installedAppName),
      localSocketAddr,
      containerDataFlags,
      syncthingFolder,
      liveness,
      electedSiblings,
      receiveOnlySyncthingAppsCache,
      othersRunTheApp,
      heldFor,
      onHealed,
      everyHolderWrites,
    });
  }

  const folderAlreadySyncing = syncFolder && syncFolder.type === 'sendreceive';
  const sendingSingleWriter = folderAlreadySyncing && containerDataFlags.includes('g');
  const held = sendingSingleWriter ? await appQueryService.holdsComponent(appId) : null;
  if (sendingSingleWriter && held !== true) {
    // Whether a sending folder this node does not hold may go out is its primary
    // role's decision; this pass's write leaves its pause as it is.
    delete syncthingFolder.paused;
  }
  if (sendingSingleWriter && held === false) {
    // A single-writer folder sends only from the node that holds the primary:
    // running it, committed to start it, or stopped by its owner to work on its
    // data. Found sendreceive with none of those, this is a primary that lost
    // its process, and what it holds must not go out until the election says
    // it is primary again.
    log.info(`manageFolderSyncState - ${appId} is sendreceive and not held here, demoting until the election decides`);
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_STANDBY_HOLD, appId);
    await primaryRole.holdAsStandby(identifier, appId, { othersHold });
    return { syncthingFolder, cache: { restarted: false, numberOfExecutions: 0 } };
  }

  // If already syncing in sendreceive mode, ensure container is running
  if (folderAlreadySyncing) {
    // The mount is sound by the time this runs: the pass verifies every folder
    // it is going to act on before it acts, and holds out the ones that fail.
    // Re-deriving that verdict here would cost a syncthing round trip and a
    // directory walk per folder to answer a question already answered.
    await ensureContainerRunning(appId, containerDataFlags);
    // A joining copy decides on this figure this pass, so it stays a pass old where it
    // decides anything: a folder publishing nothing. One publishing bytes keeps a joiner
    // waiting whatever the exact figure, and is left to the slower sync state pass.
    if (!folderStates.publishesBytes(appId)) {
      folderStates.published(appId, (await getFolderSyncCompletion(appId))?.globalBytes ?? null);
    }
    decideType(syncthingFolder, containerDataFlags, 'sendreceive');
    // Ensure cache entry exists so health monitor can track this folder
    const existingCache = receiveOnlySyncthingAppsCache.get(appId);
    const cache = existingCache || { restarted: true };
    return { syncthingFolder, cache };
  }

  // With no folder, syncthing holds nothing that kept an r: copy in step, whatever
  // this process recorded of it.
  if (!syncFolder && !containerDataFlags.includes('g')) {
    log.info(`manageFolderSyncState - ${appId} has no syncthing folder`);
    return handleNewApp({
      appId,
      containerDataFlags,
      syncthingFolder,
      receiveOnlySyncthingAppsCache,
    });
  }

  const cache = receiveOnlySyncthingAppsCache.get(appId);

  // Second encounter of a skipped app
  if (cache?.firstEncounterSkipped) {
    log.info(`manageFolderSyncState - ${appId} was skipped on first encounter, now processing as new app`);
    return handleNewApp({
      appId,
      containerDataFlags,
      syncthingFolder,
      receiveOnlySyncthingAppsCache,
    });
  }

  // App in cache but not yet restarted - handle transition
  if (cache && !cache.restarted) {
    const runningAppList = await appLocation(installedAppName);
    const result = await handleReceiveOnlyTransition({
      appId,
      cache,
      runningAppList,
      localSocketAddr,
      containerDataFlags,
      syncthingFolder,
      liveness,
      electedSiblings,
      receiveOnlySyncthingAppsCache,
      othersRunTheApp,
      heldFor,
      onHealed,
      everyHolderWrites,
    });
    return result;
  }

  // App not in cache at all
  if (!cache) {
    // A folder that exists with no recorded progress, met after the first pass, is
    // passed over once before it is processed.
    if (syncFolder && !syncthingAppsFirstRun) {
      log.info(`manageFolderSyncState - ${appId} NOT in cache and not first run, marking for skip on first encounter`);
      const skipCache = { firstEncounterSkipped: true };
      return { syncthingFolder, cache: skipCache, skipProcessing: true };
    }
    return handleNewApp({
      appId,
      containerDataFlags,
      syncthingFolder,
      receiveOnlySyncthingAppsCache,
    });
  }

  // Default case - ensure container is running
  folderStates.settled(appId);
  await ensureContainerRunning(appId, containerDataFlags);
  if (containerDataFlags.includes('g')) {
    // The ready mark the election reads has to outlive this pass.
    // A ready standby still has to converge on the primary's copy: a local
    // deviation (an owner or mode included) is never overwritten by syncthing
    // in a receiveonly folder, and the primary counts it as outstanding.
    if (syncFolder?.type === 'receiveonly') {
      await revertLocalChangesIfSynced(appId, await getFolderSyncCompletion(appId), cache, {
        isCurrent: () => receiveOnlySyncthingAppsCache.get(appId) === cache, othersRunTheApp,
      });
    }
    return { syncthingFolder, cache };
  }
  // An r: folder whose copy is whole sends.
  decideType(syncthingFolder, containerDataFlags, 'sendreceive');
  return { syncthingFolder, cache: null };
}

/**
 * healHeldFolder for a folder the state machine does not run for (an s: folder an
 * unfinished restore holds).
 * @param {string} appId Folder id.
 * @returns {Promise<boolean>} true once the record is cleared
 */
async function healHeldSharedFolder(appId) {
  return (await healHeldFolder(appId)) === true;
}

module.exports = {
  healHeldSharedFolder,
  manageFolderSyncState,
  getFolderSyncCompletion,
  probeFolderSyncCompletion,
  isDesignatedLeader,
  bestHolder,
  localHoldings,
  verifyFolderMountSafety,
  verifySendReceiveFolderSafety,
  ownCopyIsWhole,
  volumeHoldsItsData,
  VOLUME_WITHOUT_ITS_DATA,
  indexedDataMissing,
  findSyncedPeer,
  folderHoldsNothing,
  isPathMounted,
  checkDirectoryHasContent,
  checkDirectoryHasSyncScopedContent,
  isSyncedPayloadName,
  nudgeFolderDevices,
};
