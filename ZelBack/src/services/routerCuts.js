const config = require('config');
const WebSocket = require('ws');
const log = require('../lib/log');
const serviceHelper = require('./serviceHelper');
const upnpMappingRecord = require('./upnpMappingRecord');
const fluxEventBus = require('./utils/fluxEventBus');
const { SEEN, judge } = require('./utils/cutJudgement');
// the clock each peer's lastMessageMono is on
const { monotonicMs } = require('./utils/FluxPeerSocket');

// Some routers cut every inbound TCP connection on a port when a mapping they hold for it
// is added again. Whether this node's does is learned at the refresh of its api port, from
// which of its peers fall silent. On one that does, long-lived mappings are permanent, and
// a held one is never added again (upnpRouter.mapProtocol).

// The refreshes in a row that must look like a cut. A fault that silences only inbound
// peers has to last through all of them to be taken for the router.
const STRIKES = 3;

// `cuts`: null until it is known. `router`: the identity the verdict is of.
const verdict = { cuts: null, router: null, strikes: 0, cleans: 0 };
let watching = null;

/**
 * A router's identity, from its device description.
 * @param {object|null} device
 * @returns {string|null} null when the description names nothing to tell it by
 */
function identityOf(device) {
  const parts = ['UDN', 'manufacturer', 'modelName', 'modelNumber', 'serialNumber'].map((field) => device?.[field] || '');
  return parts.some(Boolean) ? parts.join('|') : null;
}

/**
 * Whether the router is known to cut a port's connections when its mapping is added again.
 * @returns {boolean}
 */
function cutsConnections() {
  return verdict.cuts === true;
}

/**
 * Takes the router this node is behind now: a different one ends what was learned of the
 * last, and one recorded as cutting connections is known to from here on.
 * @param {object|null} device its device description; none changes nothing
 * @returns {Promise<void>}
 */
async function behind(device) {
  const router = identityOf(device);
  if (!router || router === verdict.router) return;
  const recorded = await upnpMappingRecord.cuttingRouter();
  // not readable yet: asked again at the next call
  if (recorded === undefined) return;
  Object.assign(verdict, {
    router, cuts: recorded === router ? true : null, strikes: 0, cleans: 0,
  });
  if (recorded && recorded !== router) await upnpMappingRecord.setCuttingRouter(null);
}

/**
 * Counts what one refresh showed. STRIKES cuts with no clean refresh between them are the
 * verdict; as many clean ones say the router does not, until this FluxOS next starts. A
 * refresh that says nothing changes neither count.
 * @param {{seen: string, why: string|null}} judged
 * @returns {Promise<void>}
 */
async function count(judged) {
  if (judged.seen === SEEN.CUT) {
    verdict.strikes += 1;
    verdict.cleans = 0;
  } else if (judged.seen === SEEN.CLEAN) {
    verdict.cleans += 1;
    verdict.strikes = 0;
  }
  const {
    seen, why, inbound, inboundSilent, outbound, outboundSilent,
  } = judged;
  log.info(`UPnP - the api port's refresh: ${seen}${why ? ` (${why})` : ''}, ${inboundSilent} of ${inbound} inbound and ${outboundSilent} of ${outbound} outbound peers silent after it`);
  if (verdict.strikes >= STRIKES) {
    verdict.cuts = true;
    log.warn('UPnP - the router cuts a port\'s connections when its mapping is added again; long-lived mappings are permanent from here on, and a held one is left alone');
    await upnpMappingRecord.setCuttingRouter(verdict.router);
  } else if (verdict.cleans >= STRIKES) {
    verdict.cuts = false;
  }
  fluxEventBus.publish('upnp:refreshJudged', { ...judged, strikes: verdict.strikes, cuts: verdict.cuts });
}

/**
 * Notes when each peer was last heard, once per round of pings.
 * @param {Map<object, object>} heard
 * @param {Iterable<object>} peers
 */
function note(heard, peers) {
  // eslint-disable-next-line no-restricted-syntax
  for (const peer of peers) {
    if (!heard.has(peer) && !serviceHelper.isNonRoutableAddress(peer.ip)) {
      heard.set(peer, { inbound: peer.direction === 'inbound', address: peer.ip, times: [] });
    }
  }
  heard.forEach((entry, peer) => {
    if (peer.lastMessageMono !== null && peer.lastMessageMono !== entry.times.at(-1)) entry.times.push(peer.lastMessageMono);
  });
}

/**
 * Listens to the peers around the next re-add of `port`, from now until
 * config.upnp.cutWatch.listenMs after the router answers it, and counts what it showed.
 * Asks for nothing once the answer is known, and one watch runs at a time. A round that
 * ran late makes the refresh say nothing: a pong not read yet looks like silence. Never
 * rejects.
 * @param {number} port the api port
 * @param {{allValues: function(): Iterable<object>, pingAll: function(): void}} peers
 * @param {object} [limits] config.upnp.cutWatch, with the fewest inbound peers FluxOS
 *   accepts of a node in service, unless given
 * @returns {Promise<void>}
 */
async function watchRefresh(port, peers, limits = {
  ...config.upnp.cutWatch,
  leastInbound: config.fluxapps.minIncoming,
  leastAddresses: config.fluxapps.minUniqueIpsIncoming,
}) {
  if (verdict.cuts !== null || !verdict.router || watching) return;
  const { listenMs, pingEveryMs } = limits;
  const { router } = verdict;
  const heard = new Map();
  const sinceMs = monotonicMs();
  watching = { port, readd: null };
  let late = false;
  try {
    const giveUpMs = sinceMs + 3 * listenMs;
    const endMs = () => (watching.readd ? watching.readd.answeredMs + listenMs : giveUpMs);
    while (monotonicMs() < endMs()) {
      const roundMs = monotonicMs();
      peers.pingAll();
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(pingEveryMs);
      if (monotonicMs() - roundMs > 2 * pingEveryMs) late = true;
      note(heard, peers.allValues());
    }
    const { readd } = watching;
    if (!readd || verdict.router !== router) return;
    const connections = [...heard].map(([peer, entry]) => ({ ...entry, closed: peer.ws.readyState !== WebSocket.OPEN }));
    const judged = judge(connections, { sinceMs, ...readd }, limits);
    await count(late ? { ...judged, seen: SEEN.NOTHING, why: 'this node stalled' } : judged);
  } catch (error) {
    log.error(`routerCuts - ${error.message}`);
  } finally {
    watching = null;
  }
}

/**
 * The router took an add over a mapping it held for this node.
 * @param {{port: number, protocol: string, sentMs: number, answeredMs: number}} readd times
 *   on monotonicMs
 */
function readded({
  port, protocol, sentMs, answeredMs,
}) {
  if (!watching || watching.readd || protocol !== 'TCP' || port !== watching.port) return;
  watching.readd = { sentMs, answeredMs };
}

module.exports = {
  monotonicMs,
  STRIKES,
  verdict,
  identityOf,
  cutsConnections,
  behind,
  count,
  watchRefresh,
  readded,
};
