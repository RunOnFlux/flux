/**
 * App Startup Manager
 *
 * Owns all boot-time app lifecycle decisions. Uses boot context (machine reboot
 * detection, downtime, shutdown reason) to determine whether to start, remove,
 * or wait before managing containers.
 */

const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const dockerService = require('../dockerService');
const serviceHelper = require('../serviceHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const nodeDosState = require('../nodeDosState');
const registryManager = require('../appDatabase/registryManager');
const appReconciler = require('../appMonitoring/appReconciler');
const appUninstaller = require('./appUninstaller');
const { RemovalOutcome } = require('../utils/removalOutcome');
const appNetworkLinker = require('./appNetworkLinker');
const appSlice = require('./appSlice');
const appSwapPoolService = require('./appSwapPoolService');
const nodeStatusMonitor = require('../appMonitoring/nodeStatusMonitor');
const appPlacements = require('../appManagement/appPlacements');
const { TIMED_OUT } = require('../utils/withinDeadline');
const portManager = require('../appNetwork/portManager');
const upnpd = require('../upnpd');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const nodeConfirmationService = require('../nodeConfirmationService');
const { localAppsInformation, RUNNING_EXPIRY_MS } = require('../utils/appConstants');
const { getNonGComponentIdentifiers, parseContainerName, appLocationLapsesAt } = require('../utils/appUtilities');
const { untilSucceeds, BOOT_STEP_RETRY_MS } = require('../utils/untilSucceeds');
const bootDeadline = require('../utils/bootDeadline');
const ownLocationLapse = require('./ownLocationLapse');
const { peerManager } = require('../utils/peerState');

/**
 * Get all installed apps from local database
 * @returns {Promise<Array>} Array of installed app specifications
 */
async function getInstalledAppsFromDb() {
  const dbopen = dbHelper.databaseConnection();
  const appsDatabase = dbopen.db(config.database.appslocal.database);
  const appsQuery = {};
  const appsProjection = {
    projection: { _id: 0 },
  };
  const apps = await dbHelper.findInDatabase(appsDatabase, localAppsInformation, appsQuery, appsProjection);
  return apps || [];
}

/**
 * Get all stopped Flux containers
 * @returns {Promise<Array>} Array of stopped container info
 */
async function getStoppedFluxContainers() {
  try {
    // Get all containers including stopped ones
    const containers = await dockerService.dockerListContainers(true);

    if (!containers || containers.length === 0) {
      return [];
    }

    // Filter for Flux app containers that are stopped (not running)
    const stoppedContainers = containers.filter((container) => {
      const name = container.Names && container.Names[0] ? container.Names[0] : '';
      // Flux containers start with /flux or /zel
      const isFluxContainer = name.startsWith('/flux') || name.startsWith('/zel');
      // Check if container is stopped (State is 'exited' or not 'running')
      const isStopped = container.State !== 'running';
      return isFluxContainer && isStopped;
    });

    return stoppedContainers;
  } catch (error) {
    log.error(`appStartupManager - Error getting stopped containers: ${error.message}`);
    return [];
  }
}

/**
 * Opens every installed app's ports in the firewall, in one ufw batch, before
 * the apps start. ufw keeps the rules across restarts and skips one it already
 * holds, so this changes nothing unless the rules were lost, as a ufw reset
 * loses them. An app whose specification cannot be read is left out and
 * logged; a failure is logged and the apps still start.
 */
async function openInstalledAppPorts() {
  try {
    const { apps, unreadable } = await portManager.appsWithPorts(await getInstalledAppsFromDb());
    if (unreadable.length) log.warn(`appStartupManager - ports of ${unreadable.length} installed app(s) not opened in the firewall: specification unreadable`);
    const ports = apps.flatMap((app) => app.ports).map((port) => serviceHelper.ensureNumber(port));
    if (!ports.length) return;
    const { failed, locked } = await fluxNetworkHelper.allowAppPorts(ports);
    if (locked) log.warn('appStartupManager - app ports not opened in the firewall: ufw is locked by another ufw command');
    failed.forEach(({ rule, error }) => log.warn(`appStartupManager - app port not opened in the firewall: ufw ${rule}: ${error}`));
  } catch (error) {
    log.error(`appStartupManager - app ports not opened in the firewall: ${error.message}`);
  }
}


/**
 * Hands the components boot starts to the reconciler; the app is kept until its
 * location record lapses (ownLocationLapse).
 * @param {string[]} componentsToStart
 * @returns {void}
 */
function startAtBoot(componentsToStart) {
  // the reconciler actuates once the boot gate opens (daemon/DB ready) and applies
  // desired-state + restart policy
  // eslint-disable-next-line no-restricted-syntax
  for (const identifier of componentsToStart) {
    appReconciler.enqueue(identifier);
    log.info(`appStartupManager - Queued ${identifier} for reconcile`);
  }
}

/**
 * Boot did not decide every app it found stopped by its deadline (utils/bootDeadline).
 */
class BootAppsReconcileTimeout extends Error {
  constructor() {
    super('boot did not decide its apps by its deadline');
  }
}

/**
 * When this node's location record for an app lapses, read every
 * BOOT_STEP_RETRY_MS until it answers.
 * @param {string} appName
 * @param {string} localSocketAddr
 * @param {number} deadline When boot's app step ends (ms).
 * @returns {Promise<number>} As appLocationLapsesAt: 0 when no record is unexpired.
 * @throws {BootAppsReconcileTimeout} When the record has not answered by `deadline`.
 */
async function readLocationBefore(appName, localSocketAddr, deadline) {
  for (;;) {
    const waitMs = Math.min(BOOT_STEP_RETRY_MS, deadline - Date.now());
    if (waitMs <= 0) throw new BootAppsReconcileTimeout();
    // eslint-disable-next-line no-await-in-loop
    await serviceHelper.delay(waitMs);
    // eslint-disable-next-line no-await-in-loop
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.BOOT_BEFORE_LOCATION_READ, appName);
    // eslint-disable-next-line no-await-in-loop
    const lapsesAt = await appLocationLapsesAt(appName, localSocketAddr);
    if (lapsesAt !== null) return lapsesAt;
    log.warn(`appStartupManager - App ${appName}: its location record could not be read, reading it again`);
  }
}

/**
 * Decides an app held in globalState.unconfirmedApps once its location record can
 * be read; boot waits for it. A valid record releases the app and starts the
 * components boot starts; any other answer decides its removal (leaveAtBoot). An
 * app whose hold has ended by then - uninstalled meanwhile, perhaps installed
 * again since - is not this check's to decide, and it does nothing.
 * @param {string} appName
 * @param {string[]} componentsToStart
 * @param {string} localSocketAddr
 * @param {symbol} hold The hold this check decides, as boot set it.
 * @param {number} deadline When boot's app step ends (ms).
 * @returns {Promise<boolean>} Whether boot removes the app.
 * @throws {BootAppsReconcileTimeout} When the record has not answered by `deadline`.
 */
async function confirmHeldApp(appName, componentsToStart, localSocketAddr, hold, deadline) {
  const isHeld = () => globalState.unconfirmedApps.get(appName) === hold;
  const lapsesAt = await readLocationBefore(appName, localSocketAddr, deadline);
  const valid = ownLocationLapse.outlastsMargin(lapsesAt);
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.BOOT_BEFORE_LOCATION_DECISION, appName);
  // Nothing awaits between this check and the decision below, so the hold cannot
  // end in between.
  if (!isHeld()) {
    log.info(`appStartupManager - App ${appName}: its hold ended before its location record was read, nothing to decide`);
    fluxEventBus.publish('boot:appConfirmed', { name: appName, valid, released: true });
    return false;
  }
  fluxEventBus.publish('boot:appConfirmed', { name: appName, valid });
  if (valid) {
    log.info(`appStartupManager - App ${appName}: its location record is valid, starting it`);
    globalState.unconfirmedApps.delete(appName);
    startAtBoot(componentsToStart);
    return false;
  }
  log.warn(`appStartupManager - App ${appName}: no location record for this node (${localSocketAddr}) that lasts long enough to announce it, removing it once boot has decided`);
  globalState.departingApps.enter(appName);
  globalState.unconfirmedApps.delete(appName);
  return true;
}
/**
 * Reconcile local app state against the network on boot. For each stopped
 * container, checks whether this node still has a valid location record.
 * - Valid location, non-g components: started.
 * - Valid location, g: components: left stopped (managed by masterSlaveApps).
 * - Expired/missing location: held as departing and added to `leaving`, for its
 *   removal once boot has decided (the node was reassigned).
 * - Unreadable location: app held stopped until the record can be read, then
 *   decided as above (confirmHeldApp).
 * @param {string} localSocketAddr This node's address, which its location records name.
 * @param {string[]} [leaving] Where the apps boot removes are added, each as it is decided.
 * @param {number} [deadline] By when the apps are decided, epoch ms: boot's deadline.
 * @returns {Promise<Object>} Results of the reconciliation
 */
async function reconcileAppsOnBoot(localSocketAddr, leaving = [], deadline = bootDeadline.at()) {
  const results = {
    appsChecked: 0,
    appsStarted: [],
    appsPartiallyStarted: [], // mixed compose: non-g components started, g: components left for masterSlaveApps
    appsSkippedGMode: [],
    appsSkippedNoSpec: [],
    appsLeaving: leaving, // no valid location: removed once boot has decided
    appsUnconfirmed: [], // location unreadable: held stopped until it can be read
  };

  try {
    log.info('appStartupManager - Starting boot reconciliation check');

    // Get all installed apps from database (just to get the list of app names)
    const installedApps = await getInstalledAppsFromDb();
    if (installedApps.length === 0) {
      log.info('appStartupManager - No installed apps found');
      return results;
    }

    // Create a set for quick lookup of installed app names
    const installedAppNames = new Set(installedApps.map((app) => app.name));

    // Get all stopped Flux containers
    const stoppedContainers = await getStoppedFluxContainers();
    if (stoppedContainers.length === 0) {
      log.info('appStartupManager - No stopped containers found');
      return results;
    }

    log.info(`appStartupManager - Found ${stoppedContainers.length} stopped Flux containers`);

    // Get unique app names from stopped containers
    const appsWithStoppedContainers = new Set();
    for (const container of stoppedContainers) {
      const containerName = container.Names[0];
      const { appName } = parseContainerName(containerName);
      appsWithStoppedContainers.add(appName);
    }

    log.info(`appStartupManager - Stopped containers belong to ${appsWithStoppedContainers.size} app(s)`);

    // Process each app
    // eslint-disable-next-line no-restricted-syntax
    for (const appName of appsWithStoppedContainers) {
      if (Date.now() >= deadline) throw new BootAppsReconcileTimeout();
      results.appsChecked += 1;

      log.info(`appStartupManager - Checking app ${appName}`);

      // Check if app is installed
      if (!installedAppNames.has(appName)) {
        log.warn(`appStartupManager - App ${appName} not in installed apps list, skipping all its containers`);
        results.appsSkippedNoSpec.push(appName);
        // eslint-disable-next-line no-continue
        continue;
      }

      // Get the app specification (with decryption for enterprise apps)
      let appSpec;
      try {
        // Use getApplicationGlobalSpecifications which handles enterprise app decryption
        // eslint-disable-next-line no-await-in-loop
        appSpec = await registryManager.getApplicationGlobalSpecifications(appName);
      } catch (specError) {
        log.error(`appStartupManager - Error fetching specs for app ${appName}: ${specError.message}`);
      }

      if (!appSpec) {
        log.warn(`appStartupManager - No global spec found for app ${appName}, skipping all its containers`);
        results.appsSkippedNoSpec.push(appName);
        // eslint-disable-next-line no-continue
        continue;
      }

      // Partition the app's components by g: syncthing mode. Non-g components are
      // started here; g: components are left stopped for masterSlaveApps to elect a
      // primary. If every component is g:, the app is skipped entirely.
      const componentsToStart = getNonGComponentIdentifiers(appSpec, appName);
      const totalComponents = (appSpec.compose && appSpec.compose.length > 0)
        ? appSpec.compose.length
        : 1;
      const isPartial = componentsToStart.length > 0
        && componentsToStart.length < totalComponents;

      if (componentsToStart.length === 0) {
        log.info(`appStartupManager - App ${appName} uses g: syncthing mode in every component, skipping (managed by masterSlaveApps)`);
        results.appsSkippedGMode.push(appName);
        // eslint-disable-next-line no-continue
        continue;
      }

      // Whether the app still has a valid location record for this node. Once the
      // node was offline longer than the TTL (~7 minutes after sigterm), the record
      // expired and the app was respawned elsewhere.
      // eslint-disable-next-line no-await-in-loop
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.BOOT_BEFORE_LOCATION_READ, appName);
      // eslint-disable-next-line no-await-in-loop
      const lapsesAt = await appLocationLapsesAt(appName, localSocketAddr);
      if (lapsesAt === null) {
        // Whether the network placed it elsewhere while this node was down is not
        // known, so it is neither started nor removed until it is, and boot does
        // not settle before then: the node announces nothing until every app it
        // found stopped is decided.
        log.warn(`appStartupManager - App ${appName}: its location record could not be read, held stopped until it can be`);
        const hold = Symbol(appName);
        globalState.unconfirmedApps.set(appName, hold);
        fluxEventBus.publish('boot:appUnconfirmed', { name: appName });
        results.appsUnconfirmed.push(appName);
        // eslint-disable-next-line no-await-in-loop
        if (await confirmHeldApp(appName, componentsToStart, localSocketAddr, hold, deadline)) leaving.push(appName);
        // eslint-disable-next-line no-continue
        continue;
      }
      if (!ownLocationLapse.outlastsMargin(lapsesAt)) {
        // placed elsewhere while this node was down, or about to be: never started,
        // and removed once boot has decided
        log.warn(`appStartupManager - App ${appName}: no location record for this node (${localSocketAddr}) that lasts long enough to announce it, removing it once boot has decided`);
        globalState.departingApps.enter(appName);
        leaving.push(appName);
        // eslint-disable-next-line no-continue
        continue;
      }

      // App has valid location - start the non-g components individually so that any
      // g: siblings remain stopped (masterSlaveApps will start them only on the primary).
      if (isPartial) {
        log.info(`appStartupManager - App ${appName} has valid location, starting ${componentsToStart.length}/${totalComponents} non-g components (g: components managed by masterSlaveApps)`);
      } else {
        log.info(`appStartupManager - App ${appName} has valid location, starting app`);
      }

      startAtBoot(componentsToStart);

      if (isPartial) {
        results.appsPartiallyStarted.push(appName);
      } else {
        results.appsStarted.push(appName);
      }
    }

    log.info(
      'appStartupManager - Recovery complete. '
      + `Apps checked: ${results.appsChecked}, `
      + `Apps started: ${results.appsStarted.length}, `
      + `Apps partially started (mixed g:): ${results.appsPartiallyStarted.length}, `
      + `Apps to remove (no valid location): ${results.appsLeaving.length}, `
      + `Apps held (location unreadable): ${results.appsUnconfirmed.length}, `
      + `Apps skipped (g: mode): ${results.appsSkippedGMode.length}, `
      + `Apps skipped (no spec): ${results.appsSkippedNoSpec.length}`,
    );

    return results;
  } catch (error) {
    if (error instanceof BootAppsReconcileTimeout) throw error;
    log.error(`appStartupManager - Critical error during recovery: ${error.message}`);
  }
}

/**
 * Holds every installed app as departing, read until the installed apps answer:
 * from here the reconciler starts none of them and the node's announcements name
 * none of them.
 * @returns {Promise<string[]>} The apps held.
 */
async function holdAllDeparting() {
  const appQueryService = require('../appQuery/appQueryService');
  const names = await untilSucceeds('Reading the installed apps boot removes', async () => {
    const installedAppsRes = await appQueryService.installedApps();
    if (installedAppsRes.status !== 'success') throw new Error('the installed apps could not be read');
    return installedAppsRes.data.map((app) => app.name);
  });
  names.forEach((name) => globalState.departingApps.enter(name));
  return names;
}

/**
 * A removal that ends the departing hold boot put on its app when the removal
 * itself ends, however long after the removal deadline that is.
 * @param {Function} remove Removes one app, called as removeAppLocally is.
 * @returns {Function} Called as removeAppLocally is.
 */
function releasedWhenRemoved(remove) {
  return async function removeAndRelease(name, ...args) {
    try {
      return await remove(name, ...args);
    } finally {
      globalState.departingApps.leave(name);
    }
  };
}

/**
 * Removes an app whose location this node no longer holds. The network has dropped
 * the record, so the removal tells it nothing. A removal that does not finish holds
 * the app as departing - never started by the reconciler, never announced as
 * running - and is run again until it does.
 * @param {string} appName
 * @returns {Promise<boolean>} Whether the app is gone now.
 */
async function removeAppBootMayNotStart(appName) {
  const outcome = await appUninstaller.removeAppLocally(appName, null, true, true, false);
  if (outcome === RemovalOutcome.REMOVED || outcome === RemovalOutcome.NOT_INSTALLED) return true;
  appUninstaller.finishRemoval(appName, true, false);
  return false;
}

/**
 * Removes each app boot held as departing, one after another. Each removal is
 * waited on for at most the removal deadline, so one that never returns holds up
 * no app after it, and its app stays held until the removal ends.
 * @param {string[]} names
 * @param {string} reason
 * @param {Function} [remove] Removes one app, called as removeAppLocally is.
 * @returns {Promise<void>}
 */
async function removeDeparting(names, reason, remove = appUninstaller.removeAppLocally) {
  const removeAndRelease = releasedWhenRemoved(remove);
  for (const name of names) {
    log.warn(`REMOVAL REASON: ${reason} - removing ${name}`);
    try {
      // eslint-disable-next-line no-await-in-loop
      const outcome = await nodeStatusMonitor.removeWithinDeadline(removeAndRelease, name);
      if (outcome === TIMED_OUT) {
        log.error(`appStartupManager - ${name} was not removed within ${config.fluxapps.appRemovalDeadlineMs / 1000}s, moving on; it stays held until its removal ends`);
        fluxEventBus.publish('boot:removalPastDeadline', { name });
      } else if (outcome === nodeStatusMonitor.STILL_REMOVING) {
        // the removal already running holds the app itself
        globalState.departingApps.leave(name);
        log.warn(`appStartupManager - ${name} is still being removed, moving on`);
      }
    } catch (error) {
      log.error(`appStartupManager - ${name} was not removed: ${error.message}`);
    }
  }
}

/**
 * Carries out boot's decision to remove these apps, held as departing, without
 * boot waiting for it.
 * @param {string[]} names
 * @param {string} reason
 * @param {Function} [remove] Removes one app, called as removeAppLocally is.
 * @returns {void}
 */
function removeInBackground(names, reason, remove) {
  removeDeparting(names, reason, remove).catch((error) => log.error(`appStartupManager - removals at boot: ${error.message}`));
}

/**
 * Remove the placement records of apps not installed here, on every boot
 * whichever way it goes on. Run again until it succeeds.
 * @returns {Promise<void>}
 */
async function tidyPlacementsOnBoot() {
  await untilSucceeds('Removing stray placement records', async () => {
    const installed = await getInstalledAppsFromDb();
    await appPlacements.removeStrayPlacements(installed.map((app) => app.name));
  });
}

// What a wait answers when an owner holds the node out of service.
const OUT_OF_SERVICE = Symbol('outOfService');
// What a wait answers when boot's deadline passes first.
const DEADLINE_PASSED = Symbol('deadlinePassed');

/**
 * Decide the apps this node runs after boot: remove them all when the node may
 * run none, otherwise wait for fluxd, confirmation, the app database and this
 * node's address and reconcile them, all by boot's deadline (utils/bootDeadline).
 * Whether the chain confirms the node not known by then, or an app database not
 * ready, removes every app: their locations lapse before the node could announce
 * them, and the node stays in service. A node an
 * owner holds out of service, at any point of this, is left to the removal the
 * hold starts (nodeStatusMonitor.initialize): boot removes nothing for it and
 * starts nothing.
 * The apps it removes are removed in the background, each held as departing
 * until its removal ends. Boot settles however it ends.
 * @param {object} bootContext AppSyncOrchestrator.readBootContext
 * @returns {Promise<'outOfService'|'locationsExpired'|'notConfirmed'|'nodeDos'|'reconciled'|'appsUndecided'>}
 *   What boot decided for the apps, as boot:settled publishes it.
 */
async function manageAppsOnBoot(bootContext) {
  let stopWatching = () => {};
  const takenOut = new Promise((resolve) => {
    stopWatching = nodeDosState.onStickyDos(() => resolve(OUT_OF_SERVICE));
  });
  const isOutOfService = () => nodeDosState.getStickyDosMessage() !== null;
  // OUT_OF_SERVICE when the node is held out of service by the time the wait
  // ends, however it ends. A hold released while it waits leaves it waiting.
  const unlessTakenOut = async (work) => {
    const answer = await Promise.race([takenOut, work]);
    if (isOutOfService()) return OUT_OF_SERVICE;
    if (answer !== OUT_OF_SERVICE) return answer;
    const done = await work;
    return isOutOfService() ? OUT_OF_SERVICE : done;
  };
  const leaveToItsRemoval = () => {
    log.error(`appStartupManager - Node is out of service (${nodeDosState.getStickyDosMessage()}); its removal unloads the apps, and boot starts none`);
    return 'outOfService';
  };
  // What boot decided for the apps, published as it settles; null when it ended in an error.
  let decision = null;
  const decide = (outcome) => {
    decision = outcome;
    globalState.bootAppsDecided = true;
    ownLocationLapse.bootDecided();
    return outcome;
  };
  // Every installed app is held as departing before the decision is made known, so
  // the announcement it releases names none of them.
  const removeAll = async (outcome, reason) => {
    const leaving = await holdAllDeparting();
    decide(outcome);
    removeInBackground(leaving, reason);
    return decision;
  };
  try {
    await tidyPlacementsOnBoot();
    // ahead of every container start, so no slice in use can be empty here
    await appSlice.stopEmptySlices();
    if (isOutOfService()) {
      return decide(leaveToItsRemoval());
    }
    // FluxOS starts every app container itself (restart policy 'no'), after this
    await appSwapPoolService.reconcile();
    if (bootContext.firstBoot) {
      log.info('appStartupManager - First boot (no heartbeat history), waiting for sync');
    } else if (bootContext.unreadable) {
      log.warn('appStartupManager - Boot context unreadable: whether locations expired is decided app by app');
    } else {
      // Down past a location record's whole life, every record has lapsed. A shorter
      // downtime is decided app by app from this node's records, which a shutdown the
      // network heard has shortened.
      const locationsExpired = bootContext.downtimeMs > RUNNING_EXPIRY_MS;

      if (locationsExpired) {
        log.info(`appStartupManager - Locations expired (downtime ${Math.round(bootContext.downtimeMs / 1000)}s, cleanShutdown=${bootContext.cleanShutdown}), removing all apps`);
        return await removeAll('locationsExpired', 'Locations expired');
      }
    }

    // Locations still valid: wait for fluxd, the confirmation and the app database,
    // then reconcile. Boot's deadline ends each wait: fluxd not ready holds the node
    // out of service (utils/bootDeadline), and the others remove the apps.
    if (await unlessTakenOut(globalState.waitForDaemonReady()) === OUT_OF_SERVICE) {
      return decide(leaveToItsRemoval());
    }

    // Boot's verdict is given once every condition is met or at boot's deadline, the
    // node held before it is given where a condition it needs to be in service is not
    // met (utils/bootDeadline). Whether the chain confirms the node is read as soon as
    // it is known, the verdict standing in for it at the deadline.
    const confirmationOrVerdict = await unlessTakenOut(Promise.race([
      nodeConfirmationService.waitForConfirmationStatus(),
      bootDeadline.verdict(),
    ]));
    if (confirmationOrVerdict === OUT_OF_SERVICE) return decide(leaveToItsRemoval());
    if (nodeConfirmationService.isConfirmationStatusKnown()) {
      if (!nodeConfirmationService.isConfirmed()) {
        log.info('appStartupManager - Node not confirmed, removing all apps');
        return await removeAll('notConfirmed', 'Node not confirmed');
      }
      if (nodeDosState.isNodeDos()) {
        log.error('appStartupManager - Node is in DOS state, removing all apps');
        return await removeAll('nodeDos', 'Node DOS');
      }
    }

    // The app database, this node's address (its location records name it) and, on
    // a UPnP node, its router having taken its own ports are among boot's conditions;
    // where flux-upnpd maps the node's ports, mapping them is flux-upnpd's and boot
    // waits on nothing of it.
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.BOOT_BEFORE_SYNC_WAIT);
    const verdict = await unlessTakenOut(bootDeadline.verdict());
    if (verdict === OUT_OF_SERVICE) return decide(leaveToItsRemoval());
    // With the app database not current by the deadline, the gate below it that is
    // closed decides. The local database not answering: nothing is removed, the apps
    // are stopped if it stays closed for the absence grace (databaseHealthService),
    // and decided here once the app database is current. A node fluxd confirms that
    // does not hold the network (the peers gate: below appSyncPeerThreshold since it
    // last fell below appSyncDegradedThreshold, or never reached it) is cut off: it
    // cannot sync, so what is unmet says nothing of its apps; they are left to their
    // location records lapsing (ownLocationLapse), stopped ones not started, and
    // decided here once peers have brought the app database. Each app is held by its
    // record's lapse alone. A node fluxd does not confirm has no peer by design; it,
    // and a node holding the network with an answering database, unmet by the
    // deadline, has its apps removed.
    const localDatabaseLost = verdict.unmet.includes(bootDeadline.LOCAL_DATABASE) || !globalState.localDatabase.ready;
    const cutOff = nodeConfirmationService.isConfirmationStatusKnown() && nodeConfirmationService.isConfirmed()
      && !peerManager.peers.ready;
    const awaitingAppDatabase = verdict.appsUndecided && (localDatabaseLost || cutOff);
    if (awaitingAppDatabase) {
      const below = localDatabaseLost ? 'localDatabase' : 'peers';
      log.warn(`appStartupManager - Not ready by boot's deadline (${verdict.unmet.join(', ')}) with ${localDatabaseLost ? 'the local database not answering' : 'the network not held'}; nothing is removed, and the apps are decided once the app database is current`);
      fluxEventBus.publish('boot:awaitingAppDatabase', { unmet: verdict.unmet, below });
      ownLocationLapse.bootDecided();
      const brought = await unlessTakenOut(Promise.all([globalState.appDatabase.wait(), nodeConfirmationService.waitForConfirmationStatus()]));
      if (brought === OUT_OF_SERVICE) return decide(leaveToItsRemoval());
      if (!nodeConfirmationService.isConfirmed()) {
        log.info('appStartupManager - Node not confirmed, removing all apps');
        return await removeAll('notConfirmed', 'Node not confirmed');
      }
      if (nodeDosState.isNodeDos()) {
        log.error('appStartupManager - Node is in DOS state, removing all apps');
        return await removeAll('nodeDos', 'Node DOS');
      }
    } else if (verdict.appsUndecided) {
      log.error(`appStartupManager - Not ready by boot's deadline: ${verdict.unmet.join(', ')}; removing all apps`);
      return await removeAll('appsUndecided', 'Not ready by boot\'s deadline');
    }
    // The address the apps are decided at is the one this node holds now: known once,
    // it may have been lost since, which holds nothing. Past the deadline, waiting for
    // the app database, it is the one it holds then.
    let deadlineTimer;
    const deadlinePassed = new Promise((resolve) => { deadlineTimer = setTimeout(() => resolve(DEADLINE_PASSED), bootDeadline.msLeft()); });
    const localSocketAddr = await unlessTakenOut(awaitingAppDatabase
      ? fluxNetworkHelper.waitForLocalSocketAddress()
      : Promise.race([fluxNetworkHelper.waitForLocalSocketAddress(), deadlinePassed]))
      .finally(() => clearTimeout(deadlineTimer));
    if (localSocketAddr === OUT_OF_SERVICE) return decide(leaveToItsRemoval());
    if (localSocketAddr === DEADLINE_PASSED) {
      log.error('appStartupManager - This node\'s address was not known by boot\'s deadline; removing all apps');
      return await removeAll('appsUndecided', 'Not ready by boot\'s deadline');
    }

    log.info('appStartupManager - Daemon, DB, address and node confirmed, reconciling apps');
    await openInstalledAppPorts();
    // Every installed app's ports are wanted before the reconcile can remove an
    // app, whose removal then releases them; the apps start without waiting on
    // the mappings, which follow in the background. flux-upnpd is given them
    // where boot ends, below.
    if (!upnpd.connection()) await portManager.declareInstalledAppsPorts();
    // The apps boot removes for having no valid location record, each held as
    // departing as it is decided and removed once boot has decided them all.
    const leaving = [];
    try {
      await reconcileAppsOnBoot(localSocketAddr, leaving, awaitingAppDatabase ? Infinity : bootDeadline.at());
    } catch (error) {
      if (!(error instanceof BootAppsReconcileTimeout)) throw error;
      log.error(`appStartupManager - ${error.message}, removing all apps`);
      try {
        return await removeAll('appsUndecided', 'Apps not decided at boot');
      } finally {
        leaving.forEach((name) => globalState.departingApps.leave(name));
      }
    }
    decide('reconciled');
    // The network has dropped this node's record of each, so the removal tells it nothing.
    removeInBackground(leaving, 'No valid location record for this node at boot', removeAppBootMayNotStart);
    // Re-apply app-to-app network links (networkWith token in the description),
    // in case docker did not restore a secondary network membership across the
    // reboot. The apps boot keeps start once boot settles, after this.
    await appNetworkLinker.reconcileAllAppNetworkLinks();
  } finally {
    stopWatching();
    globalState.bootAppsDecided = true;
    ownLocationLapse.bootDecided();
    // However boot ends, flux-upnpd is given the ports of the apps it leaves
    // installed; until then it keeps the set it was last given.
    if (upnpd.connection()) await portManager.declareInstalledAppsPorts();
    globalState.bootContainerStateSettled = true;
    fluxEventBus.publish('boot:settled', { decision });
    log.info('appStartupManager - Boot container state settled');
  }
  return decision;
}

module.exports = {
  manageAppsOnBoot,
  openInstalledAppPorts,
  reconcileAppsOnBoot,
  getStoppedFluxContainers,
  getInstalledAppsFromDb,
};
