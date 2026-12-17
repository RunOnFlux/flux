const config = require('config');
const natUpnp = require('@runonflux/nat-upnp');
const serviceHelper = require('./serviceHelper');
const messageHelper = require('./messageHelper');
const verificationHelper = require('./verificationHelper');
// eslint-disable-next-line import/no-extraneous-dependencies

const log = require('../lib/log');
const fluxEventBus = require('./utils/fluxEventBus');
const ufw = require('./utils/ufw');
const fluxadmPort = require('./fluxadmPort');
const { Privilege, authOf } = require('./utils/privileges');
const upnpRouter = require('./upnpRouter');

const {
  routerEvents,
  routerLeases,
  routerRefusals,
  mapsHere,
  sameDescription,
  descriptionStartsWith,
  isTestMappingDescription,
  mayStillBeThisNodes,
} = upnpRouter;
const portReconciler = require('./portReconciler');
const routerCuts = require('./routerCuts');
const upnpd = require('./upnpd');
const configManager = require('./utils/configManager');
const upnpMappingRecord = require('./upnpMappingRecord');

const FLUXADM_MAPPING_DESCRIPTION = 'Flux_Fluxadm_SSH';

// The descriptions this code gives the mappings it makes. Only these are ever
// cleaned up: 'Flux_manual_entry' is the operator's own request through the
// API, and anything else on the router - the owner's own forwards, another
// program's, a description the router truncated - is not ours to judge. A
// description is compared as routers store it (natUpnp.canonicalDescription):
// FRITZ!Box keeps 'Flux_App_web' as 'Flux.App.web'.
const OWNED_MAPPING_DESCRIPTIONS = new Set([
  'Flux_Backend_API',
  'Flux_Backend_API_SSL',
  'Flux_Home_UI',
  'Flux_Syncthing',
  'Flux_UPNP_Mapping_Test',
  'Flux_Test_App',
  FLUXADM_MAPPING_DESCRIPTION,
]);
const OWNED_MAPPING_PREFIXES = ['Flux_App_', 'Flux_Prelaunch_App_'];

// The cleanup pass runs in a wall-clock slot of its own: a cycle of
// config.upnp.cleanupCycleMs (production 10 minutes) of eight slots, the slot
// chosen by the api port's tens digit. Nodes behind one public address have
// distinct api ports (16127, 16137 ... 16197), so siblings behind one router
// never list its table at the same time.
const CLEANUP_CYCLE_MS = config.upnp.cleanupCycleMs;
const CLEANUP_SLOT_COUNT = 8;
const CLEANUP_SLOT_MS = CLEANUP_CYCLE_MS / CLEANUP_SLOT_COUNT;
// The listing has to finish this long before the slot ends, so that what it
// lists still has time to be removed.
const CLEANUP_REMOVAL_RESERVE_MS = 15 * 1000;
// A node verifying UPnP on a full table lists it at once, without waiting for
// its slot: it cannot run until it has verified. It waits its slot's number
// times this first, so siblings starting together - a power cut, a router
// restart, one update reaching them all - take turns: a router serves one
// request at a time, and six listings at once took 23 to 38 s each where one
// alone took 0.2 s.
const BOOT_LISTING_STAGGER_MS = 5 * 1000;
// A table the end of which is not found by this many entries is a router that
// answers every index, not a table.
const LISTING_CAP = 10000;
// Runs of the lease renewal test whose requests the router took too late to show
// either way, after which the node is taken to stall too often to learn it.
const RENEWAL_TEST_RUNS = 3;

const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);

// Whether the router answered this FluxOS's verification and took its own ports
// (startMapping). Each change is an edge on routerEvents: 'upnpReady', then
// 'upnpLost' if a later verification fails.
let upnpReady = false;

// The mapping startMapping runs until the router takes it, if one is running.
let mapping = null;

/**
 * Whether this node maps its ports through UPnP. Where flux-upnpd maps them, as
 * flux-upnpd last said (false until its first state): configd tells it, and
 * flux-upnpd decides the api port, which says nothing of UPnP. Elsewhere, on an
 * api port other than config.server.apiport it
 * always does: only a UPnP node can take one. On that port, as the operator's
 * `upnp` says (declareUpnpIfUnset writes it where it is missing). A router that
 * does not answer leaves a UPnP node a UPnP node, out of service until it does.
 * @returns {boolean}
 */
function isUPNP() {
  if (upnpd.connection()) return upnpd.upnpOn() === true;
  const { apiport, upnp } = globalThis.userconfig?.initial ?? {};
  return upnp === true || Boolean(apiport && Number(apiport) !== config.server.apiport);
}

/**
 * Writes `upnp` into userconfig.js where it is missing, from the node's network
 * settings (configManager.upnpFromNetworkSettings): from then on it is read, never
 * worked out again. Where flux-upnpd maps the node's ports, configd writes it.
 * @returns {Promise<void>}
 */
async function declareUpnpIfUnset() {
  const { initial } = globalThis.userconfig;
  if (typeof initial.upnp === 'boolean' || upnpd.connection()) return;
  const upnp = configManager.upnpFromNetworkSettings(initial);
  log.info(`UPnP - userconfig.js says nothing of UPnP; from its api port and router address this node ${upnp ? 'maps' : 'does not map'} its ports through it, and that is written`);
  await configManager.writeInitial({ upnp });
}

/**
 * Whether the router has taken this node's own ports since this FluxOS started.
 * @returns {boolean}
 */
function isUPNPReady() {
  return upnpReady;
}

/**
 * Resolves once the router has taken this node's own ports.
 * @returns {Promise<void>}
 */
function whenUPNPReady() {
  if (upnpReady) return Promise.resolve();
  return new Promise((resolve) => { routerEvents.once('upnpReady', () => resolve()); });
}

function setUpnpReady(ready) {
  if (ready === upnpReady) return;
  upnpReady = ready;
  routerEvents.emit(ready ? 'upnpReady' : 'upnpLost');
}

/**
 * One attempt at what startMapping repeats: the router verified, then this node's
 * own ports mapped. Publishes upnp:verified.
 * @param {number|string} apiport
 * @returns {Promise<{verified: boolean, mapped: boolean}>}
 */
async function verifyAndMap(apiport) {
  const verified = await verifyUPNPsupport(apiport);
  fluxEventBus.publish('upnp:verified', { verified });
  const mapped = verified && await setupUPNP(apiport);
  return { verified, mapped };
}

let followingUpnpd = false;

/**
 * Where flux-upnpd maps the node's ports, follows it from here on, waiting on
 * nothing it says: the node is ready for its apps' ports while flux-upnpd says it
 * maps through UPnP, from its first state on (upnpd.whenUpnpKnown). The router
 * and its tests are flux-upnpd's.
 */
function followUpnpd() {
  if (!followingUpnpd) {
    followingUpnpd = true;
    upnpd.events.on('upnp', setUpnpReady);
  }
  upnpd.start({ desired: portReconciler.desiredPorts });
}

/**
 * Verifies the router and maps this node's own ports (verifyAndMap), and asks
 * again after each failure - config.upnp.verifyRetryFirstMs, the wait doubling up
 * to config.upnp.verifyRetryMaxMs - until the router takes them: a router cannot
 * say when it answers again. Once it has, the node is ready (whenUPNPReady) and
 * learns whether the router renews a lease. A call while a mapping runs joins it.
 * @param {number|string} apiport
 * @param {{attempt?: Function, learn?: Function}} [steps] verifyAndMap and
 *   learnLeaseRenewal unless given
 * @returns {Promise<boolean>} whether the first attempt mapped them; the attempts
 *   after it run on
 */
function startMapping(apiport, { attempt = verifyAndMap, learn = learnLeaseRenewal } = {}) {
  if (mapping) return mapping.first;
  let firstAnswer;
  const first = new Promise((resolve) => { firstAnswer = resolve; });
  mapping = { first };
  (async () => {
    let waitMs = config.upnp.verifyRetryFirstMs;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      // eslint-disable-next-line no-await-in-loop
      const { verified, mapped } = await attempt(apiport);
      firstAnswer(mapped);
      if (mapped) {
        setUpnpReady(true);
        learn(apiport);
        return;
      }
      setUpnpReady(false);
      log.warn(`UPnP - the router ${verified ? 'did not take this node\'s ports' : 'did not answer its verification'}; asking again in ${Math.round(waitMs / 1000)} s`);
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(waitMs);
      waitMs = Math.min(waitMs * 2, config.upnp.verifyRetryMaxMs);
    }
  })().catch((error) => {
    log.error(`UPnP - mapping stopped: ${error.message}`);
    firstAnswer(false);
  }).finally(() => { mapping = null; });
  return first;
}

/**
 * To adjust a firewall to allow comms between host and router.
 */
async function adjustFirewallForUPNP() {
  try {
    let { routerIP } = userconfig.initial;
    routerIP = serviceHelper.ensureString(routerIP);
    if (routerIP) {
      const firewallActive = await ufw.isFirewallActive();
      if (firewallActive) {
        // standard rules for upnp, then one pair per home node ws port
        const rules = [
          ['prepend', 'allow', 'from', routerIP, 'port', '1900', 'to', 'any', 'proto', 'udp'],
          ['prepend', 'allow', 'from', routerIP, 'to', 'any', 'proto', 'udp'],
          ...config.server.allowedPorts.flatMap((port) => [
            ['prepend', 'allow', 'in', 'proto', 'tcp', 'from', 'any', 'to', routerIP, 'port', String(port)],
            ['prepend', 'allow', 'in', 'proto', 'udp', 'from', 'any', 'to', routerIP, 'port', String(port)],
          ]),
        ];
        const { failed, locked } = await ufw.runUfwCommands(rules);
        if (locked) {
          log.error('Firewall not adjusted for UPNP: ufw is locked by another ufw command');
          return;
        }
        failed.forEach(({ rule, error }) => log.warn(`Firewall rule not applied for UPNP: ufw ${rule}: ${error}`));
        log.info('Firewall adjusted for UPNP');
      } else {
        log.info('RouterIP is set but firewall is not active. Adjusting not applied for UPNP');
      }
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To verify that a port has UPnP (Universal Plug and Play) support.
 * @param {number} apiport Port number.
 * @returns {Promise<boolean>} True if port mappings can be set. Otherwise false.
 */
async function verifyUPNPsupport(apiport = config.server.apiport) {
  try {
    if (userconfig.initial.routerIP) {
      await adjustFirewallForUPNP();
    }
    await portReconciler.onRouter((client) => client.getPublicIp());

    await serviceHelper.delay(500);
  } catch (error) {
    log.error(error);
    log.error('VerifyUPNPsupport - Failed get public ip');
    return false;
  }
  try {
    await portReconciler.onRouter((client) => client.getGateway());

    await serviceHelper.delay(500);
  } catch (error) {
    log.error(error);
    log.error('VerifyUPNPsupport - Failed get Gateway');
    return false;
  }
  // Held for this verify alone: a cleanup pass taking it between the create and
  // the remove would fail the verify, and a UPnP node is out of service until a
  // verify passes. A verify that fails leaves it held. A verify
  // started since takes the port over, and this one's release then leaves it
  // to that one.
  const holder = {};
  const testPort = +apiport + 3;
  const mapTestPort = () => portReconciler.want(testPort, 'Flux_UPNP_Mapping_Test', {
    protocols: ['TCP'], counted: false, logged: false, holder,
  });
  // Asked again of the router on every verify: this test mapping is the one
  // whose lease is read back, and learnLeaseRenewal follows it.
  routerLeases.kept = null;
  routerLeases.renews = null;
  routerLeases.generation += 1;
  let testMapping = await mapTestPort();
  // refused for a reason of the router's own, as a full table is: until UPnP is
  // verified the stale mapping cleanup never runs, so the test mappings earlier
  // runs left are removed here to make room. A router that did not answer is
  // not listed.
  if (testMapping.routerWide && testMapping.code !== null) {
    let removed = 0;
    await serviceHelper.delay(cleanupSlotOf(apiport) * BOOT_LISTING_STAGGER_MS);
    try {
      removed = await removeLeftoverTestMappings();
    } catch (error) {
      log.warn(`VerifyUPNPsupport - left-over test mappings not removed: ${error.message}`);
    }
    if (removed > 0) testMapping = await mapTestPort();
    // A full table refuses every new mapping, so a node whose router already
    // maps its api port to it runs on what it holds: every mapping refused from
    // here on counts toward the router DOS, which takes the node out of service
    // until a slot frees.
    if (!testMapping.mapped) {
      const apiMapping = await portReconciler.onRouter((client) => client.getMapping({ public: +apiport, protocol: 'TCP' }).catch(() => null));
      if (mapsHere(apiMapping, +apiport)) {
        log.warn(`VerifyUPNPsupport - ${testMapping.reason}, but the router maps this node's api port to it`);
        await portReconciler.release(testPort, 'Flux_UPNP_Mapping_Test', { holder });
        return true;
      }
    }
  }
  if (!testMapping.mapped) {
    log.error(`VerifyUPNPsupport - Failed Create Mapping: ${testMapping.reason}`);
    return false;
  }
  try {
    const mapping = await portReconciler.onRouter((client) => client.getMapping({ public: testPort, protocol: 'TCP' }));
    if (!mapping) throw new Error(`the router holds no mapping for port ${testPort}`);
    // A router that keeps the mapping and drops its lease - by refusing it
    // (725, which the client answers by asking without one) or by ignoring it -
    // shows the mapping as permanent.
    if (routerLeases.kept === null) {
      routerLeases.kept = mapping.ttl > 0;
      log.info(`VerifyUPNPsupport - the router ${routerLeases.kept ? `keeps a test mapping's lease (${mapping.ttl} s)` : 'holds a leased test mapping as permanent'}`);
    }

    await serviceHelper.delay(500);
  } catch (error) {
    log.error(error);
    log.error('VerifyUPNPsupport - Failed get Mapping');
    return false;
  }
  // UPnP works once the router has taken the mapping and shows it: a removal it
  // refuses is asked again until it goes, and fails nothing here.
  await portReconciler.release(testPort, 'Flux_UPNP_Mapping_Test', { holder });
  return true;
}

/**
 * Learns whether the router restarts a mapping's lease when the mapping is added
 * again, as each refresh adds it: the test port is mapped with
 * config.upnp.renewalTestLeaseS, added again halfway through that lease with the
 * same arguments, and looked up 10 s after the first lease would have ended. It
 * renews when the mapping is still this node's then and shows a lease no longer
 * than the one asked for - a router that holds every mapping for longer cannot
 * show whether it renewed. The lease a router shows cannot answer this on its
 * own: some show the asked lease without counting down whether they renew or
 * not, and only a mapping outliving its first lease shows that it did.
 *
 * Asked only of a router that keeps a lease (routerLeases.kept), after
 * verifyUPNPsupport. Anything that does not show a renewal - the mapping gone, a
 * refusal, no answer - records that it does not, which leaves long-lived
 * mappings permanent. A run whose requests the router took too late to show
 * either way - a node stalled past the margins - is run again, up to
 * RENEWAL_TEST_RUNS runs; a node late in every one is logged as stalling and
 * records that the router does not renew. An answer that
 * arrives after UPnP was verified again is dropped. Never rejects.
 * @param {number|string} apiport
 * @returns {Promise<boolean>} whether the router renews
 */
async function learnLeaseRenewal(apiport) {
  const { generation } = routerLeases;
  const record = (renews, why) => {
    if (routerLeases.generation !== generation) return false;
    routerLeases.renews = renews;
    fluxEventBus.publish('upnp:leaseRenewal', { renews });
    log.info(`UPnP - the router ${renews ? 'renews' : 'does not renew'} a mapping's lease when it is added again (${why}); long-lived mappings are ${renews ? `leased for ${config.upnp.longLivedLeaseS} s` : 'permanent'}`);
    return renews;
  };
  if (routerLeases.kept !== true) return record(false, 'it keeps no lease');
  const port = +apiport + 3;
  const leaseS = config.upnp.renewalTestLeaseS;
  // Held while the test runs, as verifyUPNPsupport holds it: a cleanup pass
  // taking it would read as a lapse. A verify started since takes the port
  // over, and this test then asks the router nothing more.
  const holder = {};
  const asHolder = (request) => portReconciler.onRouter((client) => {
    if (!portReconciler.holds(port, holder)) throw new Error(`port ${port} taken over by a later verification`);
    return request(client);
  });
  const leaseMs = leaseS * 1000;
  // Each request's send and answer on the monotonic clock: the router took it
  // between the two.
  const timed = async (request) => {
    const sentMs = monotonicMs();
    const answer = await asHolder(request);
    return { answer, sentMs, answeredMs: monotonicMs() };
  };
  const create = () => timed(async (client) => {
    await client.createMapping({
      public: port,
      private: port,
      ttl: leaseS,
      protocol: 'TCP',
      description: 'Flux_UPNP_Mapping_Test',
    });
    portReconciler.recordMapped(port, 'TCP', true);
  });
  // One run of the test: the answer, or null when the requests landed too late
  // to show either way. The first lease ends no earlier than the first add was
  // sent plus the lease and no later than it was answered plus the lease; a
  // renewed lease ends no earlier than the second add was sent plus the lease.
  const attempt = async () => {
    const first = await create();
    await serviceHelper.delay(Math.max(0, first.answeredMs + leaseMs / 2 - monotonicMs()));
    const second = await create();
    // a second add the router took after the first lease could have ended is a new mapping, not a renewal
    if (second.answeredMs >= first.sentMs + leaseMs) return null;
    await serviceHelper.delay(Math.max(0, first.answeredMs + leaseMs + 10000 - monotonicMs()));
    const lookup = await timed((client) => client.getMapping({ public: port, protocol: 'TCP' }));
    const mapping = lookup.answer;
    if (!mapsHere(mapping, port)) {
      // a lookup the router took after the renewed lease could have ended shows nothing
      if (lookup.answeredMs >= second.sentMs + leaseMs) return null;
      return [false, `no mapping ${leaseS + 10} s after a ${leaseS} s lease was renewed halfway`];
    }
    if (!(mapping.ttl > 0 && mapping.ttl <= leaseS)) return [false, `it shows a lease of ${mapping.ttl} s for one of ${leaseS} s`];
    return [true, `held ${leaseS + 10} s after a ${leaseS} s lease was renewed halfway`];
  };
  await portReconciler.hold(port, 'Flux_UPNP_Mapping_Test', holder);
  try {
    for (let run = 1; run <= RENEWAL_TEST_RUNS; run += 1) {
      // eslint-disable-next-line no-await-in-loop
      const answer = await attempt();
      if (answer !== null) return record(...answer);
      if (run < RENEWAL_TEST_RUNS) log.info('UPnP - the lease renewal test is run again: the router took its requests too late to show whether it renews');
    }
    log.error(`UPnP - the router took the requests of each of ${RENEWAL_TEST_RUNS} lease renewal tests too late to show whether it renews: this node stalls for longer than the test's margins`);
    return record(false, `${RENEWAL_TEST_RUNS} runs answered too late to show either way`);
  } catch (error) {
    return record(false, error.message);
  } finally {
    await portReconciler.release(port, 'Flux_UPNP_Mapping_Test', { holder });
  }
}

/**
 * Maps the maintenance sshd's port (apiport - 5) while its socket is enabled -
 * the fluxadm reconcile enables it only once it has installed access - and
 * otherwise removes a mapping of that port only when this code made it, so a
 * node owner's own mapping of the same port keeps. ArcaneOS maps its own and
 * is never touched. A failure here is logged and never fails the core mapping
 * it runs beside.
 * @param {number|string} apiport
 * @returns {Promise<void>}
 */
async function reconcileFluxadmMapping(apiport) {
  if (fluxadmPort.isArcane) return;
  const port = fluxadmPort.sshPortFor(apiport);
  try {
    const { stdout: unitState } = await serviceHelper.runCommand('systemctl', {
      logError: false,
      params: ['is-enabled', fluxadmPort.sshdSocket],
    });
    await portReconciler.onRouter((client) => matchFluxadmMapping(client, port, serviceHelper.ensureString(unitState).trim() === 'enabled'));
  } catch (error) {
    log.error(`fluxadm access - UPnP mapping for port ${port} failed: ${error.message}`);
  }
}

/**
 * The turn of reconcileFluxadmMapping: maps the maintenance sshd's port when
 * its socket is enabled, and otherwise removes a mapping of it this code made.
 * @param {object} client the router's client
 * @param {number} port
 * @param {boolean} enabled
 * @returns {Promise<void>}
 */
async function matchFluxadmMapping(client, port, enabled) {
  if (enabled) {
    await client.createMapping({
      public: port,
      private: port,
      ttl: 0,
      description: FLUXADM_MAPPING_DESCRIPTION,
    });
    return;
  }
  const mapping = await client.getMapping({ public: port, protocol: 'TCP' });
  const ours = mapping !== null
    && mapping.local === true
    && sameDescription(mapping.description, FLUXADM_MAPPING_DESCRIPTION);
  if (ours) {
    await client.removeMapping({ public: port, protocol: 'TCP' });
    log.info(`fluxadm access - UPnP mapping for port ${port} removed`);
  }
}

/**
 * To set up UPnP (Universal Plug and Play) support.
 * @param {number} apiport Port number.
 * @returns {Promise<boolean>} True if port mappings can be set. Otherwise false.
 */
async function setupUPNP(apiport = config.server.apiport) {
  if (upnpd.connection()) return true;
  try {
    const corePortMappings = [
      [+apiport, 'Flux_Backend_API'],
      [+apiport + 1, 'Flux_Backend_API_SSL'],
      [+apiport - 1, 'Flux_Home_UI'],
      [+apiport + 2, 'Flux_Syncthing'],
    ];
    // eslint-disable-next-line no-restricted-syntax
    for (const [port, description] of corePortMappings) {
      // eslint-disable-next-line no-await-in-loop
      const result = await portReconciler.want(port, description, { protocols: ['TCP'], logged: false });
      if (!result.mapped) {
        log.error(`setupUPNP - ${result.reason}`);
        return false;
      }
    }

    await reconcileFluxadmMapping(apiport);

    return true;
  } catch (error) {
    log.error(error);
    return false;
  }
}

/**
 * Whether a mapping's description is one this code makes.
 * @param {string} description
 * @returns {boolean}
 */
function isOwnedMappingDescription(description) {
  if (typeof description !== 'string') return false;
  if (sameDescription(description, FLUXADM_MAPPING_DESCRIPTION) && fluxadmPort.isArcane) return false;
  return [...OWNED_MAPPING_DESCRIPTIONS].some((owned) => sameDescription(description, owned))
    || OWNED_MAPPING_PREFIXES.some((prefix) => descriptionStartsWith(description, prefix));
}


/**
 * The ports FluxOS itself maps for an api port: the home UI, the api and its
 * SSL port, syncthing and the maintenance sshd.
 * @param {number|string} apiport
 * @returns {number[]}
 */
function corePorts(apiport) {
  return [+apiport - 1, +apiport, +apiport + 1, +apiport + 2, fluxadmPort.sshPortFor(apiport)];
}

/**
 * The number of this node's cleanup slot, from its api port's tens digit.
 * @param {number|string} apiport the api port this FluxOS listens on
 * @returns {number} 0 to CLEANUP_SLOT_COUNT - 1
 */
function cleanupSlotOf(apiport) {
  return Math.floor((+apiport % 100) / 10) % CLEANUP_SLOT_COUNT;
}

/**
 * Milliseconds until the next start of this node's cleanup slot.
 * @param {number|string} apiport the api port this FluxOS listens on
 * @param {number} [now] wall-clock ms
 * @returns {number}
 */
function msUntilCleanupSlot(apiport, now = Date.now()) {
  const slotStart = cleanupSlotOf(apiport) * CLEANUP_SLOT_MS;
  return (slotStart - (now % CLEANUP_CYCLE_MS) + CLEANUP_CYCLE_MS) % CLEANUP_CYCLE_MS;
}

/**
 * Milliseconds until the next start of this node's refresh slot: one of eight
 * in each cycle of `cycleMs`, half a cycle from its cleanup slot. Siblings
 * behind one router hold distinct slots, so their refreshes never meet; with
 * the cleanup's 10-minute cycle, a node's refresh never meets its own cleanup.
 * @param {number|string} apiport the api port this FluxOS listens on
 * @param {number} cycleMs the refresh cycle (config.fluxapps.portRestoreIntervalMs)
 * @param {number} [now] wall-clock ms
 * @returns {number}
 */
function msUntilRefreshSlot(apiport, cycleMs, now = Date.now()) {
  const slot = (cleanupSlotOf(apiport) + CLEANUP_SLOT_COUNT / 2) % CLEANUP_SLOT_COUNT;
  const slotStart = slot * (cycleMs / CLEANUP_SLOT_COUNT);
  return (slotStart - (now % cycleMs) + cycleMs) % cycleMs;
}

/**
 * The router's table, read one entry per turn on the lane (portReconciler.onRouter),
 * so a request waiting for the router waits behind one entry's request and never
 * a whole table's.
 *
 * Read from the last entry down to index 0. A router lists its table by
 * position, and a position moves when the table changes during the read. A
 * removal, by anyone, moves only the entries after it, which a read from the end
 * has already passed; so does an add on a router that puts a new mapping after
 * every other, as 803 of the 875 measured in a survey of the fleet's routers do.
 * On a router that puts it at the front or in the middle, another machine's add
 * during the read can hide one entry. An entry read twice is listed once.
 *
 * The end is found first: the first index with no entry, by doubling and then
 * halving.
 * @param {{upkeep: boolean, deadline?: number|null}} options upkeep: whether the
 *   turns are upkeep; deadline: the monotonic ms the whole read ends by
 * @returns {Promise<object[]>} the entries, in table order
 */
async function listTable({ upkeep, deadline = null }) {
  const at = (index) => portReconciler.onRouter((client) => {
    if (deadline === null) return client.getMappingAt({ index });
    const left = Math.floor(deadline - monotonicMs());
    if (left <= 0) throw new Error('out of time reading the router\'s table');
    return client.getMappingAt({ index, signal: AbortSignal.timeout(left) });
  }, { upkeep });
  const entries = [];
  if (await at(0)) {
    // held: an index known to hold an entry; empty: one known to hold none
    let held = 0;
    let empty = 1;
    // eslint-disable-next-line no-await-in-loop
    while (await at(empty)) {
      held = empty;
      empty = empty * 2 + 1;
      if (empty > LISTING_CAP) throw new Error(`the router's table passed ${LISTING_CAP} entries without an end`);
    }
    while (empty - held > 1) {
      const middle = Math.floor((held + empty) / 2);
      // eslint-disable-next-line no-await-in-loop
      if (await at(middle)) held = middle;
      else empty = middle;
    }
    const seen = new Set();
    for (let index = empty - 1; index >= 0; index -= 1) {
      // eslint-disable-next-line no-await-in-loop
      const entry = await at(index);
      const key = entry && `${entry.public.port}/${entry.protocol}`;
      if (entry && !seen.has(key)) {
        seen.add(key);
        entries.unshift(entry);
      }
    }
  }
  return entries;
}

/**
 * Removes the router's mappings to this node that `select` picks from them.
 *
 * One listing (listTable), of the mappings to this node's own address only -
 * several nodes behind one router is an ordinary setup. A port wanted here when
 * its removal's turn comes (portReconciler.isWanted) is never removed.
 *
 * Everything - the listing and each removal - happens within `budgetMs`. The
 * listing has to finish early enough to leave time for removals, or nothing is
 * removed; what has not been removed by the end is left for the next start. A
 * removal the router refuses with a UPnP error is stepped past; any other
 * failure - no answer in time, a connection refused or reset - ends the pass,
 * so as not to send more to a router that is not keeping up.
 * @param {function(object[]): (object[]|Promise<object[]>)} select the mappings to remove, from the listing
 * @param {number} budgetMs
 * @param {string} what the mappings' name in the log
 * @returns {Promise<{removed: number, finished: boolean}>} how many mappings were
 *   removed, and whether every one selected was asked for
 */
async function removeOwnMappings(select, budgetMs, what) {
  // AbortSignal.timeout takes whole milliseconds only
  const deadline = monotonicMs() + Math.floor(budgetMs);
  const left = () => deadline - monotonicMs();
  const listingDeadline = deadline - Math.min(CLEANUP_REMOVAL_RESERVE_MS, Math.floor(budgetMs / 2));
  const mappings = (await listTable({ upkeep: true, deadline: listingDeadline })).filter((mapping) => mapping.local === true);
  const chosen = (await select(mappings)).filter((mapping) => Number.isInteger(mapping.public.port));
  let removed = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const [index, mapping] of chosen.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const outcome = await portReconciler.onRouter((client) => removeListedMapping(client, mapping, left, what), { upkeep: true });
    if (outcome === 'late') {
      log.warn(`UPnP - ${what} cleanup out of time, ${chosen.length - index} left for the next start`);
      return { removed, finished: false };
    }
    if (outcome === 'removed') removed += 1;
    if (outcome === 'stopped') {
      log.warn(`UPnP - ${what} cleanup stopped, ${chosen.length - index - 1} left for the next start`);
      return { removed, finished: false };
    }
  }
  return { removed, finished: true };
}

/**
 * Removes the mappings upnpMappingRecord holds that `select` picks and nothing
 * here holds, one removal per turn, each by its port and protocol. A position in
 * the router's table plays no part, so nothing another machine does to the table
 * hides one. A mapping that may no longer be this node's
 * (upnpRouter.mayStillBeThisNodes) has its record ended and nothing sent: a
 * removal by port takes whatever holds the port. The router's answer ends the record (upnpRouter's client): removed,
 * no such entry, or refused as not this node's, which a router in secure mode
 * answers for another machine's mapping. Any other answer keeps the record for
 * the next start.
 * @param {function(): Promise<Iterable<number>>} heldPorts every port something on this node holds
 * @param {function(object): boolean} select the records to remove
 * @param {string} what the mappings' name in the log
 * @returns {Promise<number>} how many mappings the router removed
 */
async function removeRecordedMappings(heldPorts, select, what) {
  const keep = new Set([...await heldPorts()].map(Number));
  const records = (await upnpMappingRecord.all()).filter((record) => !keep.has(record.port) && select(record));
  let removed = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const record of records) {
    // eslint-disable-next-line no-await-in-loop
    const outcome = await portReconciler.onRouter(async (client) => {
      if (portReconciler.isWanted(record.port)) return 'held';
      if (!await mayStillBeThisNodes(client, record.port, record.protocol, record)) {
        await upnpMappingRecord.removed(record.port, record.protocol);
        log.info(`UPnP - ${what} ${record.protocol} ${record.port} (${record.description}) may no longer be this node's on the router; its record is ended, nothing sent`);
        return 'not this node\'s';
      }
      try {
        await client.removeMapping({ public: record.port, protocol: record.protocol });
      } catch (error) {
        log.warn(`UPnP - ${what} ${record.protocol} ${record.port} (${record.description}) not removed: ${error.message}`);
        return 'refused';
      }
      log.info(`UPnP - ${what} removed: ${record.protocol} ${record.port} (${record.description})`);
      await upnpRouter.pause(500);
      return 'removed';
    }, { upkeep: true });
    if (outcome === 'removed') removed += 1;
  }
  return removed;
}

/**
 * The turn of one removal of removeOwnMappings. A port wanted here is in use -
 * a test or an install can map it while the pass is still working through the
 * ones before it - and is left alone.
 * @param {object} client the router's client
 * @param {object} mapping as the listing gives it
 * @param {function(): number} left milliseconds left of the pass's budget
 * @param {string} what the mappings' name in the log
 * @returns {Promise<'late'|'held'|'removed'|'refused'|'stopped'>} out of time;
 *   wanted here; removed; refused with a UPnP error; or any other failure
 */
async function removeListedMapping(client, mapping, left, what) {
  if (left() <= 0) return 'late';
  const { host, port } = mapping.public;
  if (portReconciler.isWanted(port)) return 'held';
  const protocol = mapping.protocol.toUpperCase();
  let outcome = 'removed';
  try {
    await client.removeMapping({ public: { host, port }, protocol, signal: AbortSignal.timeout(left()) });
    log.info(`UPnP - ${what} removed: ${protocol} ${port} (${mapping.description})`);
  } catch (error) {
    log.warn(`UPnP - ${what} ${protocol} ${port} (${mapping.description}) not removed: ${error.message}`);
    if (!(error instanceof natUpnp.UpnpError)) return 'stopped';
    outcome = 'refused';
  }
  await upnpRouter.pause(500);
  return outcome;
}

/**
 * Removes the router's mappings to this node that this code made and nothing
 * here holds any more: an app removed while the router was unreachable, a
 * FluxOS that died between mapping and unmapping, a node reinstalled on the
 * same address without the apps it ran, an api port that moved. On a router
 * that does not renew a lease they are permanent, and home routers hold only so
 * many.
 *
 * The mappings upnpMappingRecord holds with a description this code gives are
 * removed first, each by its port (removeRecordedMappings). Until the record covers everything this node holds
 * on its router (upnpMappingRecord.complete), the router's table is listed as
 * well, for mappings made before the record existed or after it was lost: only
 * those with a description this code gives, on a port nothing here holds. What
 * is held is asked for only after the router has been listed: an app's record
 * is written before its ports are mapped, so every mapping the listing holds
 * already has its app in the answer. A listing whose every selected removal was
 * asked for completes the record.
 * @param {function(): Promise<Iterable<number>>} heldPorts every port something on this node holds
 * @param {number} budgetMs
 * @returns {Promise<number>} how many mappings were removed
 */
async function removeStaleMappings(heldPorts, budgetMs) {
  const deadline = monotonicMs() + budgetMs;
  let removed = await removeRecordedMappings(heldPorts, (record) => isOwnedMappingDescription(record.description), 'stale mapping');
  if (await upnpMappingRecord.complete()) return removed;
  const listed = await removeOwnMappings(async (mappings) => {
    const keep = new Set([...await heldPorts()].map(Number));
    return mappings.filter((mapping) => !keep.has(mapping.public.port)
      && isOwnedMappingDescription(mapping.description));
  }, Math.max(0, Math.floor(deadline - monotonicMs())), 'stale mapping');
  removed += listed.removed;
  if (listed.finished) await upnpMappingRecord.markComplete();
  return removed;
}

/**
 * Removes the router's test mappings to this node: a port test's, an app's
 * prelaunch test's and verifyUPNPsupport's. A test removes its mapping before
 * it ends, so while UPnP is being verified at the start of FluxOS every one the
 * router holds was left by an earlier run. Those upnpMappingRecord holds are
 * removed by their port; the table is listed as well only while the record does
 * not cover everything this node holds on its router.
 * @returns {Promise<number>} how many mappings were removed
 */
async function removeLeftoverTestMappings() {
  const deadline = monotonicMs() + CLEANUP_SLOT_MS;
  const what = 'left-over test mapping';
  let removed = await removeRecordedMappings(async () => [], (record) => isTestMappingDescription(record.description), what);
  if (await upnpMappingRecord.complete()) return removed;
  const listed = await removeOwnMappings(
    (mappings) => mappings.filter((mapping) => isTestMappingDescription(mapping.description)),
    Math.max(0, Math.floor(deadline - monotonicMs())),
    what,
  );
  removed += listed.removed;
  return removed;
}

/**
 * The turn of mapPortApi: maps both protocols of the operator's port, with no
 * lease.
 * @param {object} client the router's client
 * @param {number} port
 * @returns {Promise<void>}
 */
async function mapManualEntry(client, port) {
  await client.createMapping({
    public: port,
    private: port,
    ttl: 0,
    protocol: 'TCP',
    description: 'Flux_manual_entry',
  });

  await client.createMapping({
    public: port,
    private: port,
    ttl: 0,
    protocol: 'UDP',
    description: 'Flux_manual_entry',
  });
}

/**
 * The turn of removeMapPortApi: removes both protocols of the operator's port.
 * @param {object} client the router's client
 * @param {number} port
 * @returns {Promise<void>}
 */
async function unmapManualEntry(client, port) {
  await client.removeMapping({
    public: port,
    protocol: 'TCP',
  });
  await client.removeMapping({
    public: port,
    protocol: 'UDP',
  });
}

/**
 * To map a specified port and show a message if successfully mapped. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {Promise<object>} res Response.
 */
async function mapPortApi(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized) {
      let { port } = req.params;
      port = port || req.query.port;
      if (port === undefined || port === null) {
        throw new Error('No Port address specified.');
      }
      port = serviceHelper.ensureNumber(port);
      await portReconciler.onRouter((client) => mapManualEntry(client, port));
      const message = messageHelper.createSuccessMessage('Port mapped');
      res.json(message);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * To unmap a specified port and show a message if successfully unmapped. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {Promise<object>} res Response.
 */
async function removeMapPortApi(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized) {
      let { port } = req.params;
      port = port || req.query.port;
      if (port === undefined || port === null) {
        throw new Error('No Port address specified.');
      }
      port = serviceHelper.ensureNumber(port);
      await portReconciler.onRouter((client) => unmapManualEntry(client, port));
      const message = messageHelper.createSuccessMessage('Port unmapped');
      res.json(message);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * To show a message with mappings. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {Promise<object>} res Response.
 */
async function getMapApi(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized) {
      const map = await listTable({ upkeep: false });
      const message = messageHelper.createDataMessage(map);
      res.json(message);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * To show a message with IP address. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {Promise<object>} res Response.
 */
async function getIpApi(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized) {
      const ip = await portReconciler.onRouter((client) => client.getPublicIp());
      const message = messageHelper.createDataMessage(ip);
      res.json(message);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * The turn of getGatewayApi: the router's description and services, and this
 * node's address on the way to it.
 * @param {object} client the router's client
 * @returns {Promise<{gateway: {description: string, services: object[]}, address: string}>}
 */
async function describeGateway(client) {
  const info = await client.getGateway();
  const { description, services } = info.gateway;
  return { gateway: { description, services }, address: await info.getLocalAddress() };
}

/**
 * The turn that reads the router's device description.
 * @param {object} client the router's client
 * @returns {Promise<object|null>}
 */
async function describeRouter(client) {
  const info = await client.getGateway();
  return info.getDevice();
}

/**
 * Tells routerCuts which router this node is behind. A router that does not answer
 * leaves what is known as it is. Never rejects.
 * @returns {Promise<void>}
 */
async function identifyRouter() {
  try {
    await routerCuts.behind(await portReconciler.onRouter(describeRouter));
  } catch (error) {
    log.warn(`UPnP - the router was not identified: ${error.message}`);
  }
}

/**
 * Before the refresh due in `waitMs`: tells routerCuts which router this node is behind,
 * and has it listen to the node's peers around the refresh while it does not know
 * whether that router cuts their connections (routerCuts.watchRefresh). Never rejects.
 * @param {number} apiport the api port this FluxOS listens on
 * @param {number} waitMs
 * @param {object} peers the node's peers
 * @returns {Promise<void>}
 */
async function listenAroundRefresh(apiport, waitMs, peers) {
  // the router takes a moment to say who it is
  const { listenMs, pingEveryMs } = config.upnp.cutWatch;
  await serviceHelper.delay(Math.max(0, waitMs - listenMs - 2 * pingEveryMs));
  await identifyRouter();
  await routerCuts.watchRefresh(+apiport, peers);
}

/**
 * To show a message with gateway address. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {Promise<object>} res Response.
 */
async function getGatewayApi(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized) {
      const gateway = await portReconciler.onRouter(describeGateway);
      const message = messageHelper.createDataMessage(gateway);
      res.json(message);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

module.exports = {
  isUPNP,
  isUPNPReady,
  whenUPNPReady,
  declareUpnpIfUnset,
  followUpnpd,
  startMapping,
  identifyRouter,
  listenAroundRefresh,
  verifyUPNPsupport,
  learnLeaseRenewal,
  setupUPNP,
  routerRefusals,
  corePorts,
  msUntilCleanupSlot,
  msUntilRefreshSlot,
  removeStaleMappings,
  routerLeases,
  routerEvents,
  CLEANUP_SLOT_MS,
  BOOT_LISTING_STAGGER_MS,
  mapPortApi,
  removeMapPortApi,
  getMapApi,
  getIpApi,
  getGatewayApi,
  adjustFirewallForUPNP,
};
