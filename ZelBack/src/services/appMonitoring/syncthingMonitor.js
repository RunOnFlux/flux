// Syncthing Monitor - Manages syncthing configuration for apps
const config = require('config');
const dbHelper = require('../dbHelper');
// eslint-disable-next-line no-unused-vars
const serviceHelper = require('../serviceHelper');
const dockerService = require('../dockerService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const messageHelper = require('../messageHelper');
const syncthingService = require('../syncthingService');
const fluxEventBus = require('../utils/fluxEventBus');
const globalState = require('../utils/globalState');
const operationRegistry = require('../utils/operationRegistry');
const { decryptEnterpriseApps } = require('../appQuery/appQueryService');
const log = require('../../lib/log');
const {
  MONITOR_INTERVAL_MS,
  // eslint-disable-next-line no-unused-vars
  ERROR_RETRY_DELAY_MS,
  SYNC_STATE_LOG_INTERVAL_MS,
  HEALTH_CHECK_INTERVAL_MS,
  EARLY_EVAL_DEBOUNCE_MS,
  EARLY_EVAL_MIN_GAP_MS,
} = require('./syncthingMonitorConstants');
const { createMonitorAccelerator } = require('./syncthingMonitorAccelerator');
const { createPeerFolderLiveness } = require('./peerFolderLiveness');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const mountParser = require('../utils/mountParser');
const { appsFolder } = require('../utils/appConstants');
const {
  sortAndFilterLocations,
  buildDeviceConfiguration,
  createSyncthingFolderConfig,
  hasStfolder,
  ensureStfolderExists,
  getContainerDataFlags,
  requiresSyncing,
  folderNeedsUpdate,
} = require('./syncthingMonitorHelpers');
const { ensureStignoreCovers } = require('../appSystem/syncthingIgnorePolicy');
const fileMounts = require('../appSystem/fileMounts');
const volumeService = require('../utils/volumeService');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { DataHold, HOLDS } = require('../appManagement/dataHolds');
const appTamperingDetectionService = require('../appTamperingDetectionService');
const appReconciler = require('./appReconciler');
const syncthingFolderWrites = require('./syncthingFolderWrites');
const volumeContents = require('./volumeContents');
const folderStates = require('./folderStates');
const mountCheckOwed = require('./mountCheckOwed');
const askedFolders = require('./askedFolders');
const volumeLooks = require('./volumeLooks');
const mountedAnew = require('./mountedAnew');
const primaryRole = require('../appLifecycle/primaryRole');
const appUninstaller = require('../appLifecycle/appUninstaller');
const sharedVolumes = require('../appLifecycle/sharedVolumes');
const {
  healHeldSharedFolder,
  manageFolderSyncState,
  verifyFolderMountSafety,
  verifySendReceiveFolderSafety,
  ownCopyIsWhole,
  volumeHoldsItsData,
  VOLUME_WITHOUT_ITS_DATA,
  getFolderSyncCompletion,
} = require('./syncthingFolderStateMachine');
const {
  monitorFolderHealth,
} = require('./syncthingHealthMonitor');
const syncthingEventsConsumer = require('./syncthingEventsConsumer');

// Global collections
const globalAppsLocations = config.database.appsglobal.collections.appsLocations;

// How long a device no folder uses keeps its entry after syncthing last saw it.
// Its connection record is what proves a peer gone (peerFolderLiveness), and a
// standby that remembers a primary no location names any more still has to prove
// that primary gone before it starts the app; with the entry deleted it never can.
const UNUSED_DEVICE_KEEP_MS = 24 * 60 * 60 * 1000;

// Folders left without syncthing's marker, each said once, when it starts.
const markerNotMade = new Set();

// Folders syncthing is scanning at this monitor's word, and has not answered for.
const scanAsked = new Set();


/**
 * Verify one app folder's mount safety, repairing an unmounted volume on the
 * spot (FluxOS owns the mount - the backing image normally still exists, so
 * the actionable response is to mount it, not just to report it).
 *
 * A folder that is currently sendreceive is verified at the deeper level, which
 * also rejects a stale index over an empty volume: sendreceive is the only mode
 * that can broadcast the resulting deletions, so the check belongs exactly where
 * that is possible and nowhere else - it costs a syncthing round trip and a
 * scoped directory walk per folder. The repair runs first either way, so the
 * index is judged against a mounted volume rather than against the absence of
 * one.
 *
 * @param {string} appId - Docker app identifier
 * @param {string} appFolder - App folder path
 * @param {boolean} checkData - Whether the volume is checked against syncthing's index
 *  as well as for its mount
 * @returns {Promise<{isSafe: boolean, reason: string, volumeFileMissing?: boolean, deferred?: boolean}>}
 *  Result after any repair; volumeFileMissing when the mount found conclusively that
 *  the volume's image is not on this node; deferred when FluxOS is shrinking the
 *  volume, which leaves the folder for a later pass
 */
async function verifyAppFolderMountWithRepair(appId, appFolder, checkData) {
  const verify = checkData ? verifySendReceiveFolderSafety : verifyFolderMountSafety;
  let mountSafety = await verify(appId, appFolder);
  if (!mountSafety.isSafe && !mountSafety.isMounted) {
    // No check is waited for: it would hold up every other folder's pass, and the primary election
    // behind the first one.
    const mountAttempt = await volumeService.ensureAppVolumeMounted(appId, { awaitCheck: false });
    // FluxOS is shrinking or checking the volume and mounts it again itself: asked again on a later pass.
    if (['volume_reshaping', 'volume_checking'].includes(mountAttempt.reason)) return { ...mountSafety, deferred: true };
    if (['volume_file_missing', 'volume_removed_by_fluxos', 'volume_owed'].includes(mountAttempt.reason)) {
      return { ...mountSafety, volumeFileMissing: true };
    }
    if (mountAttempt.mounted) {
      // This pass replaces the record when it mounts from somewhere other than
      // where the record puts it, so a later one cannot re-derive the fact -
      // it has to be recorded by whichever pass mounted.
      if (mountAttempt.imageMoved) {
        await appTamperingDetectionService.recordEvent(
          appId,
          'volume_image_moved',
          `Volume image for ${appId} was found somewhere other than where this node recorded it`,
        );
      }
      log.info(`checkAppFolderMounts - ${appId} volume was not mounted; mounted it`);
      mountSafety = await verify(appId, appFolder);
    }
  }
  return mountSafety;
}

/**
 * Whether a folder syncthing holds is given its marker only once its data is found.
 * The marker is what keeps syncthing from reading a volume that lost its data as one
 * whose files were deleted: with it back, a folder that sends publishes the loss, and
 * one that receives pulls into the volume, after which nothing tells it from a copy
 * that never lost anything. A folder that sends is such a folder wherever its marker
 * went, but for one that is paused with its component's data held by a hold under which
 * the folder does not send: paused it sends nothing, no write unpauses it as a folder
 * that sends while the hold stands, and the pass that makes its marker writes it receiving. One that receives is while its volume
 * is mounted (an unmounted one is the mount check's) and its component's data is not
 * held: a held folder's loss is on record, and it needs its marker to take the data back.
 * @param {{id: string, type: string, paused?: boolean}} folder As syncthing holds it.
 * @param {string|false|null} [heldFor] syncthingFolderWrites.dataHoldReason's answer for
 *   the folder, when the caller has read it; read here when not given.
 * @returns {Promise<boolean>}
 */
async function markerWaitsForData(folder, heldFor) {
  const held = async () => (heldFor === undefined ? syncthingFolderWrites.dataHoldReason(folder.id) : heldFor);
  const receivesWhileHeld = async () => {
    const reason = await held();
    return Boolean(reason) && !HOLDS[reason].sends;
  };
  if (folder.type === 'sendreceive') return !(folder.paused === true && await receivesWhileHeld());
  if (!(await volumeService.isPathMounted(`${appsFolder}${folder.id}`))) return false;
  return (await held()) === false;
}

/**
 * The folders, of those given, that have lost syncthing's marker and are not given it
 * back before their data is found (markerWaitsForData).
 * @param {Array<{id: string, type: string}>} folders As syncthing holds them.
 * @returns {Promise<string[]>} Folder ids
 */
async function foldersWithoutTheirMarker(folders) {
  const lost = await Promise.all(folders.map(async (folder) => !(await hasStfolder(`${appsFolder}${folder.id}`)) && markerWaitsForData(folder)));
  return folders.filter((folder, i) => lost[i]).map((folder) => folder.id);
}

/**
 * The folders, of those given, that syncthing runs with no volume mounted at their
 * path. Each is the mount check's, whichever way it syncs: its volume is mounted
 * again, or the folder is paused. A paused folder is unpaused only once its volume has
 * been looked at (syncthingFolderWrites.judgePausedVolume).
 * @param {Array<{id: string, paused?: boolean}>} folders As syncthing holds them.
 * @returns {Promise<string[]>} Folder ids
 */
async function foldersOverAVolumeAway(folders) {
  const running = folders.filter((folder) => folder.paused !== true);
  if (!running.length) return [];
  // one read of what is mounted answers for every folder
  const mounted = await volumeService.readMounts();
  // with no reading, no folder is shown to be without its volume
  if (!mounted) return [];
  return running.filter((folder) => !mounted(`${appsFolder}${folder.id}`)).map((folder) => folder.id);
}

/**
 * The components of one installed app, each as its docker app identifier (which
 * IS its syncthing folder id) paired with the containerData that decides
 * whether it syncs. A version <= 3 app is a single component - itself.
 * @param {object} installedApp - Installed app specification
 * @returns {Array<{appId: string, containerData: string}>} The app's components
 */
function appComponents(installedApp) {
  if (installedApp.version <= 3) {
    return [{
      appId: dockerService.getAppIdentifier(installedApp.name),
      containerData: installedApp.containerData,
    }];
  }
  return (installedApp.compose || []).map((component) => ({
    appId: dockerService.getAppIdentifier(`${component.name}_${installedApp.name}`),
    containerData: component.containerData,
  }));
}

/**
 * The pass's single mount-safety authority: every component of every app it is
 * given gets exactly one verdict, and every consumer of that verdict reads it
 * from here. Nothing downstream re-derives it.
 * @param {Array} appsInstalled - List of installed apps
 * @param {Set<string>} dataCheckedIds - Folder ids whose volume is checked against
 *  syncthing's index as well as for its mount: those syncthing holds sendreceive, and
 *  those that have lost its marker
 * @param {Array<{appId: string, appName: string}>} extraFolders - Folder entries
 *  verified by id alone, for folders whose owning app's spec cannot be read
 * @param {number} readAt - The pass's operationRegistry.mark(): an app an operation
 *  holds, or has taken since, gets no verdict
 * @returns {Promise<{unmountedApps: Array, verifiedSafeIds: string[], dataFoundIds: Set<string>}>} Apps with
 *  unmounted folders, each saying whether its volume image is gone, the folder
 *  ids that verified safe (so a pending mount-verify flag on them can be resolved), and
 *  those of them whose volume was found to hold what the index lists
 */
async function checkAppFolderMounts(appsInstalled, dataCheckedIds, extraFolders, readAt) {
  const unmountedApps = [];
  const verifiedSafeIds = [];
  const dataFoundIds = new Set();

  const verifyOne = async (appId, appName) => {
    const appFolder = `${appsFolder}${appId}`;
    let mountSafety;
    try {
      mountSafety = await verifyAppFolderMountWithRepair(appId, appFolder, dataCheckedIds.has(appId));
    } catch (error) {
      // No verdict for this component: its check stays owed or flagged, and every other component gets its own.
      log.error(`checkAppFolderMounts - ${appId} mount check failed: ${error.message}`);
      fluxEventBus.count('syncthing:folderPass', appId, 'mountCheckFailed');
      return;
    }
    if (mountSafety.deferred) {
      fluxEventBus.count('syncthing:folderPass', appId, 'mountDeferred');
      return;
    }
    if (mountSafety.isSafe) {
      fluxEventBus.count('syncthing:folderPass', appId, 'mountVerified');
      verifiedSafeIds.push(appId);
      if (!mountSafety.undecided) dataFoundIds.add(appId);
    } else {
      // Folder exists but mount is not safe (empty and not mounted - likely unmounted loop device)
      unmountedApps.push({
        appId, appName, reason: mountSafety.reason, volumeFileMissing: !!mountSafety.volumeFileMissing,
      });
    }
  };

  const verifyApp = async (installedApp) => {
    // eslint-disable-next-line no-restricted-syntax
    for (const { appId } of appComponents(installedApp)) {
      // eslint-disable-next-line no-await-in-loop
      await verifyOne(appId, installedApp.name);
    }
  };
  // eslint-disable-next-line no-restricted-syntax
  for (const installedApp of appsInstalled) {
    // eslint-disable-next-line no-await-in-loop
    const { acted } = await operationRegistry.pass(installedApp.name, readAt, () => verifyApp(installedApp));
    if (!acted) appComponents(installedApp).forEach(({ appId }) => fluxEventBus.count('syncthing:folderPass', appId, 'mountLeftToOperation'));
  }

  // The verdict derives entirely from the folder id, so a folder whose owning
  // app cannot be read this pass is verified all the same - without the
  // specification that says which directories are unsynced, so each of those counts
  // as the owner's data and the phantom check can only be more reluctant to fire.
  // eslint-disable-next-line no-restricted-syntax
  for (const { appId, appName } of extraFolders) {
    // eslint-disable-next-line no-await-in-loop
    const { acted } = await operationRegistry.pass(appName, readAt, () => verifyOne(appId, appName));
    if (!acted) fluxEventBus.count('syncthing:folderPass', appId, 'mountLeftToOperation');
  }

  return { unmountedApps, verifiedSafeIds, dataFoundIds };
}

/**
 * The apps holding at least one syncing folder still awaiting a promotion
 * decision. Only those folders ask a peer anything, so only their holders are
 * worth asking about: a node whose synced apps are all running probes nothing,
 * and must keep probing nothing.
 * @param {Array} appsInstalled - List of installed apps (decrypted)
 * @param {Set<string>} suspendedAppNames - Apps under backup or restore
 * @param {Map} receiveOnlySyncthingAppsCache - Per-folder transition state
 * @returns {Set<string>} App names
 */
function appsAwaitingPromotion(appsInstalled, suspendedAppNames, receiveOnlySyncthingAppsCache) {
  const names = new Set();
  appsInstalled.forEach((installedApp) => {
    if (suspendedAppNames.has(installedApp.name)) return;
    appComponents(installedApp).forEach(({ appId, containerData }) => {
      const primaryContainer = (containerData ?? '').split('|')[0];
      if (!requiresSyncing(getContainerDataFlags(primaryContainer))) return;
      const cache = receiveOnlySyncthingAppsCache.get(appId);
      if (cache && !cache.restarted) names.add(installedApp.name);
    });
  });
  return names;
}

/**
 * Installed apps having at least one component whose docker app identifier is
 * in the given folder-id list (syncthing folder ids ARE the app identifiers).
 * @param {Array} appsInstalled - List of installed apps
 * @param {string[]} folderIds - Syncthing folder ids to match
 * @returns {Array} Matching installed apps
 */
function appsMatchingFolderIds(appsInstalled, folderIds) {
  if (folderIds.length === 0) return [];
  const wanted = new Set(folderIds);
  return appsInstalled.filter(
    (installedApp) => appComponents(installedApp).some(({ appId }) => wanted.has(appId)),
  );
}

/**
 * The syncthing folder ids this node's installed apps own. A folder is owned
 * when an installed component whose primary mount carries a sync flag (g:/r:/s:)
 * maps to it - ownership is a property of the installed specification, not of
 * what any one pass managed to process.
 *
 * An app under backup or restore owns its folders like any other. It used to be
 * exempt, on the grounds that those flows deleted and rebuilt their own folder
 * configs, so a folder had to be neither kept nor re-added underneath them.
 * Neither flow deletes a folder any more - both pause it and resume it, and for
 * a restore the resume IS the propagation. Sweeping it mid-operation takes the
 * index, the peer devices and any standing safety demotion with it, and leaves
 * the resume addressing a folder that no longer exists.
 * @param {Array} appsInstalled - List of installed apps (decrypted)
 * @returns {Set<string>} Owned folder ids
 */
function syncingFolderOwnerIds(appsInstalled) {
  const ownerIds = new Set();
  appsInstalled.forEach((installedApp) => {
    appComponents(installedApp).forEach(({ appId, containerData }) => {
      const primaryContainer = (containerData ?? '').split('|')[0];
      if (requiresSyncing(getContainerDataFlags(primaryContainer))) ownerIds.add(appId);
    });
  });
  return ownerIds;
}

/**
 * An app's location records. Throws when they cannot be read, so a caller that
 * must tell "no other holder" from "unknown" can.
 * @param {string} appName
 * @returns {Promise<Array<object>>}
 */
async function readAppLocation(appName) {
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  const query = { name: appName };
  const projection = { _id: 0 };
  const results = await dbHelper.findInDatabase(database, globalAppsLocations, query, projection);
  return results || [];
}

/**
 * An app's location records, or none when they cannot be read.
 * @param {string} appName
 * @returns {Promise<Array<object>>}
 */
async function appLocation(appName) {
  try {
    return await readAppLocation(appName);
  } catch (error) {
    log.error(`Error getting app location for ${appName}: ${error.message}`);
    return [];
  }
}

/**
 * Process container data for an app component
 * This function handles both legacy apps (version <= 3) and newer apps (version > 3)
 *
 * @param {Object} params - Parameters object
 * @param {string[]} [params.electedFolderIds] Folder ids of the app's g:
 *   components, which its primary runs together.
 * @returns {Promise<boolean>} Whether the folder provably cannot take its data
 *   here, so that its app is to be removed from this node.
 */
async function processContainerData(params) {
  const {
    containerData,
    identifier,
    installedAppName,
    appSpecifications,
    component,
    localSocketAddr,
    localDeviceId,
    state,
    allFolders,
    allDevices,
    devicesConfiguration,
    devicesIds,
    folderIds,
    foldersConfiguration,
    newFoldersConfiguration,
    liveness,
    electedFolderIds = [],
    unsafeFolderIds,
    dataFoundIds,
  } = params;

  const containersData = containerData.split('|');

  // Check if syncing is required (only check primary mount - index 0)
  const primaryContainer = containersData[0];
  const primaryContainerDataFlags = getContainerDataFlags(primaryContainer);

  if (!requiresSyncing(primaryContainerDataFlags)) {
    // No syncing required for this app
    return false;
  }

  // Sync the entire appId folder (not individual mount points)
  // This ensures all subdirectories (appdata, logs, config, etc.) are synced together
  const appId = dockerService.getAppIdentifier(identifier);
  const folder = `${appsFolder}${appId}`;
  const id = appId;
  const label = appId;

  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_FOLDER_STEP, appId);

  const syncFolder = allFolders.find((x) => x.id === id);

  // The hold on the component's data is read once per folder per pass, and everything
  // below decides on that one answer. A hold that cannot be read decides nothing: the
  // folder is left as it is for the pass, and no write makes it send meanwhile.
  const holdRead = await syncthingFolderWrites.dataHoldReason(appId);
  if (holdRead === null) {
    fluxEventBus.count('syncthing:dataHold', appId, 'unknown');
    return false;
  }
  let heldFor = holdRead;

  // What a paused folder's volume holds, walked at most once in the pass.
  let pausedWalk;
  const pausedVolumeHoldsData = async () => {
    if (pausedWalk === undefined) pausedWalk = await volumeContents.volumeHoldsData(folder);
    return pausedWalk;
  };

  // Nothing reads a paused folder's index, so what its volume holds is asked of the
  // volume before any write of this pass unpauses the folder
  // (syncthingFolderWrites.judgePausedVolume). A volume found without data has the
  // component's data held from here, its folder's index still to be read; one not judged
  // stays paused, held out of the pass. A folder that sends while its data is held is
  // judged as one that is not held: its volume may have lost its data since.
  if (syncFolder?.paused && (!heldFor || HOLDS[heldFor].sends)) {
    const verdict = await syncthingFolderWrites.judgePausedVolume(appId);
    if (verdict === syncthingFolderWrites.Unpause.AS_RECEIVER) {
      heldFor = await syncthingFolderWrites.dataHoldReason(appId);
      appReconciler.enqueue(appId);
    }
    if (verdict === syncthingFolderWrites.Unpause.WAIT || heldFor === null) {
      fluxEventBus.count('syncthing:folderPass', appId, 'pausedNotJudged');
      unsafeFolderIds.add(appId);
      return false;
    }
  }

  // A paused folder held for a volume with no file, while its index could not be read,
  // has that index read before this pass decides anything of it
  // (syncthingFolderWrites.comeBackOnOwnIndex). One that lists nothing is no longer
  // held, and goes on through the pass as the paused folder it was found as. One that
  // lists data has come back without that index, and is left to the next pass, which
  // reads it afresh. One that is not read is held out of the pass.
  if (syncFolder?.paused && heldFor === DataHold.VOLUME_LOST_ITS_DATA) {
    const read = await syncthingFolderWrites.comeBackOnOwnIndex(appId).catch((error) => ({ status: 'error', data: { message: error.message } }));
    if (read) {
      heldFor = read.status === 'success' ? await syncthingFolderWrites.dataHoldReason(appId) : null;
      appReconciler.enqueue(appId);
      if (heldFor !== false) {
        if (heldFor === null) log.warn(`processContainerData - ${appId} is held while its own index is unread, and it was not read: ${read.data?.message ?? 'its hold could not be read'}`);
        fluxEventBus.count('syncthing:folderPass', appId, heldFor ? 'ownIndexDropped' : 'ownIndexUnread');
        unsafeFolderIds.add(appId);
        return false;
      }
    }
  }

  // A folder brought up alone to have its own index read, by a FluxOS that stopped
  // before it was brought back, goes on from where it stands in the write module, and
  // is held out of this pass: until then it is shared with no other holder.
  if (syncthingFolderWrites.awaitsOwnIndexRead(syncFolder) && !syncFolder.paused) {
    const finished = await syncthingFolderWrites.finishOwnIndexRead(appId).catch((error) => ({ status: 'error', data: { message: error.message } }));
    if (finished && finished.status !== 'success') log.warn(`processContainerData - ${appId} is shared with no other holder while its own index is read, and was not brought back: ${finished.data?.message}`);
    fluxEventBus.count('syncthing:folderPass', appId, 'ownIndexRead');
    unsafeFolderIds.add(appId);
    return false;
  }

  // A copy held for a lost volume asks the other holders what it still lacks, and
  // whether any of them has the data: its folder is named in what this node asks them
  // for as long as that hold stands.
  if (heldFor === DataHold.VOLUME_LOST_ITS_DATA) askedFolders.ask(appId, DataHold.VOLUME_LOST_ITS_DATA);
  else askedFolders.stopAsking(appId, DataHold.VOLUME_LOST_ITS_DATA);

  // A folder that has lost its marker is given it back only by a pass that found its
  // data (markerWaitsForData); without that it is left in error, and held out of this
  // pass, for the next to check. A paused folder's data is found on its volume, where
  // the mount check finds any folder's whose index lists data, and the folder goes on
  // paused. A volume that holds none has nothing its folder has yet to scan, and the
  // folder is unpaused without its marker: syncthing halts a folder that has none,
  // which then sends and pulls nothing, and the next pass reads what its index lists.
  // A volume that cannot be read leaves its folder paused.
  const markerWaits = syncFolder && !dataFoundIds.has(appId) && !(await hasStfolder(folder)) && await markerWaitsForData(syncFolder, heldFor);
  const markerlessPausedHoldsData = markerWaits && syncFolder.paused ? await pausedVolumeHoldsData() : null;
  if (markerWaits && markerlessPausedHoldsData !== true) {
    if (!markerNotMade.has(appId)) log.warn(`processContainerData - ${appId} has lost syncthing's marker and its data is not shown to be there; leaving the folder in error until it is`);
    markerNotMade.add(appId);
    fluxEventBus.count('syncthing:folderPass', appId, 'markerNotMade');
    unsafeFolderIds.add(appId);
    if (markerlessPausedHoldsData === false) {
      const unpaused = await syncthingFolderWrites.patchFolder(appId, { paused: false }).catch((error) => ({ status: 'error', data: { message: error.message } }));
      if (unpaused?.status !== 'success') log.warn(`processContainerData - ${appId} is paused without its marker and was not unpaused: ${unpaused?.data?.message}`);
    }
    return false;
  }
  markerNotMade.delete(appId);

  // Ensure .stfolder directory exists at appId level - refused on an
  // unmounted dir (the marker may only ever live inside the volume)
  const markerReady = await ensureStfolderExists(folder);
  if (!markerReady) {
    log.warn(`processContainerData - ${appId} volume not mounted; skipping syncthing configuration this cycle`);
    fluxEventBus.count('syncthing:folderPass', appId, 'volumeNotMounted');
    folderStates.notMounted(appId);
    return false;
  }

  // A folder syncthing holds and found without its marker is in error until it next
  // scans, which it does on its rescan interval: the scan is asked for now that the
  // marker is made, and not waited for. A paused folder scans when it is unpaused.
  if (markerReady === 'made' && syncFolder && !syncFolder.paused) {
    syncthingService.scanFolder(id).catch((error) => log.warn(`processContainerData - ${appId}: syncthing was not asked to scan after its marker was made: ${error.message}`));
  }

  // Converge the FluxOS ignore policy through syncthing's own API, which owns
  // and atomically writes .stignore. Only once syncthing knows the folder: a
  // brand-new folder had its .stignore seeded at volume creation, and an
  // existing one was configured in a prior pass and persists across restarts -
  // so this reaches every folder whose ignores predate a policy line, and skips
  // the one pass where a fresh install is not yet configured. A converged
  // folder posts nothing and triggers no rescan.
  if (syncFolder) {
    await ensureStignoreCovers(id, mountParser.getUnsyncedSubdirs(containerData), fileMounts.replicatedTopNames(mountParser.volumeMountsOf(appSpecifications, component)));
  }

  // Get and process app locations
  let locations;
  try {
    locations = await readAppLocation(installedAppName);
  } catch (error) {
    // Without its locations the folder would be shared with no peer, and the device
    // sweep would remove every peer it has: it is held out of this pass instead. What
    // this node tells its peers of the folder stays as it was: a read that failed says
    // nothing about what the volume holds.
    log.warn(`processContainerData - ${appId} locations could not be read (${error.message}); leaving the folder as it is this cycle`);
    fluxEventBus.count('syncthing:folderPass', appId, 'locationsUnread');
    unsafeFolderIds.add(appId);
    return false;
  }
  locations = sortAndFilterLocations(locations, localSocketAddr);

  // Build device configuration (parallelized internally)
  const devices = await buildDeviceConfiguration(
    locations,
    localSocketAddr,
    localDeviceId,
    state.syncthingDevicesIDCache,
    devicesConfiguration,
    devicesIds,
    allDevices,
  );

  // Create base folder configuration
  const syncthingFolder = createSyncthingFolderConfig(id, label, folder, devices);

  let cannotSync = false;

  // An s: folder sends from every holder. What set one to receive says nothing of its
  // data, so one found receiving is asked what its volume holds before anything else.
  // Without its data, the component's data is held from here. With it, the folder sends
  // again: at once when nothing recorded it as coming back, and what the app changed
  // meanwhile goes out with the rest; as soon as its own copy is whole when something
  // did, in this process or in one before it (appsRuntimeState.isComingBack). While
  // neither is established the folder is left as it stands and its
  // component is not run: a file its app wrote meanwhile is data on the volume to the
  // next look, whatever the volume had lost. The pass that sets the folder to send
  // lets the component run again.
  //
  // A paused one has no index to ask. The judge above has already held a volume without
  // data under a stopped container, so what reaches here paused is a volume that holds
  // data, or one whose container runs, and what that volume lacks is its app's doing:
  // either sends again. One that cannot be read is not established.
  let comesBackAsReceiving = false;
  if (primaryContainerDataFlags.includes('s') && syncFolder?.type === 'receiveonly') syncthingFolderWrites.foundReceiving(appId);
  if (primaryContainerDataFlags.includes('s') && syncFolder?.type === 'receiveonly' && !heldFor) {
    const pausedVolumeIsRead = async () => ((await pausedVolumeHoldsData()) !== null ? true : null);
    const holdsItsData = syncFolder.paused ? await pausedVolumeIsRead() : await volumeHoldsItsData(appId, folder);
    let progress = state.receiveOnlySyncthingAppsCache.get(appId);
    // A copy recorded as coming back by a FluxOS that ran before this one is coming
    // back still: what that process knew of it is read from the component's state.
    if (!progress) {
      let comingBack;
      try {
        comingBack = await appsRuntimeState.isComingBack(appId);
      } catch (error) {
        log.warn(`processContainerData - ${appId} receives, and whether its copy is coming back could not be read (${error.message}); leaving the folder as it is this cycle`);
        fluxEventBus.count('syncthing:folderPass', appId, 'comingBackUnread');
        unsafeFolderIds.add(appId);
        return false;
      }
      if (comingBack) {
        progress = { numberOfExecutions: 0 };
        state.receiveOnlySyncthingAppsCache.set(appId, progress);
        // and its component is kept stopped, as the pause that recorded it had it
        if (appReconciler.controllerOpinion(appId) !== 'stopped') {
          appReconciler.setControllerDesired(appId, 'stopped', 'its copy is coming back');
        }
      }
    }
    if (holdsItsData === false) {
      log.error(`processContainerData - ${appId} receives and its volume does not hold its data; its data is held until it is back from a peer`);
      // a folder whose index is dropped is left to the next pass, which reads it afresh
      if (await primaryRole.holdForLostVolume(appId)) {
        fluxEventBus.count('syncthing:folderPass', appId, 'ownIndexDropped');
        unsafeFolderIds.add(appId);
        return false;
      }
      heldFor = DataHold.VOLUME_LOST_ITS_DATA;
    } else if (progress && !progress.restarted) {
      comesBackAsReceiving = !(await ownCopyIsWhole(appId, folder));
    } else if (holdsItsData === null) {
      // said once: every call has the reconciler look at the component again
      if (appReconciler.controllerOpinion(appId) !== 'stopped') {
        appReconciler.setControllerDesired(appId, 'stopped', 'what its volume holds is not established');
      }
      fluxEventBus.count('syncthing:folderPass', appId, 'dataNotEstablished');
      unsafeFolderIds.add(appId);
      return false;
    }
  }
  // An s: folder that comes back, or whose volume lost its data, takes its data as an
  // r: folder does: from a peer that has it, its component started then and not before,
  // and it is nudged, and in the end removed, when it cannot take it. One that is being
  // handed over is decided there too, where its hand-over ends.
  const receivesFirst = comesBackAsReceiving || heldFor === DataHold.VOLUME_LOST_ITS_DATA || heldFor === DataHold.VOLUME_REPAIRED
    || heldFor === DataHold.HANDING_OVER;
  const syncFlags = receivesFirst && primaryContainerDataFlags.includes('s') ? 'r' : primaryContainerDataFlags;

  // Handle receive-only or global sync flags
  if (syncFlags.includes('r') || syncFlags.includes('g')) {
    // Read before the pass: the state machine updates the entry in place.
    const wasReady = !!state.receiveOnlySyncthingAppsCache.get(appId)?.restarted;
    // Use state machine to manage folder sync transitions
    const {
      syncthingFolder: updatedFolder, cache, skipProcessing, heldFor: heldAfterPass, cannotSync: stalled,
    } = await manageFolderSyncState({
      appId,
      identifier,
      syncFolder,
      containerDataFlags: syncFlags,
      syncthingAppsFirstRun: state.syncthingAppsFirstRun,
      receiveOnlySyncthingAppsCache: state.receiveOnlySyncthingAppsCache,
      appLocation,
      readAppLocation,
      localSocketAddr,
      syncthingFolder,
      installedAppName,
      liveness,
      electedSiblings: electedFolderIds.includes(appId) ? electedFolderIds.filter((folderId) => folderId !== appId) : [],
      heldFor,
      everyHolderWrites: comesBackAsReceiving,
    });
    // false once the pass healed it
    heldFor = heldAfterPass;
    cannotSync = stalled === true;

    // Update cache if provided
    if (cache !== null) {
      state.receiveOnlySyncthingAppsCache.set(appId, cache);
      // From here the election reads this holder as ready to take over. A
      // single-writer standby stays receiveonly, so this, not the folder type,
      // is when it becomes eligible. A holder that stops being ready is no longer
      // eligible, and its folder's health is no longer watched.
      if (cache.restarted && !wasReady) {
        fluxEventBus.publish('syncthing:folderReady', { folder: appId });
        // never rejects, and the pass has nothing to wait for in it
        sharedVolumes.recheckContainersSharing(appId);
      }
      if (!cache.restarted && wasReady) fluxEventBus.publish('syncthing:folderNotReady', { folder: appId });
    }

    // Skip processing if marked to skip
    if (skipProcessing) {
      return false;
    }

    // Update folder with state machine result
    Object.assign(syncthingFolder, updatedFolder);

    // The state machine decides an r: folder's type. A g: folder's type is its
    // primary role's (primaryRole.js): named here only for a folder syncthing
    // does not have yet, and never sent for one it has.
    if (primaryContainerDataFlags.includes('g')) {
      if (syncFolder) delete syncthingFolder.type;
      else syncthingFolder.type = primaryRole.CREATED_FOLDER_TYPE;
    }
  } else {
    // An s: folder sends from every holder, and its component runs on policy: what held
    // it while the folder could not send is over, and so is what was recorded of its
    // coming back. What a restore recorded of the folder goes with the restore's hold.
    syncthingFolder.type = 'sendreceive';
    if (!heldFor) state.receiveOnlySyncthingAppsCache.delete(appId);
    if (appReconciler.hasControllerOpinion(appId)) {
      appReconciler.clearControllerDesired(appId);
      appReconciler.enqueue(appId);
    }
  }

  // A folder whose component's data is held receives, in every mode, until the hold
  // is released; under the one hold that hands the copy over it sends (HOLDS `sends`).
  // Its type is written even for a g: folder, so one left sending is turned; one
  // already receiving is left as it is. The state machine heals every folder it ran
  // for above; an s: folder an unfinished restore holds, which it does not run for,
  // is healed here.
  if (heldFor) {
    const healedHere = !(syncFlags.includes('r') || syncFlags.includes('g'));
    if (!(healedHere && await healHeldSharedFolder(appId))) syncthingFolder.type = HOLDS[heldFor].sends ? 'sendreceive' : 'receiveonly';
  }

  // Add to tracking arrays
  folderIds.push(id);
  foldersConfiguration.push(syncthingFolder);

  // Check if folder needs update
  if (folderNeedsUpdate(syncFolder, syncthingFolder)) {
    newFoldersConfiguration.push(syncthingFolder);
  }
  return cannotSync;
}

/**
 * Whether a folder is, as syncthing holds it now, one brought up alone to have its own index read
 * (syncthingFolderWrites.awaitsOwnIndexRead).
 * @param {string} id Folder id.
 * @returns {Promise<boolean>} true as well when syncthing's folders cannot be read
 */
async function haltedForItsOwnIndexRead(id) {
  const folders = await Promise.resolve().then(() => syncthingService.getConfigFolders()).catch(() => null);
  return !Array.isArray(folders) || syncthingFolderWrites.awaitsOwnIndexRead(folders.find((folder) => folder.id === id));
}

/**
 * Has syncthing look again at the folders it put in error while their volume was away, now that
 * the volume is mounted (mountedAnew). A folder that sends is scanned only once this pass found its
 * data, as a scan publishes what is missing. One that is not looked at, that syncthing does not
 * answer for, or that is halted to have its own index read, is left for the next pass.
 * @param {object} pass
 * @param {Set<string>} pass.configuredIds The folders syncthing has.
 * @param {Set<string>} pass.unsafeFolderIds Held out of this pass.
 * @param {Set<string>} pass.dataFoundIds As checkAppFolderMounts gives it.
 * @param {function(string): boolean} pass.free Whether no operation has had the folder's app since the pass began.
 * @returns {Promise<void>}
 */
async function scanFoldersMountedAnew({
  configuredIds, unsafeFolderIds, dataFoundIds, free,
}) {
  await Promise.all(mountedAnew.ids().map(async (id) => {
    if (!configuredIds.has(id)) {
      mountedAnew.settle(id);
      return;
    }
    if (scanAsked.has(id) || unsafeFolderIds.has(id) || !free(id)) return;
    const sends = () => globalState.promotedFolderIds?.has(id);
    if (sends() && !dataFoundIds.has(id)) return;
    const status = await getFolderSyncCompletion(id);
    if (!status) return;
    if (status.state !== 'error') {
      mountedAnew.settle(id);
      return;
    }
    // Read again: the folder can have been turned to send meanwhile.
    if (sends() && !dataFoundIds.has(id)) return;
    // Halted on purpose, to have its own index read: there is nothing to scan it out of.
    if (await haltedForItsOwnIndexRead(id)) return;
    log.info(`syncthingAppsCore - ${id} is in error over a volume that is mounted again; asking syncthing to scan it`);
    fluxEventBus.count('syncthing:folderPass', id, 'scannedMountedAnew');
    scanAsked.add(id);
    // Not waited for: a scan lasts as long as the volume is large.
    syncthingService.scanFolder(id)
      .then(() => mountedAnew.settle(id))
      .catch((error) => log.warn(`syncthingAppsCore - ${id} was not scanned: ${error.message}`))
      .finally(() => scanAsked.delete(id));
  }));
}

/**
 * Processes every syncing component of an app.
 * @param {object} installedApp
 * @param {object} sharedParams What every component of the pass is processed with.
 * @returns {Promise<boolean>} Whether a folder of the app provably cannot take its
 *   data here, so that the app is to be removed from this node.
 */
async function processApp(installedApp, sharedParams) {
  const { unsafeFolderIds } = sharedParams;
  if (installedApp.version <= 3) {
    // Legacy app (version <= 3) - single containerData
    const identifier = installedApp.name;
    if (unsafeFolderIds.has(dockerService.getAppIdentifier(identifier))) return false;
    return processContainerData({
      ...sharedParams,
      containerData: installedApp.containerData,
      identifier,
      installedAppName: installedApp.name,
      appSpecifications: installedApp,
      component: installedApp,
    });
  }
  // Newer app (version > 3) - compose with multiple components
  // The folders of the app's g: components, which its primary runs together.
  const electedFolderIds = mountParser.gComponentIdentifiers(installedApp)
    .map((electedIdentifier) => dockerService.getAppIdentifier(electedIdentifier));
  let cannotSync = false;
  // eslint-disable-next-line no-restricted-syntax
  for (const installedComponent of installedApp.compose) {
    const identifier = `${installedComponent.name}_${installedApp.name}`;
    if (!unsafeFolderIds.has(dockerService.getAppIdentifier(identifier))) {
      // eslint-disable-next-line no-await-in-loop
      const componentCannotSync = await processContainerData({
        ...sharedParams,
        containerData: installedComponent.containerData,
        identifier,
        installedAppName: installedApp.name,
        appSpecifications: installedApp,
        component: installedComponent,
        electedFolderIds,
      });
      cannotSync = cannotSync || componentCannotSync;
    }
  }
  return cannotSync;
}

/**
 * Log sync state for all folders
 * @param {Array} foldersConfiguration - Array of folder configurations
 * @param {Array} allFolders - syncthing's folder configuration, read this pass
 * @returns {Promise<void>}
 */
async function logSyncState(foldersConfiguration, allFolders) {
  const typeOf = new Map(allFolders.map((folder) => [folder.id, folder.type]));
  if (!foldersConfiguration || foldersConfiguration.length === 0) {
    log.info('syncthingAppsCore - No folders to log sync state for');
    return;
  }

  log.info(`syncthingAppsCore - Logging sync state for ${foldersConfiguration.length} folders`);

  // Get sync status for all folders in parallel
  const syncStatusPromises = foldersConfiguration.map(async (folder) => {
    try {
      const {
        globalBytes = 0, inSyncBytes = 0, globalFileBytes = 0, state: syncState,
      } = await syncthingService.getDbStatusInFileBytes(folder.id);
      const syncPercentage = globalBytes > 0 ? (inSyncBytes / globalBytes) * 100 : 100;
      if ((typeOf.get(folder.id) ?? folder.type) === 'sendreceive') folderStates.published(folder.id, globalFileBytes);

      return {
        id: folder.id,
        type: typeOf.get(folder.id) ?? folder.type,
        syncPercentage,
        globalBytes,
        inSyncBytes,
        state: syncState,
      };
    } catch (error) {
      folderStates.published(folder.id, null);
      return {
        id: folder.id,
        type: typeOf.get(folder.id) ?? folder.type,
        error: error.message,
      };
    }
  });

  const syncStatuses = await Promise.all(syncStatusPromises);

  // Log each folder's sync state
  syncStatuses.forEach((status) => {
    if (status.error) {
      log.warn(`syncthingAppsCore - Folder ${status.id} (${status.type}): Error - ${status.error}`);
    } else {
      const bytesInfo = status.globalBytes > 0
        ? ` (${status.inSyncBytes}/${status.globalBytes} bytes)`
        : '';
      log.info(
        `syncthingAppsCore - Folder ${status.id} (${status.type}): `
        + `${status.syncPercentage.toFixed(2)}% synced, state: ${status.state}${bytesInfo}`,
      );
    }
  });
}

/**
 * Core function to process all installed apps and configure Syncthing
 * @param {object} state - State object
 * @param {Function} installedAppsFn - Get installed apps function
 * @param {Function} getGlobalStateFn - Get global state function
 * @returns {Promise<void>}
 */
async function syncthingAppsCore(state, installedAppsFn, getGlobalStateFn) {
  // Sync global state before checking
  getGlobalStateFn();

  // Every pass reads the installed apps: none runs while the local database does
  // not answer.
  await globalState.localDatabase.wait();

  // Early return if operations in progress
  if (state.updateSyncthingRunning || state.shutdownInProgress) {
    return;
  }

  state.updateSyncthingRunning = true;
  let syncthingInitializedSuccessfully = false;

  try {
    // Taken before anything the pass decides from is read: an app an operation
    // holds, or has taken since, is left for the next pass wherever this one acts.
    const readAt = operationRegistry.mark();
    await appsRuntimeState.storeHoldsNotStored();
    const readStands = (appName) => operationRegistry.freeSince(appName, readAt);
    // Get list of all installed apps
    const appsInstalled = await installedAppsFn();
    if (appsInstalled.status === 'error') {
      log.error('syncthingAppsCore - Failed to get installed apps');
      return;
    }

    // Decrypt enterprise apps (version 8 with encrypted content). This pass acts
    // on the specification, and an app whose spec cannot be read tells us
    // nothing about which folders it owns - so its folders are protected from
    // the sweep and its safety flags are left standing, while every app that
    // DID decrypt is managed normally. Aborting the whole pass instead would
    // stop folder registration, mount safety, promotion and error draining for
    // every app on the node, and stop publishing the writable-folder answer its
    // peers block on - for as long as one app stays unreadable.
    const decrypted = await decryptEnterpriseApps(appsInstalled.data);
    appsInstalled.data = decrypted.readable;
    const unreadableAppNames = new Set(decrypted.unreadable.map((app) => app.name));
    if (unreadableAppNames.size) {
      log.warn(`syncthingAppsCore - folders of undecryptable apps are protected this pass: ${[...unreadableAppNames].join(', ')}`);
    }
    // A folder id is the component identifier, which ends in _<appName> - and an
    // app name cannot contain an underscore - so a folder always names the app
    // that owns it, even when that app's components are unreadable.
    const ownedByUnreadableApp = (folderId) => {
      const appName = folderId.slice(folderId.lastIndexOf('_') + 1);
      return unreadableAppNames.has(appName);
    };

    // The folders installed apps own. Computed here, before any decision the
    // pass makes: the skip-gate below tells "syncthing has no such folder
    // because this component does not sync" from "an owned folder has gone
    // missing" by it, and the sweep at the end deletes by it.
    const ownerIds = syncingFolderOwnerIds(appsInstalled.data);
    const appOfFolder = new Map(appsInstalled.data
      .flatMap((installedApp) => appComponents(installedApp).map(({ appId }) => [appId, installedApp.name])));
    // The app a folder is its component's, or named for when its specification cannot be read.
    const appOf = (folderId) => appOfFolder.get(folderId) ?? folderId.slice(folderId.lastIndexOf('_') + 1);

    // Every receive-only folder of an installed app has a state before this node first
    // answers its peers below. After a restart the states start empty while the volumes
    // still hold their data, so each folder is not looked at until this pass measures it.
    appsInstalled.data.forEach((installedApp) => folderStates.installed(installedApp));

    // Get required IDs and configurations
    const localDeviceId = await syncthingService.getDeviceId();
    if (!localDeviceId) {
      log.error('syncthingAppsCore - Failed to get localDeviceId');
      return;
    }

    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddr) {
      log.error('syncthingAppsCore - Failed to get localSocketAddr');
      return;
    }

    // Get current Syncthing configuration.
    //
    // CRITICAL: validate it is loaded before proceeding. On system restart the
    // Syncthing API can be up while the config is not fully loaded, and this is
    // what stops data deletion in that window. An unreadable configuration now
    // THROWS, so it can no longer be mistaken for an empty one - an EMPTY
    // folders array is legal data, and a failed read is not an array at all.
    // Read one at a time, and in this order. What this node holds writable is
    // answered by the FOLDER configuration alone, and the peers that ask before
    // promoting a folder of their own read that answer - so a device read this
    // pass could not complete must not withhold a folder list it already has.
    // Sharing one try did exactly that: the device read throws, the pass returns,
    // and the folders published below never happen, so every peer asking is told
    // to wait for as long as the device read keeps failing.
    let allFolders;
    const writesBeforeRead = syncthingFolderWrites.mark();
    try {
      allFolders = await syncthingService.getConfigFolders();
    } catch (error) {
      if (state.syncthingAppsFirstRun) {
        log.warn('syncthingAppsCore - Syncthing configuration not ready yet on first run. Waiting for next cycle to avoid data loss.');
      } else {
        log.error(`syncthingAppsCore - Failed to get Syncthing folder configuration: ${error.message}`);
      }
      return;
    }

    if (!Array.isArray(allFolders)) {
      if (state.syncthingAppsFirstRun) {
        log.warn('syncthingAppsCore - Syncthing folder configuration not ready yet on first run. Waiting for next cycle to avoid data loss.');
      } else {
        log.error('syncthingAppsCore - Failed to get Syncthing folders configuration: malformed response');
      }
      return;
    }

    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_AFTER_FOLDER_READ);

    // A receive-only folder of an app whose spec cannot be read is one this pass
    // does not measure, so what it holds is unknown. Its folders come from
    // syncthing's own list, as the sweep below takes them.
    allFolders
      .filter((folder) => folder.type === 'receiveonly' && ownedByUnreadableApp(folder.id))
      .forEach((folder) => folderStates.specUnreadable(folder.id));

    // Publish which folders this node holds writable, for the peers that ask before
    // promoting one of their own. Recorded here rather than read on demand: the
    // answer is a byproduct of a pass the monitor already makes, so serving it costs
    // nothing, where an endpoint calling syncthing per request would be an
    // unauthenticated amplifier into it. Replaced only by a validated response, so a
    // failed read leaves the last good answer standing rather than momentarily
    // claiming this node holds nothing writable.
    const sendingFolderIds = new Set(
      allFolders.filter((folder) => folder.type === 'sendreceive').map((folder) => folder.id),
    );
    // Published as a COPY: every type written from here on updates the
    // published set as it lands (syncthingFolderWrites), while sendingFolderIds
    // stays what this pass observed at scan time. A type written after the mark
    // may be missing from the read, and is what syncthing holds.
    const writable = new Set(sendingFolderIds);
    syncthingFolderWrites.typesRecordedSince(writesBeforeRead).forEach(([folderId, type]) => {
      if (type === 'sendreceive') writable.add(folderId);
      else writable.delete(folderId);
    });
    // A folder of an app an operation has taken since the pass began stays as it
    // was last told: the operation is making or unmaking it, and tells of it itself.
    const told = globalState.promotedFolderIds;
    [...new Set([...writable, ...(told ?? [])])].filter((folderId) => !readStands(appOf(folderId))).forEach((folderId) => {
      if (told?.has(folderId)) writable.add(folderId);
      else writable.delete(folderId);
    });
    syncthingFolderWrites.publishWritable(writable);
    // Every folder the first pass reads as receiving is among those that receive from
    // here on, before any component of it can be started (appReconciler).
    if (state.syncthingAppsFirstRun) {
      allFolders.filter((folder) => folder.type === 'receiveonly' && !writable.has(folder.id))
        .forEach((folder) => syncthingFolderWrites.foundReceiving(folder.id));
    }

    let allDevices;
    try {
      allDevices = await syncthingService.getConfigDevices();
    } catch (error) {
      if (state.syncthingAppsFirstRun) {
        log.warn('syncthingAppsCore - Syncthing device configuration not ready yet on first run. Waiting for next cycle to avoid data loss.');
      } else {
        log.error(`syncthingAppsCore - Failed to get Syncthing devices configuration: ${error.message}`);
      }
      return;
    }

    if (!Array.isArray(allDevices)) {
      if (state.syncthingAppsFirstRun) {
        log.warn('syncthingAppsCore - Syncthing device configuration not ready yet on first run. Waiting for next cycle to avoid data loss.');
      } else {
        log.error('syncthingAppsCore - Failed to get Syncthing devices configuration: malformed response');
      }
      return;
    }

    // A syncthing started paused pauses every device, and nothing else resumes
    // one: the nudge resumes only the device it paused, and a device write
    // reaches only a device that is new. Resumed here, before anything in the
    // pass reads a connection; the folders stay paused until each is written.
    const pausedDeviceIds = allDevices
      .filter((device) => device.paused && device.deviceID !== localDeviceId)
      .map((device) => device.deviceID);
    if (pausedDeviceIds.length) {
      const resumed = await Promise.all(pausedDeviceIds.map((deviceId) => syncthingService.systemResume(deviceId)
        .then(() => deviceId)
        .catch((error) => {
          log.error(`syncthingAppsCore - device ${deviceId.substring(0, 7)} is paused and could not be resumed: ${error.message}`);
          return null;
        })));
      const resumedIds = resumed.filter(Boolean);
      if (resumedIds.length) {
        log.info(`syncthingAppsCore - resumed ${resumedIds.length} paused device(s)`);
        fluxEventBus.publish('syncthing:devicesResumed', { devices: resumedIds });
      }
    }

    // Syncthing itself is up and its configuration readable - that, and only
    // that, is what the first-run flag gates. It must be set before any
    // per-app work: a single app whose volume never mounts would otherwise
    // hold the flag set forever, and the flag also gates the g: primary
    // election node-wide (`masterSlaveApps`), so one broken app would stop
    // every masterSlave app on the node from ever electing.
    syncthingInitializedSuccessfully = true;

    // Mount safety is verified at decision points and in reaction to
    // syncthing's own storage signal - never as a steady-state sweep. Every
    // component installed when the process starts is owed one check (the reboot
    // case: loop mounts may not be up yet, and the check repairs them), recorded
    // by the first pass and kept until the check ends in an outcome, so a
    // component this pass gives no verdict is checked by a later one. After
    // that, a vanished mount takes the folder's .stfolder marker with it and
    // syncthing halts the folder, raising FolderErrors only when a pull of it
    // failed on a file: the flagged folders, those that send and have no marker, and
    // those syncthing runs over a path where no volume is mounted are verified here
    // (checkAppFolderMounts repairs an unmounted volume itself when the backing
    // image still exists, so a non-empty unmountedApps means repair failed too).
    // The first two are durable levels, resolved only by a
    // completed outcome below - never consumed by being read - so a pass that
    // fails mid-action leaves them standing and the next pass retries; the
    // guard does not depend on FolderErrors ever re-firing.
    const installedComponentIds = new Set(appOfFolder.keys());
    if (state.syncthingAppsFirstRun) {
      mountCheckOwed.owe(installedComponentIds);
      // Syncthing runs on while FluxOS is down, so it may have seen a volume go that has come back.
      installedComponentIds.forEach((id) => mountedAnew.note(id));
      mountCheckOwed.owe(allFolders
        .filter((folder) => folder.type === 'sendreceive' && ownedByUnreadableApp(folder.id))
        .map((folder) => folder.id));
    }
    // A component no longer installed is owed nothing. One of an app whose
    // specification cannot be read this pass is not known to be gone: it stays
    // owed, and is checked by id while its folder sends, or as a component once
    // the specification reads.
    mountCheckOwed.keepOnly((id) => installedComponentIds.has(id) || ownedByUnreadableApp(id));
    // Neither is a folder asked about, or looked at for another holder, once its
    // component is gone.
    askedFolders.keepOnly((id) => installedComponentIds.has(id) || ownedByUnreadableApp(id));
    volumeLooks.keepOnly((id) => installedComponentIds.has(id) || ownedByUnreadableApp(id));
    const pendingFolderIds = syncthingEventsConsumer.mountVerifyPendingIds();
    // No folder is given its marker back before its data is found.
    const installedFolders = allFolders.filter((folder) => installedComponentIds.has(folder.id));
    const markerLostIds = await foldersWithoutTheirMarker(installedFolders);
    // Nor is one left running over a volume that is not mounted: what its index lists
    // cannot be looked at, and it goes out to its peers as a copy that runs.
    const volumeAwayIds = await foldersOverAVolumeAway(installedFolders);
    // A folder that sends is not scanned after its volume was away before its data is found.
    const mountedAnewIds = mountedAnew.ids().filter((id) => sendingFolderIds.has(id) && installedComponentIds.has(id));
    const idsToVerify = new Set([...pendingFolderIds, ...mountCheckOwed.owedIds(), ...markerLostIds, ...volumeAwayIds, ...mountedAnewIds]);
    // What a folder that sends tells its peers is what its volume holds, and so is
    // what a folder without its marker would once it had one: both are checked
    // against the index, not only for their mount.
    const dataCheckedIds = new Set([...sendingFolderIds, ...markerLostIds]);
    const appsToVerify = appsMatchingFolderIds(appsInstalled.data, [...idsToVerify]);
    // A mount check that ended in an outcome answers both the flag and the check
    // owed since start.
    const mountCheckDone = (id) => {
      syncthingEventsConsumer.resolveMountVerify(id);
      mountCheckOwed.settle(id);
    };
    // A flagged folder no installed app carries can never be acted on -
    // resolve it rather than re-match it forever (the uninstall already
    // removed whatever the flag was protecting). An app whose spec could not
    // be read is not resolved here either: its folders still get their mount
    // verdicts below, id-derived, and the flag resolves through a completed
    // outcome like any other.
    pendingFolderIds.filter((id) => !installedComponentIds.has(id) && !ownedByUnreadableApp(id))
      .forEach((id) => syncthingEventsConsumer.resolveMountVerify(id));
    // An unreadable app's folders are protected from the sweep, not from the
    // mount check: that verdict derives entirely from the folder id, and a
    // sendreceive folder over a bad mount broadcasts its disk state whatever
    // the spec says. The folders come from syncthing's own list - the spec is
    // exactly what cannot be enumerated. The ones owed a check since start and
    // the flagged ones are verified, the same triggers the readable apps get.
    const unreadableFolderEntries = unreadableAppNames.size === 0 ? [] : allFolders
      .filter((folder) => folder.type === 'sendreceive' && ownedByUnreadableApp(folder.id))
      .filter((folder) => idsToVerify.has(folder.id))
      .map((folder) => ({ appId: folder.id, appName: folder.id.slice(folder.id.lastIndexOf('_') + 1) }));
    const { unmountedApps, verifiedSafeIds, dataFoundIds } = (appsToVerify.length > 0 || unreadableFolderEntries.length > 0)
      ? await checkAppFolderMounts(appsToVerify, dataCheckedIds, unreadableFolderEntries, readAt)
      : { unmountedApps: [], verifiedSafeIds: [], dataFoundIds: new Set() };
    // safe mount = the condition the flag exists for is gone
    verifiedSafeIds.forEach(mountCheckDone);

    // Folder ids held out of this pass. An unsafe mount is an app-level fault:
    // that app is demoted and left alone while every other app is processed
    // normally. Abandoning the whole pass instead would strand the node before
    // it ever finished initialising - the flag set above gates the g: primary
    // election node-wide, so one app whose volume can never mount would stop
    // every masterSlave app on the node from electing.
    const unsafeFolderIds = new Set();
    if (unmountedApps.length > 0) {
      const unmountedList = unmountedApps.map((app) => app.appId).join(', ');
      log.warn(`syncthingAppsCore - Holding ${unmountedApps.length} app folders out of this pass, not mounted: ${unmountedList}`);

      // Never leave an unsafe-mount folder sendreceive: the syncthing daemon
      // keeps running as configured, so an un-demoted sendreceive folder over
      // a bad mount can still broadcast its (leaked or missing) disk state to
      // the healthy peers. The demotion is patched directly, with no config
      // pre-read: a safety action must not be conditioned on a fallible read
      // whose failure silently reads as "nothing to protect" (that exact
      // silent no-op once cost a gate run). The patch is safe to repeat -
      // syncthing restarts a folder only when its config actually changed
      // (model.go CommitConfiguration diffs RequiresRestartOnly) - and a
      // folder syncthing does not know answers 404, which means "not a
      // syncthing app", not a failure. The normal receiveonly machinery
      // re-promotes once the mount is healthy.
      const unreadableIds = new Set(unreadableFolderEntries.map(({ appId }) => appId));
      const demote = async ({ appId, reason, volumeFileMissing }) => {
        if (volumeFileMissing) folderStates.volumeGone(appId);
        else folderStates.heldOut(appId);
        fluxEventBus.count('syncthing:folderPass', appId, 'mountUnsafe');
        // The container is the other writer over the bad mount, and holding it
        // asks nothing of syncthing: a component that syncs the folder, or one
        // whose spec cannot be read to say it does not, is held before the
        // demotion, whatever the demotion does.
        const held = ownerIds.has(appId) || unreadableIds.has(appId);
        // A volume found without its data has the component's data held from here,
        // before its folder is touched, and this node's index of it dropped: what the
        // index lists is not on the volume. One whose index is not dropped is set to
        // receive, and the heal drops it. A volume that is away has its folder paused
        // as well as set to receive: what it holds cannot be looked at, and a paused
        // folder is no source of its data to any peer.
        const lostItsData = reason === VOLUME_WITHOUT_ITS_DATA;
        const indexDropped = lostItsData && await primaryRole.holdForLostVolume(appId);
        // Each of the three abandons a promotion in progress as it is called, before
        // the hold is written, so the promotion cannot ask to run it after.
        let demoting;
        if (!lostItsData) demoting = primaryRole.pauseForVolumeAway(appId);
        else if (indexDropped) demoting = Promise.resolve({ status: 'success' });
        else demoting = primaryRole.demoteForSafety(appId);
        if (held) appReconciler.setControllerDesired(appId, 'stopped', `mount safety block: ${reason}`);
        const patchResponse = await demoting;
        if (patchResponse.status === 'success') {
          log.error(`syncthingAppsCore - SAFETY BLOCK: ${appId} folder over an unsafe mount (${reason}); ${lostItsData ? 'receiving' : 'paused'} and holding the container`);
          if (!held) appReconciler.setControllerDesired(appId, 'stopped', `mount safety block: ${reason}`);
          // A folder held for a lost volume re-enters the promotion machinery from
          // the start, as one paused for a volume that is away does
          // (syncthingFolderWrites.pauseForVolumeAway).
          if (lostItsData) state.receiveOnlySyncthingAppsCache.set(appId, { numberOfExecutions: 0 });
          mountCheckDone(appId);
        } else if (patchResponse.data?.code === 'ERR_BAD_REQUEST') {
          // 4xx: syncthing refused. For a component that syncs it is the folder list this
          // pass read that says why.
          if (ownerIds.has(appId) && allFolders.some((folder) => folder.id === appId)) {
            // The folder is there and was not demoted: the flag stays standing, and the
            // next pass tries again.
            log.error(`syncthingAppsCore - SAFETY BLOCK: syncthing refused to demote ${appId} over an unsafe mount (${reason}); holding the container, flag stands`);
          } else {
            // No such folder: nothing of it is sent, and the check has its outcome. For a
            // component that syncs, the level loop makes the folder again once the volume
            // is mounted, receiving, and it re-enters the promotion machinery from the start.
            if (ownerIds.has(appId)) {
              log.error(`syncthingAppsCore - SAFETY BLOCK: ${appId} is over an unsafe mount (${reason}) and syncthing has no folder for it; holding the container`);
              state.receiveOnlySyncthingAppsCache.set(appId, { numberOfExecutions: 0 });
            }
            mountCheckDone(appId);
          }
        } else {
          // transient failure: the flag stays standing and the next pass
          // retries the demotion - loudly, never silently
          log.error(`syncthingAppsCore - SAFETY BLOCK FAILED for ${appId} (${reason}): ${patchResponse.data?.message || 'unknown error'}; ${held ? 'holding the container, ' : ''}retrying next pass`);
        }
      };
      // eslint-disable-next-line no-restricted-syntax
      for (const unmounted of unmountedApps) {
        unsafeFolderIds.add(unmounted.appId);
        // eslint-disable-next-line no-await-in-loop
        await operationRegistry.pass(unmounted.appName, readAt, () => demote(unmounted));
      }
    }
    // A component still owed its check since start got no verdict this pass: an
    // operation holds its app, or its volume is being reshaped. Its folder is left
    // as it is until a pass has judged its mount.
    mountCheckOwed.owedIds().forEach((id) => unsafeFolderIds.add(id));


    // Initialize tracking arrays
    const devicesIds = [];
    const devicesConfiguration = [];
    const folderIds = [];
    const foldersConfiguration = [];
    const newFoldersConfiguration = [];

    // Peer liveness, answered once for the whole pass. Both promotion decisions
    // ask the same peers the same question, and the folder loop is sequential -
    // asked inside it, one unreachable holder costs its full timeout again for
    // every folder that elects it, and past three the pass outruns the interval
    // and the next cycle is dropped for every folder on the node. Asking the
    // whole set at once costs one timeout no matter how many folders wait on it.
    // Nothing is probed unless a folder is actually awaiting promotion.
    const liveness = createPeerFolderLiveness(localSocketAddr);
    const awaitingPromotion = appsAwaitingPromotion(
      appsInstalled.data,
      new Set(state.heldApps),
      state.receiveOnlySyncthingAppsCache,
    );
    if (awaitingPromotion.size) {
      const peerLists = await Promise.all([...awaitingPromotion].map((name) => appLocation(name)));
      await liveness.prewarm(
        peerLists.flat()
          .map((entry) => entry?.ip)
          .filter((ip) => ip && !socketAddressesMatch(ip, localSocketAddr)),
      );
    }

    // Shared parameters for processing
    const sharedParams = {
      localSocketAddr,
      liveness,
      localDeviceId,
      state,
      // the folders flagged when the pass began: the state machine re-verifies
      // exactly these on its own decision points (resolution of the flag by
      // this pass does not retract the request to look)
      allFolders,
      allDevices,
      devicesConfiguration,
      devicesIds,
      folderIds,
      foldersConfiguration,
      newFoldersConfiguration,
      unsafeFolderIds,
      dataFoundIds,
    };

    // Process all installed apps
    // eslint-disable-next-line no-restricted-syntax
    for (const installedApp of appsInstalled.data) {
      // An app an operation holds, or has taken since this pass began, is passed
      // over: the operation builds, stops or tears down the folders this would
      // configure, and what the pass read of them no longer describes them.
      // eslint-disable-next-line no-await-in-loop
      const { acted, result: cannotSync } = await operationRegistry.pass(installedApp.name, readAt, () => processApp(installedApp, sharedParams));
      if (!acted) {
        log.info(`syncthingAppsCore - an operation holds ${installedApp.name}, or has since this pass began; its folders are left this pass`);
        appComponents(installedApp).forEach(({ appId }) => fluxEventBus.count('syncthing:folderPass', appId, 'leftToOperation'));
      } else if (cannotSync) {
        // Removed once the pass on the app has ended: a removal waits for it.
        try {
          // eslint-disable-next-line no-await-in-loop
          await appUninstaller.removeAppLocally(installedApp.name, null, true, false, true);
        } catch (error) {
          log.error(`syncthingAppsCore - Failed to remove ${installedApp.name}: ${error.message}`);
        }
      }
    }

    // Remove unused folders and devices (parallelized for better performance).
    // A folder is unused when no installed syncing component owns it: the app
    // was uninstalled, or dropped the g:/r:/s: flag from its primary mount.
    // Whether this pass reached the component is a different question - a
    // component skipped for an unmounted volume, deferred by the state machine,
    // or held still for a backup or restore still owns its folder, and deleting
    // it would take syncthing's index, peer devices and any standing safety
    // demotion with it.
    const nonUsedFolders = allFolders.filter(
      (syncthingFolder) => !ownerIds.has(syncthingFolder.id)
        && !ownedByUnreadableApp(syncthingFolder.id),
    );
    allFolders
      .filter((syncthingFolder) => !ownerIds.has(syncthingFolder.id)
        && ownedByUnreadableApp(syncthingFolder.id))
      .forEach((syncthingFolder) => log.warn(`syncthingAppsCore - keeping folder ${syncthingFolder.id}: its app could not be decrypted, so ownership is unknown`));
    // An owned folder the pass never registered means its component went
    // unprocessed: the folder survives, but the skip is never silent - no
    // configuration is being applied to it until the component is reached again.
    const processedFolderIds = new Set(folderIds);
    allFolders
      .filter((syncthingFolder) => ownerIds.has(syncthingFolder.id) && !processedFolderIds.has(syncthingFolder.id))
      .forEach((syncthingFolder) => log.warn(`syncthingAppsCore - keeping folder ${syncthingFolder.id}: its component went unprocessed this pass`));
    // A peer device cannot be attributed to an app without doing that app's
    // work, so while anything is held out the device sweep stands down entirely
    // rather than delete a peer it simply never saw.
    // A device seen within UNUSED_DEVICE_KEEP_MS stays too, unless another device
    // is configured under its name - then it is not the device at that address -
    // and every device stays while when each was last seen cannot be read.
    // A device any folder lists stays as well: syncthing drops a deleted device
    // from every folder that lists it, outside the folder's writes here, and a
    // revert of a standby's changes holds the folder's devices fixed only against
    // those writes. It leaves its folders through the folder writes below, and is
    // deleted by the first pass that finds it in none.
    const deviceStats = unsafeFolderIds.size > 0 ? null : await syncthingService.getDeviceStats().catch(() => null);
    const seenRecently = (deviceID) => Date.now() - Date.parse(deviceStats?.[deviceID]?.lastSeen) < UNUSED_DEVICE_KEEP_MS;
    const nameHeldByAnother = (device) => Boolean(device.name)
      && allDevices.some((other) => other.deviceID !== device.deviceID && other.name === device.name);
    const listedInAFolder = new Set(allFolders.flatMap((folder) => (folder.devices ?? []).map(({ deviceID }) => deviceID)));
    const nonUsedDevices = !deviceStats ? [] : allDevices.filter(
      (syncthingDevice) => !devicesIds.includes(syncthingDevice.deviceID) && syncthingDevice.deviceID !== localDeviceId
        && !listedInAFolder.has(syncthingDevice.deviceID)
        && (!seenRecently(syncthingDevice.deviceID) || nameHeldByAnother(syncthingDevice)),
    );

    // Parallelize cleanup operations
    const cleanupPromises = [
      ...nonUsedFolders.map(async (folder) => {
        log.info(`syncthingAppsCore - Removing unused Syncthing folder ${folder.id}`);
        const response = await syncthingFolderWrites.deleteFolder(folder.id);
        if (response?.status !== 'success') {
          log.error(`Failed to remove folder ${folder.id}: ${response?.data?.message || 'unknown error'}`);
        }
      }),
      ...nonUsedDevices.map(async (device) => {
        log.info(`syncthingAppsCore - Removing unused Syncthing device ${device.deviceID}`);
        const response = await syncthingService.adjustConfigDevices('delete', undefined, device.deviceID);
        if (response?.status !== 'success') {
          log.error(`Failed to remove device ${device.deviceID}: ${response?.data?.message || 'unknown error'}`);
        }
      }),
    ];

    // A kept device is given the settings FluxOS configures a new one with, in
    // one write: syncthing writes back the whole device a PATCH read, so two
    // writes to one device can undo each other. It auto-accepts no folders
    // (FluxOS creates every folder itself), and it is reached over TCP alone
    // (see peerSyncthingAddresses).
    const correctedDevices = allDevices
      .filter((syncthingDevice) => syncthingDevice.deviceID !== localDeviceId && !nonUsedDevices.includes(syncthingDevice))
      .map((syncthingDevice) => {
        const patch = {};
        if (syncthingDevice.autoAcceptFolders) patch.autoAcceptFolders = false;
        const addresses = syncthingDevice.addresses ?? [];
        const tcp = addresses.filter((address) => address.startsWith('tcp://'));
        if (tcp.length && tcp.length !== addresses.length) patch.addresses = tcp;
        return { deviceID: syncthingDevice.deviceID, patch };
      })
      .filter(({ patch }) => Object.keys(patch).length);
    cleanupPromises.push(...correctedDevices.map(async ({ deviceID, patch }) => {
      const response = await syncthingService.adjustConfigDevices('patch', patch, deviceID);
      if (response?.status === 'success') {
        log.info(`syncthingAppsCore - Syncthing device ${deviceID} corrected: ${JSON.stringify(patch)}`);
      } else {
        log.error(`Failed to correct Syncthing device ${deviceID} with ${JSON.stringify(patch)}: ${response?.data?.message || 'unknown error'}`);
      }
    }));

    await Promise.all(cleanupPromises);

    // Apply new configuration. A failed apply aborts the pass loudly (outer
    // catch): the steps below reason about the configuration this was meant
    // to install, and the level loop reassembles everything next pass anyway.
    if (devicesConfiguration.length > 0) {
      messageHelper.dataOrThrow(await syncthingService.adjustConfigDevices('put', devicesConfiguration));
    }
    // A held app's folders are the operation's: a backup or restore pauses them,
    // a removal deletes them, an install creates them, and a folder this pass
    // writes would undo that (paused:false on every folder it writes). An app
    // taken after its turn in the pass has its folder in the batch, so the batch
    // is judged again here, at the write, and those folders are held back. An
    // operation takes its app synchronously before it touches a folder, so a
    // folder read as free here has not been touched yet and the operation's write
    // comes later and wins. The monitor only drops work for such an app, never
    // waits on it. A folder a crashed operation left paused belongs to no held
    // app and is un-paused normally.
    const busyFolderIds = new Set(appsInstalled.data
      .filter((installedApp) => !readStands(installedApp.name))
      .flatMap((installedApp) => appComponents(installedApp).map(({ appId }) => appId)));
    const foldersToWrite = busyFolderIds.size
      ? newFoldersConfiguration.filter((folder) => !busyFolderIds.has(folder.id))
      : newFoldersConfiguration;
    const heldForBusy = busyFolderIds.size
      ? newFoldersConfiguration.filter((folder) => busyFolderIds.has(folder.id)).map((folder) => folder.id)
      : [];

    // eslint-disable-next-line no-restricted-syntax
    for (const folder of foldersToWrite) {
      // eslint-disable-next-line no-await-in-loop
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SYNCTHING_BEFORE_FOLDER_WRITE, folder.id);
    }

    // Inert in production; the harness waits on it to know a pass reached the
    // folder write and to read what it wrote versus what it held back for a
    // held app.
    fluxEventBus.publish('syncthing:passComplete', {
      wrote: foldersToWrite.map((folder) => folder.id),
      heldForBusy,
    });

    // A folder this pass sends no type for is an existing g: folder, whose type
    // is its primary role's: only the fields the monitor owns are changed, and
    // syncthing keeps its type. Every other folder is written whole, type and all.
    const wholeFolders = foldersToWrite.filter((folder) => folder.type);
    const roleTypedFolders = foldersToWrite.filter((folder) => !folder.type);
    if (wholeFolders.length > 0) {
      messageHelper.dataOrThrow(await syncthingFolderWrites.putFolders(wholeFolders));
    }
    (await Promise.all(roleTypedFolders.map((folder) => syncthingFolderWrites.patchFolder(folder.id, folder))))
      .forEach((response) => messageHelper.dataOrThrow(response));

    // Promotions decided this pass are applied now, so the claims they made
    // become true here and nowhere earlier: masterSlaveApps starts containers
    // on designatedLeader, and a flag raised before the folder batch landed
    // would start a primary against a folder still receiveonly. A failed
    // apply threw above, so intent survives untouched for the retry pass.
    // eslint-disable-next-line no-restricted-syntax
    for (const [folderId, folderCache] of state.receiveOnlySyncthingAppsCache) {
      if (folderCache && folderCache.designationPending && readStands(appOf(folderId))) {
        folderCache.designationPending = false;
        folderCache.designatedLeader = true;
      }
    }

    // After every write of the pass: a folder it made to receive is one that receives here.
    await scanFoldersMountedAnew({
      configuredIds: new Set(allFolders.map((folder) => folder.id)),
      unsafeFolderIds,
      dataFoundIds,
      free: (id) => readStands(appOf(id)),
    });

    // Check for folder errors in parallel
    const folderErrorChecks = await Promise.all(
      foldersConfiguration.map(async (folder) => {
        const folderError = await syncthingService.getFolderIdErrors(folder.id);
        if (folderError?.status === 'success' && folderError.data.errors?.length > 0) {
          return { folder, error: folderError };
        }
        if (folderError?.status !== 'success') {
          log.warn(`Failed to check errors for folder ${folder.id}: ${folderError?.data?.message || 'malformed response'}`);
        }
        return null;
      }),
    );

    // Process folder errors sequentially (app removal requires sequential processing)
    // eslint-disable-next-line no-restricted-syntax
    for (const errorInfo of folderErrorChecks) {
      // eslint-disable-next-line no-continue
      if (!errorInfo) continue;

      const { folder, error } = errorInfo;
      log.error(`syncthingAppsCore - Errors detected on syncthing folderId:${folder.id}`);
      log.error(error);
    }

    // Log sync state every 5 minutes
    const now = Date.now();
    if (!state.lastSyncStateLogTime || (now - state.lastSyncStateLogTime >= SYNC_STATE_LOG_INTERVAL_MS)) {
      await logSyncState(foldersConfiguration, allFolders);
      state.lastSyncStateLogTime = now;
    }

    // Run health monitoring every HEALTH_CHECK_INTERVAL_MS
    // This checks for isolated nodes, connectivity issues, and takes corrective actions
    if (!state.lastHealthCheckTime || (now - state.lastHealthCheckTime >= HEALTH_CHECK_INTERVAL_MS)) {
      log.info('syncthingAppsCore - Running periodic health check');
      try {
        // The health monitor is a watchdog only: it alerts and nudges folder
        // devices - it takes no container or app-lifecycle actions
        const healthResults = await monitorFolderHealth({
          foldersConfiguration,
          folderHealthCache: state.folderHealthCache,
          state,
          receiveOnlySyncthingAppsCache: state.receiveOnlySyncthingAppsCache,
        });

        if (healthResults.actions.length > 0) {
          log.warn(`syncthingAppsCore - Health monitoring took ${healthResults.actions.length} corrective action(s)`);
          healthResults.actions.forEach((action) => {
            log.warn(`  - ${action.action.toUpperCase()} ${action.folderId}: ${action.reason} (${action.durationMinutes.toFixed(0)} min)`);
          });
        }

        state.lastHealthCheckTime = now;
      } catch (healthError) {
        log.error(`syncthingAppsCore - Health monitoring error: ${healthError.message}`);
      }
    }

  } catch (error) {
    log.error(`syncthingAppsCore - Error in sync monitoring: ${error.message}`);
    log.error(error.stack);
  } finally {
    state.updateSyncthingRunning = false;
    // Only clear first run flag if Syncthing was successfully initialized
    // This ensures we don't proceed with app processing until Syncthing is fully ready
    if (syncthingInitializedSuccessfully) {
      // An s: component waits for this before it is started (appReconciler).
      const first = state.syncthingAppsFirstRun;
      state.syncthingAppsFirstRun = false;
      if (first) appReconciler.foldersRead();
    }
  }
}

/**
 * Starts the Syncthing monitoring service with interval-based scheduling
 * Replaces the old recursive approach with a proper interval
 *
 * @param {object} state - State object
 * @param {Function} installedAppsFn - Get installed apps function
 * @param {Function} getGlobalStateFn - Get global state function
 * @returns {Object} Control object with stop() method
 */
function syncthingApps(state, installedAppsFn, getGlobalStateFn) {
  let intervalId = null;
  let isRunning = false;
  let accelerator; // assigned below; runMonitoring only executes after assignment

  const runMonitoring = async () => {
    if (isRunning) {
      log.warn('syncthingApps - Previous execution still running, skipping this iteration');
      return;
    }

    isRunning = true;
    accelerator.notePassStarted();
    try {
      await syncthingAppsCore(
        state,
        installedAppsFn,
        getGlobalStateFn,
      );
    } catch (error) {
      log.error(`syncthingApps - Unexpected error in monitoring loop: ${error.message}`);
      log.error(error.stack);
    } finally {
      isRunning = false;
      accelerator.notePassEnded();
    }
  };

  // Edge accelerator: folder events for folders the state machine is actively
  // transitioning (plus FolderErrors and resync requests) trigger an early run
  // of the SAME monitoring pass the interval drives - events never carry
  // decisions, and steady-state folder activity never accelerates anything.
  accelerator = createMonitorAccelerator({
    run: runMonitoring,
    isFolderInTransition: (folderId) => {
      const entry = state.receiveOnlySyncthingAppsCache.get(folderId);
      return Boolean(entry && !entry.restarted);
    },
    debounceMs: EARLY_EVAL_DEBOUNCE_MS,
    minGapMs: EARLY_EVAL_MIN_GAP_MS,
  });

  // Run immediately on start
  runMonitoring();

  // Then run at regular intervals (the LEVEL: ground truth, self-healing)
  intervalId = setInterval(runMonitoring, MONITOR_INTERVAL_MS);

  syncthingEventsConsumer.start({
    onFolderActivity: (folder, eventType) => accelerator.onFolderActivity(folder, eventType),
    onResync: () => accelerator.onResync(),
  });

  // Return control object for graceful shutdown
  return {
    stop: () => {
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
        accelerator.stop();
        syncthingEventsConsumer.stop();
        log.info('syncthingApps - Monitoring service stopped');
      }
    },
    isActive: () => intervalId !== null,
  };
}

module.exports = {
  syncthingApps,
};
