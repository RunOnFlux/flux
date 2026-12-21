// Who may open a temporary connection to this node.
//
// A node missing an app message asks a few nodes it holds no connection to for it, each
// over a connection that carries the one question and is closed. The dialling node says so
// in its upgrade request, with a proof that a listed node dials: its purpose, the
// collateral of the node it is for, and when it was signed, under the node's signature.
//
// The node dialled judges the proof before it completes the handshake, so a connection it
// does not admit is never held. The checks run cheapest first, and the signature is checked
// in the verify workers, at most CHECKS_MAX at once.
//
// A proof is good at the one node it names, for PROOF_WINDOW_MS either side of its time. One
// copied off the wire opens connections there under its signer's name only, and those are the
// first closed when this node holds as many as it may (FluxPeerManager).
//
// FluxOS releases that know no temporary connection ignore both headers and hold the
// connection as a peer's.

const config = require('config');
const log = require('../lib/log');
const serviceHelper = require('./serviceHelper');
const fluxCommunicationUtils = require('./fluxCommunicationUtils');
const networkStateService = require('./networkStateService');
const { nodeSigner, signedRequestTo } = require('./utils/nodeSigner');
const ownCollateral = require('./utils/ownCollateral');
const verifyPool = require('./utils/verifyPool');
const { peerManager } = require('./utils/peerState');
const { callerAddress } = require('./utils/apiSocket');
const { DEFAULT_API_PORT } = require('./utils/socketAddressUtils');
const fluxEventBus = require('./utils/fluxEventBus');

const PROOF_HEADER = 'x-flux-ephemeral-proof';
// What the signature is for, so it is good for nothing else a node signs.
const PROOF_PURPOSE = 'fluxnodeTemporaryQuestion';
const PROOF_WINDOW_MS = fluxCommunicationUtils.BROADCAST_CLOCK_SKEW_MS;
const CHECKS_MAX = 16;
const allowedPorts = new Set(config.server.allowedPorts);

const FORBIDDEN = { status: 403, message: 'Forbidden' };
const UNAVAILABLE = { status: 503, message: 'Service Unavailable' };

let checksRunning = 0;

/**
 * The proof this node sends to open a temporary connection to a listed node.
 * @param {string} socketAddress ip:port of the node dialled.
 * @returns {Promise<string|null>} The header's value; null when this node cannot sign as
 *   itself, or the list shows no node there.
 */
async function proofFor(socketAddress) {
  const signer = await nodeSigner();
  if (!signer) return null;
  const to = await fluxCommunicationUtils.collateralAt(socketAddress);
  if (!to) return null;
  const proof = await signedRequestTo(signer, socketAddress, { purpose: PROOF_PURPOSE, to, at: Date.now() });
  return proof ? Buffer.from(JSON.stringify(proof)).toString('base64url') : null;
}

function readProof(header) {
  if (typeof header !== 'string') return null;
  try {
    const proof = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    return proof && typeof proof === 'object' ? proof : null;
  } catch {
    return null;
  }
}

/**
 * The listed node that signed a proof, by the name it signs under.
 * @param {object} proof
 * @returns {Promise<string|null>} Null when no listed node signed it.
 */
async function signerOf(proof) {
  const { signature, ...body } = proof;
  if (typeof signature !== 'string') return null;
  const messageToVerify = JSON.stringify(body);
  const verifySignatures = (items) => verifyPool.verify(items);
  if (proof.pubKey === undefined && proof.version === 2) {
    const node = await fluxCommunicationUtils.certifiedSigner(proof, messageToVerify, Date.now(), undefined, verifySignatures);
    return node ? `collateral:${proof.from}` : null;
  }
  if (typeof proof.pubKey !== 'string' || !await networkStateService.pubkeyInNetworkState(proof.pubKey)) return null;
  const [signed] = await verifySignatures([{ messageToVerify, pubKey: proof.pubKey, signature }]);
  return signed === true ? `key:${proof.pubKey}` : null;
}

function refuse(answer, reason, detail) {
  fluxEventBus.count('peers:ephemeralAdmission', reason);
  log.info(`Temporary connection refused: ${detail}`);
  return { ...answer, reason };
}

/**
 * Whether a temporary connection may open. One that may is recorded with the peer manager,
 * which holds none it has no record of.
 * @param {import('node:http').IncomingMessage} request The upgrade request.
 * @param {string} [port] The API port its path names.
 * @returns {Promise<{status: number, message: string, reason: string}|null>} Null to admit it.
 */
async function admit(request, port = String(DEFAULT_API_PORT)) {
  const ip = (callerAddress(request) || '').replace('::ffff:', '');
  const from = `${ip}:${port}`;
  if (!allowedPorts.has(Number(port)) || String(Number(port)) !== port) return refuse(FORBIDDEN, 'port-not-allowed', `${from} names a port no node serves on`);
  if (!ip || serviceHelper.isNonRoutableAddress(ip)) return refuse(FORBIDDEN, 'address-not-routable', `${from} is no routable address`);

  const proof = readProof(request.headers[PROOF_HEADER]);
  if (!proof || proof.purpose !== PROOF_PURPOSE) return refuse(FORBIDDEN, 'no-proof', `${from} sent no proof of who it is`);
  if (!ownCollateral.isFor(proof.to)) return refuse(FORBIDDEN, 'not-for-this-node', `${from} sent a proof for another node`);
  if (!Number.isFinite(proof.at)) return refuse(FORBIDDEN, 'no-proof', `${from} sent a proof with no time`);
  const apartMs = Math.abs(Date.now() - proof.at);
  if (apartMs > PROOF_WINDOW_MS) return refuse(FORBIDDEN, 'proof-time', `${from} sent a proof signed ${Math.round(apartMs / 1000)} s from this node's clock`);

  if (checksRunning >= CHECKS_MAX) return refuse(UNAVAILABLE, 'busy', `${from} came while ${CHECKS_MAX} proofs are checked`);
  checksRunning += 1;
  let signer;
  try {
    signer = await signerOf(proof);
  } finally {
    checksRunning -= 1;
  }
  if (!signer) return refuse(FORBIDDEN, 'unproven', `${from} did not prove it is a listed node`);
  if (!peerManager.acceptingConnections) return refuse(UNAVAILABLE, 'node-not-accepting-connections', `${from} came as this node stopped taking connections`);

  fluxEventBus.count('peers:ephemeralAdmission', 'admitted');
  peerManager.ephemeralAdmitted(request, signer);
  return null;
}

module.exports = { proofFor, admit, PROOF_HEADER, CHECKS_MAX };
