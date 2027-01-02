const config = require('config');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const {
  SYNCTHING_FOLDER_MARKER, SYNCTHING_IGNORE_FILE, FILE_MOUNTS_FOLDER, syncthingIgnoreLines,
} = require('../appSystem/volumeReservedNames');
const dbHelper = require('../dbHelper');
const log = require('../../lib/log');
const serviceHelper = require('../serviceHelper');
const messageHelper = require('../messageHelper');
const dockerService = require('../dockerService');
const verificationHelper = require('../verificationHelper');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
const daemonServiceUtils = require('../daemonService/daemonServiceUtils');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const networkStateService = require('../networkStateService');
const {
  extractIp, extractPort, socketAddressesMatch, ipsMatch,
} = require('../utils/socketAddressUtils');
const { collateralOutpoint } = require('../utils/nodePinning');
const fluxEventBus = require('../utils/fluxEventBus');
const { addressMoveEvents, EVENTS: ADDRESS_MOVE_EVENTS } = require('../utils/addressMoveEvents');
const { InstallOutcome } = require('../utils/installOutcome');
const appRebuild = require('./appRebuild');
const volumeResizes = require('./volumeResizes');
const sharedVolumes = require('./sharedVolumes');
const shrinkCopies = require('./shrinkCopies');
const imageReaper = require('./imageReaper');
const appSwapPoolService = require('./appSwapPoolService');
const generalService = require('../generalService');
const placementFeasibility = require('../appPlacement/placementFeasibility');
const hwRequirements = require('../appRequirements/hwRequirements');
const upnpd = require('../upnpd');
const {
  localAppsInformation,
  globalAppsInformation,
  globalAppsMessages,
  globalAppsLocations,
  appsFolder,
  appVolumesPath,
  APP_VOLUME_MOUNT_OPTIONS,
} = require('../utils/appConstants');
const { specificationFormatter } = require('../utils/appSpecHelpers');
const { compareInstanceSeniority } = require('../utils/instanceOrdering');
const { checkAndDecryptAppSpecs, withoutEnterpriseSecrets } = require('../utils/enterpriseHelper');
const { verifyEncryptedSpec } = require('../utils/enterpriseSpec');
const volumeService = require('../utils/volumeService');
const volumeTurn = require('../utils/volumeTurn');
const { requirePlainDirectories, requireRegularFile } = require('../utils/plainPaths');
const volumeTopLevel = require('../appSystem/volumeTopLevel');
const fileMounts = require('../appSystem/fileMounts');
const volumeExecutor = require('../appSystem/volumeExecutor');
const volumeArchive = require('../appSystem/volumeArchive');
const { isInForce, registeredByAnotherAfterTerm } = require('../utils/appMessageChain');
const { sameSigningIdentity } = require('../signatureVerifier');
const mountParser = require('../utils/mountParser');
const appReconciler = require('../appMonitoring/appReconciler');
const syncthingFolderWrites = require('../appMonitoring/syncthingFolderWrites');
const primaryRole = require('./primaryRole');
const leavingCopy = require('./leavingCopy');
const handbackTurns = require('../utils/handbackTurns');
const unrunnableSpecifications = require('./unrunnableSpecifications');
const runnableHere = require('./runnableHere');
const primaryRoleChanges = require('./primaryRoleChanges');
const { createPeerFolderLiveness } = require('../appMonitoring/peerFolderLiveness');
const {
  PeerComponent, peerComponentState, componentStateOnPeers, componentStateOnOtherHolders, peerUndecided, holdersThatCanStart,
} = require('../appMonitoring/peerComponent');
const syncthingFolderStateMachine = require('../appMonitoring/syncthingFolderStateMachine');
const strandedIndex = require('../appMonitoring/strandedIndex');
const syncthingServiceModule = require('../syncthingService');
const registryManagerModule = require('../appDatabase/registryManager');
const { getContainerDataFlags, requiresSyncing } = require('../appMonitoring/syncthingMonitorHelpers');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { HOLDS } = require('../appManagement/dataHolds');
const { stopAppMonitoring } = require('../appManagement/appInspector');
const { decryptEnterpriseApps } = require('../appQuery/appQueryService');
const globalState = require('../utils/globalState');
const operationRegistry = require('../utils/operationRegistry');
const installedSpecRecord = require('./installedSpecRecord');
const fluxosTrial = require('../utils/fluxosTrial');
const folderStates = require('../appMonitoring/folderStates');
const mountCheckOwed = require('../appMonitoring/mountCheckOwed');
const appNetworkLinker = require('./appNetworkLinker');
const { Privilege, authOf } = require('../utils/privileges');
const { AsyncLock } = require('../utils/asyncLock');
const unpaidAdmission = require('../appMessaging/unpaidAdmission');
const admissionQuorum = require('../appMessaging/admissionQuorum');
const { RemovalOutcome } = require('../utils/removalOutcome');
const { callerAddress } = require('../utils/apiSocket');

const isArcane = Boolean(process.env.FLUXOS_PATH);

// Held for the whole give-up pass. The block scanner starts the pass without
// awaiting it, so a pass still running when the next one is due would otherwise
// run beside it, both deciding against the same installed-app list: two
// departures, or a second removal refused by the first's lock.
const giveUpPassLock = new AsyncLock();
// What one app's hand-back did: an action ends the give-up pass, as the pass acts once.
const ACTED = 'acted';
const NOT_ACTED = 'notActed';

// Master/slave app tracking
const mastersRunningGSyncthingApps = new Map();
// When the election last reached a CONCLUSIVE verdict for an identifier: FDM
// answered, and either named a primary or named none. An absent or stale entry
// means the election is not running - it returns early before it reaches any
// app while syncthing's first-run mount-safety is outstanding, while syncthing
// is unhealthy, and per app whenever FDM cannot be reached - and "the election
// is not running" must not be readable as "there is no primary here".
//
// Without this the presence of an entry in mastersRunningGSyncthingApps is the
// only evidence there is, and its absence carries two opposite meanings at
// once.
const primaryElectionCheckedAt = new Map();
// Consecutive passes on which the safety gate has refused to give up an app,
// keyed by name. A first refusal is the gate working and says nothing; the
// twentieth is a node that cannot establish something it needs and has not been
// able to for hours. Those two are indistinguishable at info level, and the
// giveUp:safety event does not close the gap - fluxEventBus is disabled on a
// real node (config.testEventStream is false), so the event exists for the
// harness and nothing reads it in production.
//
// Counted rather than timed because the pass is the unit: it is what re-asks
// the question, and how long it has been stuck is only meaningful in passes.
const giveUpRefusals = new Map();
// About four hours of block passes at the production cadence - long enough that
// a folder mid-resync, a peer rebooting or a load balancer blipping has been
// and gone, short enough to still be the same day.
const REFUSALS_BEFORE_ESCALATING = 12;

// Components this node has stopped in order to hand their app back, mapped to
// the turn it stood down in. An evacuating node that is the elected primary
// cannot leave while it is the one writing to the volume, so it stops writing
// on one pass of a turn it owns and removes on a later pass of a turn it owns,
// by which time the ordinary election has given the role to a peer. Every pass
// is judged against the turn, so the removal can land in no other holder's turn.
//
// THIS IS ALSO WHAT KEEPS THE COMPONENT STOPPED. masterSlaveApps runs every
// 30s and would otherwise see the component not running here, clear this node's
// own stale primary record, find no peer running it yet, and start it straight
// back up - undoing the stand-down within one election cycle, every cycle. It
// is read there as a "not a candidate right now" filter, which is the whole
// mechanism: no new wire state, no negotiation, just this node declining to
// stand for an office it is trying to leave.
//
// A stood-down component is released, and this node becomes electable again,
// once it has owned a whole turn since standing down without the app leaving,
// or once the node stops evacuating. The alternative is an app
// that is stopped here AND not running anywhere else, which is worse than the
// stuck-but-serving state the stand-down exists to fix. On release the entry is
// simply dropped: masterSlaveApps then clears this node's stale primary record
// and the normal paths restart the component wherever it belongs.
const standingDown = new Map();

/**
 * The app a stood-down component identifier belongs to.
 * @param {string} identifier `component_app`, or the app name for a single-component app.
 * @returns {string}
 */
function standDownOwner(identifier) {
  return identifier.includes('_') ? identifier.slice(identifier.indexOf('_') + 1) : identifier;
}
// Ten election cycles. Derived from the election's own cadence rather than
// written as its own number, so it stays in the same proportion to the pass
// that refreshes it at every scale - the harness compresses masterSlaveApps by
// 10x and this follows exactly, instead of being a constant that silently
// becomes hundreds of cycles under compression.
const PRIMARY_ELECTION_STALE_MS = (config.fluxapps.masterSlaveIntervalMs ?? 30 * 1000) * 10;
const timeTostartNewMasterApp = new Map();

/**
 * The full socket address of the primary FDM names by IP: the app's holder at
 * that IP, at the address it answers on now. The IP as FDM gave it when the
 * registry cannot be read.
 * @param {string} appName Global app name.
 * @param {string} ip The primary FDM names.
 * @returns {Promise<string>}
 */
async function fdmPrimaryAddress(appName, ip) {
  try {
    return await registryManagerModule.primaryAddressOf(appName, ip);
  } catch (error) {
    log.warn(`masterSlaveApps: the holder FDM names at ${ip} for app:${appName} cannot be looked up: ${error.message}`);
    return ip;
  }
}

/**
 * Carry each remembered primary at the address a move left to where the node is
 * now, so the election asks it - and looks up its syncthing device - where it
 * answers. A row of the app still at the old address once the move is applied
 * was reported after it, by whichever node holds that address now, and the
 * primary remembered there stays.
 * @param {{from: string, to: string}} move A move applied to the location table.
 * @returns {Promise<void>}
 */
async function followMovedPrimaries({ from, to }) {
  // eslint-disable-next-line no-restricted-syntax
  for (const [identifier, remembered] of mastersRunningGSyncthingApps) {
    if (!socketAddressesMatch(remembered, from) || socketAddressesMatch(remembered, to)) continue;
    const appName = identifier.split('_')[1] || identifier;
    try {
      // eslint-disable-next-line no-await-in-loop
      const rows = await registryManagerModule.appLocation(appName);
      if (rows.some((row) => socketAddressesMatch(row.ip, from))) continue;
    } catch (error) {
      log.warn(`masterSlaveApps: whether the previous primary of ${identifier} at ${from} moved cannot be read: ${error.message}`);
      continue;
    }
    if (socketAddressesMatch(mastersRunningGSyncthingApps.get(identifier), from)) {
      mastersRunningGSyncthingApps.set(identifier, to);
      log.info(`masterSlaveApps: previous primary of ${identifier} moved from ${from} to ${to} - following it`);
    }
  }
}
addressMoveEvents.on(ADDRESS_MOVE_EVENTS.APPLIED, followMovedPrimaries);
// Components already reported as operator-stopped, so the exclusion is announced
// on entry (and again after a restart) instead of every 30s cycle. An operator
// stop is durable in the DB, so without a line here a g: app sits unelected
// indefinitely with the election loop emitting nothing at all - indistinguishable
// in the logs from a loop that has died, which is exactly how it has been
// misread. Cleared when the lock lifts so a later stop announces again.
const operatorStoppedNoted = new Set();

// The directories a restore may read an archive from, and so the only values
// its `type` may take. It names a directory inside the app's volume and reaches
// a shell through tar, so an unrecognised one is refused rather than
// interpolated. Matches the three prefixes backupRestoreService's path
// validation accepts.
const RESTORE_TYPES = ['local', 'remote', 'upload'];

// Promisified functions

/**
 * Runs a command as root via execFile (no shell, args passed as params) and
 * throws on failure, preserving the throw-to-cleanup flow of volume
 * construction.
 * @param {string} cmd Binary to run.
 * @param {string[]} params Arguments.
 * @returns {Promise<void>}
 */
async function execAsRoot(cmd, params) {
  const result = await serviceHelper.runCommand(cmd, { runAsRoot: true, params });
  if (result.error) throw result.error;
}

// We need to avoid circular dependency, so we'll implement getInstalledAppsForDocker locally
// eslint-disable-next-line no-unused-vars
function getInstalledAppsForDocker() {
  try {
    return dockerService.dockerListContainers({
      all: true,
      filters: { name: [config.fluxapps.appNamePrefix] },
    });
  } catch (error) {
    log.error('Error getting installed apps:', error);
    return [];
  }
}

// Get installed apps from database
async function getInstalledAppsFromDb() {
  try {
    const dbopen = dbHelper.databaseConnection();
    const appsDatabase = dbopen.db(config.database.appslocal.database);
    const appsQuery = {};
    const appsProjection = {
      projection: { _id: 0 },
    };
    const apps = await dbHelper.findInDatabase(appsDatabase, localAppsInformation, appsQuery, appsProjection);
    return messageHelper.createDataMessage(apps);
  } catch (error) {
    log.error(error);
    return messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
  }
}

/**
 * The registry row of `appName`, or null when it has none. Rejects when the
 * registry cannot be read.
 * @param {string} appName
 * @returns {Promise<object|null>}
 */
async function getStrictApplicationSpecifications(appName) {
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);

  const query = { name: appName };
  const projection = {
    projection: {
      _id: 0,
    },
  };
  return dbHelper.findOneInDatabase(database, globalAppsInformation, query, projection);
}

/**
 * Get the FDM index based on app name first letter (distributes across 4 servers)
 * @param {string} appName - Application name
 * @returns {number} FDM index (1-4)
 */
function getFdmIndex(appName) {
  const firstLetter = appName.substring(0, 1).toLowerCase();
  if (firstLetter.match(/[h-n]/)) {
    return 2;
  }
  if (firstLetter.match(/[o-u]/)) {
    return 3;
  }
  if (firstLetter.match(/[v-z]/)) {
    return 4;
  }
  return 1; // a-g or any other character
}

/**
 * Get master IP for an app from FDM using the /appips endpoint.
 * Tries EU, USA, and ASIA FDM servers in order until one succeeds.
 * @param {string} appName - Application name
 * @param {Object} axiosOptions - Axios request options
 * @returns {Promise<{ip: string|null, fdmOk: boolean}>} The master IP (FDM returns a bare IP;
 *   compare it with ipsMatch, which ignores the port), and whether any region answered.
 *   A null ip with fdmOk true is FDM saying this app has no primary yet; fdmOk false is
 *   no region having said anything. The election acts on those two facts differently.
 */
async function getMasterIpFromFdm(appName, axiosOptions) {
  const fdmIndex = getFdmIndex(appName);
  const fdmRegions = [
    { name: 'EU', baseUrl: `http://fdm-fn-1-${fdmIndex}.runonflux.io:16130` },
    { name: 'USA', baseUrl: `http://fdm-usa-1-${fdmIndex}.runonflux.io:16130` },
    { name: 'ASIA', baseUrl: `http://fdm-sg-1-${fdmIndex}.runonflux.io:16130` },
  ];

  // A region has answered when it gave a verdict about this app: a success body,
  // or a 404 saying FDM holds no record of it. A 503 is FDM reporting itself as
  // not ready to answer, and a body that is not success is not a verdict either -
  // neither one tells us whether a primary exists, so neither may pass for one.
  let answered = false;

  for (const region of fdmRegions) {
    try {
      const url = `${region.baseUrl}/appips/${appName}`;
      // eslint-disable-next-line no-await-in-loop
      const response = await serviceHelper.axiosGet(url, axiosOptions);

      if (response.data && response.data.status === 'success' && response.data.data) {
        answered = true;
        const { ips } = response.data.data;
        if (ips && ips.length > 0) {
          const ip = extractIp(ips[0]);
          log.debug(`getMasterIpFromFdm: Got IP ${ip} for app ${appName} from ${region.name} FDM`);
          return { ip, fdmOk: true };
        }
      }
      // No IPs returned from this region, try next
      log.debug(`getMasterIpFromFdm: No IPs returned from ${region.name} FDM for app ${appName}`);
    } catch (error) {
      if (error.response && error.response.status === 404) {
        // FDM holds no record of the app. That is an answer, and it is the answer a
        // g: app gets before its first primary is ever elected - standing down on it
        // would leave a newly deployed app waiting for a primary FDM cannot name.
        answered = true;
        log.debug(`getMasterIpFromFdm: App ${appName} not found in ${region.name} FDM`);
      } else if (error.response && error.response.status === 503) {
        // Starting up - it is not answering yet, so it has told us nothing.
        log.debug(`getMasterIpFromFdm: ${region.name} FDM service starting up for app ${appName}`);
      } else {
        log.error(`getMasterIpFromFdm: Failed to reach ${region.name} FDM for app ${appName}: ${error.message}`);
      }
      // Continue to next region
    }
  }

  // No region named a primary. Whether that is because they said there is none
  // or because none of them answered is the distinction fdmOk carries.
  return { ip: null, fdmOk: answered };
}

/**
 * Find and restore non-enterprise app specifications for proper removal.
 * When local DB has encrypted enterprise specs (compose: []), we need the last non-enterprise
 * version from permanent messages to get port/container info for proper cleanup.
 * @param {Object} installedApp - The installed app object from local database
 * @returns {Promise<Object|null>} App specifications to use for removal, or null if local specs are usable or no non-enterprise version found
 */
async function findAndRestoreNonEnterpriseSpecs(installedApp) {
  // If compose array has data, we can use the local specs directly
  if (!installedApp.compose || installedApp.compose.length > 0) {
    return installedApp;
  }

  log.info(`Local DB has encrypted specs for ${installedApp.name}, searching for last non-enterprise version in permanent messages`);

  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);

  const query = {
    'appSpecifications.name': installedApp.name,
    type: { $in: ['fluxappregister', 'fluxappupdate'] },
  };
  const projection = {
    projection: {
      _id: 0,
      appSpecifications: 1,
      hash: 1,
      height: 1,
    },
    sort: { height: -1 }, // Sort descending (newest first)
  };

  const permanentMessages = await dbHelper.findInDatabase(database, globalAppsMessages, query, projection);

  if (!permanentMessages || permanentMessages.length === 0) {
    log.error(`No permanent messages found for ${installedApp.name}`);
    return null;
  }

  // Find the first (most recent) message that is NOT enterprise
  let lastNonEnterpriseMessage = null;
  for (let i = 0; i < permanentMessages.length; i += 1) {
    const message = permanentMessages[i];
    const specs = message.appSpecifications;
    const msgIsEnterprise = Boolean(specs.version >= 8 && specs.enterprise);

    if (!msgIsEnterprise) {
      lastNonEnterpriseMessage = message;
      break;
    }
  }

  if (!lastNonEnterpriseMessage) {
    log.error(`No non-enterprise version found for ${installedApp.name} - cannot properly uninstall without port/container info. Skipping removal to avoid orphaned containers.`);
    return null;
  }

  log.info(`Found non-enterprise version for ${installedApp.name} at height ${lastNonEnterpriseMessage.height} - using for cleanup`);

  // Temporarily restore non-enterprise specs to local DB for proper cleanup
  const specsForRemoval = lastNonEnterpriseMessage.appSpecifications;
  const dbopen = dbHelper.databaseConnection();
  const appsDatabase = dbopen.db(config.database.appslocal.database);
  const appsQuery = { name: installedApp.name };
  const options = { upsert: true };
  await dbHelper.updateOneInDatabase(appsDatabase, localAppsInformation, appsQuery, { $set: specsForRemoval }, options);
  log.info(`Temporarily restored non-enterprise specs to local DB for ${installedApp.name} to enable proper port cleanup`);

  return specsForRemoval;
}

// How long after an enterprise check a database read stopped it runs again.
const ENTERPRISE_CHECK_RETRY_MS = 5 * 60 * 1000;

/**
 * Removes, on a node not running ArcaneOS, an app whose installed row is an
 * enterprise (v8+) one: its components cannot be read here, so it can neither run
 * nor be handed back. An app installed at a readable specification whose
 * registered one is enterprise runs as it is until the give-up pass hands it back.
 * Runs once at startup, and again after ENTERPRISE_CHECK_RETRY_MS while a database
 * read stops it.
 * @returns {Promise<void>} Completion status
 */
async function checkAndRemoveEnterpriseAppsOnNonArcane() {
  let unread = false;
  try {
    // Skip if running on arcaneOS
    if (isArcane) {
      log.info('Running on arcaneOS - skipping enterprise app compatibility check');
      return;
    }

    log.info('Checking for enterprise apps on non-arcaneOS node...');

    // Get installed apps from local database
    const installedAppsRes = await getInstalledAppsFromDb();
    if (installedAppsRes.status !== 'success') {
      log.error('Failed to get installed apps for enterprise check');
      unread = true;
      return;
    }

    const installedApps = installedAppsRes.data;
    if (!installedApps || installedApps.length === 0) {
      log.info('No apps installed - enterprise check complete');
      return;
    }

    // Each app's removal is sent as the app is found; the check ends once every
    // removal it sent has.
    const removals = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const installedApp of installedApps) {
      try {
        // Get current global app specifications
        // eslint-disable-next-line no-await-in-loop
        const globalSpecs = await getStrictApplicationSpecifications(installedApp.name);

        if (!globalSpecs) {
          log.warn(`No global specifications found for ${installedApp.name}`);
          // eslint-disable-next-line no-continue
          continue;
        }

        // Check if app is version 8+ and enterprise
        const isEnterprise = Boolean(globalSpecs.version >= 8 && globalSpecs.enterprise);

        if (isEnterprise && !(installedApp.version >= 8 && installedApp.enterprise)) {
          log.info(`Enterprise app ${installedApp.name} (v${globalSpecs.version}) runs here at the specification it was installed at until it is handed back`);
        } else if (isEnterprise) {
          log.warn(`Found enterprise app ${installedApp.name} (v${globalSpecs.version}) on non-arcaneOS node`);

          // Find and restore non-enterprise specs if needed
          // eslint-disable-next-line no-await-in-loop
          const specsForRemoval = await findAndRestoreNonEnterpriseSpecs(installedApp);

          if (!specsForRemoval) {
            log.error(`Cannot remove ${installedApp.name} - no non-enterprise specs available for proper cleanup`);
            // eslint-disable-next-line no-continue
            continue;
          }

          // Remove the app from the node with force and broadcast to peers
          log.warn(`REMOVAL REASON: Enterprise app v${globalSpecs.version} detected at startup on non-arcaneOS node - ${installedApp.name}`);

          // eslint-disable-next-line global-require
          const appUninstaller = require('./appUninstaller');

          removals.push({ name: installedApp.name, removal: appUninstaller.removeAppLocally(installedApp.name, null, true, true, true) });
        }
      } catch (error) {
        log.error(`Error processing app ${installedApp.name} for enterprise check:`, error);
        if (dbHelper.isDatabaseError(error)) unread = true;
        // Continue with next app even if this one fails
      }
    }
    const settled = await Promise.allSettled(removals.map(({ removal }) => removal));
    settled.forEach((result, index) => {
      const { name } = removals[index];
      if (result.status === 'fulfilled') {
        log.info(`Enterprise app ${name} on a non-arcaneOS node: removal ${result.value}`);
        return;
      }
      log.error(`Error removing enterprise app ${name} for enterprise check:`, result.reason);
      if (dbHelper.isDatabaseError(result.reason)) unread = true;
    });

    log.info('Enterprise app compatibility check completed');
  } catch (error) {
    log.error('Error in checkAndRemoveEnterpriseAppsOnNonArcane:', error);
    if (dbHelper.isDatabaseError(error)) unread = true;
  } finally {
    if (unread) {
      log.warn(`Enterprise app compatibility check could not read every app, running again in ${ENTERPRISE_CHECK_RETRY_MS / 60000} min`);
      const timer = setTimeout(checkAndRemoveEnterpriseAppsOnNonArcane, ENTERPRISE_CHECK_RETRY_MS);
      if (timer.unref) timer.unref();
    }
  }
}

// Global state management - using globalState module instead of local variables
// These are now managed through the globalState module

/**
 * Prepares in a folder what a component's new volume holds: appdata, the
 * directories and files its other mounts name, every one of them open to any
 * container user, and for a synced component syncthing's folder marker and the
 * ignore file its first scan reads. A volume that catches up from another holder has
 * every folder its app names at its top, and no file mount: syncthing cannot make an
 * entry there, and a file made here would stand in the way of the one on its way.
 * @param {object} appSpecifications - The component's specification.
 * @param {string} appId - Its identifier.
 * @param {string} contentsDir - The folder, which must not exist.
 * @param {object} res - Response object for streaming
 * @param {object} [fullAppSpecs] - The app's specification, whose other components' mounts from this volume replicate with it.
 * @returns {Promise<void>}
 */
async function stageVolumeContents(appSpecifications, appId, contentsDir, res, fullAppSpecs = null) {
  const tell = (status) => {
    log.info({ status });
    if (res) {
      res.write(serviceHelper.ensureString({ status }));
      if (res.flush) res.flush();
    }
  };
  tell('Making application data directories and files...');
  // eslint-disable-next-line global-require
  const mountParser = require('../utils/mountParser');
  const parsedMounts = mountParser.parseContainerData(appSpecifications.containerData);
  const catchesUp = sharedVolumes.volumeIsCatchingUp(appSpecifications, appId);
  const requiredPaths = mountParser.getRequiredLocalPaths(parsedMounts).filter(({ isFile }) => !(isFile && catchesUp));

  await execAsRoot('mkdir', ['-p', path.join(contentsDir, 'appdata')]);
  await execAsRoot('chmod', ['777', contentsDir, path.join(contentsDir, 'appdata')]);
  // the node's own folders, there before the volume's top folder is fixed
  await volumeTopLevel.makeNodeFolders(contentsDir);
  // eslint-disable-next-line no-restricted-syntax
  for (const pathInfo of requiredPaths) {
    if (pathInfo.isFile) {
      // A file mount's file, in the file-mounts folder. Its name at the volume's
      // top is made when the mount is first settled (fileMounts).
      const folder = path.join(contentsDir, FILE_MOUNTS_FOLDER);
      // eslint-disable-next-line no-await-in-loop
      await execAsRoot('mkdir', ['-p', folder]);
      // eslint-disable-next-line no-await-in-loop
      await execAsRoot('touch', [path.join(folder, pathInfo.name)]);
      // eslint-disable-next-line no-await-in-loop
      await execAsRoot('chmod', ['777', folder, path.join(folder, pathInfo.name)]);
    } else if (pathInfo.name !== 'appdata') {
      const localPath = path.join(contentsDir, pathInfo.name);
      // eslint-disable-next-line no-await-in-loop
      await execAsRoot('mkdir', ['-p', localPath]);
      // eslint-disable-next-line no-await-in-loop
      await execAsRoot('chmod', ['777', localPath]);
    }
  }

  // Syncthing is configured once for the whole volume, from the primary mount's flags.
  const primaryFlags = mountParser.getPrimaryFlags(parsedMounts);
  if (catchesUp) {
    const named = mountParser.volumeMountsOf(fullAppSpecs || appSpecifications, appSpecifications);
    const folders = [...named.folders, ...(named.files.length ? [FILE_MOUNTS_FOLDER] : [])].map((name) => path.join(contentsDir, name));
    if (folders.length) {
      await execAsRoot('mkdir', ['-p', ...folders]);
      await execAsRoot('chmod', ['777', ...folders]);
    }
  }
  if (primaryFlags.includes('r') || primaryFlags.includes('g') || primaryFlags.includes('s')) {
    // The marker is inside the volume, never on the bare mountpoint: it is
    // syncthing's guard against syncing an unmounted folder.
    await execAsRoot('mkdir', ['-p', path.join(contentsDir, SYNCTHING_FOLDER_MARKER)]);
    // Present before the folder is ever handed to syncthing, because its first
    // scan indexes whatever it finds: an ml: directory populated before the
    // first converge pass would be replicated once, and unwinding that costs a
    // db/revert.
    const ignoreLines = syncthingIgnoreLines(mountParser.unsyncedSubdirsOf(parsedMounts), fileMounts.replicatedTopNames(mountParser.volumeMountsOf(fullAppSpecs || appSpecifications, appSpecifications)));
    await fs.promises.writeFile(path.join(contentsDir, SYNCTHING_IGNORE_FILE), `${ignoreLines.join('\n')}\n`);
  }
  tell('Application data directories and files created');
}

/**
 * Opens a volume image's top folder to any container user, as its other
 * folders are. mke2fs leaves it at its own default whatever the folder it was
 * filled from.
 * @param {string} imageFile - The image, not mounted.
 * @returns {Promise<void>}
 * @throws when the folder is not open afterwards.
 */
async function openVolumeRoot(imageFile) {
  // debugfs answers 0 whether or not its request took, so the mode is read back.
  await execAsRoot('debugfs', ['-w', '-R', 'set_inode_field / mode 040777', imageFile]);
  const stat = await serviceHelper.runCommand('debugfs', { runAsRoot: true, params: ['-R', 'stat /', imageFile], logError: false });
  if (!/Mode:\s+0?777\b/.test(String(stat.stdout || ''))) {
    throw new Error(`The top folder of ${imageFile} could not be opened to container users`);
  }
}

/**
 * Creates the app's volume on a disk with room for it. Whether the node can hold
 * the app is decided before this, at admission.
 * @param {object} appSpecifications - App specifications
 * @param {string} appName - Application name
 * @param {boolean} isComponent - Whether this is a component
 * @param {object} res - Response object for streaming
 * @param {object} [fullAppSpecs] - The app's specification
 * @returns {Promise<void>} Rejects, making nothing, while a container that mounts the
 *   component's volume cannot be stopped.
 */
async function createAppVolume(appSpecifications, appName, isComponent, res, fullAppSpecs = null) {
  const identifier = isComponent ? `${appSpecifications.name}_${appName}` : appName;
  const appId = dockerService.getAppIdentifier(identifier);

  // Before the disk is measured: a container still on the volume this one replaces
  // keeps that volume's space taken.
  await sharedVolumes.stopContainersSharing(appId);

  const searchSpace = {
    status: 'Searching available space...',
  };
  log.info(searchSpace);
  if (res) {
    res.write(serviceHelper.ensureString(searchSpace));
    if (res.flush) res.flush();
  }

  const okVolumes = await volumeService.placementVolumesInGib();

  // Used adds up across the volumes: each row's used is its own, and the rows
  // that would share one - a bind mount, a btrfs subvolume - are already
  // collapsed into a single row. Free space does not add up the same way, so
  // no total of it is taken: ZFS datasets in one pool each report the whole
  // pool's, and the per-volume check below needs no total anyway.
  let usedSpace = 0;
  okVolumes.forEach((volume) => {
    usedSpace += serviceHelper.ensureNumber(volume.used);
  });
  // Held back for FluxOS on top of whatever the app asks for, and no less than
  // extrahdd once the disks already account for the rest. Max 60 + 20.
  const fluxSystemReserve = config.lockedSystemResources.hdd + config.lockedSystemResources.extrahdd - usedSpace > 0 ? config.lockedSystemResources.hdd + config.lockedSystemResources.extrahdd - usedSpace : 0;
  const minSystemReserve = Math.max(config.lockedSystemResources.extrahdd, fluxSystemReserve);

  // Emptiest first, so the first that fits is the disk with the most room left
  // rather than whichever the mount table happened to name first.
  let useThisVolume = null;
  const totalVolumes = okVolumes.length;
  for (let i = 0; i < totalVolumes; i += 1) {
    if (okVolumes[i].available > appSpecifications.hdd + minSystemReserve) {
      useThisVolume = okVolumes[i];
      break;
    }
  }
  if (!useThisVolume) {
    // no useable volume has such a big space for the app
    throw new Error('Insufficient space on Flux Node. No useable volume found.');
  }

  // now we know there is a space and we have a volume we can operate with. Let's do volume magic
  const searchSpace2 = {
    status: 'Space found',
  };
  log.info(searchSpace2);
  if (res) {
    res.write(serviceHelper.ensureString(searchSpace2));
    if (res.flush) res.flush();
  }

  // The image is built whole under its build name, its contents prepared in a
  // folder beside it and written in as it is formatted, and moved to its own
  // name once finished: an image under its own name is always a finished one.
  // Until it is moved and recorded the volume is owed, so a build that stops
  // anywhere short of that is made again.
  let unfinishedFile = null;
  let contentsDir = null;
  try {
    const allocateSpace = {
      status: 'Allocating space...',
    };
    log.info(allocateSpace);
    if (res) {
      res.write(serviceHelper.ensureString(allocateSpace));
      if (res.flush) res.flush();
    }

    // volume image path: at the root of the chosen host volume, or in the
    // appvolumes directory when the root filesystem hosts it
    let volumeFile = path.join(useThisVolume.mount, `${appId}FLUXFSVOL`);
    if (useThisVolume.mount === '/') {
      await execAsRoot('mkdir', ['-p', appVolumesPath]);
      volumeFile = path.join(appVolumesPath, `${appId}FLUXFSVOL`);
    }
    unfinishedFile = volumeService.unfinishedImagePath(volumeFile);
    contentsDir = volumeService.stagedContentsPath(volumeFile);

    // A volume being created is by definition not synced, so any surviving
    // receiveOnlySyncthingAppsCache entry for this component describes a dead
    // incarnation. Left in place it lets a fresh install skip the new-install
    // receiveonly protection and read as instantly ready to become g: primary.
    // Dropped HERE rather than at function entry: the pre-flight above (df,
    // node specs, resources query, space checks) can abort with the existing
    // volume and its data untouched - and out-of-space is exactly the likely
    // population for failed recreates. Stripping the mark on an aborted
    // pre-flight would hand intact data to the not-in-cache skip /
    // second-encounter chain, which clears it. The allocation below is the
    // first act that cannot be undone.
    globalState.receiveOnlySyncthingAppsCache.delete(appId);
    // So does a decider's word that the component should run: it was said of the
    // volume being replaced, and would start it on this one before its data comes.
    appReconciler.clearControllerDesired(identifier);
    // Same dead incarnation, and this claim is published: peers rank a seed on what
    // each node says it holds, so the old volume's figures describe the one being
    // replaced and can win the election for a volume that is about to be empty.
    folderStates.recreated(appId);
    globalState.seedMarks.delete(appId);
    // An owed volume holds no data: an image under its name - one moved into
    // place and not yet recorded - is FluxOS's own, and is made again.
    if (await appsRuntimeState.isVolumeOwed(appId)) {
      await volumeTurn.hold(appId, 'volume_reshaping', async () => {
        const leftover = await volumeService.getVolumeFilePath(appId);
        if (leftover.path && !(await volumeService.isPathMounted(path.join(appsFolder, appId)))) {
          await execAsRoot('rm', ['-f', leftover.path]);
        }
      });
    }
    await appsRuntimeState.setVolumeOwed(appId);
    await volumeService.removeUnfinishedVolume(appId);
    await execAsRoot('rm', ['-rf', unfinishedFile, contentsDir]);
    await execAsRoot('fallocate', ['-l', `${appSpecifications.hdd}G`, unfinishedFile]);
    const allocateSpace2 = {
      status: 'Space allocated',
    };
    log.info(allocateSpace2);
    if (res) {
      res.write(serviceHelper.ensureString(allocateSpace2));
      if (res.flush) res.flush();
    }

    await stageVolumeContents(appSpecifications, appId, contentsDir, res, fullAppSpecs);

    const makeFilesystem = {
      status: 'Creating filesystem...',
    };
    log.info(makeFilesystem);
    if (res) {
      res.write(serviceHelper.ensureString(makeFilesystem));
      if (res.flush) res.flush();
    }
    // The filesystem is stamped with a UUID this node chooses, and the pair is
    // recorded against the component. That is what lets a later boot look the
    // image up instead of searching the disks for a filename, and what lets it
    // tell this image from a file somebody else left under the same name.
    const volumeFsUuid = crypto.randomUUID();
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.VOLUME_BEFORE_FORMAT, appName);
    await execAsRoot('mke2fs', ['-t', 'ext4', '-U', volumeFsUuid, '-d', contentsDir, unfinishedFile]);
    await openVolumeRoot(unfinishedFile);
    await execAsRoot('rm', ['-rf', contentsDir]);
    const makeFilesystem2 = {
      status: 'Filesystem created',
    };
    log.info(makeFilesystem2);
    if (res) {
      res.write(serviceHelper.ensureString(makeFilesystem2));
      if (res.flush) res.flush();
    }

    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.VOLUME_BEFORE_COMMIT, appName);
    // From the moment the volume has its own name something else could mount it.
    await volumeTurn.hold(appId, 'volume_reshaping', async () => {
      await execAsRoot('mv', ['-f', unfinishedFile, volumeFile]);
      unfinishedFile = null;
      await volumeService.recordNewVolumeImage(appId, volumeFile, volumeFsUuid);
      // a hold on its data describes the volume this one replaces
      await appsRuntimeState.releaseDataHold(appId);
      await appsRuntimeState.forgetRepair(appId);

      const makeDirectory = {
        status: 'Making directory...',
      };
      log.info(makeDirectory);
      if (res) {
        res.write(serviceHelper.ensureString(makeDirectory));
        if (res.flush) res.flush();
      }
      const appDir = path.join(appsFolder, appId);
      await execAsRoot('mkdir', ['-p', appDir]);

      // The empty bare mountpoint is locked immutable before mounting so writes
      // through it while the volume is unmounted (a syncthing pull, the
      // container bind, a stray marker creation) fail with EPERM instead of
      // silently landing on the host filesystem. The mounted volume shadows the
      // flag. Both fleet filesystems (ext4, XFS) support it, so a failure is an
      // anomaly - but the flag is defense-in-depth on top of the mount itself,
      // so it must never fail the install.
      const chattr = await serviceHelper.runCommand('chattr', { runAsRoot: true, params: ['+i', appDir], logError: false });
      if (chattr.error) {
        log.error(`createAppVolume - could not set ${appDir} immutable (unexpected on ext4/XFS): ${chattr.error.message}`);
      }

      const makeDirectory2 = {
        status: 'Directory made',
      };
      log.info(makeDirectory2);
      if (res) {
        res.write(serviceHelper.ensureString(makeDirectory2));
        if (res.flush) res.flush();
      }

      const mountingStatus = {
        status: 'Mounting volume...',
      };
      log.info(mountingStatus);
      if (res) {
        res.write(serviceHelper.ensureString(mountingStatus));
        if (res.flush) res.flush();
      }
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.VOLUME_BEFORE_MOUNT, appName);
      const mounted = await serviceHelper.runCommand('mount', {
        runAsRoot: true, hostMountNamespace: true, params: ['-o', APP_VOLUME_MOUNT_OPTIONS, volumeFile, appDir],
      });
      if (mounted.error) throw mounted.error;
      await volumeService.useDirectIo(appDir);
      await volumeService.settleMountedVolume(appDir);
    });
    const mountingStatus2 = {
      status: 'Volume mounted',
    };
    log.info(mountingStatus2);
    if (res) {
      res.write(serviceHelper.ensureString(mountingStatus2));
      if (res.flush) res.flush();
    }

    await sharedVolumes.recheckContainersSharing(appId);

    // No @reboot crontab entry: remounting after reboot is owned by FluxOS
    // itself (startup mount pass + reconciler), which re-asserts the mount as
    // desired state instead of depending on an unreconciled crontab line.
    const message = messageHelper.createSuccessMessage('Flux App volume creation completed.');
    return message;
  } catch (error) {
    // Only what was not finished is removed. A volume moved to its own name is
    // the component's, and the reconciler mounts it.
    const unfinished = [unfinishedFile, contentsDir].filter(Boolean);
    if (unfinished.length) {
      const removed = await serviceHelper.runCommand('rm', { runAsRoot: true, params: ['-rf', ...unfinished], logError: false });
      if (removed.error) log.warn(`createAppVolume - ${appId}'s unfinished volume could not be removed: ${removed.error.message}`);
    }
    throw error;
  }
}

/**
 * Creates the containers of an app, or of one of its components, on the volumes
 * they already have. A composed specification creates one per component.
 * @param {object} specificationsToInstall The app's specification, or one component's.
 * @param {string} appName
 * @param {boolean} isComponent Whether specificationsToInstall is one component.
 * @param {object} appSpecifications The whole app's specification.
 * @param {number} tier The node's tier, which picks each component's resources.
 * @param {object} [res] A response stream the caller holds.
 * @param {AbortSignal} [signal] The holding operation's signal.
 * @param {object} [options]
 * @param {boolean} [options.imagesPulled] Every image is verified and on the node
 *   already, so none is pulled again.
 * @returns {Promise<boolean>} Whether it started every container it created.
 */
async function createContainersSoft(specificationsToInstall, appName, isComponent, appSpecifications, tier, res, signal, { imagesPulled = false } = {}) {
  // eslint-disable-next-line global-require
  const appInstaller = require('./appInstaller');
  if (specificationsToInstall.version >= 4) { // version is undefined for component
    const started = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const appComponentSpecs of specificationsToInstall.compose) {
      const hddTier = `hdd${tier}`;
      const ramTier = `ram${tier}`;
      const cpuTier = `cpu${tier}`;
      appComponentSpecs.cpu = appComponentSpecs[cpuTier] || appComponentSpecs.cpu;
      appComponentSpecs.ram = appComponentSpecs[ramTier] || appComponentSpecs.ram;
      appComponentSpecs.hdd = appComponentSpecs[hddTier] || appComponentSpecs.hdd;
      // eslint-disable-next-line no-await-in-loop
      started.push(await appInstaller.installApplicationSoft(appComponentSpecs, appName, true, res, appSpecifications, { signal, imagePulled: imagesPulled }));
    }
    return started.every(Boolean);
  }
  return appInstaller.installApplicationSoft(specificationsToInstall, appName, isComponent, res, appSpecifications, { signal, imagePulled: imagesPulled });
}

/**
 * Asks the reconciler to converge an app's components after a redeploy or update
 * that did not bring them back: it recreates each from the app's row, keeps one
 * that has run here down when it cannot, and removes the app only for one that
 * never ran here. Nothing is removed here.
 *
 * A component whose container FluxOS took down did not crash: its crash-recovery
 * backoff is cleared, or a few failed tries would have it wait minutes to start.
 * @param {object} appSpecs The app's specification, as its row holds it.
 * @param {string} [componentName] One component, else every component.
 * @returns {Promise<void>}
 */
async function handToReconciler(appSpecs, componentName = null) {
  const identifiers = componentName
    ? [`${componentName}_${appSpecs.name}`]
    : await appReconciler.componentIdsOf([appSpecs]).catch((error) => {
      log.error(`handToReconciler - the components of ${appSpecs.name} could not be listed: ${error.message}`);
      return [];
    });
  for (const identifier of identifiers) {
    try {
      // eslint-disable-next-line no-await-in-loop
      if (await appsRuntimeState.isRemovedByFluxOs(identifier)) await appsRuntimeState.clearRestartLadder(identifier);
    } catch (error) {
      log.error(`handToReconciler - the restart backoff of ${identifier} was not cleared: ${error.message}`);
    }
    appReconciler.enqueue(identifier);
  }
}

/**
 * Creates one component's container on the volume it already has, for an app
 * whose row stays in place. A component that does not come back is the
 * reconciler's: nothing is removed.
 * @param {object} appSpecs The app's specification.
 * @param {object} componentSpecs The component's specification.
 * @param {object} res Response.
 * @param {object} [options]
 * @param {object} [options.parent] The operation this install is a step of.
 * @param {boolean} [options.imagePulled] The caller has verified and pulled the image already.
 * @returns {Promise<string>} One of InstallOutcome.
 */
async function softInstallComponent(appSpecs, componentSpecs, res, { parent = null, imagePulled = false } = {}) {
  await fluxosTrial.settled();
  const tell = (message) => {
    if (res) {
      res.write(serviceHelper.ensureString(message));
      if (res.flush) res.flush();
    }
  };
  const fullComponentName = `${componentSpecs.name}_${appSpecs.name}`;
  try {
    // A pending removal of the app removes whatever is installed in its place, so
    // the app takes no install until that removal has finished.
    if (globalState.departingApps.has(appSpecs.name)) {
      const rStatus = messageHelper.createErrorMessage(`Flux App ${appSpecs.name} is being removed`);
      log.error(rStatus);
      tell(rStatus);
      return InstallOutcome.BUSY;
    }
    const tier = await generalService.nodeTier().catch((error) => log.error(error));
    if (!tier) {
      const rStatus = messageHelper.createErrorMessage('Failed to get Node Tier');
      log.error(rStatus);
      tell(rStatus);
      return InstallOutcome.DECLINED;
    }
    // Room on the node for the app, reserved until the operation holding it ends;
    // an install that no longer fits touches nothing.
    try {
      await hwRequirements.admitApp(appSpecs);
    } catch (error) {
      const rStatus = messageHelper.createErrorMessage(error.message);
      log.error(rStatus);
      tell(rStatus);
      return InstallOutcome.DECLINED;
    }
    const appInstallation = { status: `Initiating Flux App component ${componentSpecs.name} installation...` };
    log.info(appInstallation);
    tell(appInstallation);
    const component = componentSpecs;
    component.cpu = component[`cpu${tier}`] || component.cpu;
    component.ram = component[`ram${tier}`] || component.ram;
    component.hdd = component[`hdd${tier}`] || component.hdd;
    const started = await createContainersSoft(component, appSpecs.name, true, appSpecs, tier, res, parent?.signal, { imagesPulled: imagePulled });

    // "launched" only when its container was started here; the line above says what starts it otherwise
    const successStatus = messageHelper.createSuccessMessage(started
      ? `Flux App component ${fullComponentName} successfully installed and launched`
      : `Flux App component ${fullComponentName} successfully installed`);
    log.info(successStatus);
    // Written, not closed: every caller is mid-stream on a response its own
    // endpoint opened.
    tell(successStatus);
    return InstallOutcome.INSTALLED;
  } catch (error) {
    const errorResponse = messageHelper.createErrorMessage(error.message || error, error.name, error.code);
    log.error(errorResponse);
    tell(errorResponse);
    // An install a removal stopped is that removal's to take down and tell.
    if (error instanceof operationRegistry.OperationPreemptedError) throw error;
    if (dbHelper.isDatabaseError(error)) {
      log.warn(`Soft install of ${fullComponentName} stopped: the database did not answer (${error.message}).`);
      return InstallOutcome.DEFERRED;
    }
    log.warn(`Soft install of ${fullComponentName} failed: ${error.message}. The app stays installed, and the reconciler recreates what is missing.`);
    await handToReconciler(appSpecs, componentSpecs.name);
    return InstallOutcome.FAILED;
  }
}

/**
 * Soft uninstall a composed application (version >= 4) by removing all its components
 * @param {object} appSpecifications - Application specifications
 * @param {string} appName - Application name
 * @param {object} res - Response object for streaming
 * @returns {Promise<void>}
 */
async function softUninstallComposedApp(appSpecifications, appName, res) {
  // Dynamic require to avoid circular dependency
  // eslint-disable-next-line global-require
  const appUninstaller = require('./appUninstaller');

  // Uninstall all components in reverse order
  // eslint-disable-next-line no-restricted-syntax
  for (const appComposedComponent of [...appSpecifications.compose].reverse()) {
    const appId = dockerService.getAppIdentifier(`${appComposedComponent.name}_${appSpecifications.name}`);
    // eslint-disable-next-line no-await-in-loop
    await appUninstaller.softUninstallComponent(appName, appId, appComposedComponent, res, stopAppMonitoring);
  }
}

/**
 * Soft uninstall a simple (non-composed) application
 * @param {object} appSpecifications - Application specifications
 * @param {string} appName - Application name
 * @param {string} appId - Application ID
 * @param {object} res - Response object for streaming
 * @returns {Promise<void>}
 */
async function softUninstallSimpleApp(appSpecifications, appName, appId, res) {
  // Dynamic require to avoid circular dependency
  // eslint-disable-next-line global-require
  const appUninstaller = require('./appUninstaller');

  await appUninstaller.softUninstallApplication(appName, appId, appSpecifications, res, stopAppMonitoring);
}

/**
 * Whether this node may take an app down in order to put it back.
 *
 * A redeploy is an uninstall followed by an install, so every condition deciding
 * whether the app may be installed HERE has to hold before the uninstall. Two of
 * them are read only by the installer: the network policy carries the blocked
 * repository list, and a spec's `nodes` list names the only nodes the app may run
 * on. Either one reached after the teardown leaves the app with no containers and
 * no local row, and nothing reconciles an app with no row.
 *
 * Neither tears anything down: the app is left exactly as it is and the caller
 * asks again on its own schedule. An app whose spec names other nodes runs here
 * at the specification it has until the give-up pass hands it back
 * (nodeKindShortfall), one holder at a time and only once another holds its data,
 * so the network keeps a copy while the named nodes take it.
 * @param {object} appSpecs Full app specifications, decrypted.
 * @param {object} [res] An open response stream, when the caller holds one.
 * @returns {Promise<boolean>} True when the teardown may proceed.
 */
async function mayTearDownToRebuild(appSpecs, res) {
  const report = (message) => {
    log.warn(message);
    if (res) {
      res.write(serviceHelper.ensureString(messageHelper.createWarningMessage(message)));
      if (res.flush) res.flush();
    }
  };

  // A rebuilt app starts, and boot has yet to decide whether this one may.
  if (globalState.unconfirmedApps.has(appSpecs.name)) {
    report(`${appSpecs.name} is held until this node confirms it still holds it, redeploy deferred`);
    return false;
  }

  const pin = await hwRequirements.pinState(appSpecs);
  if (pin === hwRequirements.PinState.UNKNOWN) {
    report(`Cannot establish whether ${appSpecs.name} names this node, redeploy deferred`);
    return false;
  }
  if (pin === hwRequirements.PinState.ELSEWHERE) {
    report(`${appSpecs.name} names nodes that do not include this one; it runs here as it is until it is handed back`);
    return false;
  }

  if (!globalState.policyReady) {
    report(`Network policy not yet obtained, ${appSpecs.name} left as it is`);
    return false;
  }

  return true;
}

/**
 * Sends a redeploy of the app to its manager: it runs now when the app is free,
 * or once the operation holding the app ends; a removal stops it at its next
 * step. A refused or stopped redeploy is told to the caller and ends here. Once
 * it no longer holds the app, the images its containers ran when it began go to
 * the image reaper, which removes those nothing wants.
 * @param {string} appName
 * @param {object} res - Response object, told while the redeploy waits
 * @param {function(object): Promise<*>} redeploy - The redeploy, given its operation
 * @param {object} [options]
 * @param {object} [options.parent] - The operation this redeploy is a step of
 * @param {boolean} [options.wait] - False refuses it while the app is busy, for a
 *   caller going through apps in turn, whose next round asks again
 * @returns {Promise<boolean>} Whether the redeploy ran; false when refused or stopped.
 */
async function redeployingApp(appName, res, redeploy, { parent = null, wait = true } = {}) {
  const tell = (message) => {
    log.warn(message);
    if (res) {
      res.write(serviceHelper.ensureString(messageHelper.createWarningMessage(message)));
      if (res.flush) res.flush();
    }
  };
  let replaced = [];
  async function replacing(op) {
    replaced = await imageIdsOf(appName);
    return redeploy(op);
  }
  try {
    await operationRegistry.submit(appName, 'redeploy', replacing, {
      parent,
      wait,
      owner: 'redeploy',
      onWait: ({ holder }) => {
        tell(`Waiting for the ${operationRegistry.OPERATION_NAMES[holder]} of ${appName} to finish before redeploying`);
        fluxEventBus.publish('app:operationWaiting', { appName, operation: 'redeploy', for: holder });
      },
    });
    return true;
  } catch (error) {
    if (error instanceof operationRegistry.OperationRefusedError) {
      tell(`Redeploy of ${appName} ${error.message}`);
      return false;
    }
    if (error instanceof operationRegistry.OperationPreemptedError) {
      tell(`Redeploy of ${appName} stopped: ${error.message}`);
      return false;
    }
    throw error;
  } finally {
    // a step of another operation leaves this to the operation it is a step of
    if (!parent && replaced.length) {
      await imageReaper.reclaimImages(replaced, { cause: 'redeploy', report: (message) => log.info(`imageReaper - ${message}`) })
        .catch((error) => log.error(`imageReaper - ${error.message}`));
    }
  }
}

/**
 * The ids of the images the app's containers run.
 * @param {string} appName
 * @returns {Promise<string[]>}
 */
async function imageIdsOf(appName) {
  const containers = await dockerService.getAppContainerObjects(appName).catch((error) => {
    log.warn(`${appName}: its containers could not be listed, so the images a redeploy replaces are left to the image reaper's pass: ${error.message}`);
    return [];
  });
  return [...new Set(containers.map((container) => container.ImageID).filter(Boolean))];
}

/**
 * What a soft redeploy did.
 */
const SoftRedeployOutcome = Object.freeze({
  REDEPLOYED: 'redeployed',
  // every component already runs the image its tag names; nothing was taken down
  UNCHANGED: 'unchanged',
  // the app is as it was: not this node's to rebuild now, or a step before the
  // teardown failed
  NOT_STARTED: 'notStarted',
  // a step after the teardown failed; the reconciler converges the app from its row
  FAILED: 'failed',
});

/**
 * The app's containers as the installer takes them: one per compose entry, or the
 * app itself below version 4.
 * @param {object} appSpecs
 * @returns {Array<{specs: object, isComponent: boolean, containerName: string}>}
 */
function containersOf(appSpecs) {
  if (appSpecs.version >= 4) {
    return appSpecs.compose.map((component) => ({
      specs: component,
      isComponent: true,
      containerName: dockerService.getAppIdentifier(`${component.name}_${appSpecs.name}`),
    }));
  }
  return [{ specs: appSpecs, isComponent: false, containerName: dockerService.getAppIdentifier(appSpecs.name) }];
}

/**
 * Verifies and pulls every image the app's specification names.
 * @param {object} appSpecs
 * @param {object} [res]
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
async function pullAppImages(appSpecs, res, signal) {
  // eslint-disable-next-line global-require
  const appInstaller = require('./appInstaller');
  // eslint-disable-next-line no-restricted-syntax
  for (const { specs, isComponent } of containersOf(appSpecs)) {
    operationRegistry.throwIfPreempted(signal);
    // eslint-disable-next-line no-await-in-loop
    await appInstaller.verifyAndPullImage(specs, appSpecs.name, isComponent, res, appSpecs, { signal });
  }
}

/**
 * Whether every container of the app runs the image its tag names on this node.
 * A container docker does not have is not running it. Rejects when docker does
 * not say, so nothing is taken down on a comparison that was never made.
 * @param {object} appSpecs
 * @returns {Promise<boolean>}
 */
async function runsTaggedImages(appSpecs) {
  // eslint-disable-next-line no-restricted-syntax
  for (const { specs, containerName } of containersOf(appSpecs)) {
    let match;
    try {
      // eslint-disable-next-line no-await-in-loop
      match = await dockerService.containerImageMatch(containerName, specs.repotag);
    } catch (error) {
      if (!dockerService.isContainerNotFound(error)) {
        throw new Error(`${containerName} could not be compared with ${specs.repotag}: ${error.message}`);
      }
      match = null;
    }
    if (match !== dockerService.ImageMatch.SAME) return false;
  }
  return true;
}

/**
 * The app's installed specification, decrypted, or null when this node does not
 * hold the app. Its hash and height are the row's: a redeploy that writes the row
 * writes them back. For this node's own use only: it is never answered to a
 * caller, and an enterprise app's row is written without its secrets.
 * @param {string} appName
 * @returns {Promise<object|null>}
 */
async function installedSpecification(appName) {
  const appsDatabase = dbHelper.databaseConnection().db(config.database.appslocal.database);
  const stored = await dbHelper.findOneInDatabase(appsDatabase, localAppsInformation, { name: appName }, { projection: { _id: 0 } });
  if (!stored) return null;
  const decrypted = await checkAndDecryptAppSpecs(stored);
  // the decrypted blob carries its fields as the owner's client sent them
  if (!(decrypted.version >= 8 && decrypted.enterprise)) return decrypted;
  const { hash, height } = decrypted;
  return { ...specificationFormatter(decrypted), hash, height };
}

/**
 * Runs a redeploy of the app as it is installed: its installed specification is
 * read once the redeploy holds the app. A redeploy never changes the app's
 * specification; an update does that.
 * @param {string} appName
 * @param {object} res - Response object
 * @param {function(object, object): Promise<*>} redeploy - Given the installed specification and the operation
 * @param {object} options - As redeployingApp takes them
 * @returns {Promise<boolean>} Whether the redeploy ran; false when refused or stopped.
 */
function redeployingInstalledApp(appName, res, redeploy, options) {
  return redeployingApp(appName, res, async (op) => {
    const appSpecs = await installedSpecification(appName);
    if (!appSpecs) throw new Error(`Flux App ${appName} is not installed on this node`);
    return redeploy(appSpecs, op);
  }, options);
}

/**
 * Soft redeploy: the app's containers replaced in place, at its installed
 * specification, on the volumes they have. The app stays installed throughout.
 * @param {string} appName
 * @param {object} res - Response object
 * @param {object} [options]
 * @param {object} [options.parent] - The operation this redeploy is a step of
 * @param {boolean} [options.wait] - As redeployingApp takes it
 * @returns {Promise<boolean>} Whether the redeploy ran; false when refused or stopped.
 */
async function softRedeploy(appName, res, { parent = null, wait = true } = {}) {
  return redeployingInstalledApp(appName, res, (appSpecs, op) => softRedeployApp(appSpecs, res, op), { parent, wait });
}

/**
 * A soft redeploy onto the images the app's tags name now: the app is taken down
 * only when one of them is not the image its container runs. Refused while
 * another operation holds the app.
 * @param {string} appName
 * @returns {Promise<string|null>} One of SoftRedeployOutcome, or null when refused or stopped.
 */
async function softRedeployOntoTaggedImages(appName) {
  let outcome = null;
  async function redeploy(appSpecs, op) {
    outcome = await softRedeployApp(appSpecs, null, op, { onlyIfImagesChanged: true });
  }
  if (!await redeployingInstalledApp(appName, null, redeploy, { wait: false })) return null;
  return outcome;
}

/**
 * @param {object} appSpecs The app's installed specification, decrypted.
 * @param {object} [res]
 * @param {object} op The redeploy operation holding the app.
 * @param {object} [options]
 * @param {boolean} [options.onlyIfImagesChanged] Leave the app running when every
 *   container already runs the image its tag names once the images are pulled.
 * @returns {Promise<string>} One of SoftRedeployOutcome.
 */
async function softRedeployApp(appSpecs, res, op, { onlyIfImagesChanged = false } = {}) {
  const tell = (message) => {
    if (res) {
      res.write(serviceHelper.ensureString(message));
      if (res.flush) res.flush();
    }
  };
  // Whether the teardown has begun: until it has, a failure leaves the app as it
  // was. From then the app's row stays, describing it, and whatever a failure
  // left is the reconciler's to converge from that row.
  let tornDown = false;
  try {
    if (!await mayTearDownToRebuild(appSpecs, res)) return SoftRedeployOutcome.NOT_STARTED;

    log.info('Starting softRedeploy');
    await fluxosTrial.settled();
    const tier = await generalService.nodeTier();

    // eslint-disable-next-line global-require
    const appInstaller = require('./appInstaller');
    await appInstaller.checkAppRequirements(appSpecs, false, false, false, { replacing: appSpecs.name });
    await appNetworkLinker.checkAppNetworkRequirements(appSpecs);

    // Every image is on the node before the app comes down: one that cannot be
    // had leaves the app as it was, and the app is down only to be swapped.
    await pullAppImages(appSpecs, res, op.signal);
    if (onlyIfImagesChanged && await runsTaggedImages(appSpecs)) {
      log.info(`${appSpecs.name} already runs the images its tags name; nothing redeployed`);
      return SoftRedeployOutcome.UNCHANGED;
    }

    // The app is replaced in place: its containers come down and go up again,
    // and its row describes it throughout.
    tornDown = true;
    if (appSpecs.version >= 4) {
      await softUninstallComposedApp(appSpecs, appSpecs.name, res);
    } else {
      await softUninstallSimpleApp(appSpecs, appSpecs.name, dockerService.getAppIdentifier(appSpecs.name), res);
    }
    const appRedeployResponse = messageHelper.createSuccessMessage('Application softly removed. Awaiting installation...');
    log.info(appRedeployResponse);
    tell(appRedeployResponse);
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.REDEPLOY_AFTER_TEARDOWN, appSpecs.name);

    await volumeResizes.settleWhileDown(appSpecs);
    await appInstaller.ensureAppDockerNetwork(appSpecs.name, res);
    await createContainersSoft(appSpecs, appSpecs.name, false, appSpecs, tier, res, op.signal, { imagesPulled: true });

    log.info('Application softly redeployed');
    fluxEventBus.publish('app:softRedeployed', { name: appSpecs.name, outcome: InstallOutcome.INSTALLED });
    return SoftRedeployOutcome.REDEPLOYED;
  } catch (error) {
    log.info('Error on softRedeploy');
    log.error(error);
    if (error instanceof operationRegistry.OperationPreemptedError) throw error;
    if (!tornDown) {
      const notStarted = messageHelper.createErrorMessage(
        `Soft redeploy of ${appSpecs.name} failed before the app was taken down: ${error.message}. The app is as it was.`,
      );
      log.warn(notStarted);
      tell(notStarted);
      return SoftRedeployOutcome.NOT_STARTED;
    }
    // Never removed for it: the row describes the app, and the reconciler
    // recreates from it what the redeploy did not, or removes the app by its own
    // rules when it cannot.
    const notReinstalled = messageHelper.createErrorMessage(
      `Soft redeploy of ${appSpecs.name} failed: ${error.message}. The app stays installed, and the reconciler recreates what is missing.`,
    );
    log.warn(notReinstalled);
    tell(notReinstalled);
    fluxEventBus.publish('app:softRedeployed', { name: appSpecs.name, outcome: InstallOutcome.FAILED });
    const componentIds = await appReconciler.componentIdsOf([appSpecs]).catch(() => []);
    componentIds.forEach((identifier) => appReconciler.enqueue(identifier));
    return SoftRedeployOutcome.FAILED;
  }
}

/**
 * Hard redeploy: the app removed and installed again, at its installed
 * specification, on new volumes.
 * @param {string} appName
 * @param {object} res - Response object
 * @param {object} [options]
 * @param {object} [options.parent] - The operation this redeploy is a step of
 * @param {boolean} [options.wait] - As redeployingApp takes it
 * @returns {Promise<boolean>} Whether the redeploy ran; false when refused or stopped.
 */
async function hardRedeploy(appName, res, { parent = null, wait = true } = {}) {
  return redeployingInstalledApp(appName, res, (appSpecs, op) => hardRedeployApp(appSpecs, res, op), { parent, wait });
}

async function hardRedeployApp(appSpecs, res, op) {
  try {
    if (!await mayTearDownToRebuild(appSpecs, res)) return;
    log.warn(`REMOVAL REASON: Hard redeploy initiated - ${appSpecs.name} being removed as part of hard redeploy process (hardRedeploy)`);
    const outcome = await appRebuild.rebuildApp(appSpecs, res, { parent: op });
    if (outcome !== InstallOutcome.INSTALLED) {
      const notReinstalled = messageHelper.createErrorMessage(outcome === InstallOutcome.DEFERRED
        ? `Application ${appSpecs.name} was not redeployed: the node is not ready to install yet, and the app is left as it is. Try again shortly.`
        : `Application ${appSpecs.name} was not reinstalled (${outcome})`);
      log.warn(notReinstalled);
      if (res) {
        res.write(serviceHelper.ensureString(notReinstalled));
        if (res.flush) res.flush();
      }
      return;
    }
    log.info('Application redeployed');
  } catch (error) {
    // rebuildApp settles every failure of its own, so this is a failure before it ran
    log.error(error);
    if (error instanceof operationRegistry.OperationPreemptedError) throw error;
    const notStarted = messageHelper.createErrorMessage(
      `Hard redeploy of ${appSpecs.name} failed before the app was taken down: ${error.message}`,
    );
    log.warn(notStarted);
    if (res) {
      res.write(serviceHelper.ensureString(notStarted));
      if (res.flush) res.flush();
    }
  }
}

/**
 * Soft redeploy a single component - removes and reinstalls component locally (soft)
 * @param {string} appName - Application name
 * @param {string} componentName - Component name
 * @param {object} res - Response object
 */
async function softRedeployComponent(appName, componentName, res) {
  return redeployingInstalledApp(appName, res, (appSpecs, op) => softRedeployOneComponent(appSpecs, componentName, res, op));
}

async function softRedeployOneComponent(appSpecifications, componentName, res, op) {
  // eslint-disable-next-line global-require
  const appUninstaller = require('./appUninstaller');
  // eslint-disable-next-line global-require
  const appInstaller = require('./appInstaller');
  const appName = appSpecifications.name;

  try {
    log.info(`Starting soft redeploy of component ${componentName} from app ${appName}`);

    // Asked of the whole app, and answered by handing back the whole app: a spec
    // pinned to other nodes does not belong here one component at a time.
    if (!await mayTearDownToRebuild(appSpecifications, res)) {
      return;
    }

    // Find the component in the app specs
    if (!appSpecifications.compose || appSpecifications.compose.length === 0) {
      throw new Error(`Application ${appName} is not a composed application`);
    }

    const componentSpec = appSpecifications.compose.find((comp) => comp.name === componentName);
    if (!componentSpec) {
      throw new Error(`Component ${componentName} not found in application ${appName}`);
    }

    const fullComponentName = `${componentName}_${appName}`;
    const componentAppId = dockerService.getAppIdentifier(fullComponentName);

    // Checked before the component comes down: one this node cannot take keeps running.
    await appInstaller.checkAppRequirements(appSpecifications, false, false, false, { replacing: appSpecifications.name });
    // Its image is on the node before it comes down: one that cannot be had leaves
    // it running, and it is down only to be swapped.
    await appInstaller.verifyAndPullImage(componentSpec, appName, true, res, appSpecifications, { signal: op.signal });

    // Whether softUninstallComponent ran to completion. False means the removal
    // did not FINISH, which is not the same as "it never started" - and it is the
    // only thing the forced, network-broadcast uninstall below is decided on.
    let componentRemoved = false;

    try {
      log.warn(`Beginning Soft Redeployment of component ${fullComponentName}...`);
      // Both arguments used to be wrong, and softUninstallComposedApp is the
      // reference for what they should be: the BARE app name, and the docker id
      // of the component.
      //
      // The id was passed as `null`. softUninstallComponent hands it straight to
      // appDockerStop (whose `.catch` swallowed it) and then appDockerRemove
      // (which does not), where it reached getAppIdentifier and threw on
      // `null.startsWith` before any container was looked up. So EVERY soft
      // component redeploy failed, and the catch below answered by uninstalling
      // the whole app - forced, and broadcast to the network.
      //
      // The name was passed already joined. The callee builds
      // `${component}_${appName}` from it for the monitoring key and hands it to
      // cleanupPorts, so `frontend_myapp` became `frontend_frontend_myapp`: the
      // stop targeted a monitor that does not exist and the real one kept
      // sampling a container that was gone.
      await appUninstaller.softUninstallComponent(appName, componentAppId, componentSpec, res, stopAppMonitoring);
      componentRemoved = true;
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.REDEPLOY_AFTER_TEARDOWN, appName);

      const appRedeployResponse = messageHelper.createSuccessMessage(`Component ${fullComponentName} softly removed. Awaiting installation...`);
      log.info(appRedeployResponse);
      if (res) {
        res.write(serviceHelper.ensureString(appRedeployResponse));
        if (res.flush) res.flush();
      }


      // Register component
      log.warn(`Continuing Soft Redeployment of component ${fullComponentName}...`);
      const outcome = await softInstallComponent(appSpecifications, componentSpec, res, { parent: op, imagePulled: true });
      if (outcome !== InstallOutcome.INSTALLED) {
        // The component is down and the app's row describes it: the reconciler
        // recreates it, and nothing is removed.
        await handToReconciler(appSpecifications, componentName);
        const notReinstalled = messageHelper.createErrorMessage(
          `Component ${fullComponentName} was not reinstalled (${outcome})`,
        );
        log.warn(notReinstalled);
        // Reported, even though there is nothing to undo. Returning quietly here
        // leaves the caller's stream closing on whatever the installer wrote last
        // - and on FAILED that is its teardown's "was successfuly removed", so a
        // destroyed app reads as a completed redeploy.
        if (res) {
          res.write(serviceHelper.ensureString(notReinstalled));
          if (res.flush) res.flush();
        }
        return;
      }

      log.info(`Component ${fullComponentName} softly redeployed`);
      // The only report that a SINGLE component was replaced. app:installed and
      // app:removed both speak for a whole app, so neither fires here and neither
      // could: this path leaves the app installed throughout, which is the point
      // of it. Nothing observing the node could tell a component redeploy from
      // never having been asked - which is how this endpoint failing on every
      // call went unnoticed.
      fluxEventBus.publish('app:componentRedeployed', {
        name: appName, component: componentName, identifier: fullComponentName, hard: false,
      });
    } catch (error) {
      log.error(error);
      if (error instanceof operationRegistry.OperationPreemptedError) throw error;
      if (!componentRemoved) {
        // One component's removal did not complete, and the answer to that was
        // to uninstall the WHOLE app - forced, and broadcast to the network. A
        // transient failure (the reconciler racing the removal, appDockerRemove
        // finding no container) took every other component of the app with it.
        // Whatever state the removal did reach, the reconciler converges it: a
        // container it left behind is recreated, one it left running is kept.
        // The throw is what tells the caller, and redeployComponentAPI answers
        // on it.
        log.warn(`Soft redeploy of ${fullComponentName} failed during removal: ${error.message}. `
          + 'No forced uninstall - the app is not known to be down, and convergence is left to the reconciler.');
        throw error;
      }
      // The component is down and the app's row describes it: the reconciler
      // recreates it, and nothing is removed.
      log.warn(`Component ${fullComponentName} was not reinstalled: ${error.message}. The app stays installed, and the reconciler recreates what is missing.`);
      await handToReconciler(appSpecifications, componentName);
      throw error;
    }
  } catch (error) {
    log.error('Error on softRedeployComponent');
    log.error(error);
    throw error;
  }
}

/**
 * Hard redeploy a single component - removes and reinstalls component locally (hard)
 * @param {string} appName - Application name
 * @param {string} componentName - Component name
 * @param {object} res - Response object
 */
async function hardRedeployComponent(appName, componentName, res) {
  return redeployingInstalledApp(appName, res, (appSpecs, op) => hardRedeployOneComponent(appSpecs, componentName, res, op));
}

async function hardRedeployOneComponent(appSpecifications, componentName, res, op) {
  // eslint-disable-next-line global-require
  const appUninstaller = require('./appUninstaller');
  // eslint-disable-next-line global-require
  const appInstaller = require('./appInstaller');
  const appName = appSpecifications.name;

  // Removed and installed again, and every install waits until the node knows whether it maps its
  // ports through UPnP: until then the component is left running.
  if (!upnpd.upnpKnown()) {
    const notReady = messageHelper.createErrorMessage(
      `Component ${componentName}_${appName} was not redeployed: the node is not ready to install yet, and the component is left as it is. Try again shortly.`,
    );
    log.warn(notReady);
    if (res) {
      res.write(serviceHelper.ensureString(notReady));
      if (res.flush) res.flush();
    }
    return;
  }

  try {
    log.info(`Starting hard redeploy of component ${componentName} from app ${appName}`);

    // Asked of the whole app, and answered by handing back the whole app: a spec
    // pinned to other nodes does not belong here one component at a time.
    if (!await mayTearDownToRebuild(appSpecifications, res)) {
      return;
    }

    // Find the component in the app specs
    if (!appSpecifications.compose || appSpecifications.compose.length === 0) {
      throw new Error(`Application ${appName} is not a composed application`);
    }

    const componentSpec = appSpecifications.compose.find((comp) => comp.name === componentName);
    if (!componentSpec) {
      throw new Error(`Component ${componentName} not found in application ${appName}`);
    }

    const fullComponentName = `${componentName}_${appName}`;

    // Checked before the component and its data come down: one this node cannot
    // take keeps running on its data.
    await appInstaller.checkAppRequirements(appSpecifications, false, false, false, { replacing: appSpecifications.name });
    // Its image is on the node before it and its data come down: one that cannot be
    // had leaves it running on its data.
    await appInstaller.verifyAndPullImage(componentSpec, appName, true, res, appSpecifications, { signal: op.signal });

    // Same decision as the soft path: whether hardUninstallComponent finished is
    // the only thing the forced, network-broadcast uninstall below is decided on.
    let componentRemoved = false;

    try {
      log.warn(`Beginning Hard Redeployment of component ${fullComponentName}...`);
      log.warn(`REMOVAL REASON: Hard redeploy initiated - ${fullComponentName} being removed as part of hard redeploy process (hardRedeployComponent)`);

      // same contract as the soft path above: bare app name, real docker id. Owed
      // a new volume: a reinstall that does not finish leaves it to the
      // reconciler, which installs it on one.
      await appUninstaller.hardUninstallComponent(appName, dockerService.getAppIdentifier(fullComponentName), componentSpec, res, stopAppMonitoring, false, { owesVolume: true });
      componentRemoved = true;

      const appRedeployResponse = messageHelper.createSuccessMessage(`Component ${fullComponentName} removed. Awaiting installation...`);
      log.info(appRedeployResponse);
      if (res) {
        res.write(serviceHelper.ensureString(appRedeployResponse));
        if (res.flush) res.flush();
      }


      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.REDEPLOY_AFTER_TEARDOWN, appName);
      // Register component
      log.warn(`Continuing Hard Redeployment of component ${fullComponentName}...`);
      const outcome = await appInstaller.registerAppLocally(appSpecifications, componentSpec, res, false, { parent: op, imagePulled: true });
      if (outcome !== InstallOutcome.INSTALLED) {
        // A component that did not come back is the reconciler's, from the app's
        // row.
        await handToReconciler(appSpecifications, componentName);
        const notReinstalled = messageHelper.createErrorMessage(
          `Component ${fullComponentName} was not reinstalled (${outcome})`,
        );
        log.warn(notReinstalled);
        // Reported, even though there is nothing to undo. Returning quietly here
        // leaves the caller's stream closing on whatever the installer wrote last
        // - and on FAILED that is its teardown's "was successfuly removed", so a
        // destroyed app reads as a completed redeploy.
        if (res) {
          res.write(serviceHelper.ensureString(notReinstalled));
          if (res.flush) res.flush();
        }
        return;
      }

      log.info(`Component ${fullComponentName} hard redeployed`);
      // Same fact as the soft path, and `hard` is the consequence that differs:
      // the component's volume was rebuilt, so its data on this node is gone.
      fluxEventBus.publish('app:componentRedeployed', {
        name: appName, component: componentName, identifier: fullComponentName, hard: true,
      });
    } catch (error) {
      log.error(error);
      if (error instanceof operationRegistry.OperationPreemptedError) throw error;
      if (!componentRemoved) {
        // See the soft path. A hard redeploy asks for one component's volume to
        // be rebuilt, and a removal that did not finish is not grounds for
        // destroying the components beside it and telling the network.
        log.warn(`Hard redeploy of ${fullComponentName} failed during removal: ${error.message}. `
          + 'No forced uninstall - the app is not known to be down, and convergence is left to the reconciler.');
        throw error;
      }
      // The component is down and the app's row describes it: the reconciler
      // recreates it, and nothing is removed.
      log.warn(`Component ${fullComponentName} was not reinstalled: ${error.message}. The app stays installed, and the reconciler recreates what is missing.`);
      await handToReconciler(appSpecifications, componentName);
      throw error;
    }
  } catch (error) {
    log.error('Error on hardRedeployComponent');
    log.error(error);
    throw error;
  }
}

/**
 * Redeploy component via API
 * @param {object} req - Request object
 * @param {object} res - Response object
 */
async function redeployComponentAPI(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    let { component } = req.params;
    component = component || req.query.component;

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    if (!component) {
      throw new Error('No component specified');
    }

    // Validate that appname does not contain underscore (it should be the app name, not component_app format)
    if (appname.includes('_')) {
      throw new Error('Invalid app name format. Please provide the app name and component name separately');
    }

    let { force } = req.params;
    force = force || req.query.force || false;
    force = serviceHelper.ensureBoolean(force);

    // This refuses the node operator, and a redeploy is an
    // uninstall followed by a reinstall. With force it is the hard one, which
    // unmounts the component's volume and rm -rf's it - the app's data on this
    // node is gone. The same gate appremove asks for, which this would otherwise
    // be the way around.
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: appname });
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
      return;
    }

    res.setHeader('Content-Type', 'application/json');

    // This response has one owner and it is here. The redeploy paths below write
    // their progress into it and none of them close it, so every exit - a
    // completed redeploy, a failure, and the four guards that refuse the request
    // outright - reaches the same close.
    if (force) {
      await hardRedeployComponent(appname, component, res);
    } else {
      await softRedeployComponent(appname, component, res);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    // Before anything has been written the status line is still ours, so a
    // refusal can be answered as one. Once the body has started it cannot, and
    // the envelope goes into the stream where a client parses it out.
    if (res.headersSent) {
      res.write(serviceHelper.ensureString(errorResponse));
    } else {
      res.json(errorResponse);
    }
  } finally {
    // Writing to a closed response is not a caught error: node reports it a tick
    // later as an `error` event on res, nothing listens for one, and an unheard
    // `error` reaches apiServer's uncaughtException handler and exits the
    // process. Closing from one place is what keeps every write above it live.
    if (!res.writableEnded) res.end();
  }
}

/**
 * This node's share of a global redeploy.
 *
 * @param {string} appname - Application name
 * @param {boolean} force - Hard redeploy when true, soft when false
 * @returns {Promise<void>}
 */
async function redeployHere(appname, force) {
  if (force) {
    await hardRedeploy(appname, null);
  } else {
    await softRedeploy(appname, null);
  }
}

/**
 * Redeploy app via API
 * @param {object} req - Request object
 * @param {object} res - Response object
 */
async function redeployAPI(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    let { global } = req.params;
    global = global || req.query.global || false;
    global = serviceHelper.ensureBoolean(global);

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    if (appname.includes('_')) {
      throw new Error('Component cannot be redeployed manually');
    }

    let { force } = req.params;
    force = force || req.query.force || false;
    force = serviceHelper.ensureBoolean(force);

    // This refuses the node operator, and a redeploy is an
    // uninstall followed by a reinstall. With force it is the hard one, which
    // unmounts the component's volume and rm -rf's it - the app's data on this
    // node is gone. The same gate appremove asks for, which this would otherwise
    // be the way around.
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: appname });
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
      return;
    }
    if (global) {
      // Dynamic require to avoid circular dependency
      // eslint-disable-next-line global-require
      const appController = require('../appManagement/appController');
      appController.executeAppGlobalCommand(appname, 'redeploy', authOf(req), force, redeployHere); // do not wait
      const hardOrSoft = force ? 'hard' : 'soft';
      const appResponse = messageHelper.createSuccessMessage(`${appname} queried for global ${hardOrSoft} redeploy`);
      res.json(appResponse);
      return;
    }

    res.setHeader('Content-Type', 'application/json');

    if (force) {
      await hardRedeploy(appname, res);
    } else {
      await softRedeploy(appname, res);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    if (res.headersSent) {
      res.write(serviceHelper.ensureString(errorResponse));
    } else {
      res.json(errorResponse);
    }
  } finally {
    // Same owner rule as redeployComponentAPI: the redeploy writes progress, this
    // closes. The guards inside softRedeploy return without closing, and a
    // failure after the stream has started leaves nothing else that can.
    if (!res.writableEnded) res.end();
  }
}

/**
 * Write one progress line to the response stream.
 *
 * The flush is what makes the line arrive: Express's compression middleware
 * buffers small res.write calls to build compressible chunks, so a progress
 * stream without it sits in that buffer instead of reaching the caller.
 *
 * @param {object} res - Response object
 * @param {string} chunk - Data chunk to send
 * @returns {Promise<void>}
 */
async function sendChunk(res, chunk) {
  res.write(`${chunk}\n`);
  if (res.flush) res.flush();
}

/**
 * Stop Syncthing app - removes folder from syncthing config
 * @param {string} appComponentName - App component name
 * @param {object} res - Response object
 * @returns {Promise<void>}
 */
async function stopSyncthingApp(appComponentName, res) {
  try {
    const identifier = appComponentName;
    const appId = dockerService.getAppIdentifier(identifier);
    const folder = `${appsFolder + appId}`;
    // eslint-disable-next-line global-require
    const allSyncthingFolders = await syncthingServiceModule.getConfigFolders();
    let folderId = null;
    // eslint-disable-next-line no-restricted-syntax
    for (const syncthingFolder of allSyncthingFolders) {
      if (syncthingFolder.path === folder || syncthingFolder.path.includes(`${folder}/`)) {
        folderId = syncthingFolder.id;
      }
      if (folderId) {
        const adjustSyncthingA = {
          status: `Stopping syncthing on folder ${syncthingFolder.path}...`,
        };
        // remove folder from syncthing
        // eslint-disable-next-line no-await-in-loop
        await syncthingFolderWrites.deleteFolder(folderId);
        const adjustSyncthingB = {
          status: 'Syncthing adjusted',
        };
        log.info(adjustSyncthingA);
        if (res) {
          res.write(serviceHelper.ensureString(adjustSyncthingA));
          if (res.flush) res.flush();
        }
        if (res) {
          res.write(serviceHelper.ensureString(adjustSyncthingB));
          if (res.flush) res.flush();
        }
      }
      folderId = null;
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * The syncthing folder id backing a component's volume. Folder ids ARE the
 * docker app identifiers, so a composed app has one folder PER COMPONENT and
 * the app name alone never names a folder. Legacy (version <= 3) apps pass the
 * literal 'null' component, mirroring IOUtils.getVolumeInfo.
 * @param {string} appname - Application name
 * @param {string} componentName - Component name, or 'null' for a legacy app
 * @returns {string} Syncthing folder id
 */
function syncthingFolderIdForComponent(appname, componentName) {
  return componentName === 'null'
    ? dockerService.getAppIdentifier(appname)
    : dockerService.getAppIdentifier(`${componentName}_${appname}`);
}

/**
 * Pause or resume one syncthing folder. Pausing stops that folder's runner -
 * and therefore all writes to its directory - while leaving the folder config
 * and its index in place, so it is the right way to hold data still for the
 * duration of an operation. Deleting the folder instead loses the config, and
 * only the syncthing monitor's per-app pass ever recreates it.
 *
 * Scoped to a single folder: the daemon and every other folder keep running.
 * A paused/resumed folder never sets syncthing's restart-required flag, so no
 * process restart is involved (verified against syncthing v2 - the folder
 * runner is stopped and, when unpausing, started again in place).
 * A folder already paused is held still without this operation, which then
 * leaves its pause to whatever set it: a planned shutdown, a syncthing started
 * paused, or another operation.
 * @param {string} folderId - Syncthing folder ID
 * @param {boolean} paused - Desired paused state
 * @returns {Promise<string>} 'held' when this call paused or resumed it,
 *   'alreadyPaused' when a pause found it paused, 'absent' when syncthing holds
 *   no such folder, 'failed' otherwise
 */
async function setSyncthingFolderPaused(folderId, paused) {
  try {
    if (paused && (await syncthingFolderWrites.folderConfig(folderId))?.paused) {
      log.info(`setSyncthingFolderPaused - ${folderId} is already paused; its pause is not this operation's to release`);
      return 'alreadyPaused';
    }
    const response = await syncthingFolderWrites.patchFolder(folderId, { paused });
    if (response.status === 'success') {
      log.info(`setSyncthingFolderPaused - ${folderId} paused=${paused}`);
      return 'held';
    }
    // Only a bare 404 proves syncthing replied and holds no such folder, so
    // nothing is replicating it and the caller may proceed. The HTTP status
    // itself decides - the axios code cannot, ERR_BAD_REQUEST spans every 4xx,
    // so a 403 from a stale api key would read the same as absence. Any other
    // answer leaves the folder possibly live and unheld, which the caller
    // must refuse on.
    if (response.data?.httpStatus === 404) {
      log.info(`setSyncthingFolderPaused - ${folderId} is unknown to syncthing; nothing to hold still`);
      return 'absent';
    }
    log.error(`setSyncthingFolderPaused - ${folderId} paused=${paused} failed: ${JSON.stringify(response)}`);
    return 'failed';
  } catch (error) {
    log.error(`setSyncthingFolderPaused - ${folderId} paused=${paused} failed: ${error.message}`);
    return 'failed';
  }
}

/**
 * An app's components in one shape whatever its version. A version <= 3 app has
 * no compose array and one implicit component, addressed as the literal 'null' -
 * the identifier IOUtils.getVolumeInfo and the syncthing folder ids both use for
 * it.
 * @param {object} appDetails - Global app specification
 * @returns {Array<{name: string, containerData: string}>} Components
 */
function componentsOfApp(appDetails) {
  return appDetails.version <= 3
    ? [{ name: 'null', containerData: appDetails.containerData }]
    : (appDetails.compose || []);
}

/**
 * How a component's data is replicated, which is what decides whether an
 * operation on it has to reach beyond this node:
 *
 * - `none`    the data is this instance's own and reaches nobody.
 * - `elected` (g:) one instance runs at a time, so every other copy is
 *             quiescent and syncthing carries a change to them.
 * - `shared`  (r:/s:) every instance runs and writes, so their containers are
 *             holding data a change here has just replaced underneath them.
 *
 * Read from the PRIMARY mount's flags, which is what syncthing itself is
 * configured from - a flag on a later mount configures nothing, so a substring
 * search over the whole containerData reports sync on apps that have none.
 * @param {string} containerData - Component containerData
 * @returns {string} 'none' | 'elected' | 'shared'
 */
function syncModeOfComponent(containerData) {
  const flags = getContainerDataFlags((containerData || '').split('|')[0]);
  if (!requiresSyncing(flags)) return 'none';
  return flags.includes('g') ? 'elected' : 'shared';
}

/**
 * The components of an app whose data is synced, paired with their syncthing
 * folder ids. Uses the same predicate that decides a folder is created at all,
 * so this can never disagree with what syncthing is actually configured with.
 * @param {object} appDetails - Global app specification
 * @param {string} appname - Application name
 * @returns {Array<{componentName: string, folderId: string}>} Synced components
 */
function syncedComponentsOfApp(appDetails, appname) {
  return componentsOfApp(appDetails)
    .filter((comp) => syncModeOfComponent(comp.containerData) !== 'none')
    .map((comp) => ({
      componentName: comp.name,
      folderId: syncthingFolderIdForComponent(appname, comp.name),
    }));
}

/**
 * The component identifiers an app name covers: the app itself for a v1-3 app,
 * each `<component>_<app>` otherwise, or the one component named.
 * @param {string} appname - App name, or a single component identifier
 * @returns {Promise<string[]>}
 */
async function operationTargetIds(appname) {
  if (appname.includes('_')) return [appname];
  // eslint-disable-next-line global-require
  const registryManager = require('../appDatabase/registryManager');
  const appSpecs = await registryManager.getApplicationSpecifications(appname);
  if (!appSpecs) throw new Error('Application not found');
  return appSpecs.version <= 3
    ? [appname]
    : appSpecs.compose.map((component) => `${component.name}_${appSpecs.name}`);
}

// How often a caller streaming progress is told what the stop still waits for:
// the response has already returned 200, so a silent minute is one in which
// anything between here and the browser may decide the connection is idle.
const STOP_PROGRESS_MS = 20 * 1000;

// What the operator is told for each component holdStopped refused.
const STOP_REFUSALS = {
  unavailable: (id) => `docker is not answering for ${id}`,
  busy: (id) => `${id} could not be stopped while another app operation runs on this node`,
  nodeStarting: (id) => `${id} could not be stopped while this node is starting`,
  running: (id) => `${id} could not be stopped`,
};

/**
 * Stops every container the given app name covers through the reconciler, which
 * holds them stopped for the operation, and answers whether they are all down
 * once the pass the hold causes has run. Anything else is a refusal: appdata
 * lives on a volume a running container is still writing to, and clearing or
 * archiving it under one leaves the app writing into a half-emptied tree, or
 * tears the archive.
 *
 * The hold stays whatever the verdict: startApplication lifts it, on every exit,
 * from the identifiers onHold was given.
 *
 * @param {string} appname - App name, or a single component identifier
 * @param {Function} [onWait] - Called with a progress line while the stop runs
 * @param {Function} [onHold] - Called with the component identifiers before they
 *  are held
 * @returns {Promise<{stopped: boolean, refusal: string|null}>} `refusal` says
 *  which components are not down, and why.
 */
async function stopApplication(appname, onWait, onHold = () => {}) {
  let identifiers;
  try {
    identifiers = await operationTargetIds(appname);
  } catch (error) {
    log.error(error);
    // The component list itself is unknown, so nothing can be asserted about
    // what is running - which is a refusal, not an empty success.
    return { stopped: false, refusal: error.message };
  }
  onHold(identifiers);
  // A graceful stop runs as long as the app's shutdown takes.
  const stopping = appReconciler.holdStopped(identifiers);
  let settled = false;
  stopping.finally(() => { settled = true; }).catch(() => {});
  // eslint-disable-next-line no-unmodified-loop-condition
  while (!settled && onWait) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.race([stopping.catch(() => {}), serviceHelper.delay(STOP_PROGRESS_MS)]);
    // eslint-disable-next-line no-await-in-loop
    if (!settled) await onWait(`Waiting for ${appname} to stop...`);
  }
  const { stopped, refused } = await stopping;
  return {
    stopped,
    refusal: stopped ? null : refused.map(({ identifier, reason }) => STOP_REFUSALS[reason](identifier)).join('; '),
  };
}

/**
 * Lifts the operation's hold on the containers its stop held. Each goes where
 * the reconciler puts it - a g: component as its election decides, an
 * operator-stopped one stopped, one a restore left unfinished stopped - and
 * starting one is the reconciler's, retried as any start is. Reads nothing, so
 * the release does not depend on the database. Never throws.
 * @param {string[]} identifiers - The component identifiers stopApplication held
 * @returns {Promise<void>}
 */
async function startApplication(identifiers) {
  if (!identifiers.length) return;
  try {
    await appReconciler.releaseHold(identifiers);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Restarts the components an update left running, once the others are back. A
 * component looks its siblings up by name, and one that keeps what it found at
 * its start goes on using the address of a container the update replaced. The
 * containers the update made have started since, and are not restarted, and a
 * kept component that does not run reads its siblings' addresses when it starts.
 *
 * Through the reconciler (restartRunning), which acts once the update lets go of
 * the app (keptComponentsPassed).
 * @param {string[]} identifiers The kept components, as `<component>_<app>`.
 * @returns {Promise<string[]>} Those whose restart was asked for and is to be waited for.
 */
async function restartKeptComponents(identifiers) {
  try {
    return await appReconciler.restartRunning(identifiers);
  } catch (error) {
    log.error(error);
    return [];
  }
}

/**
 * Waits until the reconciler has passed each component restartKeptComponents asked
 * for, all at once. Only for an app no operation holds: a pass on a held app is put
 * off, not carried out. One pass each: a restart that docker refuses is the
 * reconciler's to try again, and holds nothing up.
 * @param {string[]} identifiers The components, as `<component>_<app>`.
 * @returns {Promise<void>}
 */
async function keptComponentsPassed(identifiers) {
  await Promise.all(identifiers.map((identifier) => appReconciler.applyIntent(identifier, () => {}, { awaitPass: true })));
}

/**
 * Announce each component a specification update replaced, once the whole app
 * is back. The same event a component redeploy publishes: the only report that
 * a single component was replaced, since the app stays installed throughout.
 * @param {string} appName
 * @param {Array<{component: string, hard: boolean}>} replaced
 */
function announceComponentsRedeployed(appName, replaced) {
  replaced.forEach(({ component, hard }) => {
    fluxEventBus.publish('app:componentRedeployed', {
      name: appName, component, identifier: `${component}_${appName}`, hard,
    });
  });
}

/**
 * Syncthing device ids of the nodes that have announced a shutdown and not come
 * back. The monitor names each device after its node's socket address.
 * @returns {Promise<Set<string>>}
 */
async function shuttingDownDevices() {
  const departing = await registryManagerModule.shuttingDownNodes();
  if (!departing.length) return new Set();
  const devices = await syncthingServiceModule.getConfigDevices();
  return new Set((devices || [])
    .filter((device) => departing.some((ip) => socketAddressesMatch(ip, device.name)))
    .map((device) => device.deviceID));
}

// What asking for the start of a g: component came to. APP_HELD: an operation that
// takes the app down holds it (operationRegistry.takingDown), so the election has
// decided nothing for the app, and the pass after the operation ends decides again.
const Start = Object.freeze({ BEGUN: 'begun', NOT_BEGUN: 'notBegun', APP_HELD: 'appHeld' });

/**
 * Begins making this node the primary of a single-writer component - see
 * primaryRole. A pass that runs again while the last one's promotion is still in
 * progress, or after this node became the primary, begins nothing, and neither does
 * one whose app an operation is taking down.
 * @param {string} identifier `<component>_<app>`
 * @param {string} appId Syncthing folder id
 * @returns {string} A Start.
 */
function startAsPrimary(identifier, appId) {
  if (primaryRole.promote(identifier, appId)) return Start.BEGUN;
  const held = operationRegistry.takingDown(identifier.split('_')[1] || identifier);
  fluxEventBus.count('masterSlave:decision', identifier, held ? 'startHeldForOperation' : 'startInFlight');
  return held ? Start.APP_HELD : Start.NOT_BEGUN;
}

/**
 * Withdraws this node's mark that it seeds a folder, once the election has
 * decided another node runs the folder's component. The mark tells a holder
 * reaching its own cold start to stand aside, and this node will not seed.
 * Becoming the primary here needs no withdrawal: a folder that sends clears its
 * mark (syncthingFolderWrites).
 * @param {string} appId Syncthing folder id
 * @param {string} outcome What the election decided, for the log.
 * @returns {void}
 */
function withdrawSeedMark(appId, outcome) {
  if (!globalState.seedMarks.delete(appId)) return;
  log.info(`masterSlaveApps: withdrew this node's mark that it seeds ${appId} - ${outcome}`);
  fluxEventBus.count('syncthing:seedMark', appId, 'withdrawn');
}

/**
 * Lifts the stop lock of a g: component its operator has started, once the
 * election has decided who runs it - see appsRuntimeState.requestOperatorStart.
 *
 * Written through the reconciler's per-key slot, as the operator's own writes
 * are, so a stop given after the start was asked for is never lifted by this. A
 * lock that could not be lifted stays, and the next pass decides again.
 * @param {string} identifier `<component>_<app>`
 * @param {string} outcome What the election decided, for the log and the event.
 * @returns {Promise<void>}
 */
async function settleOperatorStart(identifier, outcome) {
  let released = false;
  try {
    await appReconciler.applyIntent(identifier, async () => {
      released = await appsRuntimeState.releaseOperatorStart(identifier);
    });
  } catch (error) {
    log.error(`masterSlaveApps: the stop lock of ${identifier} could not be lifted (${outcome}); the next pass decides again: ${error.message}`);
    return;
  }
  if (!released) return;
  log.info(`masterSlaveApps: lifted the stop lock of ${identifier} - ${outcome}`);
  fluxEventBus.publish('masterSlave:operatorStartSettled', { identifier, outcome });
}

/**
 * Starts a g: component its operator has started, and lifts its stop lock, in
 * one hold of the reconciler's per-key slot - the slot the operator's own writes
 * go through. This pass read the lock before its peer probes; a stop given since
 * withdrew the start, and inside the slot none can land between the check and
 * the promotion.
 *
 * The lock is lifted once this node holds the component by commitment - a
 * promotion under way, or a desire to run it - so there is no moment it is held
 * by nothing. A lock that could not be lifted stays, and the next pass decides
 * again.
 * @param {string} identifier `<component>_<app>`
 * @param {string} appId Syncthing folder id
 * @returns {Promise<string>} A Start.
 */
async function startOperatorStarted(identifier, appId) {
  let outcome = Start.NOT_BEGUN;
  let released = false;
  try {
    await appReconciler.applyIntent(identifier, async () => {
      // A read that fails answers "not started", which leaves the lock.
      if (!(await appsRuntimeState.operatorStopState(identifier)).startRequested) return;
      outcome = startAsPrimary(identifier, appId);
      const committed = appReconciler.committedIdentifiers().includes(identifier)
        || primaryRoleChanges.promotingIdentifiers().includes(identifier);
      if (committed) released = await appsRuntimeState.releaseOperatorStart(identifier);
    });
  } catch (error) {
    log.error(`masterSlaveApps: the stop lock of ${identifier} could not be lifted (it starts here); the next pass decides again: ${error.message}`);
    return outcome;
  }
  if (released) {
    log.info(`masterSlaveApps: lifted the stop lock of ${identifier} - it starts here`);
    fluxEventBus.publish('masterSlave:operatorStartSettled', { identifier, outcome: 'it starts here' });
  }
  return outcome;
}

/**
 * Append backup task to queue
 * @param {object} req - Request object
 * @param {object} res - Response object
 */
/**
 * Refuses a task that starts an app this node is removing, or has not yet confirmed
 * it still holds.
 * @param {string} appName
 * @returns {void}
 * @throws {Error} When the app is held.
 */
function refuseHeldApp(appName) {
  if (globalState.departingApps.has(appName)) throw new Error(`Refused: ${appName} is being removed from this node`);
  if (globalState.unconfirmedApps.has(appName)) throw new Error(`Refused: ${appName} is held until this node confirms it still holds it`);
}

/**
 * Takes the app for a backup or a restore, or refuses while another operation
 * holds it. Synchronous, so two requests for one app cannot both take it.
 * @param {string} appName
 * @param {'backup'|'restore'} type
 * @returns {string} The lease token.
 */
function takeAppFor(appName, type) {
  const token = operationRegistry.acquire(appName, type, `append ${type} task`);
  if (!token) {
    throw new operationRegistry.OperationRefusedError(appName, operationRegistry.get(appName).type);
  }
  return token;
}

/**
 * Waits `ms`, ending early when `signal` aborts, then throws if it has.
 * @param {number} ms
 * @param {AbortSignal|null} signal
 * @returns {Promise<void>}
 */
async function pauseUnlessStopped(ms, signal) {
  operationRegistry.throwIfPreempted(signal);
  const stopped = signal
    ? new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }); })
    : new Promise(() => {});
  await Promise.race([serviceHelper.delay(ms), stopped]);
  operationRegistry.throwIfPreempted(signal);
}

async function appendBackupTask(req, res) {
  let appname;
  let backup;
  let force;
  // folders this task paused, so a failure anywhere below can resume them
  const pausedFolderIds = [];
  // The components this task has asked the reconciler to hold stopped; lifted on
  // every exit, so a backup that fails part way never leaves the app held down.
  let heldIds = [];
  let releaseVolumes = null;
  // The app's lease, and its signal: a removal of the app stops the backup at its
  // next step.
  let leaseToken = null;
  let signal = null;
  try {
    const processedBody = req.body;
    log.info(processedBody);
    // eslint-disable-next-line prefer-destructuring
    appname = processedBody.appname;
    // eslint-disable-next-line prefer-destructuring
    backup = processedBody.backup;
    force = processedBody.force === true || processedBody.force === 'true';
    if (!appname || !backup) {
      throw new Error('appname and backup parameters are mandatory');
    }
    if (!Array.isArray(backup)) {
      throw new Error('backup must be a list of components');
    }
    const hasTrueBackup = backup.some((backupitem) => backupitem.backup);
    if (hasTrueBackup === false) {
      throw new Error('No backup jobs...');
    }
    // a backup ends by starting the app
    refuseHeldApp(appname);
    // The claim, before any awaited work: a second operation on the same app
    // finds it taken here rather than racing to the archive alongside the first.
    // Last in this synchronous block, so a validation throw above never leaves
    // it claimed.
    leaseToken = takeAppFor(appname, 'backup');
    signal = operationRegistry.signalOf(appname, leaseToken);
  } catch (error) {
    log.error(error);
    await sendChunk(res, `${error?.message}\n`);
    res.end();
    return false;
  }
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: appname });
    if (authorized === true) {
      // eslint-disable-next-line global-require
      const registryManager = require('../appDatabase/registryManager');
      const appDetails = await registryManager.getApplicationGlobalSpecifications(appname);
      if (!appDetails) {
        throw new Error(`Refused: no specifications found for ${appname}`);
      }
      const requested = new Set(backup.filter((item) => item.backup).map((item) => item.component));
      // A component whose data is held is not the app's data, and its archive
      // would replace the last good one: no backup of it, forced or not.
      const held = new Map();
      // eslint-disable-next-line no-restricted-syntax
      for (const component of requested) {
        // eslint-disable-next-line no-await-in-loop
        const reason = (await appsRuntimeState.dataHold(syncthingFolderIdForComponent(appname, component)))?.reason;
        if (reason) held.set(reason, [...(held.get(reason) ?? []), component]);
      }
      if (held.size > 0) {
        const [reason, components] = [...held][0];
        throw new Error(HOLDS[reason].backup(components.join(', ')));
      }
      const allSyncedComponents = syncedComponentsOfApp(appDetails, appname);
      const syncedComponents = allSyncedComponents.filter((comp) => requested.has(comp.componentName));
      releaseVolumes = await takeVolumesForArchive(appname, [...requested].map((component) => syncthingFolderIdForComponent(appname, component)), 'backup');

      // An archive is only worth keeping if this instance holds a complete copy.
      // A synced app's data lives on every instance, and a backup is deliberately
      // taken from a standby - the quiescent one - so the question is never "is
      // this the primary" but "is this copy whole". An index that is behind, or
      // absent entirely (a folder syncthing was never configured with), yields an
      // archive of whatever happens to be on disk, which can be nothing at all.
      // Checked BEFORE anything is stopped: a refusal must not cost a healthy app
      // an outage.
      const incomplete = [];
      // eslint-disable-next-line no-restricted-syntax
      for (const { componentName, folderId } of syncedComponents) {
        // eslint-disable-next-line no-await-in-loop
        const { status: syncStatus, reason } = await syncthingFolderStateMachine
          .probeFolderSyncCompletion(folderId);
        if (reason === 'absent') {
          incomplete.push(`${componentName}: no syncthing folder - this instance has never synced`);
        } else if (reason === 'unknown') {
          // Syncthing not answering says nothing about the data. Refusing is
          // still right - an archive of an unverified copy is the thing that
          // looks fine now and loses data when it is restored months later -
          // but the reason given has to be the one that actually happened.
          incomplete.push(`${componentName}: syncthing did not answer - sync state could not be determined`);
        } else if (reason === 'paused') {
          incomplete.push(`${componentName}: its syncthing folder is paused - sync state cannot be read until it is resumed`);
        } else if (syncStatus.globalBytes === 0) {
          // With nothing in the global index there is nothing to be a fraction
          // of, and the percentage defaults to 100 - which would tell an operator
          // the copy is complete in the same breath as refusing it. isSynced is
          // already false here for the same reason; only the wording was wrong.
          incomplete.push(`${componentName}: nothing in the sync index yet - cannot confirm this copy holds the data`);
        } else if (!syncStatus.isSynced) {
          incomplete.push(`${componentName}: ${syncStatus.syncPercentage.toFixed(2)}% synced (${syncStatus.inSyncBytes}/${syncStatus.globalBytes} bytes)`);
        }
      }
      if (incomplete.length > 0) {
        const summary = incomplete.join('; ');
        if (!force) {
          throw new Error(`Refusing to back up an incomplete copy - ${summary}. Back up from a fully synced instance, or repeat with force to archive what is on disk anyway.`);
        }
        log.warn(`appendBackupTask - ${appname} forced over an incomplete copy - ${summary}`);
        await sendChunk(res, `WARNING: backing up an incomplete copy - ${summary}\n`);
      }

      // Hold the data still by pausing the folders being archived - the folder
      // runner stops, so nothing writes underneath the archive. Deleting them
      // instead (as this once did) loses the folder config, and only the
      // syncthing monitor's per-app pass ever puts it back; on a node where that
      // pass cannot complete, the app silently stops being redundant forever.
      // eslint-disable-next-line no-restricted-syntax
      for (const { folderId } of syncedComponents) {
        // eslint-disable-next-line no-await-in-loop
        await sendChunk(res, `Pausing syncthing folder ${folderId}\n`);
        // eslint-disable-next-line no-await-in-loop
        const held = await setSyncthingFolderPaused(folderId, true);
        if (held === 'held') pausedFolderIds.push(folderId);
        // An unheld folder is still pulling, so the archive would be taken over
        // data that moves underneath it. A torn archive is the thing this whole
        // path exists to stop being created.
        if (held === 'failed') {
          throw new Error(`Refused: ${folderId} could not be held still, so an archive taken now could be inconsistent`);
        }
      }

      operationRegistry.throwIfPreempted(signal);
      await sendChunk(res, 'Stopping application...\n');
      const stopVerdict = await stopApplication(appname, (line) => sendChunk(res, `${line}\n`), (ids) => { heldIds = ids; });
      operationRegistry.throwIfPreempted(signal);
      // Same reason the folders are held: an archive taken while a container is
      // still writing is torn, and a torn archive is what this path exists to
      // stop being created.
      if (!stopVerdict.stopped) {
        throw new Error(`Refused: ${stopVerdict.refusal}, so an archive taken now could be inconsistent - try again`);
      }
      await pauseUnlessStopped(5 * 1000, signal);
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.BACKUP_BEFORE_ARCHIVE, appname);
      // eslint-disable-next-line global-require
      const IOUtils = require('../IOUtils');
      // eslint-disable-next-line global-require
      const backupRestoreService = require('../backupRestoreService');
      // eslint-disable-next-line no-restricted-syntax
      for (const component of backup) {
        operationRegistry.throwIfPreempted(signal);
        if (component.backup) {
          // eslint-disable-next-line no-await-in-loop
          const { error: mountError, mounts } = await IOUtils.getVolumeInfo(appname, component.component, 'B', 0, 'mount');
          if (mountError || !mounts.length) {
            throw new Error(`Refused: ${component.component} volume is not mounted, so it cannot be archived`);
          }
          // the node's folders are there, made by the node, before the archive is written into one
          // eslint-disable-next-line no-await-in-loop
          await volumeTopLevel.requireNodeFolders(mounts[0].mount);
          // eslint-disable-next-line no-await-in-loop
          await requirePlainDirectories(mounts[0].mount, ['appdata', 'backup', 'backup/local']);
          // eslint-disable-next-line no-await-in-loop
          await sendChunk(res, `Creating backup archive for ${component.component.toLowerCase()}...\n`);
          try {
            // eslint-disable-next-line no-await-in-loop
            await volumeArchive.pack(mounts[0].mount, component.component, { signal });
          } catch (error) {
            // what the run was writing is no archive, and a container that was killed removed nothing
            // eslint-disable-next-line no-await-in-loop
            await backupRestoreService.removeUnfinishedArchives(mounts[0].mount).catch((failure) => log.warn(`appendBackupTask - ${failure.message}`));
            operationRegistry.throwIfPreempted(signal);
            throw new Error(`Error: Failed to create backup archive for ${component.component.toLowerCase()}, ${error.message}`);
          }
        }
      }
      await pauseUnlessStopped(5 * 1000, signal);
      // the archive is written - let the folders sync again before the app is
      // brought back, so redundancy is restored at the earliest safe moment
      // eslint-disable-next-line no-restricted-syntax
      for (const folderId of pausedFolderIds) {
        // eslint-disable-next-line no-await-in-loop
        await setSyncthingFolderPaused(folderId, false);
      }
      pausedFolderIds.length = 0;
      await sendChunk(res, 'Starting application...\n');
      // The reconciler brings each component back where its other inputs put it:
      // a g: component as its election decides, an operator-stopped one stays down.
      const releasing = heldIds;
      heldIds = [];
      await startApplication(releasing);
      await sendChunk(res, 'Finalizing...\n');
      await pauseUnlessStopped(5 * 1000, signal);
      res.end();
      return true;
      // eslint-disable-next-line no-else-return
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      return res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    // eslint-disable-next-line no-restricted-syntax
    for (const folderId of pausedFolderIds) {
      // eslint-disable-next-line no-await-in-loop
      await setSyncthingFolderPaused(folderId, false);
    }
    await sendChunk(res, `${error?.message}\n`);
    // The hold is lifted before the response ends, so a caller that sees it end
    // can start the next operation on the app.
    if (heldIds.length) {
      const releasing = heldIds;
      heldIds = [];
      await startApplication(releasing);
    }
    res.end();
    return false;
  } finally {
    // every container of the run is gone by here: the volumes are the app's again
    if (releaseVolumes) releaseVolumes();
    if (heldIds.length) await startApplication(heldIds);
    // The one release, reached by every exit the claim can survive to: success,
    // unauthorized, and error alike. The claim is made in the block above this
    // try, so a request that never claimed never reaches here.
    operationRegistry.release(appname, leaseToken);
  }
}

/**
 * Append a restore task based on the provided parameters.
 *
 * Nothing is deleted until a complete, readable replacement is known to exist:
 * the archive is fetched and read end to end first, and only then does appdata
 * make way for it. The order is the whole point - this ran the other way round,
 * and a restore of an archive that turned out to hold one config file was what
 * destroyed the app it was meant to protect.
 *
 * The other instances are never told to redeploy. They hold the only other
 * copies, a forced redeploy deletes their volumes, and syncthing already
 * carries a restored folder to them. Where their containers are running they
 * are restarted, which recreates nothing.
 * @async
 * @param {object} req - Request object.
 * @param {object} res - Response object.
 * @returns {boolean} - True if the restore task is successfully appended, otherwise false.
 * @throws {object} - JSON error response if an error occurs.
 */
async function appendRestoreTask(req, res) {
  let appname;
  let restore;
  let type;
  let force;
  // folders this task paused, so a failure anywhere below can resume them
  const pausedFolderIds = [];
  // the component whose appdata is mid-replacement, if any. Set before its data
  // makes way and cleared once the archive is fully unpacked, so it names a
  // directory that is neither the old copy nor the new one - and nothing else.
  // A component that finished is whole, however the components after it fare.
  let swapInFlight = null;
  // The components this task has asked the reconciler to hold stopped; lifted on
  // every exit. A component the restore left half-replaced stays down by its own
  // record (restoreUnfinished, or its election's stop), not by this hold.
  let heldIds = [];
  let releaseVolumes = null;
  // The app's lease, and its signal: a removal of the app stops the restore at
  // its next step.
  let leaseToken = null;
  let signal = null;
  try {
    const processedBody = req.body;
    log.info(processedBody);
    // eslint-disable-next-line prefer-destructuring
    appname = processedBody.appname;
    // eslint-disable-next-line prefer-destructuring
    restore = processedBody.restore;
    // eslint-disable-next-line prefer-destructuring
    type = processedBody.type;
    force = processedBody.force === true || processedBody.force === 'true';
    if (!appname || !restore || !type) {
      throw new Error('appname, restore and type parameters are mandatory');
    }
    if (!Array.isArray(restore)) {
      throw new Error('restore must be a list of components');
    }
    if (!RESTORE_TYPES.includes(type)) {
      throw new Error(`Refused: type must be one of ${RESTORE_TYPES.join(', ')}`);
    }
    const hasTrueRestore = restore.some((restoreitem) => restoreitem.restore);
    if (hasTrueRestore === false) {
      throw new Error('No restore jobs...');
    }
    // a restore ends by starting the app
    refuseHeldApp(appname);
    // The claim, before any awaited work: a second operation on the same app
    // finds it taken here rather than racing to the clear alongside the first.
    // Last in this synchronous block, so a validation throw above never leaves
    // it claimed.
    leaseToken = takeAppFor(appname, 'restore');
    signal = operationRegistry.signalOf(appname, leaseToken);
  } catch (error) {
    log.error(error);
    await sendChunk(res, `${error?.message}\n`);
    res.end();
    return false;
  }
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: appname });
    if (authorized !== true) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      return res.json(errMessage);
    }
    // eslint-disable-next-line global-require
    const registryManager = require('../appDatabase/registryManager');
    const appDetails = await registryManager.getApplicationGlobalSpecifications(appname);
    if (!appDetails) {
      throw new Error(`Refused: no specifications found for ${appname}`);
    }

    // Only the components the caller asked for. The UI sends every component of
    // the app on every request, the unselected ones flagged false and, in remote
    // mode, carrying an empty url - reading the list rather than the flags would
    // turn every restore into a whole-app restore.
    const components = componentsOfApp(appDetails);
    // Named once each: a component listed twice would be paused, downloaded and
    // unpacked twice over, the second pass clearing what the first had just put
    // in place.
    const requested = [...new Map(
      restore.filter((item) => item.restore).map((item) => [item.component, item]),
    ).values()];
    const targets = requested.map((item) => {
      const component = components.find((comp) => comp.name === item.component);
      if (!component) {
        throw new Error(`Refused: ${item.component} is not a component of ${appname}`);
      }
      return {
        name: component.name,
        // the folder id IS the docker app identifier, so it addresses the
        // syncthing folder, the receiveonly cache and the reconciler alike
        folderId: syncthingFolderIdForComponent(appname, component.name),
        syncMode: syncModeOfComponent(component.containerData),
        url: item.url,
      };
    });

    // A g: component has exactly one writer and it is the instance FDM points
    // at. Restoring onto any other copy puts the data where the primary is
    // still overwriting it: it reports success and is quietly undone. Only a
    // positive answer disqualifies this node - an unreachable FDM must not
    // block a restore, the same way it does not block an election. Whether an
    // elected component runs here afterwards is its election's to decide, through
    // the reconciler, not this task's.
    if (!force && targets.some((target) => target.syncMode === 'elected')) {
      const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
      const { ip: primaryIp, fdmOk } = await getMasterIpFromFdm(appname, { timeout: 10000 });
      if (fdmOk && primaryIp && !ipsMatch(primaryIp, localSocketAddr)) {
        throw new Error(`Refused: restore on ${primaryIp}, it holds the live copy`);
      }
    }

    releaseVolumes = await takeVolumesForArchive(appname, targets.map((target) => target.folderId), 'restore');

    // Hold the data still by pausing the folders being replaced. Deleting them
    // instead (as this once did, by an app-level identifier that matched no
    // composed app's folder and so did nothing at all) loses the folder config,
    // and only the syncthing monitor's per-app pass ever puts it back.
    // eslint-disable-next-line no-restricted-syntax
    for (const target of targets.filter((item) => item.syncMode !== 'none')) {
      // eslint-disable-next-line no-await-in-loop
      await sendChunk(res, `Pausing syncthing folder ${target.folderId}\n`);
      // eslint-disable-next-line no-await-in-loop
      const held = await setSyncthingFolderPaused(target.folderId, true);
      if (held === 'held') pausedFolderIds.push(target.folderId);
      // Clearing appdata happens INSIDE the replicated folder - the folder path
      // is the mount root, not appdata - so an unheld sendreceive folder turns
      // the clear into deletions this node broadcasts to every healthy peer.
      // Refuse while the data is still there rather than find out afterwards.
      if (held === 'failed') {
        throw new Error(`Refused: ${target.folderId} could not be held still, so clearing its data would propagate the deletions to the other instances`);
      }
    }

    operationRegistry.throwIfPreempted(signal);
    await sendChunk(res, 'Stopping application...\n');
    const stopVerdict = await stopApplication(appname, (line) => sendChunk(res, `${line}\n`), (ids) => { heldIds = ids; });
    operationRegistry.throwIfPreempted(signal);
    // A container still up is still writing to the volume whose appdata is
    // about to be emptied - it would write into a half-cleared tree and can
    // save its own state back over what the archive puts there.
    if (!stopVerdict.stopped) {
      throw new Error(`Refused: ${stopVerdict.refusal}, so its data cannot be replaced safely - try again`);
    }
    await pauseUnlessStopped(5 * 1000, signal);

    // eslint-disable-next-line global-require
    const IOUtils = require('../IOUtils');
    // eslint-disable-next-line no-restricted-syntax
    for (const target of targets) {
      // eslint-disable-next-line no-await-in-loop
      const { error: mountError, mounts } = await IOUtils.getVolumeInfo(appname, target.name, 'B', 0, 'mount');
      if (mountError) {
        throw new Error(`Refused: ${target.name} mount could not be read, so its data cannot be replaced safely`);
      }
      if (!mounts.length) {
        throw new Error(`Refused: ${target.name} volume is not mounted`);
      }
      target.mount = mounts[0].mount;
      target.appDataPath = `${mounts[0].mount}/appdata`;
      target.archivePath = `${mounts[0].mount}/backup/${type}/backup_${target.name.toLowerCase()}.tar.gz`;
      // the node's folders are there, made by the node, before an archive is read from one
      // eslint-disable-next-line no-await-in-loop
      await volumeTopLevel.requireNodeFolders(target.mount);
      // eslint-disable-next-line no-await-in-loop
      await requirePlainDirectories(target.mount, ['appdata', 'backup', `backup/${type}`]);
    }

    if (type === 'remote') {
      // eslint-disable-next-line no-restricted-syntax
      for (const target of targets) {
        operationRegistry.throwIfPreempted(signal);
        if (!target.url) {
          throw new Error(`Refused: no url given for ${target.name}`);
        }
        // the node's folders are there, made by the node, before the download is written into one
        // eslint-disable-next-line no-await-in-loop
        await volumeTopLevel.requireNodeFolders(target.mount);
        // eslint-disable-next-line no-await-in-loop
        await requirePlainDirectories(target.mount, ['appdata', 'backup', 'backup/remote']);
        // eslint-disable-next-line no-await-in-loop
        await volumeArchive.clearBackupFolder(target.mount, 'remote', { signal });
        // eslint-disable-next-line no-await-in-loop
        await sendChunk(res, `Downloading ${target.url}...\n`);
        // eslint-disable-next-line no-await-in-loop
        let refusal = null;
        const downloadStatus = await IOUtils.downloadFileFromUrl(
          target.url,
          `${target.mount}/backup/remote`,
          target.name,
          true,
          {
            // the destination is judged again from the open descriptor, which a swapped parent cannot fool
            containedIn: target.mount,
            signal,
            // the owner's server answers when it likes, and the volume is theirs to change until it does
            beforeOpen: () => requirePlainDirectories(target.mount, ['appdata', 'backup', 'backup/remote']).catch((error) => {
              refusal = error;
              throw error;
            }),
          },
        );
        if (downloadStatus !== true) {
          operationRegistry.throwIfPreempted(signal);
          throw refusal || new Error(`Error: Failed to download ${target.url}...`);
        }
        // This copy is ours, so this task is the one that removes it
        target.downloaded = true;
        // A connection that dropped, or an error page served as 200, lands here
        // as a short file. The archive read below would catch it too, but only
        // after inflating what did arrive, and it cannot say what was expected.
        // eslint-disable-next-line no-await-in-loop
        const expectedBytes = await IOUtils.getRemoteFileSize(target.url, 'B', 0, true);
        // eslint-disable-next-line no-await-in-loop
        const receivedBytes = await IOUtils.getFileSize(target.archivePath);
        if (Number.isFinite(expectedBytes) && expectedBytes > 0 && receivedBytes !== expectedBytes) {
          throw new Error(`Error: download incomplete, got ${receivedBytes} of ${expectedBytes} bytes`);
        }
      }
    }

    // Read every archive before any of them is acted on: one decompression
    // pass that writes nothing, proving the archive is whole and readable while
    // the data it would replace is still there. Its true size is what the space
    // check below needs, and the compressed size cannot supply it.
    // eslint-disable-next-line no-restricted-syntax
    for (const target of targets) {
      operationRegistry.throwIfPreempted(signal);
      // eslint-disable-next-line no-await-in-loop
      await requireRegularFile(target.archivePath);
      // eslint-disable-next-line no-await-in-loop
      await sendChunk(res, `Checking archive for ${target.name.toLowerCase()}...\n`);
      // eslint-disable-next-line no-await-in-loop
      const archive = await volumeArchive.inspect(target.mount, type, target.name, { signal }).catch((error) => {
        operationRegistry.throwIfPreempted(signal);
        throw new Error(`Error: archive for ${target.name.toLowerCase()} is unreadable, ${error.message}`);
      });
      if (archive.entries === 0) {
        throw new Error(`Error: archive for ${target.name.toLowerCase()} is empty`);
      }
      target.archive = archive;

      // Deleting appdata is what frees the room the archive needs, so that is
      // what the archive is measured against. A volume that cannot be measured
      // is judged on its free space alone - under-stating the room refuses a
      // restore that would have fit, which is recoverable; over-stating it runs
      // out of space halfway through, which is not.
      // Free space is read HERE, not when the mount was resolved: a remote
      // restore has just written the archive into this same volume, so a figure
      // taken before the download over-states the room by the size of the
      // archive itself - and every FluxDrive restore is a remote one.
      // eslint-disable-next-line no-await-in-loop
      const { error: mountError, mounts } = await IOUtils.getVolumeInfo(appname, target.name, 'B', 0, 'available');
      if (mountError) {
        throw new Error(`Refused: ${target.name} mount could not be read, so its data cannot be replaced safely`);
      }
      if (!mounts.length) {
        throw new Error(`Refused: ${target.name} volume is not mounted`);
      }
      // eslint-disable-next-line no-await-in-loop
      const appDataBytes = await volumeArchive.appdataBytes(target.mount, { signal });
      const room = mounts[0].available + appDataBytes;
      if (archive.bytes > room) {
        const needed = IOUtils.convertFileSize(archive.bytes, 'GB', 2);
        const have = IOUtils.convertFileSize(room, 'GB', 2);
        throw new Error(`Refused: ${target.name} needs ${needed}, has ${have}`);
      }
    }

    // eslint-disable-next-line no-restricted-syntax
    for (const target of targets) {
      operationRegistry.throwIfPreempted(signal);
      // eslint-disable-next-line no-await-in-loop
      await sendChunk(res, `Restoring ${target.name.toLowerCase()}...\n`);
      // Nothing is destroyed yet: what the clear and the unpack work on is checked first,
      // and again once the clear is done
      // eslint-disable-next-line no-await-in-loop
      await requirePlainDirectories(target.mount, ['appdata', 'backup', `backup/${type}`]);
      // eslint-disable-next-line no-await-in-loop
      await requireRegularFile(target.archivePath);
      // A folder unpaused since the restore paused it would send the clear's
      // deletions to every peer: nothing is deleted unless it is still paused.
      if (target.syncMode !== 'none') {
        // eslint-disable-next-line no-await-in-loop
        const folder = await syncthingFolderWrites.folderConfig(target.folderId);
        if (folder && folder.paused !== true) {
          throw new Error(`Refused: ${target.folderId} is no longer paused, so clearing it would send the deletions to its peers`);
        }
      }
      // from here the directory is neither copy. A clearing that reports
      // failure may still have removed most of it, so the mark goes on first,
      // and it is durable: a crash or restart part way must not start the
      // component on what is left, nor make its folder send it.
      // eslint-disable-next-line no-await-in-loop
      await appsRuntimeState.setRestoreUnfinished(target.folderId, true);
      swapInFlight = target;
      // eslint-disable-next-line no-await-in-loop
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RESTORE_BEFORE_CLEAR, target.folderId);
      operationRegistry.throwIfPreempted(signal);
      // eslint-disable-next-line no-await-in-loop
      await volumeArchive.clear(target.mount, { signal }).catch((error) => {
        operationRegistry.throwIfPreempted(signal);
        log.error(`appendRestoreTask - ${appname} ${target.name} appdata not cleared: ${error.message}`);
        throw new Error(`Error: could not clear ${target.name.toLowerCase()} appdata before unpacking`);
      });
      // eslint-disable-next-line no-await-in-loop
      await volumeArchive.unpack(target.mount, type, target.name, { signal }).catch((error) => {
        operationRegistry.throwIfPreempted(signal);
        throw new Error(`Error: Failed to unpack archive file for ${target.name.toLowerCase()}, ${error.message}`);
      });
      // A component is restored once its record is cleared: until then it fails as
      // any other component left mid-replacement does.
      // eslint-disable-next-line no-await-in-loop
      await appsRuntimeState.forgetRepair(target.folderId);
      await appsRuntimeState.setRestoreUnfinished(target.folderId, false);
      swapInFlight = null;
      log.info(`appendRestoreTask - ${appname} ${target.name} restored ${target.archive.entries} entries, ${target.archive.bytes} bytes`);

      // Mark the folder settled so the receiveonly machinery leaves this copy
      // alone: it is the one the other instances are meant to take.
      if (target.syncMode !== 'none') {
        globalState.receiveOnlySyncthingAppsCache.set(target.folderId, {
          restarted: true,
          numberOfExecutionsRequired: 4,
          numberOfExecutions: 10,
        });
      }
    }

    // The folders carry the restored data out to the other instances the moment
    // they resume, so this is the propagation - there is nothing to ask the
    // peers to do about their data.
    // eslint-disable-next-line no-restricted-syntax
    for (const folderId of pausedFolderIds) {
      // eslint-disable-next-line no-await-in-loop
      await setSyncthingFolderPaused(folderId, false);
    }
    pausedFolderIds.length = 0;

    await pauseUnlessStopped(5 * 1000, signal);
    await sendChunk(res, 'Starting application...\n');
    // Every component the stop held, each back where the reconciler puts it: an
    // elected one as its election decides, an operator-stopped one stays down.
    const releasing = heldIds;
    heldIds = [];
    await startApplication(releasing);

    // Only the copy this task downloaded is ours to remove. An uploaded or
    // local archive is the owner's restore point, and restoring from it must
    // not consume it. Held until here so that a failure at any point above can
    // be retried from the archive rather than re-fetched.
    // eslint-disable-next-line no-restricted-syntax
    for (const target of targets.filter((item) => item.downloaded)) {
      // eslint-disable-next-line no-await-in-loop
      await IOUtils.removeFile(target.archivePath);
    }

    // An r:/s: component runs on every instance at once, so the peers' running
    // containers are holding the data this restore has just replaced; a restart
    // is what makes them read it again, and it recreates no volume. It restarts
    // only what runs there: a peer's owner stop and restore record stay. A g:
    // component has no peer container to disturb - the other instances are
    // stopped and adopt the restored data when the role next moves - and an
    // unsynced component's data never left this node. The request each peer is sent
    // is a stopgap: see the unlessstopped branch of appController.appRestart.
    if (targets.some((target) => target.syncMode === 'shared')) {
      await sendChunk(res, 'Restarting other instances...\n');
      // eslint-disable-next-line global-require
      const appController = require('../appManagement/appController');
      appController.executeAppGlobalCommand(appname, 'apprestart', authOf(req), undefined, undefined, { query: 'unlessstopped=true' }); // do not wait
    }

    await sendChunk(res, 'Finalizing...\n');
    await pauseUnlessStopped(5 * 1000, signal);
    res.end();
    return true;
  } catch (error) {
    log.error(error);
    // A component whose appdata was replaced and then failed holds a partial
    // directory, and that is not a copy the other instances should be given.
    // Demoting the folder stops it being sent and disqualifies this node from
    // election until syncthing has healed it from a peer; the cache entry has
    // to say NOT settled, or the folder state machine skips the healing path
    // and starts the container on the partial data.
    let undemotedFolderId = null;
    if (swapInFlight) {
      // The demotion only means anything where there is a folder: it stops this
      // copy being sent, and disqualifies the node from election until syncthing
      // has healed it from a peer. The cache entry has to say NOT settled, or
      // the folder state machine skips the healing path and starts the container
      // on the partial data.
      if (swapInFlight.syncMode !== 'none') {
        // Patched straight at the folder id, the way the monitor's mount-safety
        // block does: a safety action must not be conditioned on a fallible
        // read whose failure silently reads as "nothing to protect". A folder
        // syncthing does not know answers 404 - nothing is replicating the
        // partial data, so there is nothing to demote.
        const demote = await primaryRole.demoteForSafety(swapInFlight.folderId);
        if (demote.status !== 'success' && demote.data?.httpStatus !== 404) {
          // Still sendreceive over partial data. Paused it transmits nothing;
          // resumed it would hand the deletions and the wreckage to every
          // healthy peer, so the resume below skips it. The monitor resumes a
          // paused folder as drift eventually - this is damage limitation with
          // a loud log, not a seal.
          undemotedFolderId = swapInFlight.folderId;
          log.error(`appendRestoreTask - SAFETY: ${swapInFlight.folderId} holds partial data and could not be demoted to receiveonly (${demote.data?.message || JSON.stringify(demote.data)}); leaving it paused`);
        }
        globalState.receiveOnlySyncthingAppsCache.set(swapInFlight.folderId, {
          restarted: false,
          numberOfExecutions: 0,
        });
        // Held by restoreUnfinished, written before the clear, until a restore
        // finishes, its owner starts it, or it heals from a peer that holds the
        // data. For a g: component the election's stop also takes it off the
        // primary role.
        appReconciler.setControllerDesired(swapInFlight.folderId, 'stopped', 'restore did not complete');
      }
    }
    // eslint-disable-next-line no-restricted-syntax
    for (const folderId of pausedFolderIds.filter((id) => id !== undemotedFolderId)) {
      // eslint-disable-next-line no-await-in-loop
      await setSyncthingFolderPaused(folderId, false);
    }
    // One line, so a caller that alerts on `Error:` shows the owner what is held
    // and what to do.
    const held = swapInFlight
      ? `. The restore of ${swapInFlight.name.toLowerCase()} did not finish, so it is stopped to protect your data. Run the restore again.`
      : '';
    await sendChunk(res, `${error?.message}${held}\n`);
    // The hold is lifted before the response ends, so a caller that sees it end
    // can start the next operation on the app.
    if (heldIds.length) {
      const releasing = heldIds;
      heldIds = [];
      await startApplication(releasing);
    }
    res.end();
    return false;
  } finally {
    // every container of the run is gone by here: the volumes are the app's again
    if (releaseVolumes) releaseVolumes();
    if (heldIds.length) await startApplication(heldIds);
    // The one release, reached by every exit the claim can survive to: success,
    // unauthorized, and error alike. The claim is made in the block above this
    // try, so a request that never claimed never reaches here.
    operationRegistry.release(appname, leaseToken);
  }
}

/**
 * Validates that an application update is compatible with the previous version.
 * Enforces structural consistency rules based on app specification version:
 * - v1-3: Repository tags (repotag) cannot be changed
 * - v4+: Component names and count must remain constant (repotag changes allowed)
 * - Version downgrades from v4+ to v1-3 are forbidden
 * Note: Version upgrade policy (e.g. "must upgrade to v8") is enforced in
 * storeAppTemporaryMessage, not here. This function only validates structural
 * compatibility so it can be safely used during hash sync replay of historical messages.
 *
 * @param {object} specifications - The new/updated application specifications to validate
 * @param {string} specifications.name - Application name
 * @param {number} specifications.version - Specification version (1-4+)
 * @param {string} [specifications.repotag] - Docker image repository:tag (v1-3)
 * @param {Array} [specifications.compose] - Component definitions (v4+)
 * @param {object} previousAppSpecs - Previous app specifications (from getPreviousAppSpecifications)
 * @returns {Promise<boolean>} Returns true if update is compatible
 * @throws {Error} When update violates version-specific compatibility rules:
 *   - Component count mismatch (v4+)
 *   - Component name changes (v4+)
 *   - Repository tag changes (v1-3)
 *   - Version downgrade from v4+ to v1-3
 */
async function validateApplicationUpdateCompatibility(specifications, previousAppSpecs) {
  const appSpecs = previousAppSpecs;

  if (specifications.version >= 4) {
    if (appSpecs.version >= 4) {
      // Both current and update are v4+ compositions

      // For version 8+, allow component count and name changes
      if (specifications.version >= 8 && appSpecs.version >= 8) {
        // Version 8+ allows flexible component changes
        // Component count and names can change - will trigger hard redeploy
        log.info(`Version 8+ app "${specifications.name}" allows component structure changes`);
      } else {
        // Component count must remain constant for v4-7
        if (specifications.compose.length !== appSpecs.compose.length) {
          throw new Error(
            `Application update rejected: Cannot change the number of components for "${specifications.name}". `
            + `Previous version has ${appSpecs.compose.length} component(s), new version has ${specifications.compose.length}. `
            + 'Component count must remain constant for v4-7 applications. Upgrade to version 8 to enable this feature.',
          );
        }

        // Component names must remain constant (but repotag can change) for v4-7
        appSpecs.compose.forEach((appComponent) => {
          const newSpecComponentFound = specifications.compose.find((appComponentNew) => appComponentNew.name === appComponent.name);
          if (!newSpecComponentFound) {
            const oldNames = appSpecs.compose.map((c) => c.name).join(', ');
            const newNames = specifications.compose.map((c) => c.name).join(', ');
            throw new Error(
              `Application update rejected: Component "${appComponent.name}" not found in new specification for "${specifications.name}". `
              + `Component names must remain constant for v4-7 applications. Previous components: [${oldNames}], New components: [${newNames}]. `
              + 'Upgrade to version 8 to enable component name changes. Note: Docker image tags (repotag) can be changed.',
            );
          }
          // v4+ allows for changes of repotag (Docker image tags)
        });
      }
    } else { // Update is v4+ and current app is v1-3
      // Node will perform hard redeploy of the app to migrate from v1-3 to v4+
    }
  } else if (appSpecs.version >= 4) {
    throw new Error(
      `Application update rejected: Cannot downgrade "${specifications.name}" from v4+ to v${specifications.version}. `
      + 'Version rollbacks from v4+ specifications to older versions (v1-3) are not permitted. '
      + `Current version: v${appSpecs.version}, Attempted version: v${specifications.version}.`,
    );
  } else { // Both update and current app are v1-3
    // v1-3 specifications do not allow repotag changes
    // eslint-disable-next-line no-lonely-if
    if (appSpecs.repotag !== specifications.repotag) {
      throw new Error(
        `Application update rejected: Cannot change Docker image repository/tag for v1-3 application "${specifications.name}". `
        + `Previous repotag: "${appSpecs.repotag}", New repotag: "${specifications.repotag}". `
        + 'Repository tag changes are only allowed for v4+ applications. Consider upgrading to v4+ specification format.',
      );
    }
  }
  return true;
}

/**
 * Validate and broadcast an app update to the network.
 * Business logic only — no HTTP concerns.
 * @param {object} params - Update parameters
 * @param {object} params.appSpecification - The app specification
 * @param {number} params.timestamp - Message timestamp
 * @param {string} params.signature - Message signature
 * @param {string} params.type - Message type (fluxappupdate/zelappupdate)
 * @param {number} params.version - Message version
 * @param {{remoteAddress?: string, headers?: object}} params.client - The request's socket peer and headers
 * @returns {Promise<string>} The message hash
 */
async function updateAppGlobaly(params) {
  const {
    appSpecification, timestamp, signature, type: messageType, version: typeVersion, client,
  } = params;

  if (!appSpecification || !timestamp || !signature || !messageType || !typeVersion) {
    throw new Error('Incomplete message received. Check if appSpecification, timestamp, type, version and signature are provided.');
  }
  if (messageType !== 'zelappupdate' && messageType !== 'fluxappupdate') {
    throw new Error('Invalid type of message');
  }
  if (typeVersion !== 1) {
    throw new Error('Invalid version of message');
  }

  const cleanTimestamp = serviceHelper.ensureNumber(timestamp);
  const cleanSignature = serviceHelper.ensureString(signature);
  const cleanMessageType = serviceHelper.ensureString(messageType);
  const cleanTypeVersion = serviceHelper.ensureNumber(typeVersion);

  const timestampNow = Date.now();
  if (cleanTimestamp < timestampNow - 1000 * 3600) {
    throw new Error('Message timestamp is over 1 hour old, not valid. Check if your computer clock is synced and restart the registration process.');
  } else if (cleanTimestamp > timestampNow + 1000 * 60 * 5) {
    throw new Error('Message timestamp from future, not valid. Check if your computer clock is synced and restart the registration process.');
  }

  const syncStatus = daemonServiceMiscRpcs.isDaemonSynced();
  if (!syncStatus.data.synced) {
    throw new Error('Daemon not yet synced.');
  }
  const daemonHeight = syncStatus.data.height;

  const appSpecObj = serviceHelper.ensureObject(appSpecification);
  verifyEncryptedSpec(appSpecObj);
  const appSpecDecrypted = await checkAndDecryptAppSpecs(appSpecObj, { daemonHeight });
  const appSpecFormatted = specificationFormatter(appSpecDecrypted);

  // eslint-disable-next-line global-require
  const appRequirements = require('../appRequirements/appValidator');
  await appRequirements.verifyAppSpecifications(appSpecFormatted, daemonHeight, true);

  if (appSpecFormatted.version === 7 && appSpecFormatted.nodes.length > 0) {
    // eslint-disable-next-line no-restricted-syntax
    for (const appComponent of appSpecFormatted.compose) {
      // eslint-disable-next-line global-require
      const appSecurity = require('../appSecurity/imageManager');
      if (appComponent.secrets) {
        // eslint-disable-next-line no-await-in-loop
        await appSecurity.checkAppSecrets(appSpecFormatted.name, appComponent, appSpecFormatted.owner, false);
      }
      if (appComponent.repoauth) {
        // eslint-disable-next-line no-await-in-loop
        await appSecurity.checkAppRepoauth(appSpecFormatted.name, appComponent, appSpecFormatted.owner, false);
      }
    }
  }

  const isEnterprise = Boolean(appSpecObj.version >= 8 && appSpecObj.enterprise);
  const toVerify = isEnterprise ? specificationFormatter(appSpecObj) : appSpecFormatted;

  // The app being updated: the previous spec every peer judges this message against when it
  // reaches it (storeAppTemporaryMessage and the promotion re-check both call
  // getPreviousAppSpecifications), or this node's global spec when its message log does not hold
  // the app. Verifying against anything else lets this node accept a message its peers then
  // refuse: the broadcast never comes back and the caller is told "Unable to update application
  // on the network" with no reason. It is the newest message for the name whether or not its
  // term has ended, so an owner renews an expired app here. It comes back decrypted, which
  // verifyAppMessageUpdateSignature needs for the usersToExtend expire-only comparison of an
  // enterprise app (globalAppsInformation holds compose/contacts stripped).
  // eslint-disable-next-line global-require
  const registryManager = require('../appDatabase/registryManager');
  let previousAppSpec = await registryManager.getPreviousAppSpecifications(appSpecFormatted);
  if (!previousAppSpec) {
    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);
    const appInfo = await dbHelper.findOneInDatabase(database, globalAppsInformation, { name: appSpecFormatted.name }, { projection: { _id: 0 } });
    if (!appInfo) {
      throw new Error('Flux App update received but application to update does not exist!');
    }
    previousAppSpec = appInfo;
    if (appInfo.version >= 8 && appInfo.enterprise) {
      try {
        const decryptedPreviousSpec = await checkAndDecryptAppSpecs(appInfo, { daemonHeight: appInfo.height });
        previousAppSpec = specificationFormatter(decryptedPreviousSpec);
      } catch {
        previousAppSpec = specificationFormatter(appInfo);
      }
    }
  }
  if (previousAppSpec.version <= 3 && appSpecFormatted.version <= 3 && previousAppSpec.repotag !== appSpecFormatted.repotag) {
    throw new Error('Flux App update of repotag is not allowed');
  }
  const appOwner = previousAppSpec.owner;

  // eslint-disable-next-line global-require
  const appMessaging = require('../appMessaging/messageVerifier');
  await appMessaging.verifyAppMessageUpdateSignature(cleanMessageType, cleanTypeVersion, toVerify, cleanTimestamp, cleanSignature, appOwner, daemonHeight, previousAppSpec);

  // Enforce version upgrade policy
  const { latestSupportedSpecVersion } = config.fluxapps;
  if (previousAppSpec.version !== appSpecFormatted.version && appSpecFormatted.version !== latestSupportedSpecVersion) {
    throw new Error(
      `Application update rejected: Version changes are only allowed when updating to version ${latestSupportedSpecVersion} (current latest supported version). `
      + `Current version: ${previousAppSpec.version}, Attempted version: ${appSpecFormatted.version}. `
      + `To update this application, please use version ${latestSupportedSpecVersion} specifications.`,
    );
  }

  // Validate structural compatibility, against the same previous spec as the peers
  await validateApplicationUpdateCompatibility(appSpecFormatted, previousAppSpec);

  // placement feasibility applies to updates too: a narrowed geolocation,
  // raised instance count or grown sizing must not buy a spec the network
  // provably cannot satisfy - the redeploy would strip the out-of-geo
  // instances and leave the app below its count, or at zero. Placed after the
  // previous spec is resolved so an update that changes nothing
  // placement-relevant - a renewal, a cancellation - is never refused.
  await placementFeasibility.checkPlacementFeasibility(appSpecFormatted, 'updateAppGlobaly', previousAppSpec);

  if (isEnterprise) {
    appSpecFormatted.contacts = [];
    appSpecFormatted.compose = [];
  }

  const message = cleanMessageType + cleanTypeVersion + JSON.stringify(appSpecFormatted) + cleanTimestamp + cleanSignature;
  const messageHASH = await generalService.messageHash(message);

  // A message the network already holds is answered with its hash, before the
  // allowance counts it a second time.
  if (await admissionQuorum.alreadyAdmitted(messageHASH)) return messageHASH;

  const tag = await unpaidAdmission.tagSubmission(client, daemonHeight);

  // As every node rebuilds it to check this node's signature on it.
  const temporaryAppMessage = unpaidAdmission.admittedMessage({
    type: cleanMessageType,
    version: cleanTypeVersion,
    appSpecifications: appSpecFormatted,
    hash: messageHASH,
    timestamp: cleanTimestamp,
    signature: cleanSignature,
    arcaneSender: isArcane,
    ...tag,
  });
  await admissionQuorum.admit(temporaryAppMessage, { daemonHeight });
  return messageHASH;
}

/**
 * API endpoint to update application globally
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {Promise<void>} Update result
 */
async function updateAppGlobalyApi(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.USER, authOf(req));
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
      return;
    }
    // eslint-disable-next-line global-require
    const { peerManager } = require('../utils/peerState');
    if (peerManager.outboundCount < config.fluxapps.minOutgoing) {
      throw new Error('Sorry, This Flux does not have enough outgoing peers for safe application update');
    }
    if (peerManager.inboundCount < config.fluxapps.minIncoming) {
      throw new Error('Sorry, This Flux does not have enough incoming peers for safe application update');
    }
    admissionQuorum.requireQuorum();

    const processedBody = req.body;
    const hash = await updateAppGlobaly({
      appSpecification: processedBody.appSpecification,
      timestamp: processedBody.timestamp,
      signature: processedBody.signature,
      type: processedBody.type,
      version: processedBody.version,
      client: { remoteAddress: callerAddress(req), headers: req.headers },
    });

    const responseHash = messageHelper.createDataMessage(hash);
    res.json(responseHash);
  } catch (error) {
    log.warn(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    // Another node may admit it: the status lets a client or balancer move on.
    if (error instanceof admissionQuorum.AdmissionUnavailableError) res.status(503);
    // No node of this kind ever admits it.
    if (error instanceof admissionQuorum.AdmissionNotSupportedError) res.status(501);
    res.json(errorResponse);
  }
}

/**
 * The app/component identifier a docker container name carries, with the
 * runtime prefix removed. Containers are named `/flux<identifier>`, and
 * `/zel<identifier>` for anything installed before the rename.
 * @param {string} containerName Docker's name, leading slash included.
 * @returns {string} The identifier the election and the specs both use.
 */
function identifierFromContainerName(containerName) {
  return containerName.startsWith('/zel') ? containerName.slice(4) : containerName.slice(5);
}

/**
 * Whether this node is the primary currently elected to run an app's `g:`
 * component.
 *
 * A `g:` component runs on one node at a time, and that node is the one writing
 * to the volume. Handing the app back from under it drops whatever it has
 * written since the peer last reported the folder complete, so the primary
 * stands down and lets masterSlaveApps elect a successor before it may leave.
 *
 * The election keys one identifier per app - the app name below v4, and
 * `<component>_<app>` above it - so both forms are matched.
 *
 * Three states, because two cannot express what is known here. An empty
 * election table means either "no node is primary" or "the election has not
 * run", and the caller destroys a volume on the difference. Every other
 * unavailable input in canSafelyRemoveApp refuses; so does this one.
 *
 * Only a fresh verdict that NAMES a primary answers false. "FDM named nobody"
 * is null rather than false, because FDM registration lags a node actually
 * starting the component by ~110s (see the note at the `all` peer check below),
 * and throughout that window it reports no primary while an instance is live -
 * so on a node running the component it is the likeliest single reading of "no
 * primary" that this node is the one just promoted.
 *
 * Null is also returned when no verdict has been recorded for the app, or when
 * the one on record has gone stale: the election refreshes every
 * masterSlaveIntervalMs, so an entry older than PRIMARY_ELECTION_STALE_MS means
 * it has stopped running rather than that nothing has changed.
 * @param {string} appName Global app name.
 * @param {string} localSocketAddr This node's socket address.
 * @param {number} [now] Epoch ms, injectable for tests.
 * @returns {boolean|null} True if this node is the elected primary, false if
 *   another node provably is, null if the election cannot say.
 */
function isElectedPrimaryHere(appName, localSocketAddr, now = Date.now()) {
  let namesAPrimary = false;
  // eslint-disable-next-line no-restricted-syntax
  for (const [identifier, checkedAt] of primaryElectionCheckedAt) {
    const namesThisApp = identifier === appName || identifier.endsWith(`_${appName}`);
    if (!namesThisApp) continue;
    if (now - checkedAt > PRIMARY_ELECTION_STALE_MS) continue;
    const masterIp = mastersRunningGSyncthingApps.get(identifier);
    if (!masterIp) continue;
    namesAPrimary = true;
    if (ipsMatch(masterIp, localSocketAddr)) return true;
  }
  return namesAPrimary ? false : null;
}

/**
 * The other holder running a component, in its own words: what the election reads, so it
 * holds when FDM names nobody.
 * @param {Array<{ip: string}>} locations The app's locations.
 * @param {string} localSocketAddr This node, never asked.
 * @param {object} ctx As peerComponentState, without `label` and `logPrefix`.
 * @returns {Promise<string|null>} The holder's socket address.
 */
async function peerRunning(locations, localSocketAddr, ctx) {
  // eslint-disable-next-line no-restricted-syntax
  for (const { ip } of locations) {
    if (!socketAddressesMatch(ip, localSocketAddr)) {
      // eslint-disable-next-line no-await-in-loop
      const state = await peerComponentState(ip, { ...ctx, label: 'holder', logPrefix: 'Give-up-an-app pass' });
      if (state === PeerComponent.RUNNING) return ip;
    }
  }
  return null;
}

/**
 * Why this node gives up an app; reasonToGiveUpApp names one. The values are
 * published and logged as they are.
 */
const GiveUpReason = Object.freeze({
  NONE: 'NONE',
  SURPLUS: 'SURPLUS',
  EVACUATION: 'EVACUATION',
  MISPLACED: 'MISPLACED',
  OUTGROWN: 'OUTGROWN',
  UNSUITED: 'UNSUITED',
  UNBUILDABLE: 'UNBUILDABLE',
});

// The reasons an app is handed back to the network in turn, one holder per
// refill, rather than trimmed as a surplus.
const HANDED_BACK = new Set([
  GiveUpReason.EVACUATION, GiveUpReason.MISPLACED, GiveUpReason.OUTGROWN, GiveUpReason.UNSUITED,
  GiveUpReason.UNBUILDABLE,
]);

const UnrunnableImage = Object.freeze({
  SAME: 'unchanged',
  CHANGED: 'republished',
  UNKNOWN: 'unknown',
});

/**
 * Whether a tag still names the build this node found it cannot run. Asks the
 * registry for the tag's digest only, the request the image update check makes.
 * @param {string} appName
 * @param {{image: {repotag: string, digest: string|null}|null, repoauth: string|null, version: number}} unrunnable
 * @returns {Promise<string>} An UnrunnableImage: UNKNOWN when no digest was
 *   recorded or the registry gave none.
 */
async function unrunnableImageNow(appName, unrunnable) {
  const { image } = unrunnable;
  if (!image?.digest) return UnrunnableImage.UNKNOWN;
  // eslint-disable-next-line global-require
  const imageUpdateService = require('../imageUpdateService');
  const remote = await imageUpdateService.getRemoteManifestDigest(image.repotag, unrunnable.repoauth, unrunnable.version, appName);
  if (remote.error || !remote.digest) return UnrunnableImage.UNKNOWN;
  return remote.digest === image.digest ? UnrunnableImage.SAME : UnrunnableImage.CHANGED;
}

/**
 * Whether this node should give up an app, and why.
 *
 * Six reasons, one answer. SURPLUS: the app runs on more nodes than it needs
 * and this node holds the junior instance. EVACUATION: the node is shedding what
 * it holds because it is no longer fit to serve, and this app's turn has come.
 * MISPLACED: the published location table places this node outside the app's
 * geolocation, and this app's turn has come. OUTGROWN: the app's registered
 * specification asks for more cpu, ram or disk than this node can give it, and
 * this app's turn has come; until then it runs here at the specification it has.
 * UNSUITED: the app's registered specification asks for a kind of node this one
 * is not (hwRequirements.nodeKindShortfall) and this app's turn has come; until
 * then it runs here at the specification it has. UNBUILDABLE: the app syncs data, a
 * container of it is gone and this node has failed to rebuild it on every rung of the
 * ladder (appsRuntimeState.isUnbuildable), and this app's turn has come.
 *
 * Only the reason is decided here. Whether it is SAFE to act on it is
 * appEvacuationSafety's question, and both must agree - a count has never been
 * able to tell a redundant copy from the last one that holds the data.
 * @param {object} installedApp Locally installed app record.
 * @param {object[]} runningAppList Instance locations for the app.
 * @param {string} localSocketAddr This node's socket address.
 * @param {object} [deps] Injected collaborators for the surplus probe.
 * @param {Function} [deps.isComponentRunningLocally] Whether a component
 *   identifier is running on this node right now.
 * @param {object} [deps.liveness] Peer folder liveness, for judging a silent peer.
 * @param {object} [deps.turn] What the evacuation turn is judged on: see
 *   residentialNodeDosService.mayEvacuateApp.
 * @param {Array<{collateral: string, key: string, expireAt: Date}>} deps.turn.holders
 *   The app's holders by their signed announcements.
 * @param {{collateral: string, key: string}} deps.turn.own This node's collateral
 *   and signing key.
 * @param {{timeMs: number, previousTimeMs: number}} deps.turn.pass
 * @param {object|null} [deps.misplaced] The app's geolocation verdict when it
 *   is a FAIL on the location table's word, otherwise null.
 * @param {string|null} [deps.outgrown] Why this node cannot hold the app at its
 *   registered specification, otherwise null.
 * @param {string|null} [deps.unsuited] Why this node is not the kind of node the
 *   app's registered specification asks for, otherwise null.
 * @param {string|null} [deps.unbuildable] The components whose container this node cannot
 *   rebuild, otherwise null.
 * @returns {Promise<{giveUp: boolean, reason: string, detail: string}>}
 */
async function reasonToGiveUpApp(installedApp, runningAppList, localSocketAddr, deps = {}) {
  // lazy load to avoid circular dependency
  // eslint-disable-next-line global-require
  const residentialNodeDosService = require('../residentialNodeDosService');
  const minInstances = installedApp.instances || config.fluxapps.minimumInstances;

  // A surplus this node declined to act on, carried out of the block so the
  // decision can be reported without returning here - a node that is also
  // evacuating must still reach the evacuation gate below.
  let surplusDeclined = null;

  if (runningAppList.length > minInstances) {
    // junior end first: the newest instance stands aside, ties broken
    // by the shared ordering so every node names the same surplus
    const ordered = [...runningAppList].sort((a, b) => compareInstanceSeniority(b, a));
    const index = ordered.findIndex((x) => socketAddressesMatch(x.ip, localSocketAddr));
    // The app's g: components: run on one node at a time, by its primary, and
    // together they are what that node writes.
    const writers = mountParser.gComponentIdentifiers(installedApp);
    const writer = writers.join(', ');
    const detail = `running on ${runningAppList.length} instances (max: ${minInstances}) and this node is the newest`;

    // "THE NEWEST STANDS ASIDE" IS A STAND-IN FOR "THE LEAST VALUABLE COPY
    // STANDS ASIDE", and when the newest copy is the one WRITING the stand-in
    // is backwards - that is the most valuable copy on the network, not the
    // least. The election is allowed to seat the writer anywhere in the order:
    // it skips instances whose data has not finished syncing and starts
    // whichever one is ready, and the designated-leader branch leaves the order
    // outright. So the two rules can land on the same node.
    //
    // The node stays, and the next copy trims instead. What it does NOT do is
    // stop the writer to make the ordering come true: an app is over-served,
    // not down, and interrupting the one node serving it to tidy up the count
    // is a worse outcome than the count being wrong for another pass.
    if (index === 0) {
      const runsWriter = Boolean(deps.isComponentRunningLocally)
        && (await Promise.all(writers.map((each) => deps.isComponentRunningLocally(each)))).includes(true);
      if (!runsWriter) return { giveUp: true, reason: GiveUpReason.SURPLUS, detail };
      // Carried out to the evacuation gate rather than returned past it, for the
      // reason the second-newest branch below is: a node that is also draining
      // must still be asked whether it should hand this app back. Returned here,
      // an evacuating node that is the newest copy AND runs the writer answers
      // "staying" forever - when the gate would have stood it down, let a peer
      // take the writer, and released it on the next pass.
      surplusDeclined = {
        code: 'NEWEST_HOLDS_WRITER',
        detail: `this node is the newest but holds ${writer}; the next copy trims instead`,
      };
    }

    // The next copy, and it steps in ONLY on a positive confirmation that the
    // newest is running the writer. Every node ranks the same shared order, but
    // "who is writing" is each node's own reading and FDM's registration lags
    // it by ~110s - so a second node acting on a guess is how two copies leave
    // at once, which is the failure the shared order exists to prevent.
    //
    // Silence, a timeout, a refusal, "not running": all mean this node does
    // nothing, and nothing is exactly today's behaviour. The rule can only ever
    // fail towards no trim, never towards two.
    if (index === 1 && writers.length && deps.liveness) {
      // eslint-disable-next-line no-await-in-loop
      const newestState = await peerComponentState(ordered[0].ip, {
        appIds: writers.map((each) => dockerService.getAppIdentifier(each)),
        identifier: writers[0],
        appName: installedApp.name,
        liveness: deps.liveness,
        label: 'the newest copy',
        logPrefix: 'giveUpApp',
      });
      if (newestState === PeerComponent.RUNNING) {
        return {
          giveUp: true,
          reason: GiveUpReason.SURPLUS,
          detail: `${detail.replace('this node is the newest', `the newest copy holds ${writer}, so this node trims`)}`,
        };
      }
      // DECLINING IS A DECISION, and it is reported as one. The newest copy's
      // own refusal already reports SURPLUS with giveUp false; this one fell
      // through to NONE - which is what the pass reports when the app has no
      // surplus at all. So "there is a surplus and I will not act on a guess"
      // and "there is nothing here to trim" reached the event stream
      // identically, and the single observation that would catch this rule
      // failing open was not available to anything watching it.
      surplusDeclined = {
        code: 'WRITER_UNCONFIRMED',
        detail: `${detail} but the newest copy could not be confirmed to hold ${writer} (${newestState}); nothing is trimmed`,
      };
    }
  }

  if (residentialNodeDosService.isEvacuating()) {
    const verdict = residentialNodeDosService.mayEvacuateApp(deps.turn.holders, deps.turn.own, minInstances, deps.turn.pass);
    if (verdict.ok) {
      return {
        giveUp: true,
        reason: GiveUpReason.EVACUATION,
        detail: 'node is not fit to serve and is handing its apps back',
      };
    }
    return {
      giveUp: false, reason: GiveUpReason.EVACUATION, code: verdict.code, detail: verdict.reason,
    };
  }

  // Misplaced holders leave one per refill, never all at once. A departure takes
  // the app below its instance count, and every other misplaced holder waits
  // until a correctly placed node has taken the gap. With nowhere correctly
  // placed to go, the gap stays open and the rest stay where they are: an app
  // running outside its geolocation keeps its data and keeps serving, which is
  // better than an app that has neither.
  if (deps.misplaced) {
    const verdict = handbackTurns.mayHandBack(
      deps.turn.holders,
      deps.turn.own,
      minInstances,
      deps.turn.pass,
      residentialNodeDosService.TURN_MS,
    );
    if (verdict.ok) {
      return {
        giveUp: true,
        reason: GiveUpReason.MISPLACED,
        detail: `the location table places this node outside the app's geolocation (${deps.misplaced.reason})`,
      };
    }
    return {
      giveUp: false, reason: GiveUpReason.MISPLACED, code: verdict.code, detail: verdict.reason,
    };
  }

  // An outgrown app leaves the way a misplaced one does: one holder per refill,
  // and the rest keep it running until nodes with room have taken the gap.
  if (deps.outgrown) {
    const verdict = handbackTurns.mayHandBack(
      deps.turn.holders,
      deps.turn.own,
      minInstances,
      deps.turn.pass,
      residentialNodeDosService.TURN_MS,
    );
    if (verdict.ok) {
      return {
        giveUp: true,
        reason: GiveUpReason.OUTGROWN,
        detail: `this node cannot hold the app at its registered specification (${deps.outgrown})`,
      };
    }
    return {
      giveUp: false, reason: GiveUpReason.OUTGROWN, code: verdict.code, detail: verdict.reason,
    };
  }

  // An unsuited app leaves the same way.
  if (deps.unsuited) {
    const verdict = handbackTurns.mayHandBack(
      deps.turn.holders,
      deps.turn.own,
      minInstances,
      deps.turn.pass,
      residentialNodeDosService.TURN_MS,
    );
    if (verdict.ok) {
      return {
        giveUp: true,
        reason: GiveUpReason.UNSUITED,
        detail: `this node cannot run the app at its registered specification (${deps.unsuited})`,
      };
    }
    return {
      giveUp: false, reason: GiveUpReason.UNSUITED, code: verdict.code, detail: verdict.reason,
    };
  }

  // An app a container of which this node cannot rebuild leaves the same way, so an
  // image no node can pull costs the app one copy at most: the gap that copy leaves
  // stays open, and holds the rest where they are.
  if (deps.unbuildable) {
    const verdict = handbackTurns.mayHandBack(
      deps.turn.holders,
      deps.turn.own,
      minInstances,
      deps.turn.pass,
      residentialNodeDosService.TURN_MS,
    );
    if (verdict.ok) {
      return {
        giveUp: true,
        reason: GiveUpReason.UNBUILDABLE,
        detail: `this node cannot rebuild the container of ${deps.unbuildable}`,
      };
    }
    return {
      giveUp: false, reason: GiveUpReason.UNBUILDABLE, code: verdict.code, detail: verdict.reason,
    };
  }

  if (surplusDeclined) {
    return {
      giveUp: false, reason: GiveUpReason.SURPLUS, code: surplusDeclined.code, detail: surplusDeclined.detail,
    };
  }
  return { giveUp: false, reason: GiveUpReason.NONE, detail: '' };
}

/**
 * The single pass that decides whether this node should stop holding an app.
 *
 * At most one app goes per pass, and the PASS is the spacing: this returns as
 * soon as one app has gone, and explorerService runs it again every
 * removeFluxAppsPeriod * speedMultiplier blocks. One pass runs at a
 * time: a pass started while another is running returns at once, and the
 * scanner asks again on a later block.
 * @param {object} pass
 * @param {number} pass.height the block this pass runs on
 * @param {number} pass.period blocks between passes
 * @param {number} pass.time the time of the block this pass fell due on, epoch seconds
 * @param {number} pass.previousTime the time of the block the pass before fell due on, epoch seconds
 * @returns {void} Return statement is only used here to interrupt the function and nothing is returned.
 */
async function checkAndRemoveApplicationInstance({
  height, period, time, previousTime,
}) {
  if (giveUpPassLock.locked) {
    log.info('Give-up-an-app pass skipped: another give-up pass is running');
    fluxEventBus.publish('giveUp:passSkipped', { height });
    return;
  }
  giveUpPassLock.register();
  fluxEventBus.publish('giveUp:passStarted', { height });
  // The copies under this pass's attempt: at most one app's, as a pass acts once.
  let attempted = null;
  // To check if more than allowed instances of application are running
  // check if synced
  try {
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GIVEUP_BEFORE_PASS);
    const synced = await generalService.checkSynced();
    if (synced !== true) {
      log.info('Application duplication removal paused. Not yet synced');
      return;
    }

    const installedAppsRes = await getInstalledAppsFromDb();
    if (installedAppsRes.status !== 'success') {
      throw new Error('Failed to get installed Apps');
    }
    // Decrypted, because every rule below reads an app's components, and an
    // enterprise app's stored compose is empty: its components exist only in the
    // encrypted blob. An app that does not decrypt is decided nothing about this
    // pass: read without its components it looks stateless and without a writer.
    const { readable: appsInstalled, unreadable } = await decryptEnterpriseApps(installedAppsRes.data, { formatSpecs: false });
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GIVEUP_AFTER_READ);
    unreadable.forEach((app) => fluxEventBus.publish('giveUp:considered', {
      appName: app.name,
      giveUp: false,
      reason: GiveUpReason.NONE,
      code: 'UNREADABLE',
      detail: 'its specification could not be decrypted; it is decided on a later pass',
    }));
    // lazy load to avoid circular dependency
    // eslint-disable-next-line global-require
    const appUninstaller = require('./appUninstaller');
    // eslint-disable-next-line global-require
    const registryManager = require('../appDatabase/registryManager');
    // eslint-disable-next-line global-require
    const evacuationSafety = require('./appEvacuationSafety');
    // eslint-disable-next-line global-require
    const residentialNodeDosService = require('../residentialNodeDosService');

    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddr) {
      log.info('Give-up-an-app pass skipped: local socket address unknown');
      return;
    }

    // Which components this node is actually running, read once for the pass
    // rather than once per app. Only the g: ones matter downstream: a node not
    // running the writer component cannot be the writer, which is what lets the
    // safety gate answer without FDM on every node that is merely holding a
    // synced copy.
    // eslint-disable-next-line global-require
    const appQueryService = require('../appQuery/appQueryService');
    const runningRes = await appQueryService.listRunningApps();
    const runningIdentifiers = runningRes && runningRes.status === 'success' && Array.isArray(runningRes.data)
      ? new Set(runningRes.data.map((app) => identifierFromContainerName(app.Names[0])))
      : null;
    if (!runningIdentifiers) {
      log.warn('Give-up-an-app pass: running container list unreadable; every g: component is treated as running here');
    }
    // Unreadable is not "not running". A container list this node cannot read
    // says nothing about what is on its disk, and answering "not running" would
    // route every app straight past the primary check.
    const isComponentRunningLocally = async (identifier) => (
      runningIdentifiers ? runningIdentifiers.has(identifier) : true
    );

    // One per pass, so a peer asked about twice is asked once. Lazy - it does no
    // work at all unless a probe below actually goes silent.
    const liveness = createPeerFolderLiveness();

    // An app can leave by routes this pass never sees - an operator removal, a
    // redeploy - and a counter for one this node no longer holds is a leak.
    const heldNames = new Set(installedAppsRes.data.map((app) => app.name));
    // eslint-disable-next-line no-restricted-syntax
    for (const name of giveUpRefusals.keys()) {
      if (!heldNames.has(name)) giveUpRefusals.delete(name);
    }
    unrunnableSpecifications.keepOnly(heldNames);
    const evacuating = residentialNodeDosService.isEvacuating();
    // The GLOBAL spec, the same authority the safety gate reads: an owner's
    // geolocation change this node has not yet reinstalled from must not move
    // the app on the strength of the spec it is about to replace. Only the
    // table's word moves an installed app: the node's own ip-api report can be
    // wrong about where it is, and an unproven region is not a wrong one; both
    // still refuse an install. Anything that cannot be read moves nothing.
    //
    // The global spec also says whether this node can take it. OUTGROWN: a
    // registered specification this node has not taken because its cpu, ram or
    // disk does not fit, counted without the app's own share. UNSUITED: one that
    // asks for a kind of node this one is not. A node that cannot read what it
    // has, holds or is, or the specification, is neither.
    // UNRUNNABLE: the image an UNSUITED verdict rests on when it rests on this
    // node's finding that it cannot run an image, with what asking the registry
    // about that image again takes.
    // An enterprise specification is decrypted only on ArcaneOS. Elsewhere it is read as
    // registered: what kind of node it asks for, its geolocation and its instance count
    // are outside the encrypted part.
    const decryptable = (spec) => isArcane || !(spec.version >= 8 && spec.enterprise);
    const registeredSpecification = (appName) => registryManager.getApplicationGlobalSpecifications(appName, { sealedAsRegistered: true });
    const readUnfit = async (appName, spec) => {
      const installed = appsInstalled.find((app) => app.name === appName);
      if (!installed || installed.hash === spec.hash) return { outgrown: null, unsuited: null, unrunnable: null };
      if (!decryptable(spec)) {
        const unsuited = await hwRequirements.nodeKindShortfall(spec).catch(() => null);
        return { outgrown: null, unsuited, unrunnable: null };
      }
      let registered;
      try {
        registered = await checkAndDecryptAppSpecs(spec);
      } catch (error) {
        log.warn(`Give-up-an-app pass: the registered specification of ${appName} could not be read: ${error.message}`);
        return { outgrown: null, unsuited: null, unrunnable: null };
      }
      const outgrown = await hwRequirements.hwShortfall(registered, { replacing: appName }).catch((error) => {
        log.warn(`Give-up-an-app pass: whether ${appName} fits at its registered specification could not be read: ${error.message}`);
        return null;
      });
      const unsuited = await hwRequirements.nodeKindShortfall(registered).catch((error) => {
        log.warn(`Give-up-an-app pass: whether this node is the kind of node ${appName} asks for could not be read: ${error.message}`);
        return null;
      });
      if (unsuited !== null) return { outgrown, unsuited, unrunnable: null };
      const reason = unrunnableSpecifications.reasonFor(appName, spec.hash);
      if (reason === null) return { outgrown, unsuited: null, unrunnable: null };
      const image = unrunnableSpecifications.imageFor(appName, spec.hash);
      const component = registered.compose?.find((each) => each.name === image?.component) ?? registered;
      return {
        outgrown,
        unsuited: reason,
        unrunnable: {
          hash: spec.hash, image, repoauth: component.repoauth || null, version: registered.version,
        },
      };
    };
    const readPlacement = async (appName) => {
      try {
        const spec = await registeredSpecification(appName);
        if (!spec) return {
          misplaced: null, outgrown: null, unsuited: null, unrunnable: null, unread: true,
        };
        const geo = await hwRequirements.appGeolocationVerdict(spec);
        const onTable = geo.verdict === hwRequirements.GeoVerdict.FAIL && geo.source === hwRequirements.GeoSource.TABLE;
        return {
          misplaced: onTable ? geo : null,
          ...await readUnfit(appName, spec),
          unread: geo.verdict === hwRequirements.GeoVerdict.UNKNOWN,
        };
      } catch (error) {
        log.warn(`Give-up-an-app pass: geolocation of ${appName} unreadable: ${error.message}`);
        return {
          misplaced: null, outgrown: null, unsuited: null, unrunnable: null, unread: true,
        };
      }
    };
    // The components whose container this node cannot rebuild, or null. Only for an app
    // that syncs data: the data of one that does not is on this node alone, and the safety
    // gate does not ask about it.
    const readUnbuildable = async (appName) => {
      const installed = appsInstalled.find((app) => app.name === appName);
      if (!mountParser.syncedComponentIdentifiers(installed).length) return null;
      const identifiers = mountParser.componentIdentifiers(installed);
      const unbuildable = await Promise.all(identifiers.map((identifier) => appsRuntimeState.isUnbuildable(identifier)));
      return identifiers.filter((_identifier, index) => unbuildable[index]).join(', ') || null;
    };
    const readStanding = async (appName) => {
      const placement = await readPlacement(appName);
      try {
        return { ...placement, unbuildable: await readUnbuildable(appName) };
      } catch (error) {
        log.warn(`Give-up-an-app pass: whether the containers of ${appName} can be rebuilt could not be read: ${error.message}`);
        return { ...placement, unbuildable: null, unread: true };
      }
    };
    // Once per app per pass.
    const placementByApp = new Map();
    const placementOf = async (appName) => {
      if (!placementByApp.has(appName)) placementByApp.set(appName, await readStanding(appName));
      return placementByApp.get(appName);
    };
    // A stand-down for an app that left by any route has nothing left to hold,
    // and one for an app this node is no longer leaving has nothing left to
    // wait for. Released here, before the pass acts on any app, so a stopped
    // component is not held a pass longer by an action on another.
    // eslint-disable-next-line no-restricted-syntax
    for (const identifier of standingDown.keys()) {
      const appName = standDownOwner(identifier);
      const held = heldNames.has(appName);
      // eslint-disable-next-line no-await-in-loop
      const placement = held ? await placementOf(appName) : null;
      // A placement that could not be read says nothing has changed: only an answer ends
      // a leave, and the owned turn below ends it for good.
      const stillLeaving = held && (evacuating || placement.misplaced !== null || placement.outgrown !== null
        || placement.unsuited !== null || placement.unbuildable !== null || placement.unread);
      if (!held) {
        standingDown.delete(identifier);
      } else if (!stillLeaving) {
        standingDown.delete(identifier);
        log.warn(`${identifier} stood down on a node no longer leaving the app; standing for election again`);
        fluxEventBus.publish('giveUp:standDownReleased', { identifier, reason: 'NOT_LEAVING' });
      }
    }
    const pass = { timeMs: time * 1000, previousTimeMs: previousTime * 1000 };
    const currentTurn = residentialNodeDosService.turnOf(pass.timeMs);
    // Read once, and only by a pass that has an app to hand back.
    let own = null;

    // eslint-disable-next-line no-restricted-syntax
    for (const installedApp of appsInstalled) {
      // eslint-disable-next-line no-await-in-loop
      const runningAppList = await registryManager.appLocation(installedApp.name);
      // eslint-disable-next-line no-await-in-loop
      const {
        misplaced, outgrown, unsuited, unrunnable, unbuildable,
      } = await placementOf(installedApp.name);
      const leaving = evacuating || misplaced !== null || outgrown !== null || unsuited !== null || unbuildable !== null;
      const stoodDownHere = [...standingDown.keys()].some((identifier) => standDownOwner(identifier) === installedApp.name);
      if ((leaving || stoodDownHere) && own === null) {
        // eslint-disable-next-line no-await-in-loop
        const [collateral, key] = await Promise.all([
          generalService.obtainNodeCollateralInformation().catch(() => null),
          fluxNetworkHelper.getFluxNodePublicKey(),
        ]);
        own = { collateral: collateralOutpoint(collateral), key };
      }
      const holders = leaving || stoodDownHere
        // eslint-disable-next-line no-await-in-loop
        ? await registryManager.signedHoldersOf(installedApp.name, pass.timeMs, networkStateService.getFluxnodeBySocketAddress)
        : [];
      // A stood-down component that has owned a whole turn since, without the
      // app leaving, is released. A component stopped here and running nowhere
      // is a worse state than the one the stand-down exists to fix, so the node
      // gives up leaving and stands for election again rather than holding a
      // stopped app indefinitely.
      if (leaving) {
        // What this node judged the turn on, so nodes judging one pass can be
        // compared.
        fluxEventBus.publish('giveUp:turn', {
          appName: installedApp.name,
          dueHeight: Math.floor(height / period) * period,
          turn: currentTurn,
          previousTurn: residentialNodeDosService.turnOf(pass.previousTimeMs),
          owner: holders.find((holder) => residentialNodeDosService.ownsTurn(holders, holder, currentTurn))?.collateral ?? null,
          holders: holders.map((holder) => holder.collateral),
        });
      }
      // eslint-disable-next-line no-restricted-syntax
      for (const [identifier, stoodDownTurn] of standingDown) {
        if (standDownOwner(identifier) === installedApp.name
          && residentialNodeDosService.ownedTurnSince(holders, own, stoodDownTurn, currentTurn)) {
          standingDown.delete(identifier);
          log.warn(`${identifier} stood down and owned a turn since without being able to leave; standing for election again`);
          fluxEventBus.publish('giveUp:standDownReleased', { identifier, reason: 'OWNED_TURN_PASSED' });
        }
      }
      // eslint-disable-next-line no-await-in-loop
      const decision = await reasonToGiveUpApp(installedApp, runningAppList, localSocketAddr, {
        isComponentRunningLocally,
        liveness,
        turn: { holders, own, pass },
        misplaced,
        outgrown,
        unsuited,
        unbuildable,
      });
      // Every pass reports what it decided about every app it holds. Without
      // this the pass is invisible: it logs nothing at all when it has nothing
      // to give up, so "never ran" and "ran and declined" read identically, and
      // a suite can only tell them apart by scraping logs.
      fluxEventBus.publish('giveUp:considered', {
        appName: installedApp.name,
        giveUp: decision.giveUp,
        reason: decision.reason,
        code: decision.code,
        detail: decision.detail,
      });
      if (!decision.giveUp) {
        if (HANDED_BACK.has(decision.reason)) {
          // A node held below the instance count WANTS to leave and cannot, and
          // it is counted and escalated exactly as a safety refusal is - because
          // until the strength test moved into the pacing gate, that is where
          // this was answered and what it did. Left uncounted, a node stuck on
          // an app the fleet can never bring back to strength says nothing
          // louder than an info line, forever.
          //
          // A node with no standing signed announcement of the app is the same:
          // it has no turn until it announces again.
          //
          // Only these codes. Waiting a turn, a spare copy the surplus trim has
          // not taken yet, and pausing between departures are this working:
          // counting those would escalate every evacuating node on its twelfth
          // pass and teach everyone to ignore the warning.
          if (decision.code === 'BELOW_INSTANCE_COUNT' || decision.code === 'NOT_LISTED') {
            const shortRefusals = (giveUpRefusals.get(installedApp.name) ?? 0) + 1;
            giveUpRefusals.set(installedApp.name, shortRefusals);
            if (shortRefusals % REFUSALS_BEFORE_ESCALATING === 0) {
              log.warn(`${installedApp.name} has been refused ${shortRefusals} passes running (${decision.reason}, ${decision.code}): ${decision.detail}`);
            } else {
              log.info(`${installedApp.name} not handed back yet: ${decision.detail}`);
            }
          } else {
            log.info(`${installedApp.name} not handed back yet: ${decision.detail}`);
          }
        }
        // eslint-disable-next-line no-continue
        continue;
      }

      // The hand-back is an operation on the app: from its first safety check to
      // its removal nothing else runs on the app, so the copy it proved is the
      // copy it removes, at the turn it decided on. Taken now or refused; a busy
      // app is left to a later turn.
      // eslint-disable-next-line no-inner-declarations, no-loop-func
      async function handBack(op) {
        // A finding that this node cannot run an image is about the build its tag
        // named then. Handed back on it only while the tag still names that build:
        // a tag republished since is the update pass's to check in full.
        if (decision.reason === GiveUpReason.UNSUITED && unrunnable) {
          const now = await unrunnableImageNow(installedApp.name, unrunnable);
          fluxEventBus.publish('giveUp:unrunnableImage', {
            appName: installedApp.name, repotag: unrunnable.image?.repotag ?? null, digest: unrunnable.image?.digest ?? null, now,
          });
          if (now === UnrunnableImage.CHANGED) {
            unrunnableSpecifications.forgetDigest(installedApp.name, unrunnable.hash, unrunnable.image.digest);
          }
          if (now !== UnrunnableImage.SAME) {
            log.info(`${installedApp.name} not handed back: the image it was found unrunnable for is ${now}`);
            return NOT_ACTED;
          }
        }
        // A rebuild can have worked since the pass read the record; none runs from here on.
        if (decision.reason === GiveUpReason.UNBUILDABLE && await readUnbuildable(installedApp.name) === null) {
          log.info(`${installedApp.name} not handed back: its containers have been rebuilt`);
          return NOT_ACTED;
        }
        const askSafety = (handedBack) => evacuationSafety.canSafelyRemoveApp(installedApp.name, {
          appLocation: registryManager.appLocation,
          getApplicationGlobalSpecifications: registeredSpecification,
          installedSpecification: async () => installedApp,
          findSyncedPeer: syncthingFolderStateMachine.findSyncedPeer,
          folderHoldsNothing: syncthingFolderStateMachine.folderHoldsNothing,
          isElectedPrimary: (name) => isElectedPrimaryHere(name, localSocketAddr),
          isComponentRunningLocally,
          shuttingDownDevices,
          handedBack,
        });
        const reportSafety = (verdict) => fluxEventBus.publish('giveUp:safety', {
          appName: installedApp.name,
          reason: decision.reason,
          safe: verdict.safe,
          code: verdict.code,
          detail: verdict.reason,
        });
        let safety = await askSafety();
        reportSafety(safety);
        if (safety.code === 'STOP_REQUIRED') {
          // The attempt, and the gate again on what it leaves: the count, a peer that has
          // since announced its shutdown and a backup are all a moment old by then.
          attempted = safety.stop;
          const exclude = await shuttingDownDevices();
          const attempt = await leavingCopy.stopAndProve(attempted, async ({ folderId }) => (
            Boolean(await syncthingFolderStateMachine.findSyncedPeer(folderId, { exclude }))
            || syncthingFolderStateMachine.folderHoldsNothing(folderId)
          ));
          fluxEventBus.publish('giveUp:attempt', {
            appName: installedApp.name, reason: decision.reason, proven: attempt.proven, code: attempt.code, detail: attempt.reason,
          });
          safety = attempt.proven
            ? await askSafety(new Set(attempted.map(({ identifier }) => identifier)))
            : { safe: false, code: attempt.code, reason: attempt.reason };
          reportSafety(safety);
        }
        if (safety.code === 'STAND_DOWN_REQUIRED' && HANDED_BACK.has(decision.reason)) {
          // Every other condition has already passed - a connected peer holds each
          // synced folder in full, and the app is at strength - so the only thing
          // between this node and leaving is that it is the one writing. Stop
          // writing. The election hands the role to a peer within a cycle or two,
          // and the next pass finds the component not running here, re-proves the
          // peer is complete with nothing left to write, and removes.
          //
          // Handed-back reasons only. SURPLUS picks the JUNIOR instance and
          // the primary is the senior one, so a surplus giver-up is never the
          // primary; wiring this there would stop a container for a case that
          // cannot arise.
          // eslint-disable-next-line no-restricted-syntax
          for (const identifier of safety.standDown) {
            // Marked before anything changes, so an election pass that reaches the
            // component from here on leaves it alone (masterSlaveApps), and unmarked
            // unless it is confirmed stopped: a component this node still runs is
            // one it must stay electable for, and the next pass tries again.
            standingDown.set(identifier, currentTurn);
            try {
              // The stop is the reconciler's, the container's only actuator, and
              // returns once its pass has run. The folder keeps sending until the
              // syncthing pass finds this node no longer holds the component and
              // makes it receive scanned first (primaryRole.holdAsStandby), so what
              // was written here before the stop reaches the peer that takes over.
              // eslint-disable-next-line no-await-in-loop
              await appReconciler.setControllerDesiredAndWait(identifier, 'stopped', 'standing down to hand the app back');
              // eslint-disable-next-line no-await-in-loop
              const actual = await appReconciler.dockerActual(identifier);
              if (!actual.reachable || actual.indeterminate || actual.running) {
                standingDown.delete(identifier);
                log.error(`${installedApp.name}: could not stand down ${identifier}: it is not confirmed stopped`);
              } else {
                log.warn(`${installedApp.name}: standing down as ${identifier}'s primary so the app can be handed back`);
              }
            } catch (error) {
              standingDown.delete(identifier);
              log.error(`${installedApp.name}: could not stand down ${identifier}: ${error.message}`);
            }
          }
          fluxEventBus.publish('giveUp:standDown', {
            appName: installedApp.name,
            components: safety.standDown,
          });
          // One action per pass, exactly as a removal is.
          return ACTED;
        }
        if (!safety.safe) {
          const refusals = (giveUpRefusals.get(installedApp.name) ?? 0) + 1;
          giveUpRefusals.set(installedApp.name, refusals);
          // No removal follows from this, however long it lasts, and that is
          // deliberate. Every reason the gate refuses is a reason removing would
          // be wrong: the peers really are incomplete, so this copy is one of the
          // few that is not; or this node cannot see them, which is not evidence
          // about them. Deleting after a timeout does not fix a wedged folder, it
          // just loses the data more slowly. What a node stuck here needs is to
          // be VISIBLE - the app is over-served, not down, so nothing about it is
          // urgent, and the node being unable to establish anything is the part
          // worth acting on.
          if (refusals % REFUSALS_BEFORE_ESCALATING !== 0) {
            log.info(`${installedApp.name} would be given up (${decision.reason}) but it is not safe: ${safety.reason}`);
          } else {
            log.warn(`${installedApp.name} has been refused ${refusals} passes running (${decision.reason}, ${safety.code}): ${safety.reason}`);
          }
          // An attempt is the one action of a pass, and stopped a copy for it.
          if (attempted) return ACTED;
          // A copy of a g: component no peer can be shown to hold may be holding what the
          // node running it deleted.
          if (safety.code === 'NO_SYNCED_PEER' && safety.component?.syncMode === 'g') {
            const { component } = safety;
            const primary = await peerRunning(runningAppList, localSocketAddr, {
              appIds: [component.folderId], identifier: component.identifier, appName: installedApp.name, liveness,
            });
            const stranded = primary ? await strandedIndex.repairIfStranded(component.folderId, primary, localSocketAddr) : null;
            if (stranded) {
              fluxEventBus.publish('giveUp:strandedIndex', {
                appName: installedApp.name, folderId: component.folderId, code: stranded.code,
              });
            }
            // A folder restart is the one action of this pass.
            if (stranded?.code === strandedIndex.StrandedCode.REFETCHED) return ACTED;
          }
          return NOT_ACTED;
        }
        giveUpRefusals.delete(installedApp.name);

        // The next holder to own a turn decides no sooner than two passes after
        // the one this decided on. A removal tells the network before it tears
        // anything down, and one started within a pass of its decision leaves a
        // whole pass for that to reach every holder first. Later, it is left to a
        // later turn.
        await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GIVEUP_BEFORE_REMOVAL, installedApp.name);
        if (HANDED_BACK.has(decision.reason)) {
          const dueHeight = Math.floor(height / period) * period;
          const count = await daemonServiceUtils.executeCall('getBlockCount', [], { useCache: false });
          const tip = count.status === 'success' ? count.data : null;
          if (tip === null || tip >= dueHeight + period) {
            log.warn(`${installedApp.name} not handed back: the chain is at ${tip ?? 'an unknown height'} and this pass decided on ${dueHeight}; a later turn asks again`);
            fluxEventBus.publish('giveUp:decisionStale', { appName: installedApp.name, dueHeight, tip });
            return ACTED;
          }
        }
        log.warn(`REMOVAL REASON: ${decision.reason} - ${installedApp.name} ${decision.detail}. Safe: ${safety.reason}`);
        const outcome = await appUninstaller.removeAppLocally(installedApp.name, null, false, true, true, { parent: op });
        if (outcome !== RemovalOutcome.REMOVED) {
          log.warn(`Application ${installedApp.name} not removed (${outcome}); the next pass asks again`);
          return ACTED;
        }
        log.warn(`Application ${installedApp.name} locally removed`);
        if (attempted) {
          leavingCopy.removed(attempted);
          attempted = null;
        }
        if (decision.reason === GiveUpReason.EVACUATION) {
          residentialNodeDosService.noteEvacuated(installedApp.name);
        }
        // One per pass. Removing a second here would take two instances off the
        // network before the spawner has replaced either.
        return ACTED;
      }
      let handed;
      try {
        // eslint-disable-next-line no-await-in-loop
        handed = await operationRegistry.submit(installedApp.name, 'giveup', handBack, { owner: 'checkAndRemoveApplicationInstance' });
      } catch (error) {
        if (!(error instanceof operationRegistry.OperationRefusedError)) throw error;
        log.info(`${installedApp.name} not handed back this pass: ${error.message}`);
        // eslint-disable-next-line no-continue
        continue;
      }
      if (handed === ACTED) return;
    }
  } catch (error) {
    log.error(error);
  } finally {
    if (attempted) leavingCopy.giveBack(attempted);
    giveUpPassLock.disable();
    fluxEventBus.publish('giveUp:passEnded', { height });
  }
}

/**
 * Brings one installed app up to its changed specification, run by the app's
 * manager as a redeploy: its removals and installs are steps of `op`.
 * @param {object} installedApp The installed app's row.
 * @param {object} appSpecifications Its current specification, decrypted.
 * @param {Set<string>} rewrittenWithoutRedeploy Told the apps whose record is
 *   rewritten in place, for the pass's compliance sweep.
 * @param {object} op The redeploy.
 * @returns {Promise<void>}
 */
/**
 * What an update checks before it takes anything of the app down. Until each
 * passes the app runs as it is, and the update is asked again later:
 * - a node that cannot take the new specification declines it;
 * - a volume whose size the update changes must take the new size and keep what it holds;
 * - every image the update installs is pulled here, while the app runs, for the
 *   installs to use. One the registry does not answer for, or that cannot be
 *   pulled, declines the update; one with no build for this node's architecture
 *   marks the specification as one this node cannot run, which the give-up pass
 *   hands back. Every image runnable here clears that mark.
 * A declined update is published as app:updateDeclined.
 * @param {object} appSpecifications The new specification.
 * @param {object} what
 * @param {Array<{specs: object, isComponent: boolean}>} what.images What the update installs.
 * @param {Array<{appId: string, hdd: number}>} [what.resizes] The volumes whose size it changes.
 * @param {object} op The update's operation.
 * @returns {Promise<boolean>} Whether the update goes on.
 */
async function mayReplace(appSpecifications, { images, resizes = [] }, op) {
  // eslint-disable-next-line global-require
  const appInstaller = require('./appInstaller');
  const decline = (reason, unrunnable = false) => {
    log.warn(`Application ${appSpecifications.name} was not updated: ${reason}. It keeps running as it is.`);
    fluxEventBus.publish('app:updateDeclined', {
      name: appSpecifications.name, hash: appSpecifications.hash, reason, unrunnable,
    });
  };
  try {
    await appInstaller.checkAppRequirements(appSpecifications, false, false, false, { replacing: appSpecifications.name }); // entire app
  } catch (error) {
    decline(error.message);
    return false;
  }
  // A volume is resized in place, keeping what it holds, only when what it holds fits.
  for (const { appId, hdd } of resizes) {
    // eslint-disable-next-line no-await-in-loop
    const resize = await volumeService.checkResize(appId, hdd).catch((error) => ({ fits: false, refusal: error.message }));
    if (!resize.fits) {
      decline(resize.refusal);
      return false;
    }
  }
  let checking = null;
  try {
    // eslint-disable-next-line no-restricted-syntax
    for (const { specs, isComponent } of images) {
      checking = specs;
      // eslint-disable-next-line no-await-in-loop
      await appInstaller.verifyAndPullImage(specs, appSpecifications.name, isComponent, null, appSpecifications, { signal: op.signal });
    }
  } catch (error) {
    const unrunnable = error instanceof appInstaller.ImageUnsupportedError;
    if (unrunnable) {
      const image = error.image && { ...error.image, component: checking.name };
      unrunnableSpecifications.record(appSpecifications.name, appSpecifications.hash, error.message, image);
    }
    decline(error.message, unrunnable);
    return false;
  }
  unrunnableSpecifications.forget(appSpecifications.name, appSpecifications.hash);
  return true;
}

/**
 * Holds volumes against file operations, all of them or none.
 * @param {string} appName
 * @param {string[]} appIds
 * @param {string} [what] What of the app is asking, for the log.
 * @returns {(function(): void)|null} release, or null while a file operation runs on one.
 */
function reserveVolumes(appName, appIds, what = 'update') {
  const releases = [];
  const releaseAll = () => releases.splice(0).forEach((release) => release());
  const taken = appIds.every((appId) => {
    const release = volumeExecutor.reserveVolume(appId);
    if (release) releases.push(release);
    else log.info(`${appName} - its ${what} waits for the file operation running on the volume of ${appId}`);
    return Boolean(release);
  });
  if (taken) return releaseAll;
  releaseAll();
  return null;
}

/**
 * Takes the volumes a backup or a restore works on, for the whole of its run: the
 * image its containers run from is held, nothing an earlier FluxOS left working on
 * a volume is still there, and no file operation runs on one until the release.
 * Asked before anything of the app is paused or stopped, so a refusal changes
 * nothing.
 * @param {string} appName
 * @param {string[]} appIds The component identifiers of the volumes.
 * @param {string} what 'backup' or 'restore'.
 * @returns {Promise<function(): void>} release
 * @throws {Error} When the image is not held yet, or a file operation is running on a volume.
 */
async function takeVolumesForArchive(appName, appIds, what) {
  await volumeExecutor.ensureImage();
  // eslint-disable-next-line no-restricted-syntax
  for (const appId of appIds) {
    // eslint-disable-next-line no-await-in-loop
    await volumeExecutor.removeLeftoverContainers(appId);
  }
  const release = reserveVolumes(appName, appIds, what);
  if (!release) {
    throw new Error(`Refused: a file operation is running on a volume of ${appName}. Try again when it has finished.`);
  }
  return release;
}

async function reinstallOldApplication(installedApp, appSpecifications, rewrittenWithoutRedeploy, op, { prepareOnly = false } = {}) {
  // A DIFFERENT OWNER ON A NAME WHOSE INSTALLED TERM HAD ENDED is a new
  // registration of a released name, not the old app updated. The expiry
  // sweep removes the install when it runs; a node that was catching up
  // skipped it, and the comparison below leaves owner out, so this would
  // rewrite the record in place and hand the old owner's files and data
  // to the new registrant. An update that transfers an app lands inside
  // the term it renews, and keeps the data as it always has.
  //
  // Heights cannot tell the two apart: a transfer this node missed, followed by
  // an update after the installed term ended, looks the same. The message log
  // does: another owner's registration after the installed term is a new tenure, a transfer is
  // only ever an update.
  if (!sameSigningIdentity(installedApp.owner, appSpecifications.owner)
      && Number.isFinite(installedApp.height) && Number.isFinite(appSpecifications.height)
      && !isInForce(installedApp.height, installedApp.expire, appSpecifications.height)
            && registeredByAnotherAfterTerm(
              await registryManagerModule.appMessagesThatCount(installedApp.name),
              installedApp.height,
              installedApp.expire,
              installedApp.owner,
              sameSigningIdentity,
            )) {
    log.warn(`REMOVAL REASON: ${installedApp.name} was registered again by another owner after its term ended - removing the previous owner's install and data`);
    // eslint-disable-next-line global-require
    const appUninstallerForOwner = require('./appUninstaller');
    // Announced: peers still list this node as a location for the name, and would
    // route the new registrant's domain here and count this node as an instance.
    await appUninstallerForOwner.removeAppLocally(installedApp.name, null, true, false, true, { parent: op });
    return { kind: 'applied' };
  }

  // An update asking for a kind of node this one is not - one naming other nodes, an
  // enterprise one where the node does not run ArcaneOS, a static IP or a data centre -
  // is declined, and the app runs here at the specification it has until the give-up
  // pass hands it back, one holder at a time and only once another holds its data.
  const unsuited = await hwRequirements.nodeKindShortfall(appSpecifications).catch(() => null);
  if (unsuited !== null) {
    log.warn(`Application ${installedApp.name} was not updated: ${unsuited}. It keeps running as it is until it is handed back.`);
    fluxEventBus.publish('app:updateDeclined', {
      name: installedApp.name, hash: appSpecifications.hash, reason: unsuited, unrunnable: false,
    });
    return { kind: 'declined' };
  }
  if (!await mayTearDownToRebuild(appSpecifications, null)) {
    return { kind: 'deferred' };
  }

  // check if the app spec was changed
  const auxAppSpecifications = JSON.parse(JSON.stringify(appSpecifications));
  const auxInstalledApp = JSON.parse(JSON.stringify(installedApp));
  delete auxAppSpecifications.description;
  delete auxAppSpecifications.expire;
  delete auxAppSpecifications.hash;
  delete auxAppSpecifications.height;
  delete auxAppSpecifications.instances;
  delete auxAppSpecifications.owner;

  delete auxInstalledApp.description;
  delete auxInstalledApp.expire;
  delete auxInstalledApp.hash;
  delete auxInstalledApp.height;
  delete auxInstalledApp.instances;
  delete auxInstalledApp.owner;

  if (JSON.stringify(auxAppSpecifications) === JSON.stringify(auxInstalledApp)) {
    log.info(`Application ${installedApp.name} was updated without any change on the specifications, updating localAppsInformation db information.`);
    // An enterprise row keeps its compose and contacts blank, as the install
    // writes it: they were decrypted for the comparison above and are not for
    // the table, which the public listings read.
    await installedSpecRecord.writeInstalledSpec(appSpecifications.name, withoutEnterpriseSecrets([appSpecifications])[0]);
    log.info(`Application ${installedApp.name} Database updated`);
    // OWNER IS DELETED FROM THE COMPARISON ABOVE, so an owner transfer reaches
    // this branch: the same components under a different owner, written without
    // a redeploy. Nothing else judges the record that leaves here - the
    // installer judges what it installs, and this installs nothing - so an owner
    // the network refuses holds this application until something unrelated
    // sweeps the node.
    //
    // Every other field deleted from that comparison reaches it too - an expiry,
    // a description, an instance count - and each of those rewrites a record
    // nothing has judged either.
    rewrittenWithoutRedeploy.add(appSpecifications.name);
    return { kind: 'applied' };
  }
  // Specs differ - log for debugging purposes
  log.info(`Application ${installedApp.name} has actual specification changes, proceeding with redeployment.`);
  if (appSpecifications.version >= 4 && installedApp.version <= 3) {
    if (prepareOnly) return { kind: 'ready', changed: 1, gApp: false };
  }

  // check if node is capable to run it according to specifications
  // run the verification
  // get tier and adjust specifications
  const tier = await generalService.nodeTier();
  if (appSpecifications.version >= 4 && installedApp.version <= 3) {
    log.warn(`REMOVAL REASON: App version upgrade - ${appSpecifications.name} upgrading from v${installedApp.version} to v${appSpecifications.version}`);
    // A version 3 app has no components and a version 4 one has, so nothing of the
    // old one carries over: the app is rebuilt from nothing.
    const outcome = await appRebuild.rebuildApp(appSpecifications, null, { parent: op });
    log.warn(`Application ${appSpecifications.name} upgrade to v${appSpecifications.version}: ${outcome}`);
  } else if (appSpecifications.version <= 3) {
    if (appSpecifications.tiered) {
      const hddTier = `hdd${tier}`;
      const ramTier = `ram${tier}`;
      const cpuTier = `cpu${tier}`;
      appSpecifications.cpu = appSpecifications[cpuTier] || appSpecifications.cpu;
      appSpecifications.ram = appSpecifications[ramTier] || appSpecifications.ram;
      appSpecifications.hdd = appSpecifications[hddTier] || appSpecifications.hdd;
    }

    // Dynamic require to avoid circular dependency
    // eslint-disable-next-line global-require
    const appUninstaller = require('./appUninstaller');
    // eslint-disable-next-line global-require
    const appInstaller = require('./appInstaller');

    // THE ROW IS THIS NODE'S COPY OF THE INSTALLED SPECIFICATION, and every
    // reader takes the app's current one from it - what this node reports, what
    // the reconciler rebuilds from, and which directories the syncthing monitor
    // keeps off the network. Neither redeploy below writes it: the uninstalls
    // here keep the registration, and the installs create containers only.
    //
    // Ahead of the redeploy, like the composed path above: a pass that reads
    // this mid-redeploy is owed the specification the containers are being
    // built from, and a redeploy that does not complete is the reconciler's,
    // which rebuilds what the row describes.
    const legacyId = dockerService.getAppIdentifier(appSpecifications.name);
    // Resized when the update changes its size, and when it is still owed the size the update gives it.
    const resizes = appSpecifications.hdd !== installedApp.hdd || await appsRuntimeState.getResizeOwed(legacyId) === appSpecifications.hdd
      ? [{ appId: legacyId, hdd: appSpecifications.hdd }] : [];
    if (!await mayReplace(appSpecifications, { images: [{ specs: appSpecifications, isComponent: false }], resizes }, op)) return { kind: 'declined' };
    const shrinks = resizes.length && await volumeService.wouldShrink(legacyId, appSpecifications.hdd);
    if (prepareOnly) {
      const copies = shrinks ? await shrinkCopies.prepare(appSpecifications.name, appSpecifications.hash, resizes) : 'ready';
      if (copies === 'copying') return { kind: 'copying' };
      return {
        kind: 'ready', changed: 1, gApp: false, inPlace: copies === 'inPlace',
      };
    }

    const releaseVolumes = reserveVolumes(appSpecifications.name, shrinks ? [legacyId] : []);
    if (!releaseVolumes) return { kind: 'busy' };

    try {
      await appsRuntimeState.setSwitchingFrom(appSpecifications.name, installedApp.hash);
      await volumeResizes.owe(resizes);
      await installedSpecRecord.writeInstalledSpec(appSpecifications.name, withoutEnterpriseSecrets([appSpecifications])[0]);

      log.warn(`Beginning Soft Redeployment of ${appSpecifications.name}...`);
      await appUninstaller.softUninstallApplication(appSpecifications.name, legacyId, appSpecifications, null, stopAppMonitoring);
      if (shrinks) await volumeResizes.shrink(legacyId, appSpecifications.hdd, op.signal);
      else if (resizes.length) await volumeResizes.settle(legacyId, appSpecifications.hdd, op.signal);
    } finally {
      releaseVolumes();
    }
    if (!resizes.length) await volumeResizes.settleWhileDown(appSpecifications);
    await appInstaller.installApplicationSoft(appSpecifications, appSpecifications.name, false, null, appSpecifications, { signal: op.signal, imagePulled: true });
  } else {
    // composed application
    log.warn(`Beginning Redeployment of ${appSpecifications.name}...`);
    // Dynamic require to avoid circular dependency
    // eslint-disable-next-line global-require
    const appUninstaller = require('./appUninstaller');
    // eslint-disable-next-line global-require
    const appInstaller = require('./appInstaller');

    // Each tiered component takes this node's tier's figures: the check below and
    // the components built further down are both made from them.
    appSpecifications.compose.forEach((component) => {
      if (!component.tiered) return;
      Object.assign(component, {
        cpu: component[`cpu${tier}`] || component.cpu,
        ram: component[`ram${tier}`] || component.ram,
        hdd: component[`hdd${tier}`] || component.hdd,
      });
    });

    // The components by name: one only the new specification has is added, one only
    // the installed one has is dropped.
    const installedComponentNamed = (name) => installedApp.compose.find((component) => component.name === name);
    const dropped = installedApp.compose.filter((component) => !appSpecifications.compose.some((c) => c.name === component.name));
    const added = appSpecifications.compose.filter((component) => !installedComponentNamed(component.name));

    // A mount naming another component by its position (0:, c:N, cf:N) is bound to
    // the component at that position when the container is created. A component whose
    // own specification is unchanged is built again when the update puts another
    // component at a position it mounts, gives the one there a new volume, or shrinks
    // the volume there. Only a component the update adds has a new volume: one whose
    // disk changes keeps its own, resized. A volume grows under the containers that
    // mount it, and one that shrinks has to be in use by none.
    const newVolume = new Set(added.map((component) => component.name));
    const identifierOf = (component) => dockerService.getAppIdentifier(`${component.name}_${appSpecifications.name}`);
    // A volume is resized when the update changes its size, and when it is still owed the size
    // the update gives it (a resize an earlier switch could not make).
    const resized = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const component of appSpecifications.compose) {
      const installedComponent = installedComponentNamed(component.name);
      // eslint-disable-next-line no-await-in-loop
      if (installedComponent && (component.hdd !== installedComponent.hdd || await appsRuntimeState.getResizeOwed(identifierOf(component)) === component.hdd)) {
        resized.push(component);
      }
    }
    const shrinking = new Map();
    // eslint-disable-next-line no-restricted-syntax
    for (const component of resized) {
      // eslint-disable-next-line no-await-in-loop
      if (await volumeService.wouldShrink(identifierOf(component), component.hdd)) shrinking.set(component.name, identifierOf(component));
    }
    const mountsChanged = (component) => {
      let mounts;
      try {
        mounts = mountParser.parseContainerData(component.containerData).allMounts;
      } catch {
        return false;
      }
      return mounts.some(({ componentIndex }) => Number.isInteger(componentIndex)
        && (installedApp.compose[componentIndex]?.name !== appSpecifications.compose[componentIndex]?.name
          || newVolume.has(appSpecifications.compose[componentIndex]?.name)
          || shrinking.has(appSpecifications.compose[componentIndex]?.name)));
    };
    // Kept: its container stays up through the update. Every other component of the
    // new specification gets a new one.
    const kept = new Set(appSpecifications.compose
      .filter((component) => JSON.stringify(installedComponentNamed(component.name)) === JSON.stringify(component)
        && !mountsChanged(component) && !shrinking.has(component.name))
      .map((component) => component.name));

    const changedImages = appSpecifications.compose
      .filter((component) => !kept.has(component.name))
      .map((component) => ({ specs: component, isComponent: true }));
    const resizes = resized.map((component) => ({ appId: identifierOf(component), hdd: component.hdd }));
    if (!await mayReplace(appSpecifications, { images: changedImages, resizes }, op)) return { kind: 'declined' };
    const shrinkIds = new Set(shrinking.values());
    if (prepareOnly) {
      const shrinks = resizes.filter(({ appId }) => shrinkIds.has(appId));
      const copies = shrinks.length ? await shrinkCopies.prepare(appSpecifications.name, appSpecifications.hash, shrinks) : 'ready';
      if (copies === 'copying') return { kind: 'copying' };
      return {
        kind: 'ready',
        changed: Math.max(1, changedImages.length + dropped.length),
        gApp: appSpecifications.compose.some((component) => mountParser.getComponentSyncMode(component.containerData) === 'g'),
        inPlace: copies === 'inPlace',
      };
    }

    const releaseVolumes = reserveVolumes(appSpecifications.name, [...shrinking.values()]);
    if (!releaseVolumes) return { kind: 'busy' };

    let restarting = [];
    try {
      // Announced at the version it held until its containers have started on the new one.
      await appsRuntimeState.setSwitchingFrom(appSpecifications.name, installedApp.hash);
      // The installed components come down in reverse order: one the update drops
      // goes with its data, any other changed one keeps its volume. An unchanged one
      // stays up.
      // eslint-disable-next-line no-restricted-syntax
      for (const installedComponent of [...installedApp.compose].reverse()) {
        const appComponent = appSpecifications.compose.find((component) => component.name === installedComponent.name);
        const appId = dockerService.getAppIdentifier(`${installedComponent.name}_${appSpecifications.name}`);

        if (!appComponent) {
          log.warn(`REMOVAL REASON: Component dropped by an update - ${installedComponent.name}_${appSpecifications.name}`);
          // eslint-disable-next-line no-await-in-loop
          await appUninstaller.hardUninstallComponent(appSpecifications.name, appId, installedComponent, null, stopAppMonitoring);
          log.warn(`Application component ${installedComponent.name}_${appSpecifications.name} removed: the update drops it.`);
        } else if (kept.has(appComponent.name)) {
          log.warn(`Component ${appComponent.name}_${appSpecifications.name} specs were not changed, skipping.`);
          // eslint-disable-next-line no-continue
          continue;
        } else {
          log.warn(`Beginning Soft Redeployment of component ${appComponent.name}_${appSpecifications.name}...`);
          // Bare app name: the callee joins it with the component's own
          // name for the monitoring key and for cleanupPorts. The installed
          // component, not the new one: the uninstall removes its image and
          // closes its ports.
          // eslint-disable-next-line no-await-in-loop
          await appUninstaller.softUninstallComponent(appSpecifications.name, appId, installedComponent, null, stopAppMonitoring);
          log.warn(`Application component ${appComponent.name}_${appSpecifications.name} softly removed. Awaiting installation...`);
        }
      }
      log.warn(`Compositions of application ${appSpecifications.name} uninstalled. Continuing with installation...`);
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.UPDATE_AFTER_TEARDOWN, appSpecifications.name);

      // A component the row names that is to have a new volume is owed one from
      // before the row names it: an install that does not finish leaves it to the
      // reconciler, which installs it.
      // eslint-disable-next-line no-restricted-syntax
      for (const name of newVolume) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.setVolumeOwed(`${name}_${appSpecifications.name}`);
      }

      await volumeResizes.owe(resizes);

      // The app's row becomes the new specification in one write, before any
      // container is created: until it lands the row still holds the old one,
      // so the app always has a row describing it.
      const isEnterprise = Boolean(
        appSpecifications.version >= 8 && appSpecifications.enterprise,
      );

      const dbSpecs = JSON.parse(JSON.stringify(appSpecifications));

      if (isEnterprise) {
        dbSpecs.compose = [];
        dbSpecs.contacts = [];
      }

      await installedSpecRecord.writeInstalledSpec(appSpecifications.name, dbSpecs, { replace: true });
      log.info(`Database entry of ${appSpecifications.name} replaced with its new specification BEFORE component Docker container creation (composed redeployment path)`);
      // the swap pool covers the components the new row names before any of them is created
      await appSwapPoolService.reconcile();
      // What this node holds about a dropped component goes once the row no longer
      // names it: until then its runtime record is what says FluxOS removed the
      // volume the row describes.
      // eslint-disable-next-line no-restricted-syntax
      for (const component of dropped) {
        // eslint-disable-next-line no-await-in-loop
        await appUninstaller.forgetComponent(appSpecifications.name, component.name);
      }

      // Every container that mounts a volume being shrunk is down until this is done.
      // eslint-disable-next-line no-restricted-syntax
      for (const { appId, hdd } of resizes) {
        // eslint-disable-next-line no-await-in-loop
        if (shrinkIds.has(appId)) await volumeResizes.shrink(appId, hdd, op.signal);
        // eslint-disable-next-line no-await-in-loop
        else await volumeResizes.settle(appId, hdd, op.signal);
      }
      releaseVolumes();
      await volumeResizes.settleWhileDown(appSpecifications, changedImages.map(({ specs }) => specs.name));

      let allComponentsBack = true;
      const replaced = [];
      // Now install components - containers will be created but app is already in DB
      // eslint-disable-next-line no-restricted-syntax
      for (const appComponent of appSpecifications.compose) {
        const installedComponent = installedApp.compose.find((component) => component.name === appComponent.name);

        if (!installedComponent) {
          log.warn(`Installing component ${appComponent.name}_${appSpecifications.name}: the update adds it.`);
          // With a volume of its own, as an install makes one.
          const outcome = await appInstaller.registerAppLocally(appSpecifications, appComponent, undefined, false, { parent: op, imagePulled: true }); // component
          if (outcome !== InstallOutcome.INSTALLED) {
            log.error(`Component ${appComponent.name}_${appSpecifications.name} was not installed (${outcome}). ${appSpecifications.name} is part-built; the app row describes every component, so the reconciler creates what is missing.`);
            allComponentsBack = false;
            break;
          }
        } else if (kept.has(appComponent.name)) {
          log.warn(`Component ${appComponent.name}_${appSpecifications.name} specs were not changed, skipping.`);
        } else {
          log.warn(`Continuing Soft Redeployment of component ${appComponent.name}_${appSpecifications.name}...`);
          // install the app
          const outcome = await softInstallComponent(appSpecifications, appComponent, undefined, { parent: op, imagePulled: true }); // component
          if (outcome !== InstallOutcome.INSTALLED) {
            log.error(`Component ${appComponent.name}_${appSpecifications.name} was not reinstalled (${outcome}). ${appSpecifications.name} is part-built; the app row describes every component, so the reconciler recreates what is missing.`);
            allComponentsBack = false;
            break;
          }
          replaced.push({ component: appComponent.name, hard: false });
        }
      }
      if (!allComponentsBack) await handToReconciler(appSpecifications);
      // Announced, and what it kept restarted, only if it is actually back. An update
      // that made no container left every component at the address it had.
      if (allComponentsBack) {
        log.warn(`Composed application ${appSpecifications.name} updated.`);
        if (kept.size < appSpecifications.compose.length) {
          restarting = await restartKeptComponents([...kept].map((name) => `${name}_${appSpecifications.name}`));
        }
        announceComponentsRedeployed(appSpecifications.name, replaced);
        fluxEventBus.publish('app:updated', {
          name: appSpecifications.name,
          hash: appSpecifications.hash,
          added: added.map((component) => component.name),
          dropped: dropped.map((component) => component.name),
          replaced: replaced.map(({ component }) => component),
        });
      }
    } catch (error) {
      log.error(error);
      if (dbHelper.isDatabaseError(error)) {
        // The components' data is still on disk, and a database that did not
        // answer says nothing about the app: the reconciler recreates it from its
        // row once that reads, and it is never uninstalled with its data.
        log.warn(`Redeployment of ${appSpecifications.name} stopped: the database did not answer (${error.message}). The app is not uninstalled, and the reconciler recreates what is missing.`);
        await handToReconciler(appSpecifications);
        return;
      }
      // The row describes the app, by its old specification or by the new one
      // once written: the reconciler recreates from it what the update did not,
      // and nothing is removed.
      log.warn(`Redeployment of ${appSpecifications.name} failed: ${error.message}. The app stays installed, and the reconciler recreates what is missing.`);
      await handToReconciler(appSpecifications);
    } finally {
      releaseVolumes();
    }
    return { kind: 'switched', restarting };
  }
}

/**
 * Brings one installed app to the specification the registry lists, as the operation
 * holding the app: its row and its registered specification are read here, where
 * nothing else changes them, and an app already at the listed specification, or no
 * longer installed, is left as it is. An app whose installed or registered
 * specification cannot be decrypted is left as it is, and the update declined.
 * @param {string} appName
 * @param {Set<string>} rewrittenWithoutRedeploy Collects the apps whose row is
 *   rewritten without a redeploy.
 * @param {object} op The operation holding the app.
 * @returns {Promise<void>}
 */
async function updateApp(appName, rewrittenWithoutRedeploy, op, { prepareOnly = false } = {}) {
  const appsDatabase = dbHelper.databaseConnection().db(config.database.appslocal.database);
  const [row] = await dbHelper.findInDatabase(appsDatabase, localAppsInformation, { name: appName }, { projection: { _id: 0 } });
  if (!row) return { kind: 'current' };
  let appSpecifications = await getStrictApplicationSpecifications(appName);
  if (!appSpecifications || appSpecifications.hash === row.hash) return { kind: 'current' };
  const decline = (reason) => {
    log.warn(`Application ${appName} was not updated: ${reason}. It keeps running as it is.`);
    fluxEventBus.publish('app:updateDeclined', {
      name: appName, hash: appSpecifications.hash, reason, unrunnable: false,
    });
  };

  // An update acts on the installed components, so only an app whose row could be
  // read is updated: an enterprise row that did not decrypt names none.
  // eslint-disable-next-line global-require
  const appQueryService = require('../appQuery/appQueryService');
  const { readable: [installedApp] } = await appQueryService.decryptEnterpriseApps([row], { formatSpecs: false });
  if (!installedApp) {
    decline('its installed specification could not be decrypted');
    return { kind: 'declined' };
  }
  if (appSpecifications.version >= 8 && appSpecifications.enterprise && isArcane) {
    try {
      appSpecifications = await checkAndDecryptAppSpecs(appSpecifications);
    } catch (error) {
      decline(`its registered specification could not be decrypted (${error.message})`);
      return { kind: 'declined' };
    }
  }
  log.warn(`Application ${appName} version is obsolete.`);
  return reinstallOldApplication(installedApp, appSpecifications, rewrittenWithoutRedeploy, op, { prepareOnly });
}

/**
 * Brings an installed app to the specification the registry lists. With prepareOnly the update
 * goes as far as it can without taking anything down: a change that restarts nothing (a
 * description, an owner, a term) is written, and for one that restarts components the node is
 * checked to fit it and its new images are pulled. Runs under the app's manager, and is refused
 * while another operation holds the app. A switch is over once the components it kept have been
 * restarted, which the reconciler does only after the operation has let go of the app.
 * @param {string} appName
 * @param {{prepareOnly?: boolean}} [options]
 * @returns {Promise<{kind: ('current'|'applied'|'ready'|'declined'|'deferred'|'busy'|'switched'),
 *   changed?: number, gApp?: boolean}>} ready carries how many components the switch changes and
 *   whether the app has a primary/standby component.
 */
async function applyAppUpdate(appName, { prepareOnly = false } = {}) {
  const rewrittenWithoutRedeploy = new Set();
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.REINSTALL_BEFORE_UPDATE, appName);
  let outcome;
  try {
    outcome = await operationRegistry.submit(
      appName,
      'redeploy',
      (op) => updateApp(appName, rewrittenWithoutRedeploy, op, { prepareOnly }),
      { owner: 'updateRollout', wait: false },
    );
  } catch (error) {
    if (error instanceof operationRegistry.OperationRefusedError
      || error instanceof operationRegistry.OperationPreemptedError) {
      log.info(`applyAppUpdate - ${appName}: ${error.message}`);
      return { kind: 'busy' };
    }
    throw error;
  }
  // Asked once the rewrite has ended, so the sweep judges what it left installed.
  if (rewrittenWithoutRedeploy.size) {
    // eslint-disable-next-line global-require
    const imageManager = require('../appSecurity/imageManager');
    imageManager.requestComplianceSweep(rewrittenWithoutRedeploy);
  }
  const { restarting = [], ...result } = outcome ?? { kind: 'switched' };
  await keptComponentsPassed(restarting);
  return result;
}

/**
 * Force cleanup of applications that are not in the installed apps list
 * @returns {Promise<void>}
 */
async function forceAppRemovals() {
  try {
    log.info('Executing forceAppRemovals.');

    // Import services to match original business logic where everything was in the same file
    // eslint-disable-next-line global-require
    const appQueryService = require('../appQuery/appQueryService');
    // eslint-disable-next-line global-require
    const registryManager = require('../appDatabase/registryManager');
    // eslint-disable-next-line global-require
    const appUninstaller = require('./appUninstaller');

    // Get current node's IP for checking app locations
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddr) {
      log.warn('Unable to get node IP, skipping forceAppRemovals');
      return;
    }

    const dockerAppsReported = await appQueryService.listAllApps();
    const installedAppsRes = await appQueryService.installedApps();
    // An app is an orphan only against a list of installed apps that was read.
    if (dockerAppsReported.status !== 'success' || installedAppsRes.status !== 'success') {
      log.warn('Unable to read the apps docker runs and the installed apps, skipping forceAppRemovals');
      return;
    }
    const dockerApps = dockerAppsReported.data;
    const appsInstalled = installedAppsRes.data;
    const dockerAppsNames = dockerApps.map((app) => {
      if (app.Names[0].startsWith('/zel')) {
        return app.Names[0].slice(4);
      }
      return app.Names[0].slice(5);
    });
    const dockerAppsTrueNames = [];
    dockerAppsNames.forEach((appName) => {
      const name = appName.split('_')[1] || appName;
      dockerAppsTrueNames.push(name);
    });

    // array of unique main app names
    let dockerAppsTrueNameB = [...new Set(dockerAppsTrueNames)];
    dockerAppsTrueNameB = dockerAppsTrueNameB.filter((appName) => appName !== 'watchtower');

    // Connect to database for checking app locations
    const dbopen = dbHelper.databaseConnection();
    const database = dbopen.db(config.database.appsglobal.database);

    // eslint-disable-next-line no-restricted-syntax
    for (const dApp of dockerAppsTrueNameB) {
      // check if app is in installedApps
      const appInstalledExists = appsInstalled.find((app) => app.name === dApp);
      if (!appInstalledExists) {
        // Check if this app is registered in locations for this node's IP
        let shouldBroadcast = false;
        try {
          const locationQuery = { name: dApp, ip: localSocketAddr };
          const locationProjection = { projection: { _id: 0 } };
          // eslint-disable-next-line no-await-in-loop
          const appLocation = await dbHelper.findOneInDatabase(database, globalAppsLocations, locationQuery, locationProjection);
          if (appLocation) {
            shouldBroadcast = true;
            log.info(`${dApp} found in locations for this IP (${localSocketAddr}), will broadcast removal`);
          } else {
            log.info(`${dApp} not found in locations for this IP (${localSocketAddr}), skipping broadcast`);
          }
        } catch (locationError) {
          // A removal of a row that does not exist changes nothing on a peer.
          shouldBroadcast = true;
          log.error(`Error checking app location for ${dApp}, will broadcast removal: ${locationError.message}`);
        }

        // eslint-disable-next-line no-await-in-loop
        const appDetails = await registryManager.getApplicationGlobalSpecifications(dApp);
        if (appDetails) {
          // it is global app
          // do removal
          log.warn(`${dApp} does not exist in installed app. Forcing removal.`);
          log.warn(`REMOVAL REASON: Orphan app cleanup - ${dApp} running in Docker but not in installed apps database (forceAppRemovals)`);
          // eslint-disable-next-line no-await-in-loop
          await appUninstaller.removeAppLocally(dApp, null, true, true, shouldBroadcast).catch((error) => log.error(error)); // remove entire app, only broadcast if in locations
          // eslint-disable-next-line no-await-in-loop
          await serviceHelper.delay(3 * 60 * 1000); // 3 mins
        } else {
          log.warn(`${dApp} does not exist in installed apps and global application specifications are missing. Forcing removal.`);
          log.warn(`REMOVAL REASON: Orphan app cleanup - ${dApp} running in Docker but missing from both installed apps DB and global specs (forceAppRemovals)`);
          // eslint-disable-next-line no-await-in-loop
          await appUninstaller.removeAppLocally(dApp, null, true, true, shouldBroadcast).catch((error) => log.error(error)); // remove entire app, only broadcast if in locations
          // eslint-disable-next-line no-await-in-loop
          await serviceHelper.delay(3 * 60 * 1000); // 3 mins
        }
      }
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * How long an instance waits per place in the queue before it may take a primary
 * FDM is reporting as empty.
 *
 * The stagger serialises the candidates so they do not all start against the same
 * volume at once, and its length is set by how long FDM takes to register a node
 * that HAS started: FDM keeps naming a stopped primary until 90s have passed AND
 * three checks have failed, checks at most every 25s, and serves its answer from a
 * 20s cache (fdm domainService.js G_APP_UNHEALTHY_THRESHOLD_MS,
 * G_APP_MIN_CONFIRMATIONS, G_PASS_MIN_INTERVAL_MS; routes.js). A place is worth
 * more than that or the wait does not cover what it exists to cover.
 *
 * Each standby counts its wait from the pass on which it proves the component
 * free, so the order holds while standbys prove it within one place of each
 * other. A silent holder is proved gone by this node's own syncthing dropping its
 * connection, which syncthing does ReceiveTimeout (300s) after the last message,
 * and a live peer sends one at least every PingSendInterval (90s): standbys prove
 * it at most 90s plus one election pass (masterSlaveIntervalMs, 30s) apart, inside
 * the 180s place.
 *
 * Read from config on every call, and per place rather than as a total, so a
 * fleet running a shorter stagger reaches every staggered path in proportion.
 *
 * @param {number} places how far down the election order, 0 for no wait
 * @returns {number} milliseconds
 */
function staggerMs(places) {
  return places * (config.fluxapps.masterSlaveStaggerMs ?? 3 * 60 * 1000);
}

/**
 * An app's g: components as the election decides them, in compose order, each
 * with its operator stop lock. `free` is a component the election may run here:
 * not locked, or locked and started by its operator.
 * @param {object} installedApp Installed app specification, decrypted.
 * @returns {Promise<Array<{identifier: string, appId: string, stop: object, free: boolean}>>}
 */
async function electedMembers(installedApp) {
  const identifiers = mountParser.gComponentIdentifiers(installedApp);
  const stops = await Promise.all(identifiers.map((identifier) => appsRuntimeState.operatorStopState(identifier)));
  return identifiers.map((identifier, index) => ({
    identifier,
    appId: dockerService.getAppIdentifier(identifier),
    stop: stops[index],
    free: !stops[index].stopped || stops[index].startRequested,
  }));
}

/**
 * The g: components this node runs, read when the election decides about their
 * app: the reconciler's recorded intent, and only where none is recorded - after
 * a FluxOS restart, which keeps the election's intent in memory - the container
 * as docker reports it, which the election then adopts. A crashed container with
 * `running` recorded still runs here: restarting it is the reconciler's work.
 * Null when docker cannot answer for a component with no recorded intent, so
 * there is nothing to decide from.
 * @param {Array<{identifier: string}>} members
 * @returns {Promise<string[]|null>}
 */
async function runningHere(members) {
  const runHere = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const { identifier } of members) {
    if (appReconciler.hasControllerOpinion(identifier)) {
      if (appReconciler.committedIdentifiers().includes(identifier)) runHere.push(identifier);
    } else {
      // eslint-disable-next-line no-await-in-loop
      const actual = await appReconciler.dockerActual(identifier);
      if (!actual.reachable || actual.indeterminate) return null;
      if (actual.running) runHere.push(identifier);
    }
  }
  return runHere;
}

/**
 * Whether this node holds a g: component: it runs here, a promotion to run it is
 * in progress, or the reconciler has been asked to run it.
 * @param {{identifier: string}} member
 * @param {string[]} runHere The components this node runs (runningHere).
 * @returns {boolean}
 */
function holdsMemberHere(member, runHere) {
  return runHere.includes(member.identifier)
    || primaryRole.inTransition(member.identifier) === primaryRole.Role.PROMOTING
    || appReconciler.committedIdentifiers().includes(member.identifier);
}

/**
 * The g: components with no container on this node. A Docker that cannot answer names none.
 * @param {Array<{identifier: string}>} members Components to check.
 * @returns {Promise<string[]>}
 */
async function membersWithoutContainer(members) {
  const actuals = await Promise.all(members.map(({ identifier }) => appReconciler.dockerActual(identifier)));
  const missing = members.filter((_member, index) => actuals[index].reachable && actuals[index].exists === false)
    .map(({ identifier }) => identifier);
  missing.forEach((identifier) => fluxEventBus.count('masterSlave:decision', identifier, 'noContainer'));
  return missing;
}

/**
 * The g: components this node may not run yet: one with no container here, which the
 * reconciler is rebuilding, or one whose copy is not ready. A node that cannot run the app
 * is no primary of it, and leaves it to a holder that can. A copy is ready when the
 * syncthing monitor has marked it so, or its folder already sends here - which covers
 * a ready mark lost with the process.
 * @param {string} appName Global app name.
 * @param {Array<{identifier: string, appId: string}>} members Components to check.
 * @param {Map} receiveOnlyCache The syncthing monitor's per-folder state.
 * @returns {Promise<string[]>} identifiers of the components not ready
 */
async function unreadyMembers(appName, members, receiveOnlyCache) {
  const unbuilt = await membersWithoutContainer(members);
  const unmarked = members.filter((member) => !unbuilt.includes(member.identifier) && !receiveOnlyCache.get(member.appId)?.restarted);
  if (!unmarked.length) return unbuilt;
  let folders = [];
  try {
    const configured = await syncthingServiceModule.getConfigFolders();
    if (Array.isArray(configured)) folders = configured;
  } catch (error) {
    log.error(`masterSlaveApps: Failed to check syncthing folder status for ${appName}: ${error.message}`);
  }
  const unsynced = unmarked
    .filter((member) => {
      // Syncthing syncs the entire appId folder (includes all subdirectories)
      const sending = folders.some((folder) => folder.path === `${appsFolder}${member.appId}` && folder.type === 'sendreceive');
      if (sending) log.info(`masterSlaveApps: app:${appName} folder ${member.appId} is already in sendreceive mode, treating as ready`);
      return !sending;
    })
    .map((member) => member.identifier);
  return [...unbuilt, ...unsynced];
}

/**
 * The holder an app may be left to: it can run all of it from whole copies, by its own word
 * (holdersThatCanStart), and is connected and staying up. Its word does not cover what was written
 * here and has not reached it, which this node's syncthing knows of each folder it has.
 *
 * A folder this node's syncthing does not have, or has paused, leaves the holder's word, for a
 * copy with data in it. The syncthing monitor makes a missing folder again at each pass while its
 * volume is mounted, so nothing written here goes unheard for longer than one pass.
 * @param {object} installedApp Installed app specification, decrypted.
 * @param {object[]} members The app's g: components.
 * @param {string} localSocketAddr
 * @returns {Promise<string|null>} Its socket address, or null while there is none.
 */
async function holderToTakeOver(installedApp, members, localSocketAddr) {
  // eslint-disable-next-line global-require
  const evacuationSafety = require('./appEvacuationSafety');
  const locations = await registryManagerModule.appLocation(installedApp.name);
  const able = await holdersThatCanStart(locations, localSocketAddr, members.map((member) => member.appId));
  if (!able.length) return null;
  const [departing, devices, connected, configured] = await Promise.all([
    shuttingDownDevices(),
    syncthingServiceModule.getConfigDevices(),
    syncthingServiceModule.connectedDeviceIds(),
    syncthingServiceModule.getConfigFolders(),
  ]);
  // A paused folder answers nothing of its peers: it is read as one this node's syncthing does not have.
  const here = new Set(configured.filter((folder) => folder.paused !== true).map((folder) => folder.id));
  const folders = evacuationSafety.syncedComponents(installedApp).filter((component) => component.syncMode === 'g');
  // eslint-disable-next-line no-restricted-syntax
  for (const { ip, holdsData } of able) {
    const device = devices.find(({ deviceID, name }) => socketAddressesMatch(ip, name) && connected.has(deviceID) && !departing.has(deviceID));
    const exclude = new Set(devices.filter((other) => other !== device).map(({ deviceID }) => deviceID));
    // eslint-disable-next-line no-await-in-loop
    const whole = device ? await Promise.all(folders.map(async ({ folderId, unsyncedSubdirs }) => {
      if (!here.has(folderId)) return holdsData[folderId];
      return Boolean(await syncthingFolderStateMachine.findSyncedPeer(folderId, { exclude }))
        || syncthingFolderStateMachine.folderHoldsNothing(folderId, unsyncedSubdirs);
    })) : [false];
    if (whole.every(Boolean)) return ip;
  }
  return null;
}

/**
 * Leaves an app a component of which cannot run here (runnableHere) to a holder that can run all
 * of it. Its primary stands down, every g: component at once, as one node runs them all; a standby
 * does not take the app over. While no holder can take it, this node goes on with what it can run.
 * A g: component its operator stopped here keeps the app here: no other holder may start it.
 *
 * This node keeps the app and its repair, and is a standby like any other once every component can
 * run. A folder that sent goes on sending until the syncthing monitor finds its component not held
 * here and makes it receive, scanned first (primaryRole.holdAsStandby), so what was written here
 * goes out; until then the other holders read this node as holding the app. One whose volume is not
 * mounted is paused here, set to receive (primaryRole.pauseForVolumeAway): a scan would read its
 * files as deleted, the monitor's mount check does not come to a folder that already receives, and
 * left unpaused it reads to the other holders as a copy that has everything. Nothing is stopped
 * unless syncthing confirms it.
 * @param {object} installedApp Installed app specification, decrypted.
 * @param {object[]} members The app's g: components.
 * @param {string[]} runHere The components this node runs (runningHere).
 * @param {string} localSocketAddr
 * @returns {Promise<boolean>} Whether the app is left to another holder.
 */
async function leaveToAHolderThatCan(installedApp, members, runHere, localSocketAddr) {
  if (members.some((member) => member.stop.stopped || primaryRole.inTransition(member.identifier))) return false;
  const { name } = installedApp;
  const { identifier } = members[0];
  const held = members.filter((member) => holdsMemberHere(member, runHere));
  const cannotRunHere = async () => (await runnableHere.readCannotRunHere())(installedApp);
  try {
    if (!(await cannotRunHere()).length) return false;
    const holder = await holderToTakeOver(installedApp, members, localSocketAddr);
    // Read again: a component can have been put right while the holders were asked.
    const cannot = await cannotRunHere();
    if (!cannot.length) return false;
    const what = cannot.map((component) => `${component.identifier} (${component.reason})`).join(', ');
    if (!holder) {
      fluxEventBus.count('masterSlave:decision', identifier, 'noHolderCanTakeOver');
      log.info(`masterSlaveApps: app:${name} cannot run in full here - ${what} - and no other holder is shown able to take it over`);
      return false;
    }
    if (!held.length) {
      fluxEventBus.count('masterSlave:decision', identifier, 'leftToAnotherHolder');
      log.info(`masterSlaveApps: leaving app:${name} to ${holder}, as it cannot run in full here - ${what}`);
      timeTostartNewMasterApp.delete(identifier);
      return true;
    }
    const sends = new Set((await syncthingServiceModule.getConfigFolders()).map((folder) => folder.id));
    const unmounted = held.filter((member) => volumeService.mountFault(member.appId) && sends.has(member.appId));
    const demoted = await Promise.all(unmounted.map((member) => primaryRole.pauseForVolumeAway(member.appId)));
    if (!demoted.every((response) => response?.status === 'success')) {
      log.warn(`masterSlaveApps: app:${name} is not left to ${holder}: a folder over a volume that is not mounted here is not paused`);
      return false;
    }
    log.warn(`masterSlaveApps: standing down as primary of app:${name} for ${holder}, as it cannot run in full here - ${what}`);
    held.forEach((member) => appReconciler.setControllerDesired(member.identifier, 'stopped', 'the app cannot run in full here'));
    fluxEventBus.publish('masterSlave:handedOver', { appName: name, cannotRun: cannot, holder });
    return true;
  } catch (error) {
    log.warn(`masterSlaveApps: whether app:${name} can be left to another holder could not be read: ${error.message}`);
    return false;
  }
}

/**
 * Begins the start of each given g: component this node may run, in compose
 * order: an operator-started one through its stop lock, any other as primary.
 * @param {object[]} members The components to start.
 * @param {string[]} runHere The components this node runs (runningHere).
 * @returns {Promise<{begun: boolean, held: boolean}>} Whether a start was begun for any
 *   of them, and whether one was not because an operation holds the app (Start.APP_HELD).
 */
async function startMembers(members, runHere) {
  let begun = false;
  let held = false;
  // eslint-disable-next-line no-restricted-syntax
  for (const member of members) {
    if (!member.free || runHere.includes(member.identifier)) continue;
    const started = member.stop.startRequested
      // eslint-disable-next-line no-await-in-loop
      ? await startOperatorStarted(member.identifier, member.appId)
      : startAsPrimary(member.identifier, member.appId);
    begun = begun || started === Start.BEGUN;
    held = held || started === Start.APP_HELD;
  }
  return { begun, held };
}

/**
 * Starts the g: components of an app that this node, as its primary, does not
 * hold yet.
 *
 * A node holding none of them is taking the app over, and starts once every
 * copy is ready: the primary runs them all, and one started on a partial copy
 * publishes it as the truth. A node already holding some is the app's writer,
 * and starts each missing one once that one's own copy is ready - a component
 * the spec added, or one whose start failed.
 *
 * Either way it asks every other holder first. One that holds any g: component
 * of the app is a second primary, and starting beside it splits the app across
 * two nodes; it is stood down by FDM naming one of them, and the start waits for
 * that.
 * @param {string} appName Global app name.
 * @param {object[]} members The app's g: components.
 * @param {string[]} runHere The components this node runs (runningHere).
 * @param {Map} receiveOnlyCache The syncthing monitor's per-folder state.
 * @param {object} options
 * @param {() => Promise<string>} options.othersHold The PeerComponent state of
 *   the other holders.
 * @param {boolean} [options.namedPrimary] FDM names this node the primary. A
 *   holder this node cannot rule out then does not stop the start: FDM found
 *   nothing running from where FDM stands, and a holder that was taking the app
 *   over stands down for a node FDM names that has decided it holds it.
 * @returns {Promise<boolean>} Whether a start was begun.
 */
async function startMissingMembers(appName, members, runHere, receiveOnlyCache, { othersHold, namedPrimary = false }) {
  const { identifier } = members[0];
  const missing = members.filter((member) => member.free && !holdsMemberHere(member, runHere));
  if (!missing.length) return false;
  const holdsHere = members.some((member) => holdsMemberHere(member, runHere));
  const unready = await unreadyMembers(appName, missing, receiveOnlyCache);
  const toStart = holdsHere ? missing.filter((member) => !unready.includes(member.identifier)) : [];
  if (!holdsHere && !unready.length) toStart.push(...missing);
  if (unready.length) {
    fluxEventBus.count('masterSlave:decision', identifier, 'notReady');
    log.info(`masterSlaveApps: app:${appName} is ${namedPrimary ? 'registered as primary on FDM' : 'held here'} but not ready yet (no container, or syncthing not synced${members.length > 1 ? ` for ${unready.join(', ')}` : ''}), skipping start for this cycle`);
  }
  if (!toStart.length) return false;
  const others = await othersHold();
  if (others === PeerComponent.RUNNING || (!namedPrimary && others === PeerComponent.UNKNOWN)) {
    fluxEventBus.count('masterSlave:decision', identifier, 'namedButHeldElsewhere');
    log.info(`masterSlaveApps: not starting app:${appName} that ${namedPrimary ? 'FDM names this node the primary of' : 'this node holds'} - a peer ${others === PeerComponent.RUNNING ? 'holds it' : 'could not be ruled out'}`);
    return false;
  }
  const { begun } = await startMembers(toStart, runHere);
  if (begun) log.info(`masterSlaveApps: starting docker component:${toStart.map((member) => member.identifier).join(', ')}`);
  return begun;
}

/**
 * Lifts the stop lock of every g: component of an app its operator has started.
 * @param {object[]} members The app's g: components.
 * @param {string} outcome What the election decided.
 * @returns {Promise<void>}
 */
async function settleOperatorStarts(members, outcome) {
  // eslint-disable-next-line no-restricted-syntax
  for (const member of members) {
    // eslint-disable-next-line no-await-in-loop
    if (member.stop.startRequested) await settleOperatorStart(member.identifier, outcome);
  }
}

/**
 * Withdraws this node's seed mark from the folder of every g: component of an
 * app, once the election has decided another node runs them.
 * @param {object[]} members The app's g: components.
 * @param {string} outcome What the election decided.
 */
function withdrawSeedMarks(members, outcome) {
  members.forEach((member) => withdrawSeedMark(member.appId, outcome));
}

/**
 * Decides one app's primary for this pass of the election: starts its g: components
 * here, stands them down, or leaves them as they are.
 * @param {object} installedApp
 * @param {{globalStateParam: object, axiosOptions: object, liveness: object}} pass What the
 *   pass decides every app with.
 * @returns {Promise<void>}
 */
async function electApp(installedApp, { globalStateParam, axiosOptions, liveness }) {
  let fdmOk = true;
  // An app this node is removing, or has not yet confirmed it still holds, is
  // neither promoted nor stood down: either would set its folder's type, and
  // the reconciler starts none of its components.
  if (globalStateParam.departingApps.has(installedApp.name)) {
    fluxEventBus.count('masterSlave:decision', installedApp.name, 'skippedDeparting');
    return;
  }
  if (globalStateParam.unconfirmedApps.has(installedApp.name)) {
    fluxEventBus.count('masterSlave:decision', installedApp.name, 'skippedUnconfirmed');
    return;
  }
  // Every g: component of the app. The election decides the app: its primary
  // runs all of them on one node, and every other holder runs none. Checked
  // for all g: mode apps, not just those in cache with restarted flag - the
  // cache tracks sync state, but shouldn't gate primary selection.
  let members;
  try {
    // eslint-disable-next-line no-await-in-loop
    members = await electedMembers(installedApp);
  } catch (error) {
    // An unread stop lock is not a lifted one: not a candidate this pass.
    log.warn(`masterSlaveApps: ${installedApp.name}: a stop lock could not be read - excluded from primary election this pass: ${error.message}`);
    return;
  }
  if (members.length) {
    // The anchor keys this app's election records and names it in the counters.
    const { identifier } = members[0];
    // One per pass per g: app, whatever the pass decides. Every start
    // counts 'started', so passes counted from an event with no new start
    // is a decision not to start, taken that many times.
    fluxEventBus.count('masterSlave:decision', identifier, 'evaluated');
    // This node stopped the app in order to hand it back, so it is not a
    // candidate. Without this the election restores it within one cycle: the
    // components are not running here, this node's own stale primary record
    // is cleared below, no peer has picked it up yet, and the index-0 branch
    // starts it again - every 30s, forever. Checked in the same place and for
    // the same reason as operator-stopped, which is the other way a
    // component this node holds is deliberately not running.
    const handedBack = members.find((member) => standingDown.has(member.identifier));
    if (handedBack) {
      log.info(`masterSlaveApps: ${handedBack.identifier} is standing down to be handed back - excluded from primary election`);
      return;
    }
    // operator explicitly stopped every g: component of the app; don't elect
    // or act on it until they start one. A component stopped on its own stays
    // down by its lock, and the election decides the rest.
    if (!members.some((member) => member.free)) {
      // Outside the once-guard below on purpose: the log line reports the
      // state change, the counter reports every pass that honoured it, which
      // is what a test asserting "the election kept skipping it" needs.
      fluxEventBus.count('masterSlave:decision', identifier, 'operatorStopped');
      if (!operatorStoppedNoted.has(identifier)) {
        operatorStoppedNoted.add(identifier);
        log.info(`masterSlaveApps: ${members.map((member) => member.identifier).join(', ')} is operator-stopped - excluded from primary election until it is started`);
      }
      return;
    }
    operatorStoppedNoted.delete(identifier);
    // Started by its operator, and still locked: this pass decides it, and
    // the lock - which is what keeps this node holding the component - is
    // lifted only by a decision. Starting it here, or finding the app runs
    // elsewhere, lifts it; a pass that cannot tell leaves it for the next.
    const resumingMembers = members.filter((member) => member.stop.startRequested);
    const resuming = resumingMembers.length > 0;
    if (resuming) {
      fluxEventBus.count('masterSlave:decision', identifier, 'operatorStartPending');
      log.info(`masterSlaveApps: ${resumingMembers.map((member) => member.identifier).join(', ')} was started by its operator - deciding it with the stop lock held`);
    }
    // eslint-disable-next-line no-await-in-loop
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.MASTERSLAVE_BEFORE_DECISION, identifier);
    // Get master IP from FDM using the new /appips endpoint
    // eslint-disable-next-line no-await-in-loop
    const fdmResult = await getMasterIpFromFdm(installedApp.name, axiosOptions);
    let { ip } = fdmResult;
    ({ fdmOk } = fdmResult);

    if (!fdmOk) {
      log.warn(`masterSlaveApps: All FDM services failed for app:${installedApp.name}, skipping primary selection for this cycle`);
      return;
    }
    // Read for this app once FDM has answered, where its decisions are made -
    // never once for the whole pass.
    // eslint-disable-next-line no-await-in-loop
    const runHere = await runningHere(members);
    if (runHere === null) {
      fluxEventBus.count('masterSlave:decision', identifier, 'runStateUnknown');
      log.warn(`masterSlaveApps: docker cannot answer for app:${installedApp.name}, skipping it this cycle`);
      return;
    }
    const runsHere = members.some((member) => runHere.includes(member.identifier));
    // Whether the start this pass asked for began nothing because an operation holds
    // the app: the pass has then decided nothing, and keeps what it had booked.
    let startHeld = false;
    const start = async () => {
      const { begun, held } = await startMembers(members, runHere);
      startHeld = held && !begun;
      return begun;
    };
    if (fdmOk) {
      // no ip means there was no row with ip on fdm
      // down means there was a row ip with status down
      // eslint-disable-next-line no-await-in-loop
      let localSocketAddr;
      try {
        // eslint-disable-next-line no-await-in-loop
        localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
      } catch (error) {
        log.error(`masterSlaveApps: Failed to get my IP for app:${installedApp.name}, error: ${error.message}`);
        return;
      }
      if (localSocketAddr) {
        // Validate ip is a string if it exists
        if (ip && typeof ip !== 'string') {
          log.error(`masterSlaveApps: Invalid IP type from FDM for app:${installedApp.name}, got: ${typeof ip}`);
          return;
        }
        // From here the primary is the full address it answers on: FDM's IP
        // after a move is still that node, at its new address. It and this
        // node's own address are read on the same side of a move of this
        // node's own, and once FDM's answer is in, so a move recorded while it
        // was asked counts for both.
        // eslint-disable-next-line no-await-in-loop, no-loop-func
        [ip, localSocketAddr] = await fluxNetworkHelper.withSteadyOwnAddress(async (own) => [
          ip ? await fdmPrimaryAddress(installedApp.name, ip) : ip,
          own,
        ]);
        // FDM answered and `ip` is either a primary's address or null for
        // none. Both are verdicts, and it is the verdict rather than the
        // table entry that isElectedPrimaryHere reads - a null ip writes
        // nothing to mastersRunningGSyncthingApps, so without this line the
        // two ways of having no entry stay indistinguishable.
        primaryElectionCheckedAt.set(identifier, Date.now());
        if ((!ip || ipsMatch(localSocketAddr, ip)) && await leaveToAHolderThatCan(installedApp, members, runHere, localSocketAddr)) return;
        if ((!ip)) {
          log.info(`masterSlaveApps: app:${installedApp.name} has currently no primary set`);
          if (!runsHere) {
            // Check every g: component's copy is ready (syncthing data is
            // synced) before allowing this node to become primary: the
            // primary runs them all, and one started on a partial copy
            // publishes it as the truth.
            // eslint-disable-next-line no-await-in-loop
            const unready = await unreadyMembers(installedApp.name, members.filter((member) => member.free), globalStateParam.receiveOnlySyncthingAppsCache);
            if (unready.length) {
              fluxEventBus.count('masterSlave:decision', identifier, 'notReady');
              log.info(`masterSlaveApps: app:${installedApp.name} is not ready yet (no container, or syncthing not synced${members.length > 1 ? ` for ${unready.join(', ')}` : ''}), skipping primary selection for this cycle`);
              return;
            }
            // eslint-disable-next-line no-await-in-loop
            // eslint-disable-next-line global-require
            const registryManager = require('../appDatabase/registryManager');
            // eslint-disable-next-line no-await-in-loop
            const runningAppList = await registryManager.appLocation(installedApp.name);
            runningAppList.sort(compareInstanceSeniority);
            const index = runningAppList.findIndex((x) => ipsMatch(x.ip, localSocketAddr));

            // The remembered primary is this node, but the component is not
            // running here - so the memory is stale: we were stopped, or the
            // FluxOS process outlived the container. Keeping it disqualifies
            // this node twice over: the no-history start below requires no
            // remembered primary, and the previous-primary branch requires the
            // remembered primary to be a DIFFERENT node. The last primary is
            // therefore permanently unelectable, and when every instance is in
            // that state the app can never come back at all without a restart
            // to clear this map. Drop it and let the normal paths decide.
            if (mastersRunningGSyncthingApps.has(identifier)
              && ipsMatch(mastersRunningGSyncthingApps.get(identifier), localSocketAddr)
              && !runsHere) {
              mastersRunningGSyncthingApps.delete(identifier);
              log.info(`masterSlaveApps: cleared this node's own stale primary record for ${identifier} - it is not running here`);
            }

            // Probe every other holder to see whether any g: component of the
            // app is already running, committed or held somewhere else. Every start
            // path asks all of them, whatever this node's place in the order:
            // the order decides who goes first, not who can have started. A
            // node further down can hold a booking made before the one ahead
            // was released, so its turn can come first, and a start that asked
            // only the nodes ahead would put a second writer beside it. FDM
            // registration lags a node actually starting (measured at ~110s in
            // production), so "FDM names no primary" is no proxy for "nobody
            // is running it" either.
            // A peer that does not answer is UNKNOWN, not free. FluxOS and the
            // container fail independently: a node whose API is down for a
            // restart still holds the volume and still writes to it, so its
            // silence is the strongest reason to suspect it is running the
            // component - not a clearance to start beside it. Silence is acted
            // on only with evidence: this node's own syncthing showing the
            // peer's connection to the folder gone, read on a node that can
            // still see the fleet. That is the same proof the election demands
            // before it drops a holder, asked here one step later.
            // Holding strands nothing indefinitely. A peer that has genuinely
            // died loses its sync connection on its own, which releases the
            // start; and if it stays dead it stops broadcasting, so it drops
            // out of the location list this probes and stops being asked about
            // at all.
            // Probed CONCURRENTLY, not in sequence. Each probe is bounded at
            // 10s, and an unreachable peer burns the whole budget, so a
            // sequential walk costs 10s x peers - paid on the promotion path,
            // repeatedly (the component is not running locally for the whole
            // duration of the permissions fix, so every 30s pass re-enters
            // here), and ahead of every later g: app in the same pass. Running
            // them together bounds the wait at one timeout regardless of peer
            // count.
            const probeCtx = {
              appIds: members.map((member) => member.appId), identifier, appName: installedApp.name, liveness, logPrefix: 'masterSlaveApps',
            };

            const checkPeersRunning = async () => {
              const peers = [];
              for (let i = 0; i < runningAppList.length; i += 1) {
                if (i === index) continue; // never probe ourselves
                if (runningAppList[i]) peers.push({ ip: runningAppList[i].ip, label: `index ${i}` });
              }
              const state = await componentStateOnPeers(peers, probeCtx);
              if (state === PeerComponent.RUNNING) {
                withdrawSeedMarks(members, 'a peer holds it');
                if (resuming) await settleOperatorStarts(members, 'a peer holds it');
              }
              return state;
            };

            if (resumingMembers.some((member) => member.stop.asPrimary)) {
              // Its owner started an app this node was the primary of when it
              // was stopped. The start returns it here, whatever this node's
              // place in the order: every other node that was stopped with it
              // reads this one as holding it, and stands aside.
              // eslint-disable-next-line no-await-in-loop
              const peerState = await checkPeersRunning();
              if (peerState !== PeerComponent.NOT_RUNNING) {
                log.info(`masterSlaveApps: not resuming app:${installedApp.name} as its primary - a peer ${peerState === PeerComponent.RUNNING ? 'holds it' : 'could not be ruled out'}`);
              } else {
                // eslint-disable-next-line no-await-in-loop
                if (await start()) {
                  fluxEventBus.count('masterSlave:decision', identifier, 'primaryResumed');
                  log.info(`masterSlaveApps: resuming docker component:${identifier} as its primary, index: ${index}`);
                }
              }
              timeTostartNewMasterApp.delete(identifier);
            } else if (index === 0 && !mastersRunningGSyncthingApps.has(identifier)) {
              // Index 0 with no history starts - but only once no peer is
              // already running it. Without this probe the start is issued
              // blind, and FDM's registration lag makes "FDM says no primary"
              // an unreliable proxy for "nobody is running it".
              // eslint-disable-next-line no-await-in-loop
              const peerState = await checkPeersRunning();
              if (peerState !== PeerComponent.NOT_RUNNING) {
                log.info(`masterSlaveApps: not starting app:${installedApp.name} index: ${index} - a peer ${peerState === PeerComponent.RUNNING ? 'is already running it' : 'could not be ruled out'}`);
              } else {
                // eslint-disable-next-line no-await-in-loop
                if (await start()) {
                  log.info(`masterSlaveApps: starting docker component:${identifier} index: ${index}`);
                }
              }
            } else if (!timeTostartNewMasterApp.has(identifier) && mastersRunningGSyncthingApps.has(identifier) && !ipsMatch(mastersRunningGSyncthingApps.get(identifier), localSocketAddr)) {
              // There was a previous master (not me), and it's no longer on FDM
              const previousMasterIp = mastersRunningGSyncthingApps.get(identifier);
              // Remembered with its port; a listed holder at the same IP gives it
              // for a primary remembered by IP alone.
              const previousMasterNode = runningAppList.find((x) => ipsMatch(x.ip, previousMasterIp));
              const askedAt = previousMasterNode ? previousMasterNode.ip : previousMasterIp;
              const previousMasterAddr = `${extractIp(askedAt)}:${extractPort(askedAt)}`;
              // Asked the same way, and released on the same terms, as any other
              // peer. FDM dropping a primary is not evidence that it stopped -
              // its registration lags reality in both directions - so a previous
              // primary this node cannot read keeps the component. It is the
              // instance most likely to still hold the volume, and electing over
              // it is exactly the split-brain this branch is reached to avoid.
              // eslint-disable-next-line no-await-in-loop
              const previousMasterState = await peerComponentState(previousMasterAddr, { ...probeCtx, label: 'previous primary' });
              if (previousMasterState !== PeerComponent.NOT_RUNNING) {
                if (previousMasterState === PeerComponent.RUNNING) withdrawSeedMarks(members, 'the previous primary runs it');
                if (resuming && previousMasterState === PeerComponent.RUNNING) {
                  // eslint-disable-next-line no-await-in-loop
                  await settleOperatorStarts(members, 'the previous primary runs it');
                }
                // Only THIS app is settled - the previous master still holds it,
                // so there is nothing to elect. Returning here would abandon the
                // whole pass and silently skip every remaining g: app, for as
                // long as FDM keeps failing to report a primary that is in fact
                // running (its registration lag makes that a routine state, not
                // an exotic one).
                return;
              }
              // Previous master is not running, determine next primary
              if (index === 0) {
                // The previous primary letting go says nothing about the other
                // holders. One of them may already have taken over - FDM has not
                // registered it yet, its registration lags a start by ~110s - or
                // be part-way through its own start, so index 0 asks all of them
                // like every other start path does.
                // eslint-disable-next-line no-await-in-loop
                const peerState = await checkPeersRunning();
                if (peerState !== PeerComponent.NOT_RUNNING) {
                  log.info(`masterSlaveApps: not starting app:${installedApp.name} index: ${index} - a peer ${peerState === PeerComponent.RUNNING ? 'is already running it' : 'could not be ruled out'}`);
                } else {
                  // eslint-disable-next-line no-await-in-loop
                  if (await start()) {
                    log.info(`masterSlaveApps: starting docker component:${identifier} index: ${index}`);
                  }
                }
              } else if (index < 0) {
                // Not in the location list at all, so there is no place in the
                // order to wait for - staggerMs of a negative index is negative,
                // and this node would start at once ahead of every listed holder.
                log.info(`masterSlaveApps: not starting app:${installedApp.name} - this node holds no location for it yet`);
              } else {
                const previousMasterIndex = runningAppList.findIndex((x) => ipsMatch(x.ip, previousMasterIp));
                let timetoStartApp = Date.now();
                if (previousMasterIndex >= 0) {
                  log.info(`masterSlaveApps: app:${installedApp.name} had primary running at index: ${previousMasterIndex}`);
                  if (index > previousMasterIndex) {
                    timetoStartApp += staggerMs(index - 1);
                  } else {
                    timetoStartApp += staggerMs(index);
                  }
                } else {
                  timetoStartApp += staggerMs(index);
                }
                if (timetoStartApp <= Date.now()) {
                  // Time to start, once no peer is running it
                  // eslint-disable-next-line no-await-in-loop
                  const peerState = await checkPeersRunning();
                  if (peerState === PeerComponent.NOT_RUNNING) {
                    // eslint-disable-next-line no-await-in-loop
                    if (await start()) {
                      fluxEventBus.count('masterSlave:decision', identifier, 'staggeredStart');
                      log.info(`masterSlaveApps: starting docker component:${identifier} index: ${index}`);
                    }
                  } else {
                    log.info(`masterSlaveApps: not starting app:${installedApp.name} index: ${index} - a peer ${peerState === PeerComponent.RUNNING ? 'is already running it' : 'could not be ruled out'}`);
                  }
                } else {
                  fluxEventBus.count('masterSlave:decision', identifier, 'staggerBooked');
                  log.info(`masterSlaveApps: will start docker app:${installedApp.name} at ${timetoStartApp.toString()}`);
                  timeTostartNewMasterApp.set(identifier, timetoStartApp);
                }
              }
            } else if (timeTostartNewMasterApp.has(identifier) && timeTostartNewMasterApp.get(identifier) <= Date.now()) {
              // Scheduled start time has arrived, once no peer is running it
              // eslint-disable-next-line no-await-in-loop
              const peerState = await checkPeersRunning();
              if (peerState === PeerComponent.NOT_RUNNING) {
                // eslint-disable-next-line no-await-in-loop
                if (await start()) {
                  fluxEventBus.count('masterSlave:decision', identifier, 'staggeredStart');
                  log.info(`masterSlaveApps: starting docker component:${identifier} index: ${index} that was scheduled to start at ${timeTostartNewMasterApp.get(identifier).toString()}`);
                }
                if (!startHeld) timeTostartNewMasterApp.delete(identifier);
              } else if (peerState === PeerComponent.RUNNING) {
                log.info(`masterSlaveApps: not starting app:${installedApp.name} index: ${index} - a peer is already running it`);
                timeTostartNewMasterApp.delete(identifier);
              } else {
                // The schedule is KEPT. Its due time has passed, so the next pass
                // re-probes and starts the moment the peer can be ruled out -
                // whereas dropping it sends this node back through a fresh
                // index * 3min wait for a peer it may be able to read in seconds.
                log.info(`masterSlaveApps: holding the scheduled start of app:${installedApp.name} index: ${index} - a peer could not be ruled out`);
              }
            } else if (index > 0 && !mastersRunningGSyncthingApps.has(identifier)
              && members.some((member) => globalStateParam.receiveOnlySyncthingAppsCache.get(member.appId)?.designatedLeader)) {
              // The state machine's confirmed designated leader is the only
              // instance that can seed a newborn app: at genesis every other
              // instance is receiveonly with nothing to sync from, so serving
              // the index stagger would wait on nodes that provably cannot
              // become ready.
              // eslint-disable-next-line no-await-in-loop
              const peerState = await checkPeersRunning();
              if (peerState === PeerComponent.UNKNOWN) {
                // The claim is NOT spent. It is what this decision is made from,
                // and no decision was reached - a peer this node could not read
                // is not a peer that took the seed. Spending it here would drop
                // the node to the index stagger on no evidence, which is the
                // shape of failure this branch was added to remove.
                log.info(`masterSlaveApps: holding the seed of app:${installedApp.name} index: ${index} - a peer could not be ruled out`);
              } else {
                if (peerState === PeerComponent.RUNNING) {
                  log.info(`masterSlaveApps: not starting app:${installedApp.name} index: ${index} - a peer is already running it`);
                } else {
                  // eslint-disable-next-line no-await-in-loop
                  if (await start()) {
                    log.info(`masterSlaveApps: starting docker component:${identifier} index: ${index} - designated leader seeds without the index stagger`);
                  }
                }
                // A start an operation held off has handled nothing: the stagger
                // and the claim stand for the pass after the operation ends.
                if (!startHeld) {
                  // Any stagger already scheduled for this node is moot: the seed has
                  // just been handled here, and leaving the entry lets the scheduled
                  // branch start it a second time when that time arrives. Whether the
                  // schedule was set before the election confirmed the leader - which
                  // is a race this branch has to win, not defer to - or after, the
                  // answer is the same.
                  timeTostartNewMasterApp.delete(identifier);
                  // The claim covers genesis only, and nothing else retracts it:
                  // once the folder is sendreceive the state machine returns on its
                  // already-syncing branch and never reaches the election again.
                  // Spent here, so it cannot take this node out of the stagger on
                  // later primary losses.
                  members.forEach((member) => {
                    const seedCache = globalStateParam.receiveOnlySyncthingAppsCache.get(member.appId);
                    if (seedCache) seedCache.designatedLeader = false;
                  });
                }
              }
            } else if (index > 0 && !mastersRunningGSyncthingApps.has(identifier) && !timeTostartNewMasterApp.has(identifier)) {
              // Non-primary node with no history - schedule start based on
              // index, counted from the pass that finds no holder running it.
              // A turn booked while a holder runs comes due at a time set by
              // when this node last looked rather than by the holder stopping,
              // and a node further down the order can then come due first.
              // eslint-disable-next-line no-await-in-loop
              const peerState = await checkPeersRunning();
              if (peerState === PeerComponent.NOT_RUNNING) {
                const timetoStartApp = Date.now() + staggerMs(index);
                fluxEventBus.count('masterSlave:decision', identifier, 'staggerBooked');
                log.info(`masterSlaveApps: scheduling app:${installedApp.name} index: ${index} to start at ${timetoStartApp.toString()}`);
                timeTostartNewMasterApp.set(identifier, timetoStartApp);
              } else {
                log.info(`masterSlaveApps: not scheduling app:${installedApp.name} index: ${index} - a peer ${peerState === PeerComponent.RUNNING ? 'is running it' : 'could not be ruled out'}`);
              }
            } else {
              // All other cases: don't start
              log.info(`masterSlaveApps: not starting app:${installedApp.name} index: ${index} - conditions not met for primary selection`);
            }
          } else {
            // Running here with no primary named: this node holds the app, and
            // the election leaves it running. A named primary elsewhere moves
            // it to stopped through the standby branch below.
            // eslint-disable-next-line no-restricted-syntax
            for (const member of members) {
              if (runHere.includes(member.identifier) && !appReconciler.hasControllerOpinion(member.identifier)) {
                // eslint-disable-next-line no-await-in-loop
                if (await appReconciler.adoptControllerDesired(member.identifier, 'running', 'masterSlave holder, no primary named')) {
                  fluxEventBus.count('masterSlave:decision', member.identifier, 'adopted');
                }
              }
            }
            // eslint-disable-next-line no-await-in-loop
            await startMissingMembers(installedApp.name, members, runHere, globalStateParam.receiveOnlySyncthingAppsCache, {
              othersHold: () => componentStateOnOtherHolders(
                (name) => registryManagerModule.appLocation(name),
                localSocketAddr,
                {
                  appIds: members.map((member) => member.appId), identifier, appName: installedApp.name, liveness, logPrefix: 'masterSlaveApps',
                },
              ),
            });
          }
        } else {
          // This pass read a primary off FDM. Counted rather than published:
          // it is the loop's cadence, not an event - see the rule at the top
          // of fluxEventBus.js.
          fluxEventBus.count('masterSlave:decision', identifier, 'primaryObserved');
          mastersRunningGSyncthingApps.set(identifier, ip);
          if (timeTostartNewMasterApp.has(identifier)) {
            log.info(`masterSlaveApps: app:${installedApp.name} removed from timeTostartNewMasterApp cache, already started on another standby node`);
            timeTostartNewMasterApp.delete(identifier);
          }
          // Every other holder, and the node FDM names as well: what a node that
          // has not decided its role asks before it does.
          const probeCtx = {
            appIds: members.map((member) => member.appId), identifier, appName: installedApp.name, liveness, logPrefix: 'masterSlaveApps',
          };
          const othersHold = () => componentStateOnOtherHolders(
            (name) => registryManagerModule.appLocation(name),
            localSocketAddr,
            probeCtx,
            { also: [ip] },
          );
          const holdsHere = members.some((member) => holdsMemberHere(member, runHere));
          if (!ipsMatch(localSocketAddr, ip)) {
            withdrawSeedMarks(members, `FDM names ${ip} its primary`);
            if (resuming) {
              // eslint-disable-next-line no-await-in-loop
              await settleOperatorStarts(members, `FDM names ${ip} its primary`);
            }
            // FDM names a node that runs the app, and also one that only
            // holds it - by a stop lock, a promotion, or a sending folder - while
            // nothing runs it anywhere. This node stands down for a node that has
            // decided it holds the app, or that cannot be shown not to have.
            // One that has not decided gives way to a node that has, and FDM
            // names this one once it runs.
            // eslint-disable-next-line no-await-in-loop
            if (holdsHere && await peerUndecided(`${extractIp(ip)}:${extractPort(ip)}`, { ...probeCtx, label: 'FDM primary' })) {
              log.info(`masterSlaveApps: keeping app:${installedApp.name} - FDM names ip:${ip}, which has not decided it holds it`);
            } else {
              // Stands down every g: component on this node, and only those.
              // Non-g siblings (e.g. a DB cluster component that needs all
              // instances running) keep running. One held down by its operator
              // stays as its lock keeps it.
              // eslint-disable-next-line no-restricted-syntax
              for (const member of members.filter((each) => each.free)) {
                if (primaryRole.standDown(member.identifier, member.appId, { running: runHere.includes(member.identifier) })) {
                  log.info(`masterSlaveApps: standing down as primary of component:${member.identifier} - FDM names ip:${ip}, localSocketAddr is: ${localSocketAddr}`);
                } else {
                  // A standby's folder receives and never sends: what it holds is
                  // the primary's, and anything written here is a local change for
                  // the primary's copy to overwrite. A folder that returned paused
                  // asks every other holder whether it runs the app, as the
                  // monitor does, and the node FDM names as well.
                  // eslint-disable-next-line no-await-in-loop
                  await primaryRole.holdAsStandby(member.identifier, member.appId, { othersHold });
                }
              }
            }
          } else {
            // FDM names this node, so it is the app's primary. Each g:
            // component that runs here keeps its folder sending - whatever
            // demoted it while the container was down - and each that does
            // not is started.
            // eslint-disable-next-line no-restricted-syntax
            for (const member of members.filter((each) => runHere.includes(each.identifier))) {
              // eslint-disable-next-line no-await-in-loop
              await primaryRole.holdAsPrimary(member.identifier, member.appId);
            }
            // FDM also names a node that only holds the app while another has
            // taken it over and is not running it yet, so a start here asks
            // every other holder first and does not start beside one that
            // holds it. A holder this node cannot rule out does not stop it:
            // FDM found nothing running it from where FDM stands, and a holder
            // that was taking it over stands down for a node FDM names that has
            // decided it holds it.
            // eslint-disable-next-line no-await-in-loop
            await startMissingMembers(installedApp.name, members, runHere, globalStateParam.receiveOnlySyncthingAppsCache, {
              othersHold,
              namedPrimary: true,
            });
          }
        }
      }
    }
  }
}

/**
 * One pass of the syncthing master/slave election, using FDM services. It
 * returns when the pass is done and schedules nothing; startMasterSlaveApps
 * runs it for the life of the process.
 * State (the busy lists, the receive-only cache) is read off globalStateParam at
 * the point of each decision, never taken as separate parameters: the getters
 * hand out snapshots, so any list captured when the loop starts would be a
 * photograph of that moment.
 * @param {object} globalStateParam - Global state module (busy lists, receive-only cache, run flags)
 * @param {Function} installedApps - Function to get installed apps
 * @param {object} https - HTTPS module
 * @returns {Promise<void>}
 */
async function masterSlaveApps(globalStateParam, installedApps, https) {
  try {
    // eslint-disable-next-line no-param-reassign
    globalStateParam.masterSlaveAppsRunning = true;
    if (globalStateParam.shutdownInProgress) {
      return;
    }

    // No g: primary is elected before the syncthing monitor's first pass has ended.
    // That pass records every installed component as owed a mount check and gives
    // the verdicts it can - switching any sendreceive folder whose volume is
    // unsafe/unmounted (e.g. loop devices not ready after a reboot) to receiveonly.
    // Electing before it could start a master on a sendreceive-but-unmounted folder
    // and lose data. The monitor clears this flag only after a fully successful
    // cycle, so it is the real readiness signal (not a timer). An app the pass gave
    // no verdict is held back below, by itself.
    if (globalStateParam.syncthingAppsFirstRun) {
      log.info('masterSlaveApps: syncthing first-run mount-safety not complete yet, skipping this cycle');
      return;
    }

    // Every decision reads the installed apps and who holds them: none is made
    // until the app database is current.
    await globalStateParam.appDatabase.wait();

    // Check if syncthing is loaded and working before processing
    try {
      // eslint-disable-next-line global-require
      const syncthingService = require('../syncthingService');
      const syncthingHealth = await syncthingService.getHealth();
      if (syncthingHealth?.status !== 'OK') {
        log.warn('masterSlaveApps: Syncthing is not available or not healthy, skipping this cycle');
        return;
      }
    } catch (syncthingError) {
      log.warn(`masterSlaveApps: Failed to check syncthing health: ${syncthingError.message}, skipping this cycle`);
      return;
    }
    // Taken before the installed apps are read: an app an operation holds, or has
    // taken since, is left for the next pass.
    const readAt = operationRegistry.mark();
    // get list of all installed apps
    const appsInstalled = await installedApps();
    if (appsInstalled.status === 'error') {
      return;
    }

    // Decrypt enterprise apps (version 8 with encrypted content)
    ({ inPlace: appsInstalled.data } = await decryptEnterpriseApps(appsInstalled.data));
    const agent = new https.Agent({
      rejectUnauthorized: false,
    });
    const axiosOptions = {
      timeout: 10000,
      httpsAgent: agent,
    };

    // This pass's view of the fleet, shared by every g: app it elects. Only its
    // localConnectivity() is read here - the peers themselves are probed for what
    // they are running, below - and that answer is decided once for the pass: two
    // apps must not reach opposite conclusions about whether a silence is a peer's
    // or this node's own.
    const liveness = createPeerFolderLiveness();

    // Cleanup stale entries from maps to prevent memory leaks
    const validIdentifiers = new Set();
    // eslint-disable-next-line no-restricted-syntax
    for (const app of appsInstalled.data) {
      if (app.version <= 3) {
        if (app.containerData && mountParser.isGComponent(app.containerData)) {
          validIdentifiers.add(app.name);
        }
      } else if (app.compose) {
        // eslint-disable-next-line no-restricted-syntax
        for (const comp of app.compose) {
          if (comp.containerData && mountParser.isGComponent(comp.containerData)) {
            validIdentifiers.add(`${comp.name}_${app.name}`);
          }
        }
      }
    }

    // Remove stale entries from mastersRunningGSyncthingApps
    // eslint-disable-next-line no-restricted-syntax
    for (const identifier of mastersRunningGSyncthingApps.keys()) {
      if (!validIdentifiers.has(identifier)) {
        mastersRunningGSyncthingApps.delete(identifier);
        log.info(`masterSlaveApps: Cleaned up stale entry from mastersRunningGSyncthingApps: ${identifier}`);
      }
    }

    // And the verdict record beside it. An identifier the node no longer holds
    // must not keep answering for the app it names.
    // eslint-disable-next-line no-restricted-syntax
    for (const identifier of primaryElectionCheckedAt.keys()) {
      if (!validIdentifiers.has(identifier)) {
        primaryElectionCheckedAt.delete(identifier);
      }
    }

    // Remove stale entries from timeTostartNewMasterApp
    // eslint-disable-next-line no-restricted-syntax
    for (const identifier of timeTostartNewMasterApp.keys()) {
      if (!validIdentifiers.has(identifier)) {
        timeTostartNewMasterApp.delete(identifier);
        log.info(`masterSlaveApps: Cleaned up stale entry from timeTostartNewMasterApp: ${identifier}`);
      }
    }

    // Remove stale entries from operatorStoppedNoted (silently - the entry is a
    // reporting latch, not state anyone acts on, and the app going away is not
    // itself an election event worth a line)
    // eslint-disable-next-line no-restricted-syntax
    for (const identifier of operatorStoppedNoted) {
      if (!validIdentifiers.has(identifier)) {
        operatorStoppedNoted.delete(identifier);
      }
    }

    // eslint-disable-next-line no-restricted-syntax
    for (const installedApp of appsInstalled.data) {
      // An app with a component still owed its mount check since start is not
      // elected: nothing has yet said its volume is safe to start a primary on.
      const components = installedApp.version <= 3 ? [installedApp.name] : (installedApp.compose || []).map((component) => `${component.name}_${installedApp.name}`);
      if (components.some((identifier) => mountCheckOwed.isOwed(dockerService.getAppIdentifier(identifier)))) {
        log.info(`masterSlaveApps: ${installedApp.name} is still owed its mount check since start; not elected this pass`);
        fluxEventBus.count('masterSlave:decision', installedApp.name, 'skippedMountCheckOwed');
        // eslint-disable-next-line no-continue
        continue;
      }
      // An app an operation holds, or has taken since this pass began, is passed
      // over: the operation builds, stops or tears down what the election would
      // start or stand down, and what the pass read of it no longer describes it.
      // eslint-disable-next-line no-await-in-loop
      const { acted } = await operationRegistry.pass(installedApp.name, readAt, () => electApp(installedApp, { globalStateParam, axiosOptions, liveness }));
      if (!acted) {
        log.info(`masterSlaveApps: an operation holds ${installedApp.name}, or has since this pass began; not elected this pass`);
        fluxEventBus.count('masterSlave:decision', installedApp.name, 'skippedBusy');
      }
    }
  } catch (error) {
    log.error(`masterSlaveApps: ${error}`);
  } finally {
    // eslint-disable-next-line no-param-reassign
    globalStateParam.masterSlaveAppsRunning = false;
    fluxEventBus.count('masterSlave:cycles');
  }
}

/**
 * Runs the master/slave election now, and again masterSlaveIntervalMs after
 * each pass ends, so one pass runs at a time.
 * @param {object} globalStateParam - Global state module (busy lists, receive-only cache, run flags)
 * @param {Function} installedApps - Function to get installed apps
 * @param {object} https - HTTPS module
 * @returns {{ stop: Function }} stop() schedules no further pass
 */
function startMasterSlaveApps(globalStateParam, installedApps, https) {
  let timer = null;
  let stopped = false;

  async function runPassThenSchedule() {
    try {
      await masterSlaveApps(globalStateParam, installedApps, https);
    } catch (error) {
      log.error(`masterSlaveApps: ${error}`);
    }
    if (!stopped) timer = setTimeout(runPassThenSchedule, config.fluxapps.masterSlaveIntervalMs ?? 30 * 1000);
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
  }

  runPassThenSchedule();
  return { stop };
}

module.exports = {
  createAppVolume,
  softInstallComponent,
  hardRedeploy,
  mayTearDownToRebuild,
  softRedeploy,
  softRedeployOntoTaggedImages,
  SoftRedeployOutcome,
  softRedeployComponent,
  hardRedeployComponent,
  redeployAPI,
  redeployHere,
  redeployComponentAPI,
  updateAppGlobaly,
  updateAppGlobalyApi,
  stopSyncthingApp,
  appendBackupTask,
  appendRestoreTask,
  validateApplicationUpdateCompatibility,
  checkAndRemoveApplicationInstance,
  reasonToGiveUpApp,
  GiveUpReason,
  isElectedPrimaryHere,
  applyAppUpdate,
  checkAndRemoveEnterpriseAppsOnNonArcane,
  forceAppRemovals,
  masterSlaveApps,
  startMasterSlaveApps,
  stopApplication,
  startApplication,
};
