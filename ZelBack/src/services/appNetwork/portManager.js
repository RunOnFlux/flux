const config = require('config');
const crypto = require('node:crypto');
const axios = require('axios');
const dbHelper = require('../dbHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const { extractIp, extractPort } = require('../utils/socketAddressUtils');
const networkStateService = require('../networkStateService');
const verificationHelper = require('../verificationHelper');
const log = require('../../lib/log');
const upnpService = require('../upnpService');
const portReconciler = require('../portReconciler');
const upnpd = require('../upnpd');
const { peerManager } = require('../utils/peerState');
const localRemovalQueue = require('../appLifecycle/localRemovalQueue');
const serviceHelper = require('../serviceHelper');
const publicPorts = require('../utils/publicPorts');
const { socketPath } = require('../utils/apiSocket');
const messageHelper = require('../messageHelper');
const fluxHttpTestServer = require('../utils/fluxHttpTestServer');
const fluxUdpTestServer = require('../utils/fluxUdpTestServer');
const portClaims = require('./portClaims');
const { localAppsInformation, globalAppsInformation } = require('../utils/appConstants');
const appUtilities = require('../utils/appUtilities');
const { Privilege, authOf } = require('../utils/privileges');
const fluxCaching = require('../utils/cacheManager');
const globalState = require('../utils/globalState');
const { untilSucceeds } = require('../utils/untilSucceeds');

// How often the ports of an installed application whose specification did not
// read at boot are asked for again.
const UNREADABLE_RETRY_MS = 15 * 1000;
const fluxEventBus = require('../utils/fluxEventBus');
const policyStore = require('../policyStore');
const { nodeSigner, signedRequestTo } = require('../utils/nodeSigner');

// Global cache for failed nodes
const failedNodesTestPortsCache = new Map();

// One entry: this answers what THIS node holds, so there is nothing to key on.
const PORTS_IN_USE_KEY = 'portsInUse';

// A single UPnP map failure is routine on consumer routers (busy router, a
// node network blip) and the app itself keeps running regardless - it must
// NEVER escalate straight to a force-removal + network broadcast. Removal
// requires the failure to be sustained: consecutive restore cycles AND a
// minimum wall-clock window, measured on the monotonic clock.
const UPNP_REMOVAL_MIN_CONSECUTIVE_CYCLES = 3;
const UPNP_REMOVAL_MIN_WINDOW_MS = 30 * 60 * 1000;
// appName -> { cycles, firstFailureAtMs } (monotonic ms)
const upnpMapFailures = new Map();

const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);
// what an app's ports are described as (appInstaller.setupApplicationPorts)
const APP_DESCRIPTION_PREFIX = 'Flux_App_';

// The api port this FluxOS listens on, read once as apiServer reads it: a config
// reload can name another without a restart.
const startupApiPort = globalThis.userconfig.initial.apiport || config.server.apiport;

/**
 * @returns {number|string} The API port this node is reached on: the one the proxy serves when
 *   behind it, the one it listens on otherwise.
 */
function listeningApiPort() {
  return socketPath() ? publicPorts.getApiPort() : startupApiPort;
}

/**
 * Check if ports in array are unique
 * @param {number[]} portsArray - Array of port numbers
 * @returns {boolean} True if all ports are unique
 */
function appPortsUnique(portsArray) {
  return (new Set(portsArray)).size === portsArray.length;
}

/**
 * Ensure that the app ports are unique within the app specification
 * @param {object} appSpecFormatted - App specifications
 * @returns {boolean} True if ports are unique
 * @throws {Error} If ports are not unique
 */
function ensureAppUniquePorts(appSpecFormatted) {
  if (appSpecFormatted.version === 1) {
    return true;
  }

  if (appSpecFormatted.version <= 3) {
    const portsUnique = appPortsUnique(appSpecFormatted.ports);
    if (!portsUnique) {
      throw new Error(`Flux App ${appSpecFormatted.name} must have unique ports specified`);
    }
  } else {
    // For version 4+ compose applications
    const allPorts = [];
    if (appSpecFormatted.compose) {
      appSpecFormatted.compose.forEach((component) => {
        if (component.ports) {
          allPorts.push(...component.ports);
        }
      });
    }

    const portsUnique = appPortsUnique(allPorts);
    if (!portsUnique) {
      throw new Error(`Flux App ${appSpecFormatted.name} must have unique ports specified accross all composition`);
    }
  }

  return true;
}

/**
 * The applications in a set of stored specifications, and the host ports each
 * one declares.
 *
 * Enterprise specifications are decrypted before anything is read out of them. A
 * version 8 specification seals `contacts` and `compose`, and every port an
 * application holds lives inside `compose` - so a reader that skips the decrypt
 * does not see an application it cannot read. It sees one holding no ports at
 * all, and a hole in the answer reads as "those ports are free".
 *
 * Through the cached path rather than checkAndDecryptAppSpecs directly. That
 * primitive holds no cache: it costs two globalAppsMessages queries and a benchd
 * RSA decrypt per enterprise application on every call, and these lists are
 * reached from an unauthenticated endpoint and from every spawn attempt. The
 * wrapper answers from enterpriseAppDecryptionCache (keyed on spec.hash, seven
 * days), shares one in-flight attempt between concurrent callers, and remembers
 * a failure briefly. formatSpecs is false because the formatter strips the hash
 * the cache keys on.
 *
 * The ports come from getAppPorts, which is the one place that derivation lives.
 * What to do about a specification that would not open is left to the caller,
 * and the two callers answer it differently - each says why.
 *
 * @param {Array<object>} specs - stored application specifications
 * @returns {Promise<{apps: Array<{name: string, ports: number[]}>, unreadable: Array<object>}>}
 */
async function appsWithPorts(specs) {
  // eslint-disable-next-line global-require
  const { decryptEnterpriseApps } = require('../appQuery/appQueryService');
  const { readable, unreadable } = await decryptEnterpriseApps(specs, { formatSpecs: false });

  const apps = readable.map((app) => ({
    name: app.name,
    ports: appUtilities.getAppPorts(app),
  }));

  return { apps, unreadable };
}

/**
 * The host ports the applications installed on this node hold.
 *
 * Refuses rather than answering short. This list is what portsInUse publishes to
 * a Flux node sharing our public address, so a hole in it does not merely lead
 * this node astray - it tells a sibling a port is free when it is not.
 *
 * A specification here that will not open is a genuine fault rather than a key
 * this node was never meant to hold: an enterprise application only ever
 * installs on ArcaneOS (appSpawner), so a node holding one can always read it.
 *
 * @returns {Promise<Array<{name: string, ports: number[]}>>} the applications
 *   and the ports each holds
 */
async function assignedPortsInstalledApps() {
  const { apps, unreadable } = await module.exports.installedAppsWithPorts();

  if (unreadable.length) {
    throw new Error(`Cannot list ports in use: ${unreadable.length} of ${apps.length + unreadable.length} application specifications could not be read`);
  }

  return apps;
}

/**
 * The applications installed on this node, those whose specification reads with
 * the ports each holds, and those whose specification does not.
 * @returns {Promise<{apps: Array<{name: string, ports: number[]}>, unreadable: Array<object>}>}
 *   Rejects only when the installed applications cannot be read at all.
 */
async function installedAppsWithPorts() {
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.database.appslocal.database);
  const results = await dbHelper.findInDatabase(database, localAppsInformation, {}, { projection: { _id: 0 } });
  return appsWithPorts(results);
}

/**
 * The host ports named applications hold, read from the network-wide
 * specifications.
 *
 * These are other nodes' applications - the ones the network reports as running
 * at a public address this node shares - so their ports come from the broadcast
 * specification, there being nothing about them installed here to read.
 *
 * Answers short rather than refusing, which is the opposite of the installed
 * list above and deliberately so. Every node stores every global specification,
 * including enterprise ones sealed to a key that a node not running ArcaneOS
 * does not hold, and those are the majority of what cannot be opened here.
 * Refusing would stop every installation on every such node over a specification
 * it was never meant to read. The gap is said out loud and siblingHoldingPort
 * covers it by asking the node that holds the port instead of reading its
 * specification.
 *
 * @param {string[]} appNames - the applications to look up
 * @returns {Promise<Array<{name: string, ports: number[]}>>} the applications
 *   whose ports could be read, and the ports each holds
 */
async function assignedPortsGlobalApps(appNames) {
  if (!appNames || appNames.length === 0) {
    return [];
  }

  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  const query = { $or: appNames.map((name) => ({ name })) };
  const projection = { projection: { _id: 0 } };
  const results = await dbHelper.findInDatabase(database, globalAppsInformation, query, projection);

  const { apps, unreadable } = await appsWithPorts(results);

  if (unreadable.length) {
    log.warn(`assignedPortsGlobalApps - ${unreadable.length} of ${results.length} specifications at this address could not be read; `
      + 'the ports those applications hold are not in this answer');
  }

  return apps;
}

/**
 * Ensure application ports are not already in use
 * @param {object} appSpecFormatted - App specifications
 * @param {string[]} globalCheckedApps - Global apps to check against
 * @returns {Promise<boolean>} True if ports are available
 * @throws {Error} If ports are already in use
 */
async function ensureApplicationPortsNotUsed(appSpecFormatted, globalCheckedApps) {
  let currentAppsPorts = await assignedPortsInstalledApps();

  if (globalCheckedApps && globalCheckedApps.length) {
    const globalAppsPorts = await assignedPortsGlobalApps(globalCheckedApps);
    currentAppsPorts = currentAppsPorts.concat(globalAppsPorts);
  }

  if (appSpecFormatted.version === 1) {
    const portAssigned = currentAppsPorts.find((app) => app.ports.includes(Number(appSpecFormatted.port)));
    if (portAssigned && portAssigned.name !== appSpecFormatted.name) {
      throw new Error(`Flux App ${appSpecFormatted.name} port ${appSpecFormatted.port} already used with different application. Installation aborted.`);
    }
  } else if (appSpecFormatted.version <= 3) {
    // eslint-disable-next-line no-restricted-syntax
    for (const port of appSpecFormatted.ports) {
      const portAssigned = currentAppsPorts.find((app) => app.ports.includes(Number(port)));
      if (portAssigned && portAssigned.name !== appSpecFormatted.name) {
        throw new Error(`Flux App ${appSpecFormatted.name} port ${port} already used with different application. Installation aborted.`);
      }
    }
  } else {
    // eslint-disable-next-line no-restricted-syntax
    for (const appComponent of appSpecFormatted.compose) {
      // eslint-disable-next-line no-restricted-syntax
      for (const port of appComponent.ports) {
        const portAssigned = currentAppsPorts.find((app) => app.ports.includes(port));
        if (portAssigned && portAssigned.name !== appSpecFormatted.name) {
          throw new Error(`Flux App ${appSpecFormatted.name} port ${port} already used with different application. Installation aborted.`);
        }
      }
    }
  }
  return true;
}

/**
 * Restores FluxOS firewall, UPNP rules
 * @returns {Promise<void>}
 */
async function restoreFluxPortsSupport() {
  try {
    const isUPNP = upnpService.isUPNP();

    const apiPort = publicPorts.getApiPort();
    const homePort = +apiPort - 1;
    const apiPortSSL = +apiPort + 1;
    const syncthingPort = +apiPort + 2;

    const firewallActive = await fluxNetworkHelper.isFirewallActive();
    if (firewallActive) {
      // setup UFW if active
      await fluxNetworkHelper.allowPort(serviceHelper.ensureNumber(apiPort));
      await fluxNetworkHelper.allowPort(serviceHelper.ensureNumber(homePort));
      await fluxNetworkHelper.allowPort(serviceHelper.ensureNumber(apiPortSSL));
      await fluxNetworkHelper.allowPort(serviceHelper.ensureNumber(syncthingPort));
    }

    // UPNP
    if (isUPNP) {
      // map our Flux API, UI and SYNCTHING port
      await upnpService.setupUPNP(apiPort);
    }
  } catch (error) {
    log.error(error);
  }
}

// The pass of restoreAppsPortsSupport in progress, if one is: a refresh may
// come round while the last one still runs.
let appsPortsRestore = null;

/**
 * Renews the UPnP mappings of the app ports installations want
 * (portReconciler.desiredAppPorts), app by app. An app whose ports have failed
 * to map for long enough is queued for removal (localRemovalQueue), which the
 * pass does not wait for. An app port's host firewall rule is written at install
 * and re-applied at boot (appStartupManager), and ufw keeps it across restarts.
 * A call while a pass is in progress joins that pass, so the router is asked
 * once and each app's failed cycle is counted once.
 * @returns {Promise<void>}
 */
function restoreAppsPortsSupport() {
  if (!appsPortsRestore) {
    appsPortsRestore = restoreAppsPortsPass().finally(() => { appsPortsRestore = null; });
  }
  return appsPortsRestore;
}

/**
 * One pass of restoreAppsPortsSupport.
 * @returns {Promise<void>}
 */
async function restoreAppsPortsPass() {
  try {
    const appsPorts = new Map();
    portReconciler.desiredAppPorts().forEach(({ port, description }) => {
      const name = description.slice(APP_DESCRIPTION_PREFIX.length);
      appsPorts.set(name, [...(appsPorts.get(name) || []), port]);
    });
    const currentAppsPorts = [...appsPorts].map(([name, ports]) => ({ name, ports }));
    const isUPNP = upnpService.isUPNP();

    // UPNP
    if (isUPNP) {
      // map application ports
      // eslint-disable-next-line no-restricted-syntax
      for (const application of currentAppsPorts) {
        // eslint-disable-next-line no-await-in-loop
        await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.PORTS_REFRESH_BEFORE_APP, application.name);
        // a port no installation wants by its turn is an app removed or being removed
        let failedPort = null;
        let released = false;
        // eslint-disable-next-line no-restricted-syntax
        for (const port of application.ports) {
          // eslint-disable-next-line no-await-in-loop
          const result = await portReconciler.keep(port);
          if (result.released) {
            released = true;
            break;
          }
          if (!result.mapped) {
            failedPort = port;
            break;
          }
        }

        // removed or being removed: neither mapped nor counted as a failure
        // eslint-disable-next-line no-continue
        if (released) continue;

        if (failedPort === null) {
          upnpMapFailures.delete(application.name);
          // eslint-disable-next-line no-continue
          continue;
        }

        const now = monotonicMs();
        const tracker = upnpMapFailures.get(application.name) || { cycles: 0, firstFailureAtMs: now };
        tracker.cycles += 1;
        upnpMapFailures.set(application.name, tracker);
        const sustainedMs = now - tracker.firstFailureAtMs;

        if (tracker.cycles < UPNP_REMOVAL_MIN_CONSECUTIVE_CYCLES || sustainedMs < UPNP_REMOVAL_MIN_WINDOW_MS) {
          log.warn(`restoreAppsPortsSupport - ${application.name} failed to map port ${failedPort} via UPNP `
            + `(failure ${tracker.cycles}, ${Math.round(sustainedMs / 60000)}m sustained); not removing - removal requires `
            + `${UPNP_REMOVAL_MIN_CONSECUTIVE_CYCLES} consecutive cycles over ${UPNP_REMOVAL_MIN_WINDOW_MS / 60000}m`);
          // eslint-disable-next-line no-continue
          continue;
        }

        log.warn(`REMOVAL REASON: UPNP port mapping failure - ${application.name} failed to map port ${failedPort} via UPNP for ${tracker.cycles} consecutive cycles over ${Math.round(sustainedMs / 60000)}m (portManager)`);
        upnpMapFailures.delete(application.name);
        localRemovalQueue.queueRemovals([application.name]);
      }
    }
  } catch (error) {
    log.error(error);
  }
}

// The timer of each app port flux-upnpd reports failing, by `port/protocol`.
const failingTimers = new Map();
// The failures that say an app's port is not working: the router refused the mapping, a host
// outside the node's ring holds the port, or the lease flux-upnpd last wrote for it ran out with
// the router not answering since.
const APP_PORT_FAILURES = new Set(['refused', 'held', 'lapsed']);

/**
 * Whether a mapping's state says its app's port is not working, on a node that maps through UPnP.
 * @param {{state: string, failure: string|null}|undefined} entry
 * @returns {boolean}
 */
function appPortNotWorking(entry) {
  return upnpd.upnpOn() === true && entry?.state === 'failing' && APP_PORT_FAILURES.has(entry.failure);
}

/**
 * Queues the removal of the app whose port has been failing since `entry.sinceMs`, if the port
 * is still an installed app's.
 * @param {{port: number, protocol: string, failure: string, holder: string|null, reason: string|null, sinceMs: number}} entry
 */
function removeAppOfFailingPort(entry) {
  failingTimers.delete(`${entry.port}/${entry.protocol}`);
  const now = upnpd.mappingStates().find(({ port, protocol }) => port === entry.port && protocol === entry.protocol);
  if (!appPortNotWorking(now)) return;
  const app = portReconciler.desiredAppPorts().find(({ port }) => port === entry.port);
  if (!app) return;
  const name = app.description.slice(APP_DESCRIPTION_PREFIX.length);
  const why = entry.failure === 'held' ? `held by ${entry.holder}` : entry.reason;
  const minutes = Math.round((monotonicMs() - entry.sinceMs) / 60000);
  log.warn(`REMOVAL REASON: UPNP port mapping failure - ${name}'s port ${entry.protocol.toUpperCase()} ${entry.port} has failed to map for ${minutes}m: ${entry.failure}${why ? ` (${why})` : ''} (portManager)`);
  fluxEventBus.publish('upnp:failingAppRemoved', {
    app: name, port: entry.port, protocol: entry.protocol, failure: entry.failure,
  });
  localRemovalQueue.queueRemovals([name]);
}

/**
 * Times a mapping's state: one that says its app's port is not working removes the app once it
 * has said so for config.upnp.failingAppRemovalMs; any other ends its timer.
 * @param {{port: number, protocol: string, state: string, failure: string|null, sinceMs: number}} entry
 */
function timeMappingState(entry) {
  const key = `${entry.port}/${entry.protocol}`;
  clearTimeout(failingTimers.get(key));
  failingTimers.delete(key);
  if (!appPortNotWorking(entry)) return;
  const waitMs = Math.max(0, entry.sinceMs + config.upnp.failingAppRemovalMs - monotonicMs());
  failingTimers.set(key, setTimeout(() => removeAppOfFailingPort(entry), waitMs));
}

/**
 * Ends every mapping's timer: nothing is known of them, or the node no longer maps through UPnP.
 */
function endMappingTimers() {
  failingTimers.forEach((timer) => clearTimeout(timer));
  failingTimers.clear();
}

/**
 * Times every mapping's state again, from flux-upnpd's state on a new event stream or as UPnP
 * comes on.
 */
function timeMappingStates() {
  endMappingTimers();
  upnpd.mappingStates().forEach(timeMappingState);
}

/**
 * Where flux-upnpd maps the node's ports: removes an app once any of its ports has been known
 * not to work (appPortNotWorking) for config.upnp.failingAppRemovalMs, from the state flux-upnpd
 * gives each mapping and how long it has been in it. UPnP going off and a stream ending end every
 * timer; the next state times them again. Follows flux-upnpd once boot has declared the installed apps'
 * ports (upnpd.whenDesiredOpen), the set a failing port's app is found in; the returned function
 * stops it.
 * @returns {function(): void}
 */
function removeAppsWithFailingPorts() {
  let stopped = false;
  upnpd.whenDesiredOpen().then(() => {
    if (stopped) return;
    upnpd.events.on('states', timeMappingStates);
    upnpd.events.on('mappingState', timeMappingState);
    upnpd.events.on('upnp', timeMappingStates);
    upnpd.events.on('ended', endMappingTimers);
    timeMappingStates();
  });
  return () => {
    stopped = true;
    upnpd.events.off('states', timeMappingStates);
    upnpd.events.off('mappingState', timeMappingState);
    upnpd.events.off('upnp', timeMappingStates);
    upnpd.events.off('ended', endMappingTimers);
    endMappingTimers();
  };
}

/**
 * Once per FluxOS start, removes the router's UPnP mappings to this node that
 * nothing here holds any more (see upnpService.removeStaleMappings).
 *
 * Off the boot path: it waits for the boot gate to settle and nothing waits on
 * it. Then it waits for this node's wall-clock slot, so nodes behind one router
 * never list its table at the same time, and the pass has that slot and no
 * more.
 *
 * What this node holds is its own ports - for the api port it listens on, and
 * for the one its config names now, which a config reload changes without a
 * restart - and every installed app's. A listing of the installed apps that
 * cannot be read stops the pass: an app missing from it would lose its
 * mappings. Never rejects.
 * @returns {Promise<void>}
 */
async function removeStaleUpnpMappings() {
  try {
    await globalState.waitForBootContainerStateSettled();
    await serviceHelper.delay(upnpService.msUntilCleanupSlot(listeningApiPort()));
    if (!upnpService.isUPNP() || globalState.shutdownInProgress) return;
    const removed = await upnpService.removeStaleMappings(async () => {
      const configuredApiPort = globalThis.userconfig.initial.apiport || config.server.apiport;
      const held = [...upnpService.corePorts(listeningApiPort()), ...upnpService.corePorts(configuredApiPort)];
      const installedApps = await assignedPortsInstalledApps();
      installedApps.forEach((app) => held.push(...app.ports));
      return held;
    }, upnpService.CLEANUP_SLOT_MS);
    log.info(`removeStaleUpnpMappings - ${removed} stale UPnP mapping(s) removed`);
  } catch (error) {
    log.error(`removeStaleUpnpMappings - ${error.message}`);
  }
}

/**
 * Refreshes this node's ports - its own, then every installed app's - once in
 * each cycle of config.fluxapps.portRestoreIntervalMs, at the start of this
 * node's refresh slot (upnpService.msUntilRefreshSlot), from the boot gate
 * settling until shutdown. Never rejects.
 * @returns {Promise<void>}
 */
async function refreshPortsInSlot() {
  try {
    const cycleMs = config.fluxapps.portRestoreIntervalMs;
    await globalState.waitForBootContainerStateSettled();
    let waitMs = upnpService.msUntilRefreshSlot(listeningApiPort(), cycleMs);
    while (!globalState.shutdownInProgress) {
      if (upnpService.isUPNP() && !upnpd.connection()) upnpService.listenAroundRefresh(listeningApiPort(), waitMs, peerManager);
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(waitMs);
      // eslint-disable-next-line no-await-in-loop
      if (!globalState.shutdownInProgress) await restorePortsSupport();
      // a pass ended at its slot's very start must not run twice in it
      waitMs = upnpService.msUntilRefreshSlot(listeningApiPort(), cycleMs) || cycleMs;
    }
  } catch (error) {
    log.error(`refreshPortsInSlot - ${error.message}`);
  }
}

/**
 * Maps the ports boot declared, one after another, each while it is still
 * wanted at its turn.
 * @param {Array<{port: number, description: string}>} declared
 * @returns {Promise<void>}
 */
async function mapDeclaredPorts(declared) {
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.BOOT_AFTER_PORTS_DECLARED, 'boot');
  await upnpService.identifyRouter();
  // eslint-disable-next-line no-restricted-syntax
  for (const { port, description } of declared) {
    // eslint-disable-next-line no-await-in-loop
    await portReconciler.keep(port).catch((error) => log.error(`declareInstalledAppsPorts - ${port} (${description}) not mapped: ${error.message}`));
  }
}

/**
 * Records every installed app's ports as the ports the node's apps want, once
 * at boot, whether or not the node maps through UPnP: an install records its
 * own ports and a removal forgets them, so the record is always the installed
 * apps' ports.
 *
 * Where flux-upnpd maps the node's ports, it is given the whole set once every
 * port is recorded (upnpd.openDesired); flux-upnpd maps them while UPnP is on.
 * A table that cannot be read leaves it the set it was last given.
 *
 * Where FluxOS maps the router itself, a UPnP node maps them in the background
 * (portReconciler.keep), each only while its port is still wanted at its turn,
 * so a removal that releases a port meanwhile leaves it unmapped; the refresh
 * renews them from then on (restoreAppsPortsSupport).
 * @returns {Promise<void>}
 */
async function declareAppPorts(apps) {
  const declared = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const application of apps) {
    // eslint-disable-next-line no-restricted-syntax
    for (const port of application.ports) {
      const entry = { port: serviceHelper.ensureNumber(port), description: `${APP_DESCRIPTION_PREFIX}${application.name}` };
      // eslint-disable-next-line no-await-in-loop
      await portReconciler.declare(entry.port, entry.description);
      declared.push(entry);
    }
  }
  return declared;
}

/**
 * Declares the ports of installed applications whose specification did not read
 * at boot, each once it reads, asking again every UNREADABLE_RETRY_MS. An
 * application no longer installed is let go.
 * @param {string[]} names
 * @returns {Promise<void>}
 */
async function declareOnceReadable(names) {
  let pending = new Set(names);
  while (pending.size) {
    // eslint-disable-next-line no-await-in-loop
    await serviceHelper.delay(UNREADABLE_RETRY_MS);
    try {
      // eslint-disable-next-line no-await-in-loop
      const { apps, unreadable } = await module.exports.installedAppsWithPorts();
      // eslint-disable-next-line no-await-in-loop
      const declared = await declareAppPorts(apps.filter((app) => pending.has(app.name) && !globalState.departingApps.has(app.name)));
      if (declared.length && !upnpd.connection() && upnpService.isUPNP()) mapDeclaredPorts(declared);
      const stillUnreadable = new Set(unreadable.map((spec) => spec.name));
      pending = new Set([...pending].filter((name) => stillUnreadable.has(name)));
    } catch (error) {
      log.error(`declareOnceReadable - ${error.message}`);
    }
  }
}

async function declareInstalledAppsPorts() {
  try {
    const throughUpnpd = Boolean(upnpd.connection());
    // A boot step: held until the installed apps can be read. An application whose
    // specification does not read (an enterprise one, before fluxbenchd can decrypt
    // it) holds no boot: its ports are declared once it reads.
    const { apps, unreadable } = await untilSucceeds('Reading the installed apps\' ports', () => module.exports.installedAppsWithPorts());
    // an app being removed releases its own ports
    const declared = await declareAppPorts(apps.filter((app) => !globalState.departingApps.has(app.name)));
    if (throughUpnpd) await upnpd.openDesired();
    else if (upnpService.isUPNP()) mapDeclaredPorts(declared);
    if (unreadable.length) {
      const names = unreadable.map((spec) => spec.name);
      log.warn(`declareInstalledAppsPorts - the ports of ${names.join(', ')} are declared once their specifications read`);
      declareOnceReadable(names);
    }
  } catch (error) {
    log.error(`declareInstalledAppsPorts - ${error.message}`);
  }
}

/**
 * Restores FluxOS and applications firewall, UPNP rules
 * @returns {Promise<void>}
 */
async function restorePortsSupport() {
  try {
    await restoreFluxPortsSupport();
    await restoreAppsPortsSupport();
  } catch (error) {
    log.error(error);
  }
}

/**
 * Get all ports currently in use by applications
 * @returns {Promise<number[]>} Array of port numbers in use
 */
async function getAllUsedPorts() {
  const installedAppsPorts = await assignedPortsInstalledApps();
  const allPorts = [];

  installedAppsPorts.forEach((app) => {
    allPorts.push(...app.ports);
  });

  return [...new Set(allPorts)]; // Remove duplicates
}

/**
 * The host ports this node's applications hold.
 *
 * Answered from this node's own record of what it has installed rather than
 * from its containers. That record covers an enterprise application like any
 * other - a node decrypts its own specifications - and it covers an application
 * that is installed but stopped, which still holds the router's forward.
 *
 * @returns {Promise<number[]>} the ports, ascending
 */
async function portsInUse() {
  // Cached as a VALUE rather than as a response. A route cache stores whatever
  // the handler produced, so a transient failure answered with a 200 and an
  // error body stays pinned for the rest of the window after the condition has
  // cleared - and a sibling acts on this answer. A throw produces no value, so
  // there is nothing here to remember.
  const cache = fluxCaching.default.portsInUseCache;

  const cached = cache.get(PORTS_IN_USE_KEY);
  if (cached) return cached;

  const ports = await getAllUsedPorts();
  const answer = ports.map(Number).filter(Number.isInteger).sort((a, b) => a - b);

  cache.set(PORTS_IN_USE_KEY, answer);
  return answer;
}

/**
 * POST /flux/portsinuse - the ports this node holds, to a Fluxnode that signed
 * the question.
 *
 * Asked today by another Flux node on the same public address, deciding whether
 * a port it is about to install onto is already spoken for. The router forwards
 * each port to exactly one node, so two applications wanting the same port at
 * one address cannot both be reached, whichever applications they are - which
 * is why the answer is ports alone and names no application.
 *
 * SIGNED, not open - and answered to any listed Fluxnode, not to siblings alone.
 * Which ports a node holds is a fact about that node, and a sibling is one
 * caller for it. What it discloses is small: port numbers, no application
 * identity, and a port scan of the address finds most of it anyway. The reason
 * for the signature is the other half. Answering means reading this node's own
 * specifications, decrypting the enterprise ones, and signing the answer, and
 * an anonymous caller could ask for that as often as it liked. It is the check
 * /flux/checkappavailability makes - same list, same signature.
 *
 * An operator asking by hand is accepted on the usual privilege, so the endpoint
 * stays usable directly.
 *
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {Promise<void>}
 */
async function portsInUseApi(req, res) {
  try {
    // req.body, not the raw stream. express.json() is global (fluxServer.js), so
    // for a JSON content type the body is already consumed by the time a handler
    // runs and a stream read waits for an 'end' that has been and gone - the
    // request then hangs until the caller times out, which is what it did.
    //
    // The older handlers on this path read the stream because the product posts
    // JSON.stringify(...) as a STRING, which axios does not label as JSON, so
    // the parser skips it and leaves the stream untouched. Both work; only one
    // of them works for both kinds of caller.
    const processedBody = serviceHelper.ensureObject(req.body);

    // A signed ask is good for its window and no longer, and the window is
    // checked before the signature is: an ask outside it costs nothing to
    // refuse, whoever sent it. Refused as STALE rather than as unauthentic,
    // because the two want different fixes and a node whose clock has drifted
    // should be able to read which from one line.
    //
    // Inside the window a captured ask is answered. What a replay yields is the
    // port list below, signed to the ask's own time - and nothing else.
    //
    // Not asked of an operator: they authenticate as themselves, and a person
    // asking by hand has no signature for anyone to capture.
    const claimsSignature = Boolean((processedBody.pubKey || (processedBody.version === 2 && processedBody.from)) && processedBody.signature);
    const askedAt = claimsSignature ? Number(processedBody.timestamp) : null;

    if (claimsSignature) {
      const drift = Math.abs(Date.now() - askedAt);
      if (!Number.isFinite(askedAt) || drift > config.fluxapps.siblingAskValidityMs) {
        throw new Error('Request is stale or carries no timestamp');
      }
    }

    const signed = await fluxNetworkHelper.verifySignedFluxnodeMessage(processedBody, { addressed: true });
    const authorized = signed
      ? true
      : await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));

    if (signed !== true && authorized !== true) {
      throw new Error('Unable to verify request authenticity');
    }

    const ports = await portsInUse();

    // Signed, so the answer is bound to the Fluxnode that owns this address
    // rather than to whatever is listening on it. A node's own record of what it
    // has installed IS the truth about which ports are spoken for here, and that
    // is the whole reason to act on the answer - but only once it is that node
    // saying it. The request side has always established who is ASKING; without
    // this the reply established nothing at all.
    const signer = await nodeSigner();
    if (!signer) throw new Error('Unable to sign the answer');

    // askedAt is the ASK's time signed back, not this answer's. It is what makes
    // the answer good for one question rather than for every later one.
    // For the node that asked, by its collateral, where its signature on the ask was checked.
    const asker = signer.version === 2 && signed && processedBody.version === 2 ? { to: processedBody.from } : {};
    const answer = {
      ...signer.sender, ...asker, ports, askedAt,
    };
    const signature = await signer.sign(JSON.stringify(answer));

    // A key this node has is not a signature it produced. An unsigned answer is
    // discarded at the other end without a word; say what happened instead.
    if (!signature) throw new Error('Unable to sign the answer');

    res.json(messageHelper.createDataMessage({ ...answer, signature }));
  } catch (error) {
    log.error(error);
    res.json(messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    ));
  }
}


/**
 * The other Flux nodes sharing our public address.
 *
 * Taken from the node list rather than from app locations, so a node that is not
 * running anything yet is still counted - that is the node most likely to be
 * installing.
 *
 * @param {string} localSocketAddress - our own ip:port
 * @returns {string[]|null} their socket addresses, or null when the node list is
 *   not known - which is an absence of information, not an absence of siblings
 */
function siblingSocketAddresses(localSocketAddress) {
  const ip = extractIp(localSocketAddress);
  if (!ip || !networkStateService.isReady()) return null;

  const ownPort = extractPort(localSocketAddress);

  return networkStateService.networkState()
    .map((node) => node.ip)
    .filter((address) => address
      && extractIp(address) === ip
      && extractPort(address) !== ownPort);
}

/**
 * The Flux node at our public address holding a port this specification wants,
 * if there is one.
 *
 * Each node behind a shared address keeps its own database and its own docker,
 * so every one of them binds the port and only the one the router forwards to
 * ever receives traffic. The rest run unreachable while still being broadcast as
 * live instances.
 *
 * Asked before the firewall is opened and before any mapping is attempted, so a
 * refusal costs nothing to unwind.
 *
 * Answers rather than throws. This is the same class of fact as "the ports are
 * not reachable from outside" and is handled on the same path. A port that
 * belongs to a neighbour is an ordinary answer rather than a fault, and the
 * spawner tells the two apart only by how they arrive: an answer is one log
 * line and a published deferral, a throw is an error with a stack trace and
 * no event. The spawn cache holds the app for the same time either way.
 *
 * Advisory. A sibling that is down, or answers nothing we can read, leaves us no
 * wiser - and silence is never read as clearance, because the port test that
 * follows is what decides.
 *
 * DEPENDS ON NAT HAIRPINNING. A sibling is addressed by the public address it
 * shares with us, so asking it means leaving the router and being sent straight
 * back in. Where a router does not do that, every sibling is silent and this
 * check contributes nothing. What is lost is the only answer to "is this port
 * already SPOKEN FOR here": the port test that follows answers a different
 * question - whether the port reaches us right now - and so cannot see a port a
 * neighbour has installed and is not currently serving. Asking over the LAN
 * rather than through the router is the fix, and it belongs with the work that
 * gives siblings an address that is not the shared one.
 *
 * @param {number[]} appPorts - the host ports this application wants
 * @param {string} localSocketAddress - our own ip:port
 * @returns {Promise<{address: string, port: number}|null>} the sibling and the
 *   port it holds, or null when none of them reported one
 */
async function siblingHoldingPort(appPorts, localSocketAddress) {
  try {
    return await askSiblingsForHeldPort(appPorts, localSocketAddress);
  } catch (error) {
    // The contract above - answers, never throws - held here rather than line
    // by line. Enforcing it a line at a time means guessing which line can
    // fail, and a line that was not guessed leaves through the spawner's catch
    // as an error against an application that did nothing wrong. Nothing about
    // this question is the application's fault, and no future line added here
    // can make it so.
    log.warn(`siblingHoldingPort - the question could not be asked: ${error.message || error}; `
      + 'which ports this address holds is unknown to this node');
    return null;
  }
}

async function askSiblingsForHeldPort(appPorts, localSocketAddress) {
  const wanted = new Set((appPorts || []).map(Number).filter(Number.isInteger));
  if (!wanted.size) return null;

  const siblings = siblingSocketAddresses(localSocketAddress);
  if (!siblings || !siblings.length) return null;

  const timeout = config.fluxapps.siblingPortsTimeoutMs;

  // Signed for the sibling to verify, the same way the port test signs what it
  // sends to /flux/checkappavailability.
  const signer = await nodeSigner();

  // An unsigned ask is refused by every sibling, and that reads back as "no
  // sibling holds the port" - the advisory check failing open, and silently, on
  // a node whose key is briefly unavailable. Answer no information instead.
  if (!signer) {
    log.warn('siblingHoldingPort - this node cannot sign the request; no sibling was asked');
    return null;
  }
  // Timestamped. Without it the body is constant - a key and a fixed word - so
  // one captured signature is a bearer token for this endpoint on every node in
  // the network, for ever. It is also what binds the ANSWER to this question:
  // the sibling signs the time back, so a captured answer cannot be replayed
  // into a later ask either. One field, both directions.
  // Signed for each sibling: an ask names the node it is for.
  const askedAt = Date.now();

  const answers = await Promise.all(siblings.map(async (address) => {
    try {
      const ask = { asking: 'portsInUse', timestamp: askedAt };
      const signedAsk = await signedRequestTo(signer, address, ask);
      if (!signedAsk) {
        log.warn(`siblingHoldingPort - could not sign the request; ${address} was not asked`);
        return null;
      }

      const response = await axios.post(
        `http://${extractIp(address)}:${extractPort(address)}/flux/portsinuse`,
        signedAsk,
        // A list of port numbers, so the ceiling is generous by orders of
        // magnitude. Bounded at all because axios does not bound a response body
        // by default, and this address is only as trustworthy as whatever is
        // answering on it.
        { timeout, maxContentLength: 64 * 1024, maxBodyLength: 64 * 1024 },
      ).catch(() => null);

      const body = response && response.data;
      if (!body || body.status !== 'success') {
        // Said out loud. A sibling refusing the question - a stale ask, a clock
        // that has drifted, a key it will not accept - is a different thing from a
        // sibling that holds nothing, and both used to be the same silence.
        const refusal = body && body.data && body.data.message;
        if (refusal) log.warn(`siblingHoldingPort - ${address} refused the question: ${refusal}`);
        return null;
      }

      const answer = body.data;
      if (!answer || !Array.isArray(answer.ports)) return null;

      // The answer names the question it answers. An answer signed for some other
      // ask is a recording, and a recording says what was true then.
      if (answer.askedAt !== ask.timestamp) {
        log.warn(`siblingHoldingPort - ${address} answered a question other than the one asked; ignoring it`);
        return null;
      }

      // Verified as the answer of the node AT THIS ADDRESS. A listed Fluxnode
      // elsewhere signing a port list says nothing about what is installed here,
      // and this address is only as trustworthy as whatever is answering on it.
      // The body is passed through as it arrived, because that is what was signed.
      // eslint-disable-next-line no-await-in-loop
      const verified = await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: address });

      if (!verified) {
        log.warn(`siblingHoldingPort - ${address} did not answer as the Flux node at that address; ignoring it`);
        return null;
      }

      return { address, ports: answer.ports.map(Number) };
    } catch (error) {
      // One sibling breaking is not the others breaking, so this loses that
      // sibling and no more. A dial that fails is handled above and stays
      // quiet - where the router does not hairpin that is every sibling on
      // every cycle, and a line each would bury everything else. Anything
      // reaching HERE is not the expected silence, so it says so.
      log.warn(`siblingHoldingPort - ${address} could not be asked: ${error.message || error}`);
      return null;
    }
  }));

  const heard = answers.filter(Boolean);

  if (!heard.length) {
    // Nothing was learned, which is not the same as there being nothing to
    // learn - and the two used to be the same silence. Reaching a sibling means
    // leaving the router and being sent straight back in, so where the router
    // does not hairpin every sibling looks mute and this check quietly
    // contributes nothing on the very topology it exists for. Worth a line: it
    // is an anomaly rather than a routine state, and it cannot be told from an
    // absence of siblings by anyone reading afterwards.
    log.warn(`siblingHoldingPort - ${siblings.length} Flux node(s) share this address and none of them answered; `
      + 'which ports they hold is unknown to this node');
    return null;
  }

  // eslint-disable-next-line no-restricted-syntax
  for (const answer of heard) {
    const held = answer.ports.find((port) => wanted.has(port));
    if (held) return { address: answer.address, port: held };
  }

  return null;
}

/**
 * The signed policy document that turns the pre-install refusal over UDP off.
 * Published as `true`, a port two peers heard nothing on over UDP installs as
 * `udpUnproven`, its UDP still reported in /flux/health; absent or anything
 * else, the refusal stands.
 */
const UDP_INSTALL_REFUSAL_OFF_DOCUMENT = 'udpinstallrefusaloff';

/**
 * Whether the signed policy has turned the pre-install refusal over UDP off.
 * @returns {boolean}
 */
function udpInstallRefusalOff() {
  return policyStore.getDocument(UDP_INSTALL_REFUSAL_OFF_DOCUMENT) === true;
}

/**
 * How many independent peers must agree before a port test refuses an install.
 * Not config: it is a property of what counts as evidence, not a tuning knob,
 * and a fluxapps key has to be added in two places to be visible under test.
 */
const PORT_TEST_CORROBORATION = 2;

/**
 * The port to refuse on once enough independent readings agree the ports are
 * not ours, or null while the evidence is still one peer's word.
 *
 * Proof and report are not the same kind of evidence. Our own token coming back
 * PROVES the port reaches this node - a secret cannot be manufactured, so one
 * peer settles it and a second adds nothing. Anything else is one observer's
 * report about a third party, and a report can be wrong: a truncated read,
 * something in the path, a peer having a bad moment. Refusing on the first of
 * those stops the node installing anything at all, quietly, until somebody goes
 * looking for it.
 *
 * A real collision corroborates itself for free. Behind a shared address the
 * router forwards that port to one node, and every peer that reads it sees the
 * same thing; an anomaly does not reproduce on a different peer. So: one witness
 * to accept, two to refuse.
 *
 * Keyed by peer, because the draw is random and can return the same peer twice -
 * one peer asked twice is one witness, whatever the count of readings says.
 *
 * @param {Map<string, number>} disagreements Peer address -> the port its
 *   reading said was not ours.
 * @param {number} corroboration How many distinct peers must agree.
 * @returns {number | null} The first port to refuse on, or null.
 */
function refusedPort(disagreements, corroboration) {
  if (disagreements.size < corroboration) return null;
  return disagreements.values().next().value;
}

/**
 * The first port whose answer was not ours, or null when every one of them was.
 *
 * The peer read each port and handed back what it found; the comparison is
 * HERE, against a secret the peer was never given. That direction is the whole
 * design. A peer cannot tell our application from a neighbour's at the same
 * address - that is why this check exists - so a peer is not in a position to
 * judge, and one that is old, broken or lying cannot manufacture a token it
 * never saw.
 *
 * Only ports the peer would have read are required to carry it: it skips any
 * outside the app port range, and a port it never tried says nothing either
 * way.
 *
 * @param {number[]} portsToTest - the ports asked about
 * @param {object} answered - port -> what that port replied, from the peer
 * @param {string} token - the secret this node published on its test servers
 * @returns {number|null} the first port that was not ours, or null
 */
function portNotOurs(portsToTest, answered, token) {
  if (!token) return null;

  const at = portsToTest.findIndex((port) => {
    const probed = port >= config.fluxapps.portMin && port <= config.fluxapps.portMax;
    if (!probed) return false;

    const reply = answered?.[port] ?? answered?.[String(port)];

    // Substring rather than equality: the peer hands back the raw bytes the
    // port produced, headers and all, capped. What matters is that our token is
    // in there and could only have come from us.
    return typeof reply !== 'string' || !reply.includes(token);
  });

  return at === -1 ? null : portsToTest[at];
}

/**
 * Reads one peer's UDP answers: adds the ports our token came back from to
 * those proven so far, and names the ports this peer heard nothing of ours on.
 *
 * Our token is proof, whichever peer heard it. Silence, or an answer without
 * our token, is this peer's evidence against a port, and it stands only while
 * no peer has proven that port: UDP loses datagrams, so one peer's silence on a
 * port another peer heard our token from is loss. A port missing from the
 * answers is one the peer could not send to, which says nothing.
 *
 * @param {number[]} portsToTest - the ports asked about
 * @param {object} udpAnswered - port -> what that port replied, or null, from the peer
 * @param {string} token - the secret this node's test servers answer with
 * @param {Set<number>} proven - ports proven so far; added to
 * @returns {number[]} the ports this peer heard nothing of ours on
 */
function udpPortsNotOurs(portsToTest, udpAnswered, token, proven) {
  const closed = [];
  portsToTest.forEach((port) => {
    const probed = port >= config.fluxapps.portMin && port <= config.fluxapps.portMax;
    if (!probed) return;

    const reply = udpAnswered[port] !== undefined ? udpAnswered[port] : udpAnswered[String(port)];
    if (reply === undefined) return;

    if (typeof reply === 'string' && reply.includes(token)) {
      proven.add(port);
    } else {
      closed.push(port);
    }
  });
  return closed;
}

/**
 * What a peer heard over UDP on one port, read against our token: `ours`,
 * `silent`, `otherAnswer`, or `notProbed` for a port it could not send to.
 * @param {object} udpAnswered - port -> what that port replied, or null, from the peer
 * @param {number} port
 * @param {string} token
 * @returns {string}
 */
function udpReadingOf(udpAnswered, port, token) {
  const reply = udpAnswered[port] !== undefined ? udpAnswered[port] : udpAnswered[String(port)];
  if (reply === undefined) return 'notProbed';
  if (reply === null) return 'silent';
  return typeof reply === 'string' && reply.includes(token) ? 'ours' : 'otherAnswer';
}

/**
 * Each peer whose UDP evidence still stands, with the first port it heard
 * nothing on that no peer has proven.
 * @param {Map<string, number[]>} udpDisagreements - peer -> ports it heard nothing on
 * @param {Set<number>} proven
 * @returns {Map<string, number>}
 */
function udpDisputes(udpDisagreements, proven) {
  const disputes = new Map();
  udpDisagreements.forEach((ports, peer) => {
    const port = ports.find((closed) => !proven.has(closed));
    if (port !== undefined) disputes.set(peer, port);
  });
  return disputes;
}

/**
 * Whether every port a peer probes over UDP is proven.
 * @param {number[]} portsToTest
 * @param {Set<number>} proven
 * @returns {boolean}
 */
function everyUdpPortProven(portsToTest, proven) {
  return portsToTest.every((port) => port < config.fluxapps.portMin || port > config.fluxapps.portMax || proven.has(port));
}

/**
 * Releases the ports checkInstallingAppPortAvailable kept for `holder`, once the
 * attempt they were tested for has ended: a port the installation has mapped
 * since is its own, and stays.
 * @param {number[]} ports
 * @param {string} appName
 * @param {object} holder the holder the test was given
 * @returns {Promise<void>}
 */
async function releaseTestedPorts(ports, appName, holder) {
  if (!upnpService.isUPNP()) return;
  // eslint-disable-next-line no-restricted-syntax
  for (const port of ports) {
    // eslint-disable-next-line no-await-in-loop
    await portReconciler.release(port, `Flux_App_${appName}`, { holder });
  }
}

/**
 * To check if app ports are available publicly before installation.
 *
 * Answers with the decision itself rather than a bare boolean: proceeding
 * because our own token came back and proceeding because nothing could be
 * learned are the same outcome for the caller and completely different facts
 * about the network, and only one of them is evidence. The object returned is
 * the one published to the harness bus, so the two cannot drift.
 *
 * Behind UPnP each port is wanted for the test under the application's own
 * description, the one its installation maps it under, and held for `holder`.
 * A port the test lets the installation go on with stays mapped and held: the
 * installation takes it over as it maps it, and the caller releases it with
 * releaseTestedPorts once the attempt ends, which leaves a port the
 * installation took. A test that refuses, or fails, releases its ports itself.
 *
 * @param {Array} portsToTest Array of ports to test
 * @param {string} appName the application the ports are for
 * @param {{holder?: object|null}} [options] holder: the attempt the ports are
 *   held for; with none, the test releases its ports whatever it decides
 * @returns {Promise<{ok: boolean, reason: string, port?: number, peers?: string[],
 *   readings?: object, asked?: string[], silent?: boolean}>}
 */
async function checkInstallingAppPortAvailable(portsToTest = [], appName = '', { holder = null } = {}) {
  const description = `Flux_App_${appName}`;
  const beforeAppInstallTestingServers = [];
  const udpTestServers = [];
  // One secret for this whole test run, published by our own test servers and
  // never sent to the peer. The peer returns what it read; we compare.
  const portTestToken = crypto.randomBytes(16).toString('hex');
  const isUPNP = upnpService.isUPNP();
  // null until something decides; see the loop below.
  let decision = null;
  // The ports this test listens on, claimed for the app's installation until the
  // test has stopped listening.
  let portClaim = null;

  try {
    const localSocketAddress = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddress) {
      throw new Error('Failed to detect Public IP');
    }
    const localIp = extractIp(localSocketAddress);
    const localPort = extractPort(localSocketAddress);

    const signer = await nodeSigner();
    if (!signer) throw new Error('Unable to sign the port test');

    let somePortBanned = false;
    portsToTest.forEach((portToTest) => {
      const iBP = fluxNetworkHelper.isPortBanned(portToTest);
      if (iBP) {
        somePortBanned = true;
      }
    });
    if (somePortBanned) {
      return { ok: false, reason: 'portBanned' };
    }
    if (isUPNP) {
      somePortBanned = false;
      portsToTest.forEach((portToTest) => {
        const iBP = fluxNetworkHelper.isPortUPNPBanned(portToTest);
        if (iBP) {
          somePortBanned = true;
        }
      });
      if (somePortBanned) {
        return { ok: false, reason: 'portUpnpBanned' };
      }
    }
    const ports = await portClaims.claimForInstall(portsToTest, appName, portClaims.InstallStep.PORT_TEST);
    if (!ports.claim) {
      const port = ports.heldBy.ports.find((held) => portsToTest.map(Number).includes(held));
      log.info(`checkInstallingAppPortAvailable - port ${port} is held by an installation of ${ports.heldBy.owner}`);
      return { ok: false, reason: 'portClaimed', port };
    }
    portClaim = ports.claim;
    const firewallActive = await fluxNetworkHelper.isFirewallActive();
    // eslint-disable-next-line no-restricted-syntax
    for (const portToTest of portsToTest) {
      // now open this port properly and launch listening on it
      if (firewallActive) {
        // eslint-disable-next-line no-await-in-loop
        await fluxNetworkHelper.allowTestPort(portToTest, 'tcp');
        // eslint-disable-next-line no-await-in-loop
        await fluxNetworkHelper.allowTestPort(portToTest, 'udp');
      }
      if (isUPNP) {
        // eslint-disable-next-line no-await-in-loop
        const upnpMapResult = await portReconciler.want(portToTest, description, { holder });
        if (!upnpMapResult.mapped) {
          throw new Error(`Failed to create map UPNP port: ${upnpMapResult.reason}`);
        }
      }
      const testHttpServer = new fluxHttpTestServer.FluxHttpTestServer(portTestToken);

      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(config.fluxapps.portTestBindDelayMs);

      beforeAppInstallTestingServers.push(testHttpServer);

      // Tested: This catches EADDRINUSE. Previously, this was crashing the entire app
      // note - if you kill the port with:
      //    ss --kill state listening src :<the port>
      // nodeJS does not raise an error.
      const listening = new Promise((resolve, reject) => {
        testHttpServer
          .once('error', (err) => {
            testHttpServer.removeAllListeners('listening');
            reject(err.message);
          })
          .once('listening', () => {
            testHttpServer.removeAllListeners('error');
            resolve(null);
          });
        testHttpServer.listen(portToTest);
      });

      // eslint-disable-next-line no-await-in-loop
      const error = await listening.catch((err) => err);

      if (error) throw error;

      const udpTestServer = new fluxUdpTestServer.FluxUdpTestServer(portTestToken);
      udpTestServers.push(udpTestServer);
      // eslint-disable-next-line no-await-in-loop
      await udpTestServer.listen(portToTest);
    }
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.INSTALL_PORT_TEST_LISTENING, appName);

    await serviceHelper.delay(config.fluxapps.portTestPropagationDelayMs);
    const timeout = config.fluxapps.portTestPeerTimeoutMs;
    const axiosConfig = {
      timeout,
    };
    const data = {
      ip: localIp,
      port: localPort,
      appname: 'appPortsTest',
      ports: portsToTest,
      // Asks the peer to READ each port and hand back what it found. The token
      // it should find is deliberately not here: a peer that never learns it
      // cannot produce it without actually reaching us.
      echo: true,
      // Over both protocols: UDP is probed once TCP has passed, and what replied
      // is handed back.
      protocols: ['tcp', 'udp'],
    };
    // Every attempt does one of two things: it DECIDES, or it records what it
    // learned and asks somebody else. Running out - of attempts, of peers, of
    // anyone willing to answer - is resolved once, after the loop.
    //
    // It used to be resolved in three places inside it, each a variation on the
    // same paragraph, and a fourth way of running out had no paragraph at all: a
    // last attempt whose peer never answered fell out of the bottom onto the
    // `false` the answer was initialised with, and refused the install having
    // said nothing. A verdict and "nobody has decided yet" must never be the
    // same value, or the next exit somebody adds inherits that too.
    let i = 0;

    // Peer address -> the port that peer said is not serving this node. Keyed by
    // peer so that redrawing the same one does not read as a second opinion.
    const disagreements = new Map();
    // Peer address -> the ports that peer heard nothing of ours on over UDP.
    // Kept apart from TCP: a peer that reached every port over TCP and heard
    // nothing over UDP is saying something else.
    const udpDisagreements = new Map();
    // Our token came back over TCP from every port, from one peer. Proof, so no
    // later peer's reading can outweigh it.
    let tcpProven = false;
    // Ports our token came back from over UDP, from any peer.
    const udpProven = new Set();
    // Peer address -> what it heard over UDP on the port it read as not ours.
    // A port answered over TCP by something else is a port forwarded elsewhere,
    // so what the same peer heard over UDP describes that forward, not whether
    // this node receives UDP: it goes with that peer's reading, never into the
    // UDP tally.
    const udpWhereNotOurs = new Map();
    let sawNoUdpPeer = false;
    // Every peer already asked, so a redraw is ANOTHER peer rather than another
    // draw. Without this the picker can hand back the one just asked - which on
    // a budget of two attempts it often does - and a check counting distinct
    // witnesses never reaches two however many times it tries.
    const asked = [];
    // Why the loop stopped learning, for the resolution below. There being
    // nobody left outside this address is not the same as everyone who was there
    // being unable or unwilling to answer, and a reader needs to know which.
    let ranOutOfObservers = false;
    let sawUnreadablePeer = false;
    let sawSilentPeer = false;

    while (decision === null && i < config.fluxapps.portTestMaxAttempts) {
      i += 1;
      // eslint-disable-next-line no-await-in-loop
      const randomSocketAddress = await networkStateService.getRandomExternalObserver(
        localSocketAddress,
        { exclude: asked },
      );

      // Nobody outside this address left to ask. A Flux node sharing our public
      // address is not outside it: its packets never leave the router, so what
      // it can reach says nothing about what the internet can reach. Answering
      // nothing is honest, and the resolution below takes it the same way it
      // takes every other "nothing was learned" - which is the check this node
      // made before the token existed.
      if (!randomSocketAddress) {
        ranOutOfObservers = true;
        break;
      }

      const askingIP = extractIp(randomSocketAddress);
      const askingIpPort = extractPort(randomSocketAddress);
      asked.push(randomSocketAddress);
      udpTestServers.forEach((udpTestServer) => udpTestServer.allow(askingIP));

      // first check against our IP address
      // eslint-disable-next-line no-await-in-loop
      // A request that could not be signed for this peer is sent as it is, and
      // refused there: the peer's refusal is read as any other.
      // eslint-disable-next-line no-await-in-loop
      const request = await signedRequestTo(signer, randomSocketAddress, data) ?? data;
      // eslint-disable-next-line no-await-in-loop
      const resMyAppAvailability = await axios.post(`http://${askingIP}:${askingIpPort}/flux/checkappavailability`, JSON.stringify(request), axiosConfig).catch((error) => {
        log.error(`${askingIP} for app availability is not reachable`);
        log.error(error);
      });

      // What this attempt learned about one of our ports, or null when it
      // learned nothing at all. Only a port recorded here counts as a witness.
      let reportedPort = null;
      let udpClosedPorts = [];

      if (!resMyAppAvailability) {
        // The peer never answered us. That is a fact about the peer, not about
        // our ports.
        sawSilentPeer = true;
        // eslint-disable-next-line no-continue
        continue;
      }

      if (resMyAppAvailability.data.status === 'error') {
        // Two different things arrive here and only one of them is about our
        // ports. A peer that NAMES the port it could not reach has read
        // something at this address. A peer that rejected the request outright -
        // a stale node list, a clock, a key briefly unavailable at its end - has
        // told us nothing, and taking that for "your port is closed" refuses an
        // install that was fine and records a cause that never happened.
        const failure = resMyAppAvailability.data.data && resMyAppAvailability.data.data.message;
        const failedPort = typeof failure === 'string' && failure.includes('Failed port: ')
          ? serviceHelper.ensureNumber(failure.split('Failed port: ')[1])
          : null;

        if (!(failedPort > 0)) {
          log.warn(`checkInstallingAppPortAvailable - ${askingIP} would not answer the question (${failure || 'no reason given'}); asking another peer`);
          sawSilentPeer = true;
          // eslint-disable-next-line no-continue
          continue;
        }

        // One peer's report that a port did not answer it. Evidence, and it goes
        // to the same rule everything else goes to - not a verdict. Only our own
        // token coming back settles a port on one peer's say-so, because only
        // this node could have produced it.
        log.warn(`checkInstallingAppPortAvailable - ${askingIP} could not reach port ${failedPort}`);
        if (!tcpProven) reportedPort = failedPort;
      } else if (resMyAppAvailability.data.status === 'success') {
        const { answered, udpAnswered } = resMyAppAvailability.data.data || {};

        if (!answered) {
          // This peer is on older code: it reached the ports but did not read
          // them, so it has told us nothing we can act on. Ask someone else.
          log.info(`checkInstallingAppPortAvailable - ${askingIP} cannot read ports back, asking another peer`);
          sawUnreadablePeer = true;
          // eslint-disable-next-line no-continue
          continue;
        }

        const notOurs = portNotOurs(portsToTest, answered, portTestToken);

        if (notOurs === null) {
          // Our own token came back. Proof, not report - only this node could
          // have produced it - so one peer settles TCP.
          tcpProven = true;
        } else if (!tcpProven) {
          log.info(`checkInstallingAppPortAvailable - ${askingIP} read something other than this node on port ${notOurs}`);
          reportedPort = notOurs;
        }

        if (udpAnswered && typeof udpAnswered === 'object' && notOurs !== null) {
          udpWhereNotOurs.set(askingIP, udpReadingOf(udpAnswered, notOurs, portTestToken));
        } else if (udpAnswered && typeof udpAnswered === 'object') {
          udpClosedPorts = udpPortsNotOurs(portsToTest, udpAnswered, portTestToken, udpProven);
          if (udpClosedPorts.length) {
            log.warn(`checkInstallingAppPortAvailable - ${askingIP} heard nothing of this node over UDP on port(s) ${udpClosedPorts.join(', ')}`);
          }
        } else {
          // A peer on older code: it does not probe UDP.
          sawNoUdpPeer = true;
        }

        if (tcpProven && everyUdpPortProven(portsToTest, udpProven)) {
          decision = { ok: true, reason: 'proven', port: null };
          fluxNetworkHelper.setUdpReachability({ reachable: true });
          fluxEventBus.publish('ports:proven', { ...decision, ports: portsToTest, peer: askingIP });
          break;
        }
      } else {
        // An answer in a shape this node does not understand is not an answer.
        sawSilentPeer = true;
        // eslint-disable-next-line no-continue
        continue;
      }

      // UDP silence is decided after the loop: a peer that cannot hear UDP
      // replies is silent for every node it probes, so every attempt left is
      // spent looking for a peer that proves the port before two silent ones
      // refuse it.
      if (udpClosedPorts.length) udpDisagreements.set(askingIP, udpClosedPorts);

      if (reportedPort === null) {
        // eslint-disable-next-line no-continue
        continue;
      }

      disagreements.set(askingIP, reportedPort);

      const refused = refusedPort(disagreements, PORT_TEST_CORROBORATION);

      if (refused === null) {
        log.info(`checkInstallingAppPortAvailable - one peer so far says port ${reportedPort} is not ours; asking another before refusing`);
        // eslint-disable-next-line no-continue
        continue;
      }

      // Behind a shared address that is a neighbour's application holding the
      // router's forward, which is exactly what this refuses - and now more than
      // one peer has read it that way. Each peer's own reading is named, because
      // two peers tripping on different ports is still corroboration and a line
      // naming only the first port would be describing something else.
      const readings = [...disagreements.entries()].map(([peer, port]) => `${peer} on port ${port}`);
      log.warn(`checkInstallingAppPortAvailable - port ${refused} at this address is answered by something other than this node, as read by `
        + `${disagreements.size} peers (${readings.join(', ')}). Installation aborted.`);
      decision = {
        ok: false,
        reason: 'notOurs',
        port: refused,
        peers: [...disagreements.keys()],
        readings: Object.fromEntries(disagreements),
        // what each of those peers heard over UDP on the same port, where it probed
        udpReadings: Object.fromEntries([...disagreements.keys()]
          .filter((peer) => udpWhereNotOurs.has(peer))
          .map((peer) => [peer, udpWhereNotOurs.get(peer)])),
      };
      fluxEventBus.publish('ports:notOurs', decision);
    }

    if (decision === null) {
      const disputed = udpDisputes(udpDisagreements, udpProven);
      const udpRefused = refusedPort(disputed, PORT_TEST_CORROBORATION);
      if (udpRefused !== null) {
        const readings = [...disputed.entries()].map(([peer, port]) => `${peer} on port ${port}`);
        fluxNetworkHelper.setUdpReachability({ reachable: false, port: udpRefused, peers: [...disputed.keys()] });
        if (udpInstallRefusalOff()) {
          log.warn(`checkInstallingAppPortAvailable - port ${udpRefused} does not answer this node over UDP, as heard by `
            + `${readings.join(', ')}; the network policy has the refusal over UDP off, so the install goes ahead`);
        } else {
          log.warn(`checkInstallingAppPortAvailable - port ${udpRefused} at this address does not answer this node over UDP, as heard by `
            + `${disputed.size} peers (${readings.join(', ')}) and proven by none of the ${asked.length} asked. Installation aborted.`);
          decision = {
            ok: false,
            reason: 'udpUnreachable',
            port: udpRefused,
            peers: [...disputed.keys()],
            readings: Object.fromEntries(disputed),
          };
          fluxEventBus.publish('ports:udpUnreachable', decision);
        }
      }
    }

    if (decision === null) {
      // Nothing proved and nothing corroborated. What was not learned does not
      // refuse an install: this is the check this node made before the token
      // existed, and it is what stops the first nodes to upgrade refusing
      // everything while the rest of the network catches up.
      let reason;
      if (tcpProven) {
        // Proven over TCP; over UDP either no peer that probes it was asked, or
        // fewer than two heard nothing.
        reason = 'udpUnproven';
      } else if (disagreements.size) {
        reason = ranOutOfObservers ? 'noOtherObserver' : 'singleWitness';
      } else if (ranOutOfObservers) {
        reason = 'noObserver';
      } else if (sawUnreadablePeer) {
        reason = 'noReader';
      } else {
        reason = 'noneAnswered';
      }

      const evidence = reason === 'udpUnproven' ? udpDisputes(udpDisagreements, udpProven) : disagreements;
      const witnesses = [...evidence.keys()];
      const disputed = evidence.size ? [...evidence.values()][0] : null;

      if (reason === 'udpUnproven') {
        log.warn(`checkInstallingAppPortAvailable - proven over TCP; over UDP ${witnesses.length} peer(s) heard nothing `
          + `(${witnesses.join(', ') || 'none'})${sawNoUdpPeer ? ' and some peers asked do not probe UDP' : ''}; `
          + 'proceeding without proof over UDP');
      } else if (witnesses.length) {
        log.warn(`checkInstallingAppPortAvailable - ${witnesses.length} peer(s) read a port that was not ours `
          + `(${witnesses.join(', ')}) and no other Flux node outside this address could be asked; `
          + 'proceeding on reachability alone');
      } else {
        log.warn(`checkInstallingAppPortAvailable - nothing was learned about these ports from ${asked.length} peer(s) asked `
          + `(${reason}); proceeding on reachability alone`);
      }

      decision = {
        ok: true,
        reason,
        port: disputed,
        // The peers that disagreed, where any did. `asked` carries everyone who
        // was asked, which is the other question a reader of this wants
        // answered.
        peers: reason === 'noReader' ? asked.map(extractIp) : witnesses,
        asked: asked.map(extractIp),
        silent: sawSilentPeer,
      };
      fluxEventBus.publish('ports:unproven', decision);
    }

    // stop listening on the port, close the port; a mapping the installation
    // goes on with stays for it
    const keepMappings = decision.ok && holder !== null;
    // eslint-disable-next-line no-restricted-syntax
    for (const portToTest of portsToTest) {
      if (firewallActive) {
        // eslint-disable-next-line no-await-in-loop
        await fluxNetworkHelper.deleteTestPortRule(portToTest, 'tcp');
        // eslint-disable-next-line no-await-in-loop
        await fluxNetworkHelper.deleteTestPortRule(portToTest, 'udp');
      }
      if (isUPNP && !keepMappings) {
        // eslint-disable-next-line no-await-in-loop
        await portReconciler.release(portToTest, description, { holder });
      }
    }
    udpTestServers.forEach((udpTestServer) => udpTestServer.close());
    // Close all test servers and wait for them to finish
    await Promise.all(
      beforeAppInstallTestingServers.map((server) => new Promise((resolve) => {
        server.close((err) => {
          if (err) {
            log.error(`beforeAppInstallTestingServer Shutdown failed: ${err.message}`);
          }
          resolve();
        });
      })),
    );
    return decision;
  } catch (error) {
    let firewallActive = true;
    firewallActive = await fluxNetworkHelper.isFirewallActive().catch((e) => log.error(e));
    // stop listening on the testing port, close the port
    // eslint-disable-next-line no-restricted-syntax
    for (const portToTest of portsToTest) {
      if (firewallActive) {
        // eslint-disable-next-line no-await-in-loop
        await fluxNetworkHelper.deleteTestPortRule(portToTest, 'tcp').catch((e) => log.error(e));
        // eslint-disable-next-line no-await-in-loop
        await fluxNetworkHelper.deleteTestPortRule(portToTest, 'udp').catch((e) => log.error(e));
      }
      if (isUPNP) {
        // eslint-disable-next-line no-await-in-loop
        await portReconciler.release(portToTest, description, { holder }).catch((e) => log.error(e));
      }
    }
    udpTestServers.forEach((udpTestServer) => udpTestServer.close());
    // Close all test servers and wait for them to finish
    await Promise.all(
      beforeAppInstallTestingServers.map((server) => new Promise((resolve) => {
        try {
          server.close((err) => {
            if (err) {
              log.error(`beforeAppInstallTestingServer Shutdown failed: ${err.message}`);
            }
            resolve();
          });
        } catch (e) {
          log.warn(e);
          resolve();
        }
      })),
    );
    log.error(error);
    return { ok: false, reason: 'error', error: String(error?.message ?? error) };
  } finally {
    portClaims.release(portClaim);
  }
}

/**
 * Periodically call other nodes to establish a connection with the ports I have open on UPNP to remain OPEN
 * @returns {Promise<void>}
 */
async function callOtherNodeToKeepUpnpPortsOpen() {
  try {
    const apiPort = publicPorts.getApiPort();
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddr) {
      return;
    }

    // An external observer, for the same reason the install-time port test wants
    // one: a node behind our own router cannot tell us what our address looks
    // like from outside it. This used to redraw by hand on a same-IP match; the
    // picker guarantees it now, for every caller that asks this question.
    const randomSocketAddress = await networkStateService.getRandomExternalObserver(localSocketAddr);

    if (!randomSocketAddress) return;

    const askingIP = extractIp(randomSocketAddress);
    const askingIpPort = extractPort(randomSocketAddress);
    // Still needed below: this node's own address is what it asks the peer to
    // keep open. It is no longer used to reject a same-address peer - the
    // picker does that.
    const localIp = extractIp(localSocketAddr);
    if (failedNodesTestPortsCache.has(askingIP)) {
      callOtherNodeToKeepUpnpPortsOpen();
      return;
    }

    // Import locally to avoid circular dependency
    // eslint-disable-next-line global-require
    const appQueryService = require('../appQuery/appQueryService');
    const installedAppsRes = await appQueryService.installedApps();
    if (installedAppsRes.status !== 'success') {
      return;
    }
    const apps = installedAppsRes.data;
    const signer = await nodeSigner();
    if (!signer) throw new Error('Unable to sign the UPnP request');

    const ports = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      if (app.version === 1) {
        ports.push(+app.port);
      } else if (app.version <= 3) {
        app.ports.forEach((port) => {
          ports.push(+port);
        });
      } else {
        app.compose.forEach((component) => {
          component.ports.forEach((port) => {
            ports.push(+port);
          });
        });
      }
    }

    // We don't add the api port, as the remote node will callback to our
    // api port to make sure it can connect before testing any other ports
    // this is so that we know the remote end can reach us. I also removed
    // -2,-3,-4, +3 as they are currently not used.
    ports.push(apiPort - 1);
    // ports.push(apiPort - 2);
    // ports.push(apiPort - 3);
    // ports.push(apiPort - 4);
    ports.push(apiPort - 5);
    ports.push(apiPort + 1);
    ports.push(apiPort + 2);
    // ports.push(apiPort + 3);

    const axiosConfig = {
      timeout: 5_000,
    };

    const dataUPNP = {
      ip: localIp,
      apiPort,
      ports,
      timestamp: Math.floor(Date.now() / 1000),
    };
    const request = await signedRequestTo(signer, randomSocketAddress, dataUPNP);
    if (!request) throw new Error('Unable to sign the UPnP request');

    const logMsg = `callOtherNodeToKeepUpnpPortsOpen - calling ${askingIP}:${askingIpPort} to test ports: ${ports}`;
    log.info(logMsg);

    const url = `http://${askingIP}:${askingIpPort}/flux/keepupnpportsopen`;
    await axios.post(url, request, axiosConfig).catch(() => {
      // callOtherNodeToKeepUpnpPortsOpen();
    });
  } catch (error) {
    log.error(error);
  }
}

module.exports = {
  appPortsUnique,
  ensureAppUniquePorts,
  appsWithPorts,
  assignedPortsInstalledApps,
  installedAppsWithPorts,
  UNREADABLE_RETRY_MS,
  assignedPortsGlobalApps,
  ensureApplicationPortsNotUsed,
  restoreFluxPortsSupport,
  restoreAppsPortsSupport,
  restorePortsSupport,
  refreshPortsInSlot,
  removeAppsWithFailingPorts,
  declareInstalledAppsPorts,
  removeStaleUpnpMappings,
  getAllUsedPorts,
  portsInUse,
  portsInUseApi,
  portNotOurs,
  udpPortsNotOurs,
  udpReadingOf,
  udpDisputes,
  everyUdpPortProven,
  refusedPort,
  siblingHoldingPort,
  checkInstallingAppPortAvailable,
  releaseTestedPorts,
  callOtherNodeToKeepUpnpPortsOpen,
  failedNodesTestPortsCache,
  upnpMapFailures,
};
