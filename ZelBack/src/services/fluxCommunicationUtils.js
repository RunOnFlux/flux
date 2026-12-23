const log = require('../lib/log');
const serviceHelper = require('./serviceHelper');
const verificationHelper = require('./verificationHelper');
const networkStateService = require('./networkStateService');
const fluxnodeAddressRecord = require('./fluxnodeAddressRecord');
const { socketAddressesMatch } = require('./utils/socketAddressUtils');
const certificateMemory = require('./utils/certificateMemory');
const certifiedSignature = require('./utils/certifiedSignature');
const daemonServiceMiscRpcs = require('./daemonService/daemonServiceMiscRpcs');
const fluxEventBus = require('./utils/fluxEventBus');
const runtimeCertificate = require('./utils/runtimeCertificate');
const versionTwo = require('./utils/versionTwo');

/**
 * @typedef {{
 *   version: number,
 *   timestamp: number,
 *   pubKey: string,
 *   signature: string,
 *   data : object,
 * }} FluxNetworkMessage
 */

/**
 * To get deterministc Flux list from network state manager
 * @param {string} filter Filter. Can only be a publicKey.
 * @param {{filter?: string, sort?: boolean, addressOnly?: boolean}} options
 * @returns {Promise<Array<Fluxnode>}
 */
async function deterministicFluxList(options = {}) {
  const filter = options.filter || '';
  const sort = options.sort || false;
  const addressOnly = options.addressOnly || false;

  // The node list takes a moment to arrive, and every accessor here answers an
  // unknown state and a genuinely empty one identically - an empty list, a zero,
  // a false. Waiting is the safe default, so the twelve callers that cannot tell
  // those apart get the right answer without each having to remember to ask.
  // Anything on a repeating schedule must NOT reach here unready: it checks
  // networkStateService.isReady() and re-arms, the way it already does for the
  // daemon. See fluxDiscovery, monitorNodeStatus.
  await networkStateService.waitStarted();

  if (!filter) {
    const state = networkStateService.networkState({ sort });

    if (!addressOnly) return state;

    return state.reduce((filtered, node) => {
      if (node.ip) filtered.push(node.ip);

      return filtered;
    }, []);
  }

  const filtered = await networkStateService.getFluxnodesByPubkey(filter);

  if (!filtered) return [];

  const asArray = Array.from(filtered.values());

  return asArray;
}

async function getNodeCount() {
  await networkStateService.waitStarted();
  const count = networkStateService.nodeCount();

  return count;
}

/**
 *
 * @param {string} socketAddress
 * @returns {Proimse<Fluxnode | null}
 */
async function getFluxnodeFromFluxList(socketAddress) {
  await networkStateService.waitStarted();
  const node = await networkStateService.getFluxnodeBySocketAddress(socketAddress);

  return node;
}

/**
 * The collateral of the node the list shows at an address: its name.
 * @param {string} socketAddress
 * @returns {Promise<string|null>} `<txhash>:<outidx>`
 */
async function collateralAt(socketAddress) {
  const node = await networkStateService.getFluxnodeBySocketAddress(socketAddress);
  return node ? `${node.txhash}:${Number(node.outidx)}` : null;
}

/**
 *
 * @param {string} socketAddress
 * @returns {Proimse<boolean>}
 */
async function socketAddressInFluxList(socketAddress) {
  await networkStateService.waitStarted();
  const found = await networkStateService.socketAddressInNetworkState(socketAddress);

  return found;
}

let counter = 0;
let lastUpdate = 0;

/**
 * How far ahead of this node a signed message may be stamped and still be read as now.
 *
 * The fleet's clocks are not identical and nothing waits for them to be, so a message
 * from a node running slightly ahead is honest. Beyond it, a timestamp is not skew: it
 * is a sender choosing when its message expires, and a check bounded only on the old
 * side lets them choose never.
 */
const BROADCAST_CLOCK_SKEW_MS = 120_000;

const VerifyResult = Object.freeze({
  OK: 'ok',
  MALFORMED: 'malformed',
  NODE_NOT_FOUND: 'nodeNotFound',
  BAD_SIGNATURE: 'badSignature',
  PUBKEY_MISMATCH: 'pubkeyMismatch',
  UNREADABLE: 'unreadable',
  // Signed by its node, with a broadcastedAt that is no date or is dated ahead.
  MISDATED: 'misdated',
  // Version 2, before it is in force (utils/versionTwo).
  VERSION_NOT_IN_FORCE: 'versionNotInForce',
  // A move its node signed, which the chain contradicts (proveMove). Only a broadcast
  // whose signature holds is ever given it.
  MOVE_REFUSED: 'moveRefused',
});

/**
 * listedSignerVerdict's answer when the list shows a move's signer at its new
 * address only, and chainMoveVerdict decides.
 */
const SIGNER_AT_NEW_ADDRESS_ONLY = 'signerAtNewAddressOnly';

/**
 * The addresses a broadcast's signer may be listed at, the one it speaks for
 * first. A move names two, the address the node left and the one it holds now,
 * and the list shows whichever the chain has reached: the move's own
 * confirmation can be mined before or after peers hear the move. The key is that
 * node's at both. Every other broadcast speaks for the node at one address.
 * @param {object} payload The broadcast's data.
 * @param {string} target The one address the broadcast's type names.
 * @returns {string[]}
 */
function signerAddresses(payload, target) {
  if (payload?.type === 'fluxipchanged') return [payload.oldIP, payload.newIP].filter(Boolean);
  return [target];
}

/**
 * Whether a listed node is a broadcast's signer: the node with the collateral a
 * version 2 broadcast names, or a node with the key a version 1 broadcast
 * carries.
 * @param {object} node A listed node.
 * @param {string|{from: string}} signer A public key, or `from` a collateral.
 * @returns {boolean}
 */
function isSigner(node, signer) {
  if (typeof signer === 'string') return node.pubkey === signer;
  return fluxnodeAddressRecord.collateralOf(node.txhash, node.outidx) === signer.from;
}

/**
 * The node keys whose certificate a listed node's runtime key may carry: the one
 * in force, and the one the chain holds pending for it. A pending key is listed
 * from the block that set it, a day and more before it comes into force, so
 * every peer has it before the node signs under a certificate of it.
 * @param {object} node A listed node.
 * @returns {string[]}
 */
function nodeKeysOf(node) {
  const pending = node.identity_pending_node_pubkey;
  return typeof pending === 'string' && pending && pending !== node.pubkey ? [node.pubkey, pending] : [node.pubkey];
}

/**
 * The certificate this node remembers for a collateral, where it is this one
 * and was signed by a node key the list shows for the collateral now, on the
 * chain fluxd is on now.
 * @param {string} cert
 * @param {string} from
 * @param {string[]} nodeKeys From nodeKeysOf.
 * @param {string|null} chainId
 * @returns {{runtimeKey: string, notAfter: number, nodeKey: string}|null}
 */
function recallCertificate(cert, from, nodeKeys, chainId) {
  // eslint-disable-next-line no-restricted-syntax
  for (const nodeKey of nodeKeys) {
    const remembered = certificateMemory.recall(cert, from, nodeKey, chainId);
    if (remembered) return { ...remembered, nodeKey };
  }
  return null;
}

/**
 * Whether the node `addresses` speaks for is `signer`, by the node list
 * alone. A node listed at the first address is the one it speaks for. While
 * nothing is listed there, a signer listed at another address may speak for it:
 * a move's confirmation is mined before some peers hear the move, and the chain
 * then lists its node at the new address only. chainMoveVerdict decides that
 * case.
 *
 * For a move, `addresses` is [the address it left, the address it holds]:
 *
 *   address left     signer at the new address   verdict
 *   listed, signer   not listed, or signer       OK
 *   listed, signer   listed, other               NODE_NOT_FOUND
 *   listed, other    -                           PUBKEY_MISMATCH
 *   not listed       listed, signer              SIGNER_AT_NEW_ADDRESS_ONLY
 *   not listed       listed, other               PUBKEY_MISMATCH
 *   not listed       not listed                  NODE_NOT_FOUND
 * @param {string[]} addresses From signerAddresses.
 * @param {string|{from: string}} signer As isSigner takes it.
 * @returns {Promise<string>} VerifyResult.OK, PUBKEY_MISMATCH or NODE_NOT_FOUND,
 *   or SIGNER_AT_NEW_ADDRESS_ONLY.
 */
async function listedSignerVerdict(addresses, signer) {
  const [first, ...others] = addresses;
  const node = await networkStateService.getFluxnodeBySocketAddress(first);
  if (node) {
    if (!isSigner(node, signer)) return VerifyResult.PUBKEY_MISMATCH;
    // A move carries its signer's rows to the address it names, so that address
    // may not be one the list shows another node holding.
    // eslint-disable-next-line no-restricted-syntax
    for (const address of others) {
      // eslint-disable-next-line no-await-in-loop
      const listed = await networkStateService.getFluxnodeBySocketAddress(address);
      // dropped rather than refused: a list that lags can show the address's
      // previous holder, and the peer that relayed the move is no worse for it
      if (listed && !isSigner(listed, signer)) return VerifyResult.NODE_NOT_FOUND;
    }
    return VerifyResult.OK;
  }
  let signerListed = false;
  let otherListed = false;
  // eslint-disable-next-line no-restricted-syntax
  for (const address of others) {
    // eslint-disable-next-line no-await-in-loop
    const listed = await networkStateService.getFluxnodeBySocketAddress(address);
    if (listed && isSigner(listed, signer)) signerListed = true;
    else if (listed) otherListed = true;
  }
  if (!signerListed) return otherListed ? VerifyResult.PUBKEY_MISMATCH : VerifyResult.NODE_NOT_FOUND;
  return SIGNER_AT_NEW_ADDRESS_ONLY;
}

/**
 * The collateral of a move's signer, as the address record keys it: the one a
 * version 2 move names, or that of the node the list shows with a version 1 move's
 * key at either address the move names.
 * @param {{oldIP: string, newIP: string}} payload The move.
 * @param {string|{from: string}} signer As isSigner takes it.
 * @returns {Promise<string|null>} Null when no such node is listed.
 */
async function moveSignerCollateral(payload, signer) {
  if (typeof signer !== 'string') return signer.from;
  // eslint-disable-next-line no-restricted-syntax
  for (const address of [payload.newIP, payload.oldIP]) {
    // eslint-disable-next-line no-await-in-loop
    const node = await networkStateService.getFluxnodeBySocketAddress(address);
    if (node && isSigner(node, signer)) return fluxnodeAddressRecord.collateralOf(node.txhash, node.outidx);
  }
  return null;
}

/**
 * A move's proof once its signature holds, as checkSignerListed's `proveAt` asks.
 * @param {?{oldIP: string, newIP: string, broadcastedAt?: number}} proveAt
 * @param {string|{from: string}} signer
 * @returns {Promise<{result: string, reason?: string}>}
 */
function proveMove(proveAt, signer) {
  if (!proveAt) return { result: VerifyResult.OK };
  if (proveAt.broadcastedAt === undefined) return chainMoveVerdict(proveAt.oldIP, proveAt.newIP, signer);
  // eslint-disable-next-line no-use-before-define
  return moveCurrentVerdict(proveAt.oldIP, proveAt.newIP, proveAt.broadcastedAt, signer);
}

// How long a move waits for the explorer to record the block that moved its
// node. The explorer processes a block as fluxd's height is read, which is once a
// block, so one block time without that block is an explorer not keeping up.
const RECORD_WAIT_MS = 30_000;

/**
 * Whether a move from `oldIP` to `newIP`, signed by the node the list shows at
 * `newIP` only, is the chain's: the chain moved the node listed at `newIP` -
 * its collateral - from `oldIP` to there (fluxnodeAddressRecord).
 *
 *   the record, at the node's last confirmation   verdict
 *   holds the change                              OK
 *   does not                                      MOVE_REFUSED
 *   has not reached it, or cannot be read         UNREADABLE
 * @param {string} oldIP
 * @param {string} newIP
 * @param {string|{from: string}} signer The move's signer, as isSigner takes it.
 * @returns {Promise<{result: string, reason?: string}>}
 */
async function chainMoveVerdict(oldIP, newIP, signer) {
  const node = await networkStateService.getFluxnodeBySocketAddress(newIP);
  if (!node || !isSigner(node, signer)) {
    return { result: VerifyResult.NODE_NOT_FOUND, reason: `No node signed by ${signer.from ?? signer} is listed at ${newIP}, which a move from ${oldIP} names` };
  }
  const collateral = fluxnodeAddressRecord.collateralOf(node.txhash, node.outidx);
  let moved;
  try {
    if (!await fluxnodeAddressRecord.whenRecorded(Number(node.last_confirmed_height), RECORD_WAIT_MS)) {
      return { result: VerifyResult.UNREADABLE, reason: `The explorer has not recorded block ${node.last_confirmed_height}, which confirmed the node at ${newIP}` };
    }
    moved = await fluxnodeAddressRecord.movedBetween(collateral, oldIP, newIP);
  } catch (error) {
    return { result: VerifyResult.UNREADABLE, reason: `The fluxnode address record cannot be read for the move from ${oldIP} to ${newIP}: ${error.message}` };
  }
  if (!moved) {
    return { result: VerifyResult.MOVE_REFUSED, reason: `The chain has not moved the node listed at ${newIP} from ${oldIP}` };
  }
  return { result: VerifyResult.OK };
}

/**
 * Whether a move from `oldIP`, signed by the node listed at `oldIP`, is current: the
 * node has not signed a confirmation at `oldIP` that the chain holds since the move was
 * made, which it does when it went back. A confirmation it signed before the move is
 * no evidence, however late it was mined. The move's confirmation is then on its way.
 *
 *   the record, at the node's last confirmation           verdict
 *   at oldIP, signed there after the move was made        MOVE_REFUSED
 *   anything else                                         OK
 *   has not reached it, or cannot be read                 UNREADABLE
 * @param {string} oldIP
 * @param {string} newIP
 * @param {number} broadcastedAt When the move was made (ms).
 * @param {string|{from: string}} signer The move's signer, as isSigner takes it.
 * @returns {Promise<{result: string, reason?: string}>}
 */
async function moveCurrentVerdict(oldIP, newIP, broadcastedAt, signer) {
  const node = await networkStateService.getFluxnodeBySocketAddress(oldIP);
  if (!node || !isSigner(node, signer)) {
    return { result: VerifyResult.NODE_NOT_FOUND, reason: `No node signed by ${signer.from ?? signer} is listed at ${oldIP}, which a move to ${newIP} names` };
  }
  let confirmation;
  try {
    if (!await fluxnodeAddressRecord.whenRecorded(Number(node.last_confirmed_height), RECORD_WAIT_MS)) {
      return { result: VerifyResult.UNREADABLE, reason: `The explorer has not recorded block ${node.last_confirmed_height}, which confirmed the node at ${oldIP}` };
    }
    confirmation = await fluxnodeAddressRecord.lastConfirmation(fluxnodeAddressRecord.collateralOf(node.txhash, node.outidx));
  } catch (error) {
    return { result: VerifyResult.UNREADABLE, reason: `The fluxnode address record cannot be read for the move from ${oldIP} to ${newIP}: ${error.message}` };
  }
  if (confirmation && socketAddressesMatch(confirmation.ip, oldIP)
    && confirmation.signedAt * 1000 > broadcastedAt + BROADCAST_CLOCK_SKEW_MS) {
    return { result: VerifyResult.MOVE_REFUSED, reason: `The chain holds a confirmation of the node at ${oldIP}, in block ${confirmation.height}, signed after its move to ${newIP} was made: the move is out of date` };
  }
  return { result: VerifyResult.OK };
}

/**
 * The address a broadcast's type names its node by, and the refusal when that
 * node is not listed.
 * @param {object} payload The broadcast's data.
 * @param {string} pubKey What names the signer in a refusal: its key, or its collateral.
 * @param {function(): Promise<?Map>} [byKey] The nodes found by the signer's key.
 * @returns {Promise<{target: (string|Map|null), error: string}>} A Map when the
 *   type names no address and the node is found by its key.
 */
async function broadcastTarget(payload, pubKey, byKey = () => networkStateService.getFluxnodesByPubkey(pubKey)) {
  switch (payload.type) {
    case 'fluxapprunning':
      // most of invalids are caused because our deterministic list is cached for couple of minutes
      return { target: payload.ip, error: `Invalid fluxapprunning message, ip: ${payload.ip} pubkey: ${pubKey}` };
    case 'fluxappinstalling':
      return { target: payload.ip, error: `Invalid fluxappinstalling message, ip: ${payload.ip} pubkey: ${pubKey}` };
    case 'fluxappinstallingerror':
      return { target: payload.ip, error: `Invalid fluxappinstallingerror message, ip: ${payload.ip} pubkey: ${pubKey}` };
    case 'fluxipchanged':
      return { target: payload.oldIP, error: `Invalid fluxipchanged message, oldIP: ${payload.oldIP} pubkey: ${pubKey}` };
    case 'fluxappremoved':
      return { target: payload.ip, error: `Invalid fluxappremoved message, ip: ${payload.ip} pubkey: ${pubKey}` };
    case 'fluxnodesigterm':
      return { target: payload.ip, error: `Invalid fluxnodesigterm message, ip: ${payload.ip} pubkey: ${pubKey}` };
    case 'fluxappholder':
      return { target: payload.ip, error: `Invalid fluxappholder entry, ip: ${payload.ip} pubkey: ${pubKey}` };
    case 'fluxnodeoperator':
      return { target: payload.socketAddress, error: `Invalid fluxnodeoperator message, socketAddress: ${payload.socketAddress} pubkey: ${pubKey}` };
    // zelappregister zelappupdate fluxappregister fluxappupdate fluxapprequest
    default:
      // a pubkey found in the list is good enough; every message should ideally also carry its source ip
      return {
        target: await byKey(),
        error: `No node belonging to ${pubKey} found for ${payload.type}`,
      };
  }
}

/**
 * What stands between a broadcast's shape and its signature, whichever form
 * names the signer: the address its type speaks for is that signer's on the list.
 * @param {object} payload The broadcast's data.
 * @param {string|{from: string}} signer As isSigner takes it.
 * @param {Map|null} [found] The signer's node(s), where it is found without an address.
 * @returns {Promise<{refused: {result: string, reason?: string}}|{proveAt: ?{oldIP: string, newIP: string, broadcastedAt?: number}}>}
 *   `proveAt` a move still to be proved once its signature holds: by the chain's change
 *   of address when its signer is listed at its new address only (chainMoveVerdict),
 *   by the node's last confirmation when at its old one (moveCurrentVerdict, with the
 *   move's `broadcastedAt`).
 */
async function checkSignerListed(payload, signer, found) {
  const named = signer.from ?? signer;
  const { target, error } = await broadcastTarget(payload, named, found === undefined ? undefined : async () => found);
  if (target === null) return { refused: { result: VerifyResult.NODE_NOT_FOUND, reason: error } };

  // a Map is the node found without an address: it is listed
  if (target instanceof Map) return { proveAt: null };

  const addresses = signerAddresses(payload, target);
  const listed = await listedSignerVerdict(addresses, signer);
  if (listed === VerifyResult.NODE_NOT_FOUND) return { refused: { result: listed, reason: error } };
  if (listed === VerifyResult.PUBKEY_MISMATCH) {
    return { refused: { result: listed, reason: `Sender ${named} does not match node at ${target}` } };
  }
  if (listed === SIGNER_AT_NEW_ADDRESS_ONLY) return { proveAt: { oldIP: payload.oldIP, newIP: payload.newIP } };
  if (payload.type === 'fluxipchanged') return { proveAt: { oldIP: payload.oldIP, newIP: payload.newIP, broadcastedAt: payload.broadcastedAt } };
  return { proveAt: null };
}

/**
 * The checks of a version 2 broadcast that need no signature, in order: its
 * shape, that `from` is a listed node's collateral, and that the address its
 * type speaks for is that node's.
 *
 * What is left to check is the runtime key's signature over version, collateral,
 * message and timestamp, and the certificate, signed by a node key the list
 * shows for the collateral (nodeKeysOf). A certificate this node remembers for
 * that collateral and such a key leaves the signature alone, against the runtime
 * key it certifies.
 * @param {FluxNetworkMessage} broadcast
 * @param {string} message The broadcast's data as text.
 * @returns {Promise<{refused: {result: string, reason?: string}}|{item: object}>}
 */
async function checkVersion2BeforeSignature(broadcast, message) {
  const {
    from, cert, timestamp, signature, version, data: payload,
  } = broadcast;
  if (!runtimeCertificate.parseCollateral(from) || !runtimeCertificate.parse(cert)) return { refused: { result: VerifyResult.MALFORMED } };

  const node = await networkStateService.getFluxnodeByCollateral(from);
  if (!node) return { refused: { result: VerifyResult.NODE_NOT_FOUND, reason: `No node with collateral ${from} found for ${payload.type}` } };

  const signer = { from };
  const { refused, proveAt } = await checkSignerListed(payload, signer, new Map([[node.ip, node]]));
  if (refused) return { refused };

  const messageToVerify = version + from + message + timestamp;
  const nodeKeys = nodeKeysOf(node);
  const chainId = daemonServiceMiscRpcs.getChainId();
  const remembered = recallCertificate(cert, from, nodeKeys, chainId);
  const item = remembered
    ? { messageToVerify, pubKey: remembered.runtimeKey, signature }
    : {
      messageToVerify, signature, from, cert, nodeKeys, chainId,
    };
  return {
    item: {
      ...item, signer, proveAt, timestamp, notAfter: remembered?.notAfter, certifiedBy: remembered?.nodeKey, inForceKey: node.pubkey,
    },
  };
}

// A node key as the node list holds it: hex, compressed (02/03 and 32 bytes) or
// uncompressed (04 and 64 bytes), both of which a node list holds.
const NODE_PUBLIC_KEY = /^(0[23][0-9a-fA-F]{64}|04[0-9a-fA-F]{128})$/;

/**
 * The checks of one broadcast that need no signature: its shape, then the node
 * list. A refusal, or what its signature is checked over.
 * @param {FluxNetworkMessage} broadcast
 * @param {number} now
 * @returns {Promise<{refused: {result: string, reason?: string}}|{item: object}>}
 */
async function checkBeforeSignature(broadcast, now) {
  const {
    pubKey, timestamp, signature, version, data: payload,
  } = broadcast;

  if ((version !== 1 && version !== 2) || !payload || !timestamp || !signature) return { refused: { result: VerifyResult.MALFORMED } };
  if (version === 1 && !(typeof pubKey === 'string' && NODE_PUBLIC_KEY.test(pubKey))) return { refused: { result: VerifyResult.MALFORMED } };
  const message = serviceHelper.ensureString(payload);
  if (!message || !payload.type) return { refused: { result: VerifyResult.MALFORMED } };
  // message was broadcasted in the future. Allow 120 sec clock sync
  if (now < timestamp - BROADCAST_CLOCK_SKEW_MS) {
    return { refused: { result: VerifyResult.MALFORMED, reason: 'VerifyBroadcast: Message from future, rejecting' } };
  }
  // broadcastedAt orders a node's announcements, removals and shutdowns against each other, so it
  // is held to the same bound: one dated ahead, or past any date, would outrank what the node says
  // after it. It is refused once the signature shows the node set it (MISDATED).
  let misdated = null;
  if (payload.broadcastedAt !== undefined) {
    const broadcastedAt = new Date(payload.broadcastedAt).getTime();
    if (!Number.isFinite(broadcastedAt)) misdated = 'VerifyBroadcast: broadcastedAt is not a date, rejecting';
    else if (now < broadcastedAt - BROADCAST_CLOCK_SKEW_MS) misdated = 'VerifyBroadcast: broadcastedAt from future, rejecting';
  }

  if (version === 2) {
    // Not counted against the relay: a node whose fluxd sees the upgrade active a
    // little sooner takes and passes one on.
    if (!versionTwo.inForce()) return { refused: { result: VerifyResult.VERSION_NOT_IN_FORCE, reason: 'VerifyBroadcast: version 2 is not in force yet' } };
    const checked = await checkVersion2BeforeSignature(broadcast, message);
    return checked.item ? { item: { ...checked.item, misdated } } : checked;
  }

  const { refused, proveAt } = await checkSignerListed(payload, pubKey);
  if (refused) return { refused };

  return {
    item: {
      messageToVerify: version + message + timestamp, pubKey, signature, signer: pubKey, proveAt, misdated,
    },
  };
}

/**
 * Whether one item's signature stands: a key's signature over a text, or a
 * runtime key's with the certificate that names its node.
 * @param {object} item
 * @returns {boolean|{runtimeKey: string, notAfter: number}}
 */
function verifySignatureInline(item) {
  if (item.cert) return certifiedSignature.check(item);
  return verificationHelper.verifyMessage(item.messageToVerify, item.pubKey, item.signature);
}

function verifySignaturesInline(items) {
  return items.map(verifySignatureInline);
}

/**
 * Whether a version 2 broadcast's certificate covers it, once its signature has
 * been checked: the broadcast's own time is not after the certificate's expiry.
 * A certificate checked now is remembered.
 * @param {object} item From checkVersion2BeforeSignature.
 * @param {boolean|{runtimeKey: string, notAfter: number}} signed What the check of its signature answered.
 * @returns {boolean}
 */
function certificateCovers(item, signed) {
  let { notAfter } = item;
  if (item.cert) {
    ({ notAfter } = signed);
    certificateMemory.sizeFor(networkStateService.nodeCount());
    certificateMemory.remember({
      cert: item.cert, from: item.from, nodeKey: signed.nodeKey, runtimeKey: signed.runtimeKey, notAfter, chainId: item.chainId,
    });
  }
  return item.timestamp <= notAfter * 1000;
}

/**
 * How many of `verdicts` came to each result, for the results that occur.
 * @param {Array<{result: string}>} verdicts As verifyBroadcasts answers.
 * @returns {Object<string, number>} By VerifyResult.
 */
function countResults(verdicts) {
  const counts = {};
  verdicts.forEach(({ result }) => { counts[result] = (counts[result] ?? 0) + 1; });
  return counts;
}

/**
 * Verify Flux broadcasts: that each speaks for a listed node, and that the node
 * signed it.
 *
 * A broadcast is refused by the cheapest check that can refuse it, so the checks
 * run cheapest first: its shape, then the node list (in memory), then its
 * signature, then anything that reads the database. A broadcast whose signature
 * fails never costs a database read.
 *
 * NODE_NOT_FOUND, MOVE_REFUSED, UNREADABLE and MISDATED are the refusals that do
 * not count against the peer that relayed the broadcast: the list is cached, and
 * can lag the chain, and the relay may have taken a move before the chain
 * contradicted it; UNREADABLE is this node's database not answering, which says
 * nothing of the broadcast; and a signed broadcastedAt is the signer's, which a
 * relay that does not check it passes on as sent.
 * @param {FluxNetworkMessage[]} broadcasts
 * @param {object} [options]
 * @param {function(object[]): (Array|Promise<Array>)} [options.verifySignatures]
 *   Whether each item's `signature` over `messageToVerify` is `pubKey`'s, in
 *   order; for an item with a `cert`, the runtime key that signed and the
 *   certificate's expiry (utils/certifiedSignature.js `check`), or false.
 *   Checked here, one by one, unless given: a batch passes a worker pool.
 * @returns {Promise<Array<{result: string, reason?: string}>>} A VerifyResult per
 *   broadcast, in order, and why when it was refused.
 */
async function verifyBroadcasts(broadcasts, { verifySignatures = verifySignaturesInline } = {}) {
  const now = Date.now();
  const verdicts = new Array(broadcasts.length);
  const unsigned = [];
  for (let i = 0; i < broadcasts.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { refused, item } = await checkBeforeSignature(broadcasts[i], now);
    if (refused) verdicts[i] = refused;
    else unsigned.push({ index: i, ...item });
  }

  const signed = await verifySignatures(unsigned);

  // The moves are judged together, so their waits for the explorer share one
  // RECORD_WAIT_MS however many a batch carries.
  await Promise.all(unsigned.map(async (item, i) => {
    const {
      index, signer, proveAt, misdated,
    } = item;
    if (!signed[i] || (typeof signer !== 'string' && !certificateCovers(item, signed[i]))) {
      verdicts[index] = { result: VerifyResult.BAD_SIGNATURE };
    } else if (misdated) {
      verdicts[index] = { result: VerifyResult.MISDATED, reason: misdated };
    } else {
      verdicts[index] = await proveMove(proveAt, signer);
    }
  }));
  verdicts.forEach((verdict, i) => fluxEventBus.count('broadcast:verified', `v${broadcasts[i]?.version === 2 ? 2 : 1}`, verdict.result));
  // Which of its node's listed keys certified each version 2 broadcast taken, by collateral.
  unsigned.forEach((item, i) => {
    if (!item.inForceKey || verdicts[item.index].result !== VerifyResult.OK) return;
    const nodeKey = item.cert ? signed[i].nodeKey : item.certifiedBy;
    fluxEventBus.count('broadcast:certifiedBy', item.signer.from, nodeKey === item.inForceKey ? 'inForce' : 'pending');
  });
  return verdicts;
}

/**
 * The listed node whose runtime key signed `text`, by the checks a version 2
 * broadcast is held to: `from` is a listed node's collateral; the signature is a
 * runtime key's; the certificate is the one this node remembers for that key,
 * or is signed by a node key the list shows for the collateral (nodeKeysOf); `time` is not
 * after the certificate's expiry. `listedAs` is asked of the node before any
 * signature work.
 * @param {{from: string, cert: string, signature: string}} signed
 * @param {string} text What the signature is over.
 * @param {number} [time] The signed thing's own time, ms; now where it has none.
 * @param {function(object): boolean} [listedAs] What else the list must show of the node.
 * @param {function(object[]): (Array|Promise<Array>)} [verifySignatures] As verifyBroadcasts takes it.
 * @returns {Promise<object|null>} The node as the list shows it, or null.
 */
async function certifiedSigner(
  { from, cert, signature },
  text,
  time = Date.now(),
  listedAs = () => true,
  verifySignatures = verifySignaturesInline,
) {
  if (!runtimeCertificate.parseCollateral(from) || !runtimeCertificate.parse(cert) || typeof signature !== 'string') return null;
  await networkStateService.waitStarted();
  const node = await networkStateService.getFluxnodeByCollateral(from);
  if (!node || !listedAs(node)) return null;

  const nodeKeys = nodeKeysOf(node);
  const chainId = daemonServiceMiscRpcs.getChainId();
  let certified = recallCertificate(cert, from, nodeKeys, chainId);
  const [signed] = await verifySignatures([certified
    ? { messageToVerify: text, pubKey: certified.runtimeKey, signature }
    : {
      messageToVerify: text, signature, from, cert, nodeKeys, chainId,
    }]);
  if (!signed) return null;
  if (!certified) {
    certified = signed;
    certificateMemory.sizeFor(networkStateService.nodeCount());
    certificateMemory.remember({
      cert, from, chainId, ...certified,
    });
  }
  return time <= certified.notAfter * 1000 ? node : null;
}

/**
 * Verify one Flux broadcast, as verifyBroadcasts does.
 * @param {FluxNetworkMessage} broadcast Flux network layer message containing public key, timestamp, signature and version.
 * @returns {Promise<string>} A VerifyResult.
 */
async function verifyFluxBroadcast(broadcast) {
  counter += 1;
  if (!lastUpdate) lastUpdate = process.hrtime.bigint();

  // log message rate every 1000 messages. As of 090725 - approx 1-2 MSG/s
  if (counter % 1000 === 0) {
    counter = 0;
    const nowHrtime = process.hrtime.bigint();
    const elapsed = Number(nowHrtime - lastUpdate) / 1000_000_000;
    const rate = 1000 / elapsed;
    // rounds to 2dp
    const rounded = Math.round((rate + Number.EPSILON) * 100) / 100;
    lastUpdate = nowHrtime;

    log.info(`Receiving broadcast message rate: ${rounded} MSG/s`);
  }

  const [{ result, reason }] = await verifyBroadcasts([broadcast]);
  if (reason) log.warn(reason);
  return result;
}

// A broadcast is taken while it is younger than this, by its signed timestamp.
const BROADCAST_ACCEPT_MS = 5 * 60 * 1000;
// A node passes a broadcast on only while it is younger than this: the accept window
// less the time a relayed copy takes to reach a peer and the two clocks may differ,
// so every copy relayed is inside the accept window of the peer it reaches.
const BROADCAST_RELAY_MS = 4 * 60 * 1000;

/**
 * Whether a broadcast is younger than `windowMs` by its signed timestamp.
 * @param {object} data The signed broadcast.
 * @param {number} now ms.
 * @param {number} windowMs
 * @returns {boolean}
 */
function broadcastYoungerThan(data, now, windowMs) {
  const { timestamp } = serviceHelper.ensureObject(data); // ms
  // A NUMBER, because the bound below is arithmetic on it. `timestamp + windowMs`
  // CONCATENATES for a string or an array, giving a figure orders of magnitude
  // beyond now, and every message of every age then reads as fresh - the check
  // inverted rather than loosened. The type is the sender's to choose and it
  // survives the signature: a broadcast is signed over version + message +
  // timestamp joined as text, where a number and its string are the same
  // preimage, so a captured message can be replayed for as long as it is held.
  if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
  return now < timestamp + windowMs;
}

/**
 * Whether a broadcast is young enough to take: within BROADCAST_ACCEPT_MS, or
 * `maxOld`. Logs one that is not.
 * @param {object} data The signed broadcast.
 * @param {number} currentTimeStamp ms; now when left out.
 * @param {number} maxOld ms.
 * @returns {boolean}
 */
function verifyTimestampInFluxBroadcast(data, currentTimeStamp, maxOld = BROADCAST_ACCEPT_MS) {
  const now = currentTimeStamp || Date.now();
  if (broadcastYoungerThan(data, now, maxOld)) return true;
  const { timestamp } = serviceHelper.ensureObject(data);
  log.warn(`Unable to verify message. Timestamp ${timestamp} is too old: ${Math.round((now - timestamp) / 1_000)}s, Max: ${maxOld / 1_000}`);
  return false;
}

/**
 * Whether this node may pass a broadcast on: younger than BROADCAST_RELAY_MS.
 * @param {object} data The signed broadcast.
 * @param {number} [now] ms.
 * @returns {boolean}
 */
function mayRelay(data, now = Date.now()) {
  return broadcastYoungerThan(data, now, BROADCAST_RELAY_MS);
}

/**
 * To verify original Flux broadcast. Extends verifyFluxBroadcast by not allowing request older than 5 mins.
 * @param {object} data Data.
 * @param {object[]} obtainedFluxNodeList List of FluxNodes.
 * @param {number} currentTimeStamp Current timestamp.
 * @returns {Promise<boolean>} False unless message is successfully verified.
 */
async function verifyOriginalFluxBroadcast(data, currentTimeStamp) {
  const timeStampOK = verifyTimestampInFluxBroadcast(data, currentTimeStamp);
  if (timeStampOK) {
    return verifyFluxBroadcast(data);
  }
  return VerifyResult.MALFORMED;
}

module.exports = {
  countResults,
  moveSignerCollateral,
  BROADCAST_CLOCK_SKEW_MS,
  collateralAt,
  VerifyResult,
  getNodeCount,
  BROADCAST_ACCEPT_MS,
  BROADCAST_RELAY_MS,
  verifyTimestampInFluxBroadcast,
  mayRelay,
  verifyOriginalFluxBroadcast,
  deterministicFluxList,
  socketAddressInFluxList,
  getFluxnodeFromFluxList,
  verifyBroadcasts,
  certifiedSigner,
  verifyFluxBroadcast,
};
