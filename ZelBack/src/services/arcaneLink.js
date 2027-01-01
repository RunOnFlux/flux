// Authenticated Arcane links.
//
// A link between two Arcane nodes derives a secret only the two of them can
// compute, and is authenticated once each has proved it holds that secret. A
// legacy node cannot compute it, so it cannot authenticate; a node relaying the
// handshake between two Arcane nodes cannot compute it either, and anything it
// injects fails the MAC.
//
// On each new socket, both directions:
//   1. each side sends `fluxlinknonce` {nonce}, a fresh 32-byte nonce in a signed
//      envelope. dispatchFluxMessage has checked the signature, and that the key
//      is listed, before the handler runs. A fluxbench call is made only for a
//      key listed at the socket's address, or one this node has heard move there
//      (listedHere), so one key holds a handshake budget only on the addresses
//      its nodes hold;
//   2. each side derives the secret as fluxbench's node-auth encryption of a
//      digest of both nonces, both node keys and both IPs - its own listed IP and
//      the IP the socket comes from. A relay sits on a third IP, so the two ends
//      it joins derive different secrets;
//   3. each side sends `fluxlinkconfirm` {mac}, a MAC under its own direction's
//      key, and the link is authenticated when the peer's checks out.
//
// Everything a handshake sends is signed by the signer its nonce went under. The
// peer takes a confirm from no other name, and a node's name changes at the block
// it begins signing in version 2.
//
// From then on FluxPeerSocket MACs and numbers every text frame on the link
// under the sender's key, and marks what arrives under a valid MAC and a number
// past the last it took (arrivedAuthenticated).
//
// The secret never leaves the node, and nothing is cached: a new socket derives
// afresh, so no address can carry another connection's trust.
//
// A link refused because its key was not yet known at the socket's address
// (notListedHere) is handshaken again on the same socket once it is: when this
// node takes a move of that key to that address, or its node list shows it
// there. The connection carries traffic unauthenticated meanwhile, and its
// frames are MAC'd from the moment the new handshake authenticates. A peer
// whose link has not authenticated takes a fresh nonce on a joined socket as
// the start of a new handshake; an authenticated link is never handshaken
// again.
//
// Every link that fails for a reason that can pass is handshaken again on its own
// schedule (linkRetryDelaysMs), whatever other links the node holds. Either end
// may begin, and a handshake the peer begins stands for this end's next one. After
// linkRetryDelaysMs.length handshakes that did not authenticate the connection is
// left unauthenticated, and only the peer's own nonce starts another. While this
// node itself cannot take part (no key, or a fluxbench that does not answer) it
// sends nothing and looks again on the same schedule without end. A legacy node
// does not advertise the capability, so it has no link and none of this.

const crypto = require('node:crypto');
const config = require('config');
const log = require('../lib/log');
const benchmarkService = require('./benchmarkService');
const fluxEventBus = require('./utils/fluxEventBus');
const networkStateService = require('./networkStateService');
const { peerManager } = require('./utils/peerState');
const { normalizeSocketAddress } = require('./utils/socketAddressUtils');
const { sendSignedMessage } = require('./fluxCommunicationMessagesSender');
const { signerName } = require('./utils/fluxBroadcastHelper');
const { nodeSigner } = require('./utils/nodeSigner');
const peerCodec = require('./utils/peerCodec');
const linkCrypto = require('./utils/linkCrypto');

const isArcane = Boolean(process.env.FLUXOS_PATH);

const { CAPABILITY, NONCE_TYPE, CONFIRM_TYPE } = linkCrypto;

const FAILURE = Object.freeze({
  // The peer's nonce is this node's own: a reflected handshake.
  REFLECTED: 'reflected',
  MALFORMED: 'malformed',
  // The confirm is signed by a key other than the one the nonce came under.
  KEY_CHANGED: 'keyChanged',
  // This node cannot read its own node key.
  NO_KEY: 'noKey',
  BUDGET: 'budget',
  BUSY: 'busy',
  FLUXBENCH: 'fluxbench',
  // The peer did not prove the secret.
  CONFIRM: 'confirm',
  // The peer's own handshake failed, and it said so.
  PEER_GAVE_UP: 'peerGaveUp',
  // The key is not listed at the socket's address, and no move of it there
  // has been taken.
  NOT_LISTED_HERE: 'notListedHere',
  // A handshake was not answered in linkHandshakeDeadlineMs.
  TIMEOUT: 'timeout',
  // The peer signs in a version this node does not take yet.
  NOT_YET: 'notYet',
});

// The failures that are the peer's doing, and so back its IP off.
const BACKS_OFF = new Set([FAILURE.REFLECTED, FAILURE.MALFORMED, FAILURE.KEY_CHANGED, FAILURE.CONFIRM]);

// The failures that are this node's own: no handshake is begun until they have passed.
const OWN = new Set([FAILURE.NO_KEY, FAILURE.FLUXBENCH]);

// The failures that can pass, and so are tried again. A peer that did not prove the
// secret is not, and one not listed here is when the list or a move shows it.
const RETRIED = new Set([...OWN, FAILURE.BUDGET, FAILURE.BUSY, FAILURE.PEER_GAVE_UP, FAILURE.TIMEOUT, FAILURE.NOT_YET]);

// What fluxbench is asked to see whether it answers the node-auth identity.
const FLUXBENCH_PROBE = 'arcaneLink fluxbench probe';

// Per peer IP: { windowStart, count, backoffUntil }. Entries are made only for
// a peer whose nonce arrived under a listed key, so the map is bounded by the
// node list.
const handshakesByIp = new Map();

let nodeAuthCallsInFlight = 0;
const nodeAuthCallQueue = [];

// Moves this node has taken, by the normalized address moved to: { signer,
// validTill }. Each is a verified move of a listed node, kept for as long as
// the move itself is valid.
const movesTaken = new Map();

/**
 * Whether a handshake with a peer at `ip` may cost a fluxbench call now, and
 * counts it when it may.
 * @param {string} ip
 * @param {number} now
 * @returns {boolean}
 */
function admitHandshake(ip, now) {
  const { linkHandshakesPerIp, linkHandshakeWindowMs } = config.fluxapps;
  let entry = handshakesByIp.get(ip);
  if (!entry || now - entry.windowStart >= linkHandshakeWindowMs) {
    entry = { windowStart: now, count: 0, backoffUntil: entry?.backoffUntil ?? 0 };
    handshakesByIp.set(ip, entry);
  }
  if (now < entry.backoffUntil || entry.count >= linkHandshakesPerIp) return false;
  entry.count += 1;
  return true;
}

/**
 * Whether the node `signer` names is listed at the peer's socket address, or has
 * been taken as moved there.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @param {string} signer What the peer's frames sign under (utils/fluxBroadcastHelper.js `signerName`).
 * @returns {Promise<boolean>}
 */
async function listedHere(peer, signer) {
  const address = normalizeSocketAddress(peer.key);
  const node = await networkStateService.getFluxnodeBySocketAddress(address);
  if (node && signer === (signer.includes(':') ? `${node.txhash}:${Number(node.outidx)}` : node.pubkey)) return true;
  const move = movesTaken.get(address);
  return Boolean(move && move.signer === signer && move.validTill > Date.now());
}

function backOff(ip, now) {
  const entry = handshakesByIp.get(ip) ?? { windowStart: now, count: 0, backoffUntil: 0 };
  entry.backoffUntil = now + config.fluxapps.linkHandshakeBackoffMs;
  handshakesByIp.set(ip, entry);
}

/**
 * Run `call` under the global cap on concurrent node-auth fluxbench calls, so a
 * reconnect flood never starves fluxbench's benchmarks and confirmation
 * signing. Over the cap the call waits; past the queue it is not made.
 * @param {function(): Promise<*>} call
 * @returns {Promise<{ran: boolean, result?: *}>}
 */
async function withNodeAuthSlot(call) {
  const { nodeAuthCallsConcurrent, nodeAuthCallsQueued } = config.fluxapps;
  if (nodeAuthCallsInFlight >= nodeAuthCallsConcurrent) {
    if (nodeAuthCallQueue.length >= nodeAuthCallsQueued) return { ran: false };
    await new Promise((resolve) => { nodeAuthCallQueue.push(resolve); });
  }
  nodeAuthCallsInFlight += 1;
  try {
    return { ran: true, result: await call() };
  } finally {
    nodeAuthCallsInFlight -= 1;
    const next = nodeAuthCallQueue.shift();
    if (next) next();
  }
}

function sendLinkFrame(data, peer, link) {
  return sendSignedMessage(data, peer, { encode: peerCodec.encodeLinkFrame, signer: link.signer });
}

function isLive(peer, link) {
  return peer.link === link && peer.isAlive;
}

/**
 * Handshake `peer` again after the next wait of its schedule, where its link failed
 * for a reason that can pass and the schedule is not over.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 */
function scheduleRetry(peer) {
  const { linkRetryDelaysMs } = config.fluxapps;
  const reason = peer.link.failed;
  const retry = peer.linkRetry;
  clearTimeout(retry.timer);
  if (!peer.isAlive || !RETRIED.has(reason)) return;
  if (!OWN.has(reason) && retry.handshakes >= linkRetryDelaysMs.length) return;
  const wait = linkRetryDelaysMs[Math.min(retry.waits, linkRetryDelaysMs.length - 1)];
  retry.waits += 1;
  // Spread by a quarter either way, so links that failed together are not tried together.
  // eslint-disable-next-line no-use-before-define
  retry.timer = setTimeout(() => retryLink(peer).catch((error) => log.error(error)), wait * (0.75 + Math.random() / 2));
  retry.timer.unref();
}

function fail(peer, link, reason) {
  if (link.authenticated || link.failed) return;
  link.failed = reason;
  link.settle();
  scheduleRetry(peer);
  if (BACKS_OFF.has(reason)) backOff(peer.ip, Date.now());
  log.warn(`arcaneLink - link with ${peer.key} not authenticated: ${reason}`);
  fluxEventBus.publish('peers:linkFailed', {
    ip: peer.ip, port: peer.port, connectionId: peer.connectionId, reason,
  });
  // A handshake settles at both ends together: a confirm with no MAC tells the
  // peer this end will not authenticate, so it settles now rather than at its
  // deadline. It names the peer's last nonce, so it speaks for that handshake alone;
  // the nonce may have come before this link, from a peer that waits on it still and
  // would answer every later one under it. Unsent when this node cannot sign, when
  // the peer gave up first, or when the peer sent no nonce to name, which leaves the
  // peer to its deadline.
  const nonce = peer.linkRetry.peerNonce;
  if (reason !== FAILURE.NO_KEY && reason !== FAILURE.PEER_GAVE_UP && linkCrypto.isHex32(nonce)) {
    link.ready.then(() => sendLinkFrame({
      type: CONFIRM_TYPE, version: 1, mac: null, nonce,
    }, peer, link)).catch((error) => log.error(error));
  }
}

/**
 * A peer's nonce in a version this node does not take yet, as where the peer saw an
 * upgrade first: this end tells it no, and tries again on the link's schedule. The
 * nonce is not verified, and says nothing but which handshake the no is for.
 * @param {object} msg
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @returns {Promise<void>}
 */
async function refuseUnread(msg, peer) {
  const { link } = peer;
  if (!link || link.authenticated || link.peerNonce || !linkCrypto.isHex32(msg.data?.nonce)) return;
  // eslint-disable-next-line no-param-reassign
  peer.linkRetry.peerNonce = msg.data.nonce;
  // After this end's own nonce, without which the peer takes no answer.
  await link.ready;
  if (isLive(peer, link)) fail(peer, link, FAILURE.NOT_YET);
}

/**
 * The peer's handshake failed. A link not yet authenticated settles
 * unauthenticated; one that had authenticated stops being so, since its peer no
 * longer takes what is MAC'd on it.
 * @param {object} peer
 * @param {object} link
 */
function peerGaveUp(peer, link) {
  if (!link.authenticated) {
    fail(peer, link, FAILURE.PEER_GAVE_UP);
    return;
  }
  link.authenticated = false;
  link.failed = FAILURE.PEER_GAVE_UP;
  scheduleRetry(peer);
  log.warn(`arcaneLink - link with ${peer.key} no longer authenticated: ${FAILURE.PEER_GAVE_UP}`);
  fluxEventBus.publish('peers:linkFailed', {
    ip: peer.ip, port: peer.port, connectionId: peer.connectionId, reason: FAILURE.PEER_GAVE_UP,
  });
  peerManager.noteAuthenticatedLinkLost(peer.key);
}

function checkConfirm(peer, link) {
  const { mac, signer } = link.peerConfirm;
  if (signer !== link.peerSigner) {
    fail(peer, link, FAILURE.KEY_CHANGED);
    return;
  }
  if (!linkCrypto.confirmVerifies(link.recvKey, mac)) {
    fail(peer, link, FAILURE.CONFIRM);
    return;
  }
  link.authenticated = true;
  link.settle();
  peer.linkRetry = newRetry();
  log.info(`arcaneLink - link with ${peer.key} authenticated`);
  fluxEventBus.publish('peers:linkAuthenticated', {
    ip: peer.ip, port: peer.port, connectionId: peer.connectionId, joined: !peer.handshaking,
  });
  // A connection that joined before its link authenticated is counted now.
  if (!peer.handshaking) peerManager.noteAuthenticatedLinkGained(peer.key);
}

async function deriveKeys(peer, link) {
  if (!await listedHere(peer, link.peerSigner)) {
    fail(peer, link, FAILURE.NOT_LISTED_HERE);
    return;
  }
  if (!isLive(peer, link) || link.failed) return;
  if (!link.admitted && !admitHandshake(peer.ip, Date.now())) {
    fail(peer, link, FAILURE.BUDGET);
    return;
  }
  const { ran, result: secret } = await withNodeAuthSlot(() => benchmarkService.nodeAuthEncrypt(linkCrypto.transcript(link)));
  if (!isLive(peer, link)) return;
  if (!ran) {
    fail(peer, link, FAILURE.BUSY);
    return;
  }
  if (!secret) {
    fail(peer, link, FAILURE.FLUXBENCH);
    return;
  }
  Object.assign(link, linkCrypto.directionKeys(secret, link.localNonce, link.peerNonce));
  await sendLinkFrame({ type: CONFIRM_TYPE, version: 1, mac: linkCrypto.confirmMac(link.sendKey) }, peer, link);
  if (link.peerConfirm) checkConfirm(peer, link);
}

/**
 * A link's schedule at its start: the waits taken, the handshakes begun after the
 * first, and the last nonce of the peer's to arrive, read or not.
 */
function newRetry() {
  return {
    waits: 0, handshakes: 0, timer: null, peerNonce: null,
  };
}

/**
 * Send this end's nonce, and fail the link if it has not settled in
 * linkHandshakeDeadlineMs.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @param {object} link
 */
function begin(peer, link) {
  clearTimeout(peer.linkRetry.timer);
  const deadline = setTimeout(() => {
    if (isLive(peer, link)) fail(peer, link, FAILURE.TIMEOUT);
  }, config.fluxapps.linkHandshakeDeadlineMs);
  const { settle } = link;
  link.settle = () => { clearTimeout(deadline); settle(); };
  link.ready = (async () => {
    // Kept where the nonce is sent again: the peer may hold it under this name already.
    link.signer ??= await nodeSigner();
    if (!link.signer) {
      fail(peer, link, FAILURE.NO_KEY);
      return;
    }
    link.localSigner = signerName(link.signer);
    await sendLinkFrame({ type: NONCE_TYPE, version: 1, nonce: link.localNonce }, peer, link);
  })().catch((error) => log.error(error));
}

/**
 * A fresh handshake on `peer`, replacing any link it held, with its nonce sent.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @param {string} ownAddress
 * @returns {{link: object, settled: Promise<void>}}
 */
function openLink(peer, ownAddress) {
  const link = {
    localNonce: crypto.randomBytes(32).toString('hex'),
    localIp: ownAddress.split(':')[0],
    // What signs everything this handshake sends, and the name it signs under.
    signer: null,
    localSigner: null,
    peerIp: peer.ip,
    peerNonce: null,
    peerSigner: null,
    peerConfirm: null,
    sendKey: null,
    recvKey: null,
    // The number of the next frame this end seals, and of the last it took.
    sendNumber: 0,
    recvNumber: -1,
    authenticated: false,
    failed: null,
    // Counted against the peer IP's handshake budget already.
    admitted: false,
    ready: null,
    settle: null,
  };
  const settled = new Promise((resolve) => { link.settle = resolve; });
  peer.link = link;
  begin(peer, link);
  return { link, settled };
}

/**
 * Open the handshake on a new connection. FluxPeerManager calls this before the
 * connection joins the peer set, and joins it when the answer settles.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @returns {Promise<void>|null} Settles when the link authenticates or fails;
 *   null when no handshake applies: this node is not Arcane, does not know its
 *   own address, or the peer does not advertise the capability.
 */
function startLink(peer) {
  if (!isArcane || peer.link || !peer.remoteCapabilities.has(CAPABILITY)) return null;
  const ownAddress = peerManager.getOwnSocketAddress();
  if (!ownAddress) return null;
  peer.linkRetry = newRetry();
  return openLink(peer, ownAddress).settled;
}

/**
 * Whether a connection can be handshaken again: it has joined, and its link
 * failed. A failed link never authenticated, or stopped being authenticated
 * when its peer gave up on it.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @returns {boolean}
 */
function mayRestart(peer) {
  return isArcane && Boolean(peer.link?.failed) && !peer.handshaking && peer.isAlive
    && Boolean(peerManager.getOwnSocketAddress());
}

/**
 * Handshake a connection mayRestart allows again, on the same socket.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @returns {object} The new link.
 */
function restartLink(peer) {
  peer.linkRetry.handshakes += 1;
  return openLink(peer, peerManager.getOwnSocketAddress()).link;
}

/**
 * A wait of the schedule is over: handshake the connection again, or wait on while
 * the reason is this node's own and has not passed.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @returns {Promise<void>}
 */
async function retryLink(peer) {
  const { link } = peer;
  const passed = async () => {
    if (link.failed === FAILURE.NO_KEY) return Boolean(await nodeSigner());
    if (link.failed !== FAILURE.FLUXBENCH) return true;
    return Boolean((await withNodeAuthSlot(() => benchmarkService.nodeAuthEncrypt(FLUXBENCH_PROBE))).result);
  };
  const ready = await passed().catch(() => false);
  // The peer began one meanwhile, or the connection closed.
  if (peer.link !== link || !peer.isAlive) return;
  if (ready && mayRestart(peer)) restartLink(peer);
  else scheduleRetry(peer);
}

/**
 * Handshake again each joined connection refused as notListedHere whose key is
 * now listed at its address, or taken as moved there.
 * @param {string} [address] Only the connections at this socket address.
 * @returns {Promise<void>}
 */
async function relinkListed(address) {
  const due = peerManager.getUnauthenticatedPeers().filter((peer) => peer.link?.failed === FAILURE.NOT_LISTED_HERE
    && (!address || normalizeSocketAddress(peer.key) === address));
  await Promise.all(due.map(async (peer) => {
    const { link } = peer;
    if (!await listedHere(peer, link.peerSigner)) return;
    if (mayRestart(peer)) restartLink(peer);
  }));
}

/**
 * A move this node has taken: the node `signer` names is now at `newIP`.
 * Its links refused there for want of a listing are handshaken again.
 * @param {string} newIP The socket address moved to.
 * @param {string} signer The move's verified signer (utils/fluxBroadcastHelper.js `signerName`).
 * @param {number} validTill When the move stops being valid (ms).
 * @returns {Promise<void>}
 */
async function noteMoveTaken(newIP, signer, validTill) {
  if (!isArcane) return;
  const now = Date.now();
  movesTaken.forEach((move, address) => { if (move.validTill <= now) movesTaken.delete(address); });
  const address = normalizeSocketAddress(newIP);
  if (!address || validTill <= now) return;
  movesTaken.set(address, { signer, validTill });
  await relinkListed(address);
}

if (isArcane) {
  networkStateService.onUpdated(() => { relinkListed().catch((error) => log.error(error)); });
}

/**
 * A peer's nonce. A link takes one. A later one starts a new handshake where
 * mayRestart allows, counted against the peer IP's handshake budget when it
 * starts, and is ignored otherwise or past the budget. The first to reach a link
 * that timed out without one takes that handshake up again.
 * @param {object} msg Verified envelope.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 */
async function handleNonce(msg, peer) {
  let { link } = peer;
  if (!link) return;
  const nonce = msg.data?.nonce;
  // One this link has taken already begins nothing: the peer sent it again for an end that had not.
  if (link.peerNonce && nonce === link.peerNonce) return;
  if (link.peerNonce || link.failed) {
    if (!mayRestart(peer) || !admitHandshake(peer.ip, Date.now())) return;
    if (link.failed === FAILURE.TIMEOUT && !link.peerNonce) {
      // The peer's first word on this link. It may hold this end's nonce already, and
      // answer that one: the handshake goes on under it, and it is sent again for a
      // peer that does not.
      link.failed = null;
      peer.linkRetry.handshakes += 1;
      begin(peer, link);
    } else {
      link = restartLink(peer);
    }
    link.admitted = true;
  }
  link.peerNonce = typeof nonce === 'string' ? nonce : '';
  peer.linkRetry.peerNonce = link.peerNonce;
  link.peerSigner = signerName(msg);
  if (!linkCrypto.isHex32(link.peerNonce)) {
    fail(peer, link, FAILURE.MALFORMED);
    return;
  }
  if (link.peerNonce === link.localNonce) {
    fail(peer, link, FAILURE.REFLECTED);
    return;
  }
  await link.ready;
  if (link.failed || !isLive(peer, link)) return;
  await deriveKeys(peer, link);
}

/**
 * A peer's proof that it derived the secret, one per link; or, with no MAC and
 * this link's nonce, its word that its own handshake failed. A peer sends its confirm after its
 * nonce, so a link takes one only once it holds the peer's nonce: a confirm
 * that arrives before it belongs to a handshake this link replaced.
 * @param {object} msg Verified envelope.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 */
function handleConfirm(msg, peer) {
  const { link } = peer;
  if (!link || link.failed || !link.peerNonce) return;
  if (msg.data?.mac === null) {
    if (signerName(msg) === link.peerSigner && msg.data.nonce === link.localNonce) peerGaveUp(peer, link);
    return;
  }
  if (link.peerConfirm) return;
  link.peerConfirm = { mac: msg.data?.mac, signer: signerName(msg) };
  if (link.recvKey) checkConfirm(peer, link);
}

/**
 * Whether a peer's link has authenticated as Arcane.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @returns {boolean}
 */
function isAuthenticated(peer) {
  return Boolean(peer?.link?.authenticated);
}

/** Test seam: forget every per-IP budget, the call queue and the moves taken. */
function resetState() {
  handshakesByIp.clear();
  movesTaken.clear();
  nodeAuthCallsInFlight = 0;
  nodeAuthCallQueue.length = 0;
}

module.exports = {
  CAPABILITY,
  NONCE_TYPE,
  CONFIRM_TYPE,
  FAILURE,
  startLink,
  noteMoveTaken,
  handleNonce,
  refuseUnread,
  handleConfirm,
  isAuthenticated,
  resetState,
};
