const config = require('config');
const log = require('../lib/log');
const { FluxController } = require('./utils/fluxController');
const upnpRouter = require('./upnpRouter');

const {
  client,
  inTurn,
  routerEvents,
  MAPPED,
  leaseFor,
  mapProtocol,
  removeProtocol,
  mayStillBeThisNodes,
  isTestMappingDescription,
} = upnpRouter;
const upnpMappingRecord = require('./upnpMappingRecord');
const upnpd = require('./upnpd');

upnpd.events.on('routerFailure', () => upnpRouter.countRefusal());

// The one owner of this node's UPnP mappings, and the only way to the router:
// every request this node makes of it runs as a turn on one lane (onRouter),
// which alone hands out the client. No other turn reaches the router until it
// settles, so what a turn reads of this module's state still holds when it
// acts on it, and the router answers one request of this node at a time.
//
// Where flux-upnpd maps the node's ports (upnpd.connection()), it alone writes
// to the router: what is wanted goes to it (upnpd), a want is its map, and keep
// and every turn on the router are refused.

// Ports wanted mapped to this node, by port: { description, holder, protocols }: what this
// node's mappings should be. A port is wanted from its want or hold until its
// release, a map the router refused included, so the refresh renews exactly what
// is wanted (keep). A port wanted here is in use - a test port mid-test, an app
// installing - whatever the app table says so far. `holder` is the test holding
// the port, or null.
const wanted = new Map();
// The protocols of each port whose latest map here created the mapping or found
// it already this node's, by port: what a release removes. A router refuses to
// map a port another machine holds, so a mapping it took is this node's, and
// one it refused never is.
const mappedProtocols = new Map();
// Ports want mapped, by port: { description, lease, atMs }, the lease the router
// took and when. keep leaves one alone for a refresh cycle
// (config.fluxapps.portRestoreIntervalMs) while its lease is still the one
// leaseFor gives, so a refresh never repeats a mapping made since the last one.
// keep's own maps are never recorded: a refresh renews every mapping it made a
// cycle earlier.
const wantedMaps = new Map();

// Removals of this node's own mappings the router refused, by `port/protocol`:
// each is asked again after config.upnp.removalRetryFirstMs, the wait doubling
// to config.upnp.removalRetryMaxMs, until the router removes it or holds no
// such entry. A port wanted again is in use, and its pending removal is dropped
// - a test mapping's after one more ask, when what maps the port stays
// (removeHeldTestMappings).
const pendingRemovals = new Map();

// Turns waiting for the lane, oldest first: those a caller waits on, then
// upkeep.
const intentTurns = [];
const upkeepTurns = [];
let laneRunning = false;

// what an app's ports are described as (appInstaller.setupApplicationPorts)
const APP_DESCRIPTION_PREFIX = 'Flux_App_';
// An app's ports are wanted in both protocols.
const APP_PROTOCOLS = ['TCP', 'UDP'];
const UPNPD_MAPS = 'flux-upnpd maps this node\'s ports: FluxOS asks nothing of the router';

const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);

/**
 * Runs the waiting turns one at a time until none is left: a turn a caller
 * waits on before any upkeep that has not started. A turn still running after
 * config.upnp.turnLimitMs is cut off: every request it has made or makes from
 * then on is aborted (upnpRouter.inTurn), which it answers as a router that did
 * not answer, and its pauses end (upnpRouter.pause). It then settles at once -
 * a turn waits on nothing else but its mapping record, whose writes are
 * bounded (upnpMappingRecord) - and the next turn starts only after it has, so
 * no two turns ever run together. Its caller is answered with whatever the
 * turn settles with.
 * @returns {Promise<void>}
 */
async function runLane() {
  laneRunning = true;
  while (intentTurns.length || upkeepTurns.length) {
    const turn = intentTurns.shift() ?? upkeepTurns.shift();
    const over = new AbortController();
    const pauses = new FluxController();
    const timer = setTimeout(() => {
      const error = new Error(`the router turn ran past ${config.upnp.turnLimitMs} ms`);
      log.error(`portReconciler - ${error.message}: its requests are aborted and its pauses ended`);
      over.abort(error);
      pauses.abort();
    }, config.upnp.turnLimitMs);
    let settled;
    try {
      settled = Promise.resolve(inTurn({ signal: over.signal, pauses }, () => turn.work(client)));
    } catch (error) {
      settled = Promise.reject(error);
    }
    settled.then(turn.resolve, turn.reject);
    // eslint-disable-next-line no-await-in-loop
    await settled.catch(() => {});
    clearTimeout(timer);
  }
  laneRunning = false;
}

/**
 * Runs `work` as a turn on the router, handing it the router's client: nothing
 * else of this node reaches the router until it settles. Upkeep waits behind
 * every turn a caller waits on that has not started. `work` waits on nothing
 * but the router, upnpRouter.pause and the mapping record (upnpMappingRecord),
 * which is what lets a turn cut off at config.upnp.turnLimitMs settle at once
 * (runLane); it never waits on another turn: that turn would wait on it.
 * @template T
 * @param {function(object): (T|Promise<T>)} work given the router's client
 * @param {{upkeep?: boolean}} [options] upkeep: keeping mappings as they are,
 *   with no caller waiting
 * @returns {Promise<T>} what `work` settles with
 */
function onRouter(work, { upkeep = false } = {}) {
  if (upnpd.connection()) return Promise.reject(new Error(UPNPD_MAPS));
  const turn = { work };
  const settled = new Promise((resolve, reject) => {
    turn.resolve = resolve;
    turn.reject = reject;
  });
  (upkeep ? upkeepTurns : intentTurns).push(turn);
  if (!laneRunning) runLane();
  return settled;
}

/**
 * Makes a removal pending under `key`, in place of any pending there.
 * @param {string} key `port/protocol`
 * @param {object} pending
 */
function setPendingRemoval(key, pending) {
  const wasClear = pendingRemovals.size === 0;
  clearTimeout(pendingRemovals.get(key)?.timer);
  pendingRemovals.set(key, pending);
  if (wasClear) routerEvents.emit('removalPending');
}

/**
 * Ends the pending removal under `key`, if there is one.
 * @param {string} key `port/protocol`
 */
function deletePendingRemoval(key) {
  const pending = pendingRemovals.get(key);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingRemovals.delete(key);
  if (pendingRemovals.size === 0) routerEvents.emit('removalsClear');
}

/**
 * Drops the pending removals of a port.
 * @param {number} port
 */
function dropPendingRemovals(port) {
  ['TCP', 'UDP'].forEach((protocol) => deletePendingRemoval(`${port}/${protocol}`));
}

/**
 * Records whether this node's latest map of one protocol of a port left the
 * router mapping it here.
 * @param {number} port
 * @param {string} protocol 'TCP' or 'UDP'
 * @param {boolean} mapped
 */
function recordMapped(port, protocol, mapped) {
  const protocols = mappedProtocols.get(port) || new Set();
  if (mapped) protocols.add(protocol);
  else protocols.delete(protocol);
  if (protocols.size) mappedProtocols.set(port, protocols);
  else mappedProtocols.delete(port);
}

/**
 * Removes the test mappings of a port whose removal the router refused and is
 * still to be asked again, before the port is mapped for something that stays.
 * Some routers take an add over an entry they hold without changing its lease,
 * so a mapping made over a leased test mapping would lapse with the test's
 * lease. Asked once per protocol; one the router refuses again is mapped over.
 * @param {number} port
 * @returns {Promise<void>}
 */
async function removeHeldTestMappings(port) {
  // eslint-disable-next-line no-restricted-syntax
  for (const protocol of ['TCP', 'UDP']) {
    const pending = pendingRemovals.get(`${port}/${protocol}`);
    // eslint-disable-next-line no-continue
    if (!pending || !isTestMappingDescription(pending.description)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await removeProtocol(port, protocol)) {
      log.info(`UPnP - ${protocol} ${port} (${pending.description}) unmapped before the port is mapped again`);
    } else {
      log.warn(`UPnP - ${protocol} ${port} (${pending.description}) still held before the port is mapped again; a router that keeps a held entry's lease drops the new mapping when it ends`);
    }
  }
}

/**
 * The turn of want: the port is wanted, then mapped over each protocol in turn.
 * A port wanted with no holder - an installation's - is never asked of the
 * router for a holder: a test's add would put the test's description and lease
 * on the installation's mapping, so the test is answered not mapped and the
 * port stays the installation's. On a failure the port stays wanted, for the
 * refresh to map again, until its release; a protocol the router took is still
 * recorded, for a release to remove.
 * @param {number} port
 * @param {string} description
 * @param {{protocols: string[], counted: boolean, logged: boolean, holder: object|null, upkeep: boolean}} options
 *   upkeep: keep's map, which wantedMaps does not record
 * @returns {Promise<{mapped: boolean, code: number|null, reason: string|null, routerWide: boolean}>}
 */
async function mapPort(port, description, {
  protocols, counted, logged, holder, upkeep,
}) {
  const current = wanted.get(port);
  if (holder && current && current.holder === null) {
    return {
      mapped: false, code: null, reason: `${port} held by an installation`, routerWide: false,
    };
  }
  const heldFor = current && current.holder === null ? null : holder;
  wanted.set(port, { description, holder: heldFor, protocols });
  wantedMaps.delete(port);
  if (!isTestMappingDescription(description)) await removeHeldTestMappings(port);
  dropPendingRemovals(port);
  let result = MAPPED;
  // eslint-disable-next-line no-restricted-syntax
  for (const [i, protocol] of protocols.entries()) {
    // eslint-disable-next-line no-await-in-loop
    if (i > 0) await upnpRouter.pause(500);
    // eslint-disable-next-line no-await-in-loop
    result = await mapProtocol(port, protocol, description, { counted });
    recordMapped(port, protocol, result.mapped);
    if (!result.mapped) break;
  }
  if (!result.mapped) {
    if (logged) log.error(`UPnP - ${result.reason}`);
    return result;
  }
  // leaseFor after the map: a router that refused the lease has the mapping
  // permanent, and leaseFor gives no lease from then on
  if (!upkeep) wantedMaps.set(port, { description, lease: leaseFor(description), atMs: monotonicMs() });
  await upnpRouter.pause(500);
  return result;
}

/**
 * Whether want mapped a port, over each of `protocols`, less than a refresh
 * cycle ago and with the lease leaseFor gives it now.
 * @param {number} port
 * @param {string} description
 * @param {string[]} protocols
 * @returns {boolean}
 */
function mappedThisCycle(port, description, protocols) {
  const made = wantedMaps.get(port);
  if (!made || made.description !== description || made.lease !== leaseFor(description)) return false;
  if (monotonicMs() - made.atMs >= config.fluxapps.portRestoreIntervalMs) return false;
  const mapped = mappedProtocols.get(port);
  return protocols.every((protocol) => mapped?.has(protocol));
}

/**
 * The turn of keep: a port no installation wants is left alone, its pending
 * removals with it; a port want mapped this refresh cycle is left as it is
 * (mappedThisCycle); any other is mapped again as it was wanted.
 * @param {number} port
 * @param {string[]} protocols
 * @returns {Promise<{mapped: boolean, code: number|null, reason: string|null, routerWide: boolean, released?: boolean}>}
 */
async function keepPort(port, protocols) {
  const current = wanted.get(port);
  if (!current || current.holder !== null) {
    return {
      mapped: false, code: null, reason: `${port} not wanted by an installation`, routerWide: false, released: true,
    };
  }
  if (mappedThisCycle(port, current.description, protocols)) return MAPPED;
  return mapPort(port, current.description, {
    protocols, counted: true, logged: true, holder: null, upkeep: true,
  });
}

/**
 * Asks the router again after a wait that doubles with each refusal, up to
 * config.upnp.removalRetryMaxMs, to remove a pending removal's mapping.
 * @param {object} pending
 */
function schedulePendingRemoval(pending) {
  const { removalRetryFirstMs, removalRetryMaxMs } = config.upnp;
  const waitMs = Math.min(removalRetryFirstMs * (2 ** pending.refusals), removalRetryMaxMs);
  // eslint-disable-next-line no-param-reassign
  pending.refusals += 1;
  // eslint-disable-next-line no-use-before-define, no-param-reassign
  pending.timer = setTimeout(() => askPendingRemoval(pending), waitMs);
}

/**
 * The turn of a pending removal's retry. A mapping that may no longer be this
 * node's (upnpRouter.mayStillBeThisNodes, from the last add this node made of it)
 * ends the removal and its record with nothing sent; any other is removed. A
 * refusal schedules the next ask.
 * @param {object} pending
 * @returns {Promise<void>}
 */
async function retryRemoval(pending) {
  const key = `${pending.port}/${pending.protocol}`;
  if (pendingRemovals.get(key) !== pending) return;
  if (!await mayStillBeThisNodes(client, pending.port, pending.protocol, upnpMappingRecord.lastAdd(pending.port, pending.protocol))) {
    deletePendingRemoval(key);
    await upnpMappingRecord.removed(pending.port, pending.protocol);
    log.info(`UPnP - ${pending.protocol} ${pending.port} (${pending.description}) may no longer be this node's on the router, nothing sent`);
    return;
  }
  if (await removeProtocol(pending.port, pending.protocol)) {
    deletePendingRemoval(key);
    log.info(`UPnP - ${pending.protocol} ${pending.port} (${pending.description}) unmapped after ${pending.refusals} refusal(s)`);
    return;
  }
  schedulePendingRemoval(pending);
}

/**
 * Asks the router once more, as upkeep, to remove a pending removal's mapping.
 * @param {object} pending
 */
function askPendingRemoval(pending) {
  onRouter(() => retryRemoval(pending), { upkeep: true });
}

/**
 * The turn of release. A port another holder has taken since is left to it.
 * Otherwise the port is no longer wanted, and each protocol this node mapped is removed
 * on its own: a refusal of one leaves the other to go. A router removes a
 * mapping by its external port whoever it points at, so a protocol this node's
 * latest map did not take - one another machine holds - is never asked for. A
 * removal the router refuses is pending, and asked again until it goes.
 * @param {number} port
 * @param {string} description
 * @param {object|null} holder
 * @returns {Promise<boolean>} whether nothing of this release is left on the router
 */
async function releasePort(port, description, holder) {
  const current = wanted.get(port);
  if (holder !== null && current && current.holder !== holder) return true;
  wanted.delete(port);
  wantedMaps.delete(port);
  const protocols = mappedProtocols.get(port) || new Set();
  mappedProtocols.delete(port);
  let removed = true;
  // eslint-disable-next-line no-restricted-syntax
  for (const protocol of ['TCP', 'UDP']) {
    // eslint-disable-next-line no-continue
    if (!protocols.has(protocol)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (!await removeProtocol(port, protocol)) {
      removed = false;
      const pending = {
        port, protocol, description, refusals: 0, timer: null,
      };
      setPendingRemoval(`${port}/${protocol}`, pending);
      schedulePendingRemoval(pending);
    }
    // eslint-disable-next-line no-await-in-loop
    await upnpRouter.pause(500);
  }
  return removed;
}

/**
 * The turn of hold: the port is wanted for `holder`, which makes its own
 * requests for it in turns of its own.
 * @param {number} port
 * @param {string} description
 * @param {object} holder
 */
function holdPort(port, description, holder) {
  wanted.set(port, { description, holder, protocols: ['TCP'] });
  dropPendingRemovals(port);
}

/**
 * want, where flux-upnpd maps the node's ports: the port is wanted, then mapped at once by
 * flux-upnpd, which keeps it from then on. A port an installation wants is never mapped for a
 * test, as in mapPort. On a failure the port stays wanted until its release.
 * @param {number} port
 * @param {string} description
 * @param {{protocols: string[], logged: boolean, holder: object|null}} options
 * @returns {Promise<{mapped: boolean, code: null, reason: string|null, routerWide: boolean, failure?: string, protocol?: string|null, heldBy?: string|null}>}
 *   failure, protocol and heldBy as flux-upnpd's `mapped` gives them; routerWide for a failure
 *   that is the router's own
 */
async function wantOfUpnpd(port, description, { protocols, logged, holder }) {
  const current = wanted.get(port);
  if (holder && current && current.holder === null) {
    return {
      mapped: false, code: null, reason: `${port} held by an installation`, routerWide: false,
    };
  }
  const heldFor = current && current.holder === null ? null : holder;
  wanted.set(port, { description, holder: heldFor, protocols });
  const result = await upnpd.map(port, description, protocols.map((protocol) => protocol.toLowerCase()));
  if (result.ok) return MAPPED;
  const why = result.failure === 'held' ? `held by ${result.holder}` : result.reason;
  const failed = {
    mapped: false,
    code: null,
    reason: `${result.protocol ? `${result.protocol.toUpperCase()} ` : ''}${port} not mapped: ${result.failure}${why ? ` (${why})` : ''}`,
    routerWide: upnpd.ROUTER_FAILURES.has(result.failure),
    failure: result.failure,
    protocol: result.protocol ?? null,
    heldBy: result.holder ?? null,
  };
  if (logged) log.error(`UPnP - ${failed.reason}`);
  return failed;
}

/**
 * release, where flux-upnpd maps the node's ports: the port is no longer wanted, and flux-upnpd
 * removes it once it has been out of the set for its grace. A port another holder has taken since
 * is left to it.
 * @param {number} port
 * @param {object|null} holder
 * @returns {Promise<boolean>} true: nothing is left for FluxOS to remove
 */
async function releaseOfUpnpd(port, holder) {
  const current = wanted.get(port);
  if (holder !== null && current && current.holder !== holder) return true;
  wanted.delete(port);
  await upnpd.desiredChanged();
  return true;
}

/**
 * The ports wanted mapped, as flux-upnpd's PUT /desired takes them.
 * @returns {Array<{port: number, description: string, protocols: string[]}>}
 */
function desiredPorts() {
  return [...wanted].map(([port, { description, protocols }]) => ({
    port, description, protocols: protocols.map((protocol) => protocol.toLowerCase()),
  }));
}

/**
 * Wants a port mapped to this node for an installation, asking the router
 * nothing: keep maps it while it is still wanted at its turn. A port a test
 * holds is the installation's from then on.
 * @param {number|string} port
 * @param {string} description
 * @returns {Promise<void>}
 */
function declare(port, description) {
  if (upnpd.connection()) {
    wanted.set(+port, { description, holder: null, protocols: APP_PROTOCOLS });
    return upnpd.desiredChanged();
  }
  return onRouter(() => {
    wanted.set(+port, { description, holder: null, protocols: APP_PROTOCOLS });
  });
}

/**
 * An installation no longer wants a port, asking the router nothing: what
 * declare is to want. A port a test holds is left to the test.
 * @param {number|string} port
 * @returns {Promise<void>}
 */
function forget(port) {
  const drop = () => {
    if (wanted.get(+port)?.holder === null) wanted.delete(+port);
  };
  if (upnpd.connection()) {
    drop();
    return upnpd.desiredChanged();
  }
  return onRouter(drop);
}

/**
 * Wants a port mapped to this node and maps it, over each of `protocols` in
 * turn, TCP and then UDP unless given.
 * @param {number|string} port
 * @param {string} description
 * @param {{protocols?: string[], counted?: boolean, logged?: boolean, holder?: object|null}} [options]
 *   counted: whether a refusal of the router's own counts in routerRefusals;
 *   logged: whether a refusal is logged here, for a caller that logs its own;
 *   holder: the test the port is held for, which a release by another holder
 *   leaves holding it
 * @returns {Promise<{mapped: boolean, code: number|null, reason: string|null, routerWide: boolean}>}
 *   the first refusal, as mapProtocol gives it; mapped when every protocol is
 */
function want(port, description, {
  protocols = APP_PROTOCOLS, counted = true, logged = true, holder = null,
} = {}) {
  if (upnpd.connection()) return wantOfUpnpd(+port, description, { protocols, logged, holder });
  return onRouter(() => mapPort(+port, description, {
    protocols, counted, logged, holder, upkeep: false,
  }));
}

/**
 * Keeps a port an installation wants mapped to this node, as upkeep: maps it
 * again with the description it was wanted with, unless nothing but a test
 * wants it by its turn.
 * @param {number|string} port
 * @param {{protocols?: string[]}} [options]
 * @returns {Promise<{mapped: boolean, code: number|null, reason: string|null, routerWide: boolean, released?: boolean}>}
 *   released, and nothing asked of the router, for a port no installation wants
 */
function keep(port, { protocols = APP_PROTOCOLS } = {}) {
  return onRouter(() => keepPort(+port, protocols), { upkeep: true });
}

/**
 * The app ports installations want mapped now, as want was given them.
 * @returns {Array<{port: number, description: string}>}
 */
function desiredAppPorts() {
  return [...wanted].filter(([, entry]) => entry.holder === null && entry.description.startsWith(APP_DESCRIPTION_PREFIX))
    .map(([port, entry]) => ({ port, description: entry.description }));
}

/**
 * Releases a port and removes what this node mapped of it.
 * @param {number|string} port
 * @param {string} [description] the mapping's description, for the log
 * @param {{holder?: object|null}} [options] holder: the test releasing it; a
 *   port another holder has taken since is left to that holder
 * @returns {Promise<boolean>} whether nothing of this release is left on the router
 */
function release(port, description = '', { holder = null } = {}) {
  if (upnpd.connection()) return releaseOfUpnpd(+port, holder);
  return onRouter(() => releasePort(+port, description, holder));
}

/**
 * Wants a port for `holder` without mapping it: the holder makes its own
 * requests for the port, each in a turn (onRouter) that checks it still holds
 * it, and releases it with its holder.
 * @param {number|string} port
 * @param {string} description
 * @param {object} holder
 * @returns {Promise<void>}
 */
function hold(port, description, holder) {
  if (upnpd.connection()) {
    wanted.set(+port, { description, holder, protocols: ['TCP'] });
    return upnpd.desiredChanged();
  }
  return onRouter(() => holdPort(+port, description, holder));
}

/**
 * Whether `holder` holds the port. Read in a turn, it holds for the turn.
 * @param {number|string} port
 * @param {object} holder
 * @returns {boolean}
 */
function holds(port, holder) {
  return wanted.get(+port)?.holder === holder;
}

/**
 * Whether the port is wanted mapped to this node. Read in a turn, it holds for
 * the turn.
 * @param {number|string} port
 * @returns {boolean}
 */
function isWanted(port) {
  return wanted.has(+port);
}

/**
 * Whether the router has yet to remove a mapping of this node it was asked to.
 * @returns {boolean}
 */
function removalPending() {
  return pendingRemovals.size > 0;
}

module.exports = {
  desiredPorts,
  onRouter,
  want,
  declare,
  forget,
  keep,
  release,
  hold,
  holds,
  isWanted,
  recordMapped,
  removalPending,
  wanted,
  mappedProtocols,
  desiredAppPorts,
  wantedMaps,
  pendingRemovals,
};
