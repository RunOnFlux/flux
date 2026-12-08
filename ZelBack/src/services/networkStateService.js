const { EventEmitter } = require('node:events');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const networkStateManager = require('./utils/networkStateManager');
const fluxEventBus = require('./utils/fluxEventBus');

/**
 * @typedef {import('./utils/networkStateManager').Fluxnode} Fluxnode
 * @typedef {import('./fluxCommunicationUtils').FluxNetworkMessage} FluxNetworkMessage
 */

/**
 * The NetworkStateManager object. Responsible for fetching the nodelist,
 * and maintaining indexes for fast access.
 * @type {networkStateManager.NetworkStateManager | null}
 */
let stateManager = null;

/**
 * Resolves once the node list has been fetched and indexed. It exists before
 * start() is called, so a caller that arrives early waits for the state rather
 * than being handed an empty list and reading it as a network with no nodes.
 */
let resolveStarted;
let started = new Promise((resolve) => { resolveStarted = resolve; });

/**
 * Says each time the node list has been fetched afresh, whether or not it
 * changed. Outlives a stop and start, so a listener is added once.
 */
const listUpdates = new EventEmitter();

/**
 * Throttle state for daemon RPC calls
 */
// eslint-disable-next-line no-unused-vars
const lastDaemonCallTimestamp = 0;
// eslint-disable-next-line no-unused-vars
const lastDaemonCallResult = [];
// eslint-disable-next-line no-unused-vars
const DAEMON_CALL_THROTTLE_MS = 30000; // 30 seconds

/**
 * Uses polling or an event emitter to get the flux network state
 * (Can use zmq here in the future)
 * @param {{
 *   waitTimeoutMs?: number,
 *   stateEmitter?: EventEmitter
 * }} options waitTimeoutMs - How long to wait for the promise to resolve  \
 * stateEmitter - the block eventEmitter
 * @returns {Promise<void>}
 */
async function start(options = {}) {
  return new Promise((resolve, reject) => { // eslint-disable-line consistent-return
    if (stateManager) {
      resolve();
      return;
    }

    const waitTimeoutMs = options.waitTimeoutMs || 0;
    const stateEmitter = options.stateEmitter || null;

    const fetcher = async (filter = null) => {
      // this is not how the function is supposed to be used, but it shouldn't take
      // an express req, res pair either. There should be an api function in front of it
      const rpcOptions = { params: { useCache: false, filter }, query: { filter: null } };

      const res = await daemonServiceFluxnodeRpcs.viewDeterministicFluxNodeList(
        rpcOptions,
      );

      const nodes = res.status === 'success' ? res.data : [];

      return nodes;
    };

    stateManager = new networkStateManager.NetworkStateManager(fetcher, {
      stateEmitter,
      stateEvent: 'blocksProcessed',
      progressEvent: 'syncProgress',
    });

    const timeout = waitTimeoutMs ? setTimeout(
      () => reject(new Error('Unable To start NetworkStateService: Timeout reached')),
      waitTimeoutMs,
    ) : null;

    stateManager.once('populated', () => {
      clearTimeout(timeout);
      resolveStarted();
      resolve();
    });

    // Every refresh, to onUpdated's listeners and, with what the node now believes
    // the fleet to be, to the test-only bus: a test that changes the node list
    // otherwise has no way to know when this node has read the change, because
    // the endpoints that report one ask the daemon rather than this cache.
    stateManager.on('updated', (blockHeight) => {
      fluxEventBus.publish('networkstate:updated', { nodes: stateManager.nodeCount, blockHeight });
      listUpdates.emit('updated');
    });
    stateManager.on('deferred', (blockHeight) => {
      fluxEventBus.publish('networkstate:deferred', { blockHeight });
    });

    setImmediate(() => stateManager.start());
  });
}

/**
 *
 * @returns {Promise<void>}
 */
async function stop() {
  if (!stateManager) return;

  await stateManager.stop();
  stateManager = null;
  started = new Promise((resolve) => { resolveStarted = resolve; });
}

/**
 * Returns the entire fluxnode network state
 * @param {{sort?: boolean}} options Sort by added height, then txid
 * @returns {Array<Fluxnode>}
 */
function networkState(options = {}) {
  if (!stateManager) return [];

  const sort = options.sort || false;

  const state = stateManager.state({ sort });

  return state;
}

/**
 * The highest block any listed node last confirmed at: how far the chain has
 * reached in what this node's list holds.
 * @returns {number}
 */
function highestConfirmedHeight() {
  if (!stateManager) return 0;
  return stateManager.state().reduce((highest, node) => Math.max(highest, Number(node.last_confirmed_height) || 0), 0);
}

/**
 * Whether the node list has been fetched and indexed.
 *
 * The bulk accessors - networkState(), nodeCount() - answer an unknown state
 * and a genuinely empty one with the same value, so a caller that would read
 * those differently asks this first rather than guessing. The lookups that
 * answer a question about one node do not: they wait for the list rather than
 * report it absent from a state that has never held it.
 * @returns {boolean}
 */
function isReady() {
  return Boolean(stateManager && stateManager.started);
}

/**
 * Runs a callback once the network state is known, immediately if it already is.
 *
 * This is for work that cannot begin without the node list, so that it starts
 * when the list arrives rather than whenever the next poll happens to come
 * round. Callers on a schedule of their own should use isReady() instead.
 * @param {Function} callback
 * @returns {void}
 */
function onReady(callback) {
  if (isReady()) {
    callback();
    return;
  }

  started.then(callback);
}

/**
 * Calls `listener` each time the node list has been fetched afresh: about once
 * a block, and on the first fetch.
 * @param {function(): void} listener
 * @returns {function(): void} Stops calling it.
 */
function onUpdated(listener) {
  listUpdates.on('updated', listener);
  return () => listUpdates.off('updated', listener);
}

/**
 * Waits until the network state is known.
 *
 * Only for one-shot startup gates. Anything on a repeating schedule must use
 * isReady() - several of those only re-arm once they have finished, so awaiting
 * here would retire them for the life of the process rather than delay them.
 * @returns {Promise<void>}
 */
async function waitStarted() {
  await started;
}

function nodeCount() {
  if (!stateManager) return 0;

  return stateManager.nodeCount;
}

/**
 *
 * @param {string} pubkey
 * @returns {Promise<Map<string, Fluxnode>> | null>} Clone of state
 */
async function getFluxnodesByPubkey(pubkey) {
  if (!stateManager) return null;

  const nodes = await stateManager.search(pubkey, 'pubkey');

  return nodes;
}

/**
 *
 * @param {string} socketAddress
 * @returns {Promise<boolean>}
 */
async function socketAddressInNetworkState(socketAddress) {
  if (!stateManager) return false;

  // Default-port format ("ip" vs "ip:16127") is reconciled inside
  // networkStateManager, which canonicalises both index keys and lookups.
  return stateManager.includes(socketAddress, 'socketAddress');
}

/**
 *
 * @param {string} pubkey
 * @returns {Promise<boolean>}
 */
async function pubkeyInNetworkState(pubkey) {
  if (!stateManager) return false;

  const found = await stateManager.includes(pubkey, 'pubkey');

  return found;
}

/**
 *
 * @param {string} socketAddress
 * @returns {Promise<string | null>}
 */
/**
 * Mark a listed node as Arcane, as reported by a peer or by this node.
 * @param {string} socketAddress
 * @param {string} reporter
 * @returns {boolean} Whether the node is listed.
 */
function markArcane(socketAddress, reporter) {
  return stateManager ? stateManager.markArcane(socketAddress, reporter) : false;
}

/**
 * @param {string} socketAddress
 */
function unmarkArcane(socketAddress) {
  if (stateManager) stateManager.unmarkArcane(socketAddress);
}

/**
 * @param {string} reporter
 * @param {string[]} socketAddresses
 * @returns {number}
 */
function replaceArcaneReport(reporter, socketAddresses) {
  return stateManager ? stateManager.replaceArcaneReport(reporter, socketAddresses) : 0;
}

/**
 * @param {string} socketAddress This node's own.
 * @param {(socketAddress: string, reporter: string) => boolean} [avoid]
 * @returns {Promise<{socketAddress: string, reporter: string}|null>}
 */
async function getRandomArcaneSocketAddress(socketAddress, avoid) {
  if (!stateManager) return null;
  return stateManager.getRandomArcaneSocketAddress(socketAddress, avoid);
}

async function getRandomSocketAddress(socketAddress) {
  if (!stateManager) return null;

  const random = await stateManager.getRandomSocketAddress(socketAddress);

  return random;
}

/**
 * A random node that can observe this one from outside its address - i.e. not a
 * Flux node sharing our public address. Null when there is no such node.
 *
 * @param {string} socketAddress
 * @returns {Promise<string | null>}
 */
async function getRandomExternalObserver(socketAddress, options = {}) {
  if (!stateManager) return null;

  return stateManager.getRandomExternalObserver(socketAddress, options);
}

/**
 *
 * @param {string} socketAddress
 * @returns {Promise<Fluxnode | null>}
 */
async function getFluxnodeBySocketAddress(socketAddress) {
  if (!stateManager) return null;

  const node = await stateManager.search(socketAddress, 'socketAddress');

  return node;
}

/**
 * The listed node with this collateral.
 * @param {string} collateral `<txhash>:<outidx>`
 * @returns {Promise<Fluxnode | null>}
 */
async function getFluxnodeByCollateral(collateral) {
  if (!stateManager) return null;

  return stateManager.search(collateral, 'collateral');
}

async function main() {
  start();

  console.log('Waiting for started');
  await stateManager.waitStarted;
  console.log('After started');

  setInterval(() => {
    console.log(stateManager.search('045ae66321cfc172086d79252323b6cd4b83460e580e88f220582affda8a83b3ec68078ad80f7e465c42c3ef9bc01b912b3663e2ba09057bc43fbedf0afa9f3864', 'pubkey'));
  }, 5_000);
}

// The node list as this node holds it now, each entry as the daemon lists it - harness-only,
// see fluxEventBus.js.
fluxEventBus.snapshot('networkState', () => ({ nodes: stateManager ? stateManager.state() : null }));

if (require.main === module) {
  main();
}

module.exports = {
  getFluxnodeBySocketAddress,
  getFluxnodeByCollateral,
  getFluxnodesByPubkey,
  highestConfirmedHeight,
  getRandomSocketAddress,
  markArcane,
  unmarkArcane,
  replaceArcaneReport,
  getRandomArcaneSocketAddress,
  getRandomExternalObserver,
  isReady,
  networkState,
  nodeCount,
  onReady,
  onUpdated,
  pubkeyInNetworkState,
  socketAddressInNetworkState,
  start,
  stop,
  waitStarted,
};
