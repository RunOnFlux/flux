const config = require('config');
const log = require('../lib/log');
const dbHelper = require('./dbHelper');
const messageHelper = require('./messageHelper');
const setSync = require('./setSync');
const signatureVerifier = require('./signatureVerifier');
const fluxCommunicationUtils = require('./fluxCommunicationUtils');
const fluxCommunicationMessagesSender = require('./fluxCommunicationMessagesSender');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const networkStateService = require('./networkStateService');
const nodeConfirmationService = require('./nodeConfirmationService');
const verificationHelperUtils = require('./verificationHelperUtils');
const configManager = require('./utils/configManager');
const fluxEventBus = require('./utils/fluxEventBus');
const verifyPool = require('./utils/verifyPool');
const { wellFormed } = require('./utils/broadcastShape');
const { signedBroadcast } = require('./utils/fluxBroadcastHelper');
const { normalizeSocketAddress, parseSocketAddress, socketAddressesMatch } = require('./utils/socketAddressUtils');

// Every node's operator Flux ID, as the node itself announces it in a signed
// fluxnodeoperator broadcast. A node announces when what it would announce changes;
// every node claiming CAPABILITY keeps the latest announcement of every listed node,
// by collateral, and the set sync (setSync.js) brings them all to the same set.
//
// An announcement with operator null is kept like any other: it is the node saying it
// names no operator, and it outranks the older announcement a peer may still hold.

const TYPE = 'fluxnodeoperator';
const CAPABILITY = 'nodeOperators';
const SET = 'nodeOperators';

/**
 * A listed node's collateral, `<txhash>:<outidx>`.
 * @param {{txhash: string, outidx: number|string}} node
 * @returns {string}
 */
function collateralOf(node) {
  return `${node.txhash}:${Number(node.outidx)}`;
}

/**
 * How an operator is looked up: an Ethereum address in any capitalisation is one key.
 * @param {string|null} operator
 * @returns {string|null}
 */
function operatorKey(operator) {
  if (typeof operator !== 'string') return null;
  return operator.startsWith('0x') ? operator.toLowerCase() : operator;
}

const store = setSync.mongoStore({
  collection: config.database.appsglobal.collections.nodeOperators,
  fields: (message) => ({
    socketAddress: normalizeSocketAddress(message.data.socketAddress),
    operator: operatorKey(message.data.operator),
  }),
});

/**
 * The collateral of the node this node's list shows at the announcement's address.
 * @param {object} message A signed broadcast, as a node holds it.
 * @returns {Promise<string|null>}
 */
async function identify(message) {
  if (message?.data?.type !== TYPE || !wellFormed(message.data)) return null;
  const node = await networkStateService.getFluxnodeBySocketAddress(message.data.socketAddress);
  return node ? collateralOf(node) : null;
}

/**
 * Whether each announcement is signed by the node the list shows at its address.
 * @param {object[]} messages
 * @returns {Promise<boolean[]>}
 */
async function verify(messages) {
  const verdicts = await fluxCommunicationUtils.verifyBroadcasts(messages, {
    verifySignatures: (items) => verifyPool.verify(items),
  });
  return verdicts.map(({ result }) => result === fluxCommunicationUtils.VerifyResult.OK);
}

setSync.declare({
  name: SET,
  capability: CAPABILITY,
  merge: setSync.MERGE.LATEST_WINS,
  identify,
  versionOf: (message) => message.data.broadcastedAt,
  verify,
  store,
});

/**
 * A fluxnodeoperator from live gossip, its signature already verified.
 * @param {object} msgObj
 * @returns {Promise<boolean>} Whether it is now the node's latest announcement, and so is relayed.
 */
async function receive(msgObj) {
  const message = signedBroadcast(msgObj);
  const identity = await identify(message);
  if (!identity) return false;
  const stored = await setSync.offer(SET, message, identity);
  if (stored) {
    fluxEventBus.publish('nodeOperators:stored', {
      socketAddress: message.data.socketAddress, operator: message.data.operator, broadcastedAt: message.data.broadcastedAt,
    });
  }
  return stored;
}

/**
 * Announce this node's operator if it differs from what the node last announced,
 * or its address does.
 * @returns {Promise<void>}
 */
async function announceOnce() {
  if (!nodeConfirmationService.canSendMessages()) return;
  const own = fluxNetworkHelper.getKnownLocalSocketAddress();
  if (!own) return;
  // Peers take an announcement only from the node their list shows at its address.
  const node = await networkStateService.getFluxnodeBySocketAddress(own);
  if (!node) return;
  const identity = collateralOf(node);
  const configured = verificationHelperUtils.nodeOperatorZelid();
  const operator = signatureVerifier.isValidSigningIdentity(configured) ? configured : null;

  const held = await store.get(identity);
  if (held && held.message.data.operator === operator && socketAddressesMatch(held.message.data.socketAddress, node.ip)) return;

  const message = await fluxCommunicationMessagesSender.announceToCapablePeers({
    type: TYPE, version: 1, socketAddress: node.ip, operator, broadcastedAt: Date.now(),
  }, CAPABILITY);
  if (!message) return;
  await setSync.offer(SET, signedBroadcast(message), identity);
  log.info(`nodeOperators - announced ${operator ?? 'no operator'} for ${node.ip}`);
  fluxEventBus.publish('nodeOperators:announced', { socketAddress: node.ip, operator });
}

let announcing = null;
let announceAgain = false;

/**
 * Announce this node's operator if it changed. Calls while one is running are met by
 * one more pass after it.
 * @returns {Promise<void>}
 */
function announceIfChanged() {
  if (announcing) {
    announceAgain = true;
    return announcing;
  }
  announcing = (async () => {
    do {
      announceAgain = false;
      // eslint-disable-next-line no-await-in-loop
      await announceOnce();
    } while (announceAgain);
  })()
    .catch((error) => log.error(`nodeOperators - announcing: ${error.message}`))
    .finally(() => { announcing = null; });
  return announcing;
}

let evicting = false;

/**
 * Delete the announcements of nodes the list no longer holds. One pass at a time;
 * none while this node is not confirmed, or on an empty list, which is a failed fetch
 * rather than a network with no nodes.
 * @returns {Promise<void>}
 */
async function evictDeparted() {
  if (evicting || !nodeConfirmationService.isConfirmed() || !networkStateService.nodeCount()) return;
  evicting = true;
  try {
    const departed = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const identity of await store.identities()) {
      // eslint-disable-next-line no-await-in-loop
      if (!await networkStateService.getFluxnodeByCollateral(identity)) departed.push(identity);
    }
    const removed = await store.remove(departed);
    if (removed) {
      log.info(`nodeOperators - evicted ${removed} departed node(s)`);
      fluxEventBus.publish('nodeOperators:evicted', { collaterals: departed });
    }
  } catch (error) {
    log.error(`nodeOperators - evicting: ${error.message}`);
  } finally {
    evicting = false;
  }
}

/**
 * GET /flux/nodeoperators: every announcement this node holds.
 */
async function getNodeOperatorsApi(req, res) {
  const members = await store.collection().find({}, { projection: { _id: 0, message: 1 } }).toArray();
  res.json(messageHelper.createDataMessage(members.map((m) => m.message)));
}

/**
 * GET /flux/nodeoperators/node/:socketaddress: the announcement of the node the list
 * shows at that address, or null.
 */
async function getNodeOperatorOfNodeApi(req, res) {
  const { socketaddress: socketAddress } = req.params;
  if (!parseSocketAddress(socketAddress)) {
    res.json(messageHelper.createErrorMessage('Not a socket address'));
    return;
  }
  const node = await networkStateService.getFluxnodeBySocketAddress(socketAddress);
  const member = node ? await store.get(collateralOf(node)) : null;
  res.json(messageHelper.createDataMessage(member ? member.message : null));
}

/**
 * GET /flux/nodeoperators/operator/:fluxid: the announcements of every node that names
 * this Flux ID as its operator.
 */
async function getNodesOfOperatorApi(req, res) {
  const { fluxid: fluxId } = req.params;
  if (!signatureVerifier.isValidSigningIdentity(fluxId)) {
    res.json(messageHelper.createErrorMessage('Not a Flux ID'));
    return;
  }
  const members = await store.collection().find({ operator: operatorKey(fluxId) }, { projection: { _id: 0, message: 1 } }).toArray();
  res.json(messageHelper.createDataMessage(members.map((m) => m.message)));
}

/**
 * Prepare the store, and announce and evict as the node list, this node's standing
 * and its config change.
 * @returns {Promise<void>}
 */
async function start() {
  await dbHelper.ensureIndexes(store.collection(), [
    { key: { bucket: 1 } },
    { key: { operator: 1 } },
    { key: { socketAddress: 1 } },
  ]);
  networkStateService.onUpdated(() => {
    evictDeparted();
    announceIfChanged();
  });
  nodeConfirmationService.onMessageCapabilityChange((capable) => {
    if (capable) announceIfChanged();
  });
  configManager.on('configReloaded', () => announceIfChanged());
  if (networkStateService.isReady()) {
    evictDeparted();
    announceIfChanged();
  }
}

module.exports = {
  CAPABILITY,
  TYPE,
  announceIfChanged,
  evictDeparted,
  getNodeOperatorOfNodeApi,
  getNodeOperatorsApi,
  getNodesOfOperatorApi,
  receive,
  start,
};
