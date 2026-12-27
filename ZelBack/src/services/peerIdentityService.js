/**
 * Which Flux node answers when this node dials an address.
 *
 * Every node-to-node call is made to an address, and every answer is acted on as
 * that address's answer. Nothing on the wire says so. A router that forwards by
 * port alone - for traffic leaving the network as well as arriving - sends a call
 * for another node's address to a machine behind the same router, and that
 * machine answers in good faith: it holds no such app, its syncthing is this other
 * device, it is not running that component. Each answer is true of the node that
 * gave it and false of the address it is filed under.
 *
 * The answer here is signed by the node that gives it, over the address it holds
 * and a challenge only this call carries, and it is accepted as the dialled
 * address's answer only when the key that signed it is the one the deterministic
 * list holds at that address.
 *
 * A caller also introduces itself: the ask carries its own identity, signed for
 * the node it is asking. A node whose outgoing calls are redirected cannot learn
 * who its partners are by asking them, but its incoming calls arrive intact, and
 * a partner that asks it who it is has told it who the partner is.
 */

const crypto = require('node:crypto');
const axios = require('axios');
const config = require('config');
const log = require('../lib/log');
const messageHelper = require('./messageHelper');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const fluxCommunicationUtils = require('./fluxCommunicationUtils');
const verificationHelper = require('./verificationHelper');
const syncthingService = require('./syncthingService');
const fluxEventBus = require('./utils/fluxEventBus');
const nodeSigner = require('./utils/nodeSigner');
const certifiedSignature = require('./utils/certifiedSignature');
const { MAX_APP_NAME_LENGTH, MAX_COMPONENT_NAME_LENGTH, MAX_APP_COMPONENTS } = require('./utils/appConstants');
const {
  extractIp, extractPort, normalizeSocketAddress, socketAddressesMatch,
} = require('./utils/socketAddressUtils');

/**
 * Names what the signature is over. The node's key signs other messages too,
 * and each of those is verified by rebuilding the signed text from the fields a
 * message carries. An identity answer carries none of their required fields -
 * no `target`, no `timestamp`, no `ports` - so no verifier of another kind can
 * accept one, and this field keeps it that way for any kind added later.
 */
const IDENTITY_PURPOSE = 'fluxnodeIdentity';

/**
 * Names what an introduction's signature is over. Its time and recipient are
 * `issuedAt` and `recipient`, never `timestamp` and `target`, which the verifiers
 * of node-to-node asks read - so an introduction cannot stand in for one.
 */
const INTRODUCTION_PURPOSE = 'fluxnodeIntroduction';

/**
 * Names what a signed answer to one question is over, so an answer to one
 * question cannot be read as an answer to another, or as an identity.
 */
const AnswerPurpose = Object.freeze({
  HELD_COMPONENTS: 'fluxnodeHeldComponents',
  PROMOTED_FOLDERS: 'fluxnodePromotedFolders',
  FOLDER_RECORDS: 'fluxnodeFolderRecords',
  UPDATE_STATE: 'fluxnodeUpdateState',
});

/**
 * The challenge a caller sends, and the only caller-chosen text a node signs
 * here. Fixed shape so the signed message cannot be steered into anything but a
 * fresh random value.
 */
const CHALLENGE_PATTERN = /^[0-9a-f]{32}$/;

const IdentityVerdict = Object.freeze({
  // Signed by the node the deterministic list holds at the dialled address.
  VERIFIED: 'verified',
  // Signed by a listed node, and not the one listed at the dialled address.
  // Proof that the call reached another node: nothing but that node's key could
  // have produced the signature over this call's challenge.
  MISROUTED: 'misrouted',
  // An answer that proves nothing either way: a peer without the endpoint, one
  // that could not sign, an address the list does not yet hold.
  UNVERIFIABLE: 'unverifiable',
  // No answer at all.
  UNREACHABLE: 'unreachable',
  // Up, and not knowing its collateral while boot waits for fluxd.
  STARTING: 'starting',
  // Up, and not knowing its collateral after boot stopped waiting for fluxd.
  OUT_OF_SERVICE: 'outOfService',
});

const TIMEOUT_MS = config.fluxapps.peerIdentityTimeoutMs ?? 5 * 1000;

// How long each verdict is reused. Who a verified address is changes only when it
// changes hands, and a peer whose syncthing device changes says so (acceptIntroduction),
// so it is held longest. A misroute is rechecked soon,
// because the fault is on this node's side and its operator is expected to fix
// it. A peer too old to answer is not asked again every pass. Silence is held
// only briefly: long enough that a pass reaching one dead peer from several
// folders pays its timeout once.
const TTL_MS = Object.freeze({
  [IdentityVerdict.VERIFIED]: config.fluxapps.peerIdentityVerifiedTtlMs ?? 30 * 60 * 1000,
  [IdentityVerdict.MISROUTED]: config.fluxapps.peerIdentityMisroutedTtlMs ?? 2 * 60 * 1000,
  [IdentityVerdict.UNVERIFIABLE]: config.fluxapps.peerIdentityUnverifiableTtlMs ?? 10 * 60 * 1000,
  [IdentityVerdict.UNREACHABLE]: config.fluxapps.peerIdentityUnreachableTtlMs ?? 60 * 1000,
});

// How long an introduction is relied on. A partner introduces itself each time
// it verifies this node, which is once per verified TTL, so twice that spans one
// missed introduction.
const INTRODUCTION_TTL_MS = config.fluxapps.peerIdentityIntroductionTtlMs ?? 60 * 60 * 1000;

// How old an introduction may be when it arrives. It is signed for the call that
// carries it, so any delay beyond a request's own is a recording.
const INTRODUCTION_VALIDITY_MS = 60 * 1000;

// An identity answer is a few hundred bytes. Bounded because this address is
// only as trustworthy as whatever is answering on it.
const MAX_ANSWER_BYTES = 16 * 1024;

// A signed answer lists what the peer holds: at most maxAppsPerNode apps of
// MAX_APP_COMPONENTS components each. The longest is promotedfolders, which
// names each folder twice - in `folders`, and as a `holding` key with its
// record. Its envelope is the identity answer's fields, which MAX_ANSWER_BYTES
// already bounds.
const MAX_FOLDER_ID_JSON = JSON.stringify(`flux${'c'.repeat(MAX_COMPONENT_NAME_LENGTH)}_${'a'.repeat(MAX_APP_NAME_LENGTH)}`).length + 1;
const MAX_HOLDING_JSON = JSON.stringify({ bytes: Number.MAX_SAFE_INTEGER, newestModified: Number.MAX_SAFE_INTEGER }).length + 1;
const MAX_SIGNED_ANSWER_BYTES = MAX_ANSWER_BYTES
  + config.fluxapps.maxAppsPerNode * MAX_APP_COMPONENTS * (2 * MAX_FOLDER_ID_JSON + MAX_HOLDING_JSON);

/**
 * Whether a call that failed reached something that replied: it answered a
 * status, or its reply was refused, for its size or its form, before it was
 * read.
 * @param {Error} error What axios rejected with.
 * @returns {boolean}
 */
function replied(error) {
  return Boolean(error.response) || error.code === axios.AxiosError.ERR_BAD_RESPONSE;
}

/**
 * A node that does not know its collateral answers what other nodes ask of it
 * with one of these (routeGuards requireOwnIdentity): it is up, and says on each
 * call where it stands, so nothing of it is held.
 */
const STARTING_STATUS = 503;
const OUT_OF_SERVICE_STATUS = 403;

/**
 * Whether a reply is a node saying it is starting or out of service.
 * @param {Error} error
 * @returns {boolean}
 */
function saysWhereItStands(error) {
  return [STARTING_STATUS, OUT_OF_SERVICE_STATUS].includes(error.response?.status);
}

/**
 * @returns {number}
 */
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

/**
 * address -> { result, at, askedAs }. One entry per dialled address, whatever asked.
 * `askedAs` is this node's own syncthing device at the time, which the ask told the peer.
 * @type {Map<string, {result: object, at: number, askedAs: string|null}>}
 */
const verdicts = new Map();

// One request per address in flight, however many callers ask at once.
const inFlight = new Map();

/**
 * address -> the key that signed when an answer from there last proved itself
 * by the list: the node key the list held at it (`pubKey`), or the runtime key
 * with the collateral and certificate that named it (`runtimeKey`, `from`, `cert`). A node dropped from the list goes on answering,
 * signed by that key, while it takes its apps down; its answers are its own
 * for as long as a VERIFIED verdict is held. Only the list writes here, so
 * an answer accepted by this key never extends it.
 * @type {Map<string, {pubKey?: string, runtimeKey?: string, from?: string, cert?: string, at: number}>}
 */
const provenKeys = new Map();

/**
 * Introducer's address -> { identity, at }. What partners have proven about
 * themselves by calling in.
 * @type {Map<string, {identity: object, at: number}>}
 */
const introductions = new Map();

/**
 * Who signed a body, as an identity record holds it: its collateral in version
 * 2, its public key in version 1.
 * @param {object} body
 * @returns {{from: string}|{pubKey: string}}
 */
function signerOf(body) {
  return body.version === 2 && !body.pubKey ? { from: body.from } : { pubKey: body.pubKey };
}

/**
 * The key that signed a body the list has just proven.
 * @param {object} body
 * @returns {{runtimeKey: string, from: string, cert: string}|{pubKey: string}}
 */
function signingKeyOf(body) {
  if (body.version !== 2 || body.pubKey) return { pubKey: body.pubKey };
  const { signature, ...signed } = body;
  return { runtimeKey: certifiedSignature.runtimeKeyOf(JSON.stringify(signed), signature), from: body.from, cert: body.cert };
}

/**
 * This node's signed identity, addressed to the node it is about to ask, or null
 * when it cannot sign, does not know its own address, or signs in version 2 and
 * the list shows no node at `recipient` to name.
 * @param {string} recipient Normalised address of the node being asked.
 * @returns {Promise<object|null>}
 */
async function introductionFor(recipient) {
  const socketAddress = await fluxNetworkHelper.getLocalSocketAddress();
  if (!socketAddress) return null;
  const signer = await nodeSigner.nodeSigner();
  if (!signer) return null;
  const deviceId = await syncthingService.getDeviceId().catch(() => null);
  return nodeSigner.signedRequestTo(signer, recipient, {
    purpose: INTRODUCTION_PURPOSE,
    socketAddress: normalizeSocketAddress(socketAddress),
    deviceId: deviceId || null,
    recipient,
    issuedAt: Date.now(),
  });
}

/**
 * Record a caller's introduction when it proves itself: addressed to this node,
 * issued for this call, and signed by the key the list holds at the address it
 * names. Anything else is ignored - an introduction is an addition to an ask,
 * never a condition of answering it.
 * @param {object} introduction
 * @returns {Promise<boolean>} Whether it was recorded.
 */
async function acceptIntroduction(introduction) {
  if (!introduction || introduction.purpose !== INTRODUCTION_PURPOSE
    || typeof introduction.socketAddress !== 'string' || typeof introduction.recipient !== 'string') {
    return false;
  }
  const issuedAt = Number(introduction.issuedAt);
  const now = Date.now();
  if (!Number.isFinite(issuedAt) || issuedAt < now - INTRODUCTION_VALIDITY_MS
    || issuedAt > now + fluxCommunicationUtils.BROADCAST_CLOCK_SKEW_MS) {
    return false;
  }
  const localSocketAddress = await fluxNetworkHelper.getLocalSocketAddress();
  if (!socketAddressesMatch(introduction.recipient, localSocketAddress)) return false;

  const introducer = normalizeSocketAddress(introduction.socketAddress);
  const proven = await fluxNetworkHelper.verifySignedFluxnodeMessage(introduction, { socketAddress: introducer, addressed: true });
  if (!proven) return false;

  introductions.set(introducer, {
    identity: { socketAddress: introducer, ...signerOf(introduction), deviceId: introduction.deviceId || null },
    at: monotonicMs(),
  });
  // A peer calling in with another device than the one held for it has replaced its syncthing
  // identity since: it is asked again at the next need.
  const held = verdicts.get(introducer)?.result;
  if (introduction.deviceId && held?.verdict === IdentityVerdict.VERIFIED
    && held.identity.deviceId !== introduction.deviceId) verdicts.delete(introducer);
  fluxEventBus.count('peerIdentity:introduced', introducer, 'accepted');
  return true;
}

/**
 * What the node at `socketAddress` has proven about itself by calling in, while
 * that is recent enough to rely on.
 * @param {string} socketAddress
 * @returns {{socketAddress: string, pubKey?: string, from?: string, deviceId: string|null}|null}
 *   `from`, the node's collateral, where it signs in version 2; `pubKey` in version 1.
 */
function introducedPeer(socketAddress) {
  const held = introductions.get(normalizeSocketAddress(socketAddress));
  if (!held || monotonicMs() - held.at >= INTRODUCTION_TTL_MS) return null;
  return held.identity;
}

/**
 * This node's identity, signed over the caller's challenge.
 *
 * @param {object} body The request body.
 * @param {string} body.challenge 32 lowercase hex characters.
 * @returns {Promise<object>} The signed answer.
 */
async function identityAnswer(body) {
  const challenge = body?.challenge;
  if (typeof challenge !== 'string' || !CHALLENGE_PATTERN.test(challenge)) {
    throw new Error('challenge must be 32 lowercase hex characters');
  }

  const socketAddress = await fluxNetworkHelper.getLocalSocketAddress();
  if (!socketAddress) throw new Error('This node does not know its own address yet');

  const signer = await nodeSigner.nodeSigner();
  if (!signer) throw new Error('This node cannot sign as itself');

  // What the sentinel holds, never a read of syncthing: anyone may ask this, and
  // the answer has to come back well inside a caller's timeout. Null while
  // syncthing has not answered; the identity stands without it, and a caller
  // that needs the device asks again later.
  const deviceId = syncthingService.heldDeviceId();

  const introduced = await acceptIntroduction(body.introduction).catch((error) => {
    log.warn(`identityAnswer - could not judge the caller's introduction: ${error.message}`);
    return false;
  });
  // For the caller, by its collateral, where it has proven which node it is.
  // Never a collateral the caller only claims: this node signs no name it is handed.
  const sender = signer.version === 2 && introduced && body.introduction.version === 2
    ? { ...signer.sender, to: body.introduction.from } : signer.sender;

  const answer = {
    purpose: IDENTITY_PURPOSE,
    socketAddress: normalizeSocketAddress(socketAddress),
    ...sender,
    deviceId: deviceId || null,
    challenge,
  };
  const signature = await signer.sign(JSON.stringify(answer));
  if (!signature) throw new Error('This node could not sign its identity');

  return { ...answer, signature };
}

/**
 * `fields` as this node's answer to one call, signed over the caller's challenge
 * and the purpose that names the question.
 *
 * @param {string} purpose One of AnswerPurpose.
 * @param {string} challenge 32 lowercase hex characters.
 * @param {object} fields The answer.
 * @param {string} [provenAsker] The collateral of the node that asked, where its
 *   signature on the question was checked: a version 2 answer then names it (`to`).
 *   Never a collateral the caller only claims.
 * @returns {Promise<object>} The signed answer.
 */
async function signedAnswer(purpose, challenge, fields, provenAsker) {
  if (typeof challenge !== 'string' || !CHALLENGE_PATTERN.test(challenge)) {
    throw new Error('challenge must be 32 lowercase hex characters');
  }

  const socketAddress = await fluxNetworkHelper.getLocalSocketAddress();
  if (!socketAddress) throw new Error('This node does not know its own address yet');

  const signer = await nodeSigner.nodeSigner();
  if (!signer) throw new Error('This node cannot sign as itself');

  const answer = {
    ...fields,
    purpose,
    socketAddress: normalizeSocketAddress(socketAddress),
    ...signer.sender,
    ...(signer.version === 2 && provenAsker ? { to: provenAsker } : {}),
    challenge,
  };
  const signature = await signer.sign(JSON.stringify(answer));
  if (!signature) throw new Error('This node could not sign its answer');

  return { ...answer, signature };
}

/**
 * What a handler applies to its answer before sending it: signed when the request
 * carries a challenge, and as it is when it carries none.
 *
 * @param {string} purpose One of AnswerPurpose.
 * @param {object} body The request body.
 * @param {string} [provenAsker] As signedAnswer takes it.
 * @returns {function(object): Promise<object>}
 */
function answerSealer(purpose, body, provenAsker) {
  const challenge = body?.challenge;
  return async (fields) => (challenge === undefined ? fields : signedAnswer(purpose, challenge, fields, provenAsker));
}

/**
 * POST /flux/identity
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {Promise<object>}
 */
async function identityAnswerAPI(req, res) {
  try {
    const answer = await identityAnswer(req.body);
    return res.json(messageHelper.createDataMessage(answer));
  } catch (error) {
    log.warn(`identityAnswer - ${error.message}`);
    return res.json(messageHelper.createErrorMessage(error.message, error.name, error.code));
  }
}

/**
 * Whether the key the node list holds at `dialled` signed `answer`, recording
 * that key as the one proven there.
 * @param {string} dialled
 * @param {object} answer
 * @returns {Promise<boolean>}
 */
async function provenByList(dialled, answer) {
  if (!await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: dialled })) return false;
  provenKeys.set(dialled, { ...signingKeyOf(answer), at: monotonicMs() });
  return true;
}

/**
 * Whether `answer` is signed by the key last proven at `dialled` by the list,
 * while that proof is no older than a VERIFIED verdict is held.
 * @param {string} dialled
 * @param {object} answer
 * @returns {boolean}
 */
function signedByProvenKey(dialled, answer) {
  const proven = provenKeys.get(dialled);
  if (!proven || monotonicMs() - proven.at >= TTL_MS[IdentityVerdict.VERIFIED]) return false;
  const { signature, ...signed } = answer;
  if (answer.version === 2 && !answer.pubKey) {
    // The certificate the list proved, and the runtime key it proved it for.
    if (!proven.cert || proven.cert !== answer.cert || proven.from !== answer.from) return false;
    return verificationHelper.verifyMessage(JSON.stringify(signed), proven.runtimeKey, signature) === true;
  }
  if (!proven.pubKey || proven.pubKey !== answer.pubKey) return false;
  return verificationHelper.verifyMessage(JSON.stringify(signed), answer.pubKey, signature) === true;
}

/**
 * Judge one answer against the address it was asked of.
 *
 * @param {string} dialled The address that was dialled.
 * @param {string} challenge What this call sent.
 * @param {object} answer The `data` of the reply.
 * @param {string} [purpose] What the answer must be signed as.
 * @returns {Promise<object>} A verdict result.
 */
async function judgeAnswer(dialled, challenge, answer, purpose = IDENTITY_PURPOSE) {
  if (!answer || answer.purpose !== purpose || answer.challenge !== challenge
    || typeof answer.socketAddress !== 'string') {
    return { verdict: IdentityVerdict.UNVERIFIABLE, reason: 'the answer is not signed for this call' };
  }

  // A node is its key AND its address: one key can be listed at many addresses,
  // so the key alone proves only that the answer came from one of them. Which one
  // is the address the answer signs.
  const answeredAs = normalizeSocketAddress(answer.socketAddress);
  const atDialled = socketAddressesMatch(answeredAs, dialled)
    && (await provenByList(dialled, answer) || signedByProvenKey(dialled, answer));
  if (atDialled) {
    return {
      verdict: IdentityVerdict.VERIFIED,
      identity: { socketAddress: dialled, ...signerOf(answer), deviceId: answer.deviceId || null },
    };
  }

  // Misrouted only when BOTH ends are established: the dialled address is a
  // node the list holds, and the answer is provably another listed node's.
  // A dialled address missing from the list is an address change the list has
  // not caught up with, and the node answering may well be the one that moved.
  const dialledListed = await fluxCommunicationUtils.socketAddressInFluxList(dialled);
  const signedAtClaim = !socketAddressesMatch(answeredAs, dialled)
    && await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: answeredAs });

  if (dialledListed && signedAtClaim) {
    return { verdict: IdentityVerdict.MISROUTED, answeredAs };
  }
  return { verdict: IdentityVerdict.UNVERIFIABLE, reason: 'the signature does not bind the answer to any listed address' };
}

/**
 * Ask one address who it is.
 *
 * @param {string} dialled Normalised socket address.
 * @returns {Promise<object>} A verdict result.
 */
async function askIdentity(dialled) {
  const challenge = crypto.randomBytes(16).toString('hex');
  const url = `http://${extractIp(dialled)}:${extractPort(dialled)}/flux/identity`;
  const introduction = await introductionFor(dialled).catch(() => null);

  let response;
  try {
    response = await axios.post(url, introduction ? { challenge, introduction } : { challenge }, {
      timeout: TIMEOUT_MS,
      maxContentLength: MAX_ANSWER_BYTES,
      maxBodyLength: MAX_ANSWER_BYTES,
    });
  } catch (error) {
    if (error.response?.status === STARTING_STATUS) return { verdict: IdentityVerdict.STARTING, reason: 'starting' };
    if (error.response?.status === OUT_OF_SERVICE_STATUS) return { verdict: IdentityVerdict.OUT_OF_SERVICE, reason: 'out of service' };
    // A status is an answer from something alive that cannot say who it is:
    // a node too old for the endpoint answers 404.
    if (error.response) {
      return { verdict: IdentityVerdict.UNVERIFIABLE, reason: `answered ${error.response.status}` };
    }
    if (replied(error)) return { verdict: IdentityVerdict.UNVERIFIABLE, reason: error.message };
    return { verdict: IdentityVerdict.UNREACHABLE, reason: error.message };
  }

  if (response.data?.status !== 'success') {
    return { verdict: IdentityVerdict.UNVERIFIABLE, reason: response.data?.data?.message || 'refused' };
  }
  return judgeAnswer(dialled, challenge, response.data.data);
}

/**
 * Hold a verdict for every later caller.
 *
 * @param {string} dialled Normalised socket address.
 * @param {object} result A verdict result.
 * @param {string|null} askedAs This node's own device when it asked.
 * @returns {void}
 */
function recordVerdict(dialled, result, askedAs) {
  verdicts.set(dialled, { result, at: monotonicMs(), askedAs });
  fluxEventBus.count('peerIdentity:verdict', dialled, result.verdict);
  if (result.verdict === IdentityVerdict.MISROUTED) {
    log.warn(`peerIdentity - a call to ${dialled} was answered by ${result.answeredAs}; `
      + 'this node\'s outbound traffic to that address reaches a different Flux node');
  }
}

/**
 * Ask, and hold what was learned for every later caller.
 *
 * @param {string} dialled Normalised socket address.
 * @returns {Promise<object>} A verdict result.
 */
async function askAndRecord(dialled) {
  const askedAs = syncthingService.heldDeviceId();
  let result;
  try {
    result = await askIdentity(dialled);
  } catch (error) {
    result = { verdict: IdentityVerdict.UNVERIFIABLE, reason: error.message };
  }
  // A node starting or out of service says so on every call.
  if (TTL_MS[result.verdict] !== undefined) recordVerdict(dialled, result, askedAs);
  return result;
}

/**
 * The verdict held for an address, while it may be reused: not past its time, and only while
 * this node has the syncthing device it had when it asked. The ask is what tells the peer that
 * device, so a new one is told to every peer at the next need of it. A device not known at
 * this moment is no new one.
 * @param {string} dialled Normalised socket address.
 * @returns {object|null} A verdict result.
 */
function heldVerdict(dialled) {
  const held = verdicts.get(dialled);
  if (!held || monotonicMs() - held.at >= TTL_MS[held.result.verdict]) return null;
  const ownDevice = syncthingService.heldDeviceId();
  return !ownDevice || ownDevice === held.askedAs ? held.result : null;
}

/**
 * Which node answers at `socketAddress`.
 *
 * @param {string} socketAddress The address a caller is about to act on.
 * @param {{fresh?: boolean}} [options] `fresh` asks again whatever is held.
 * @returns {Promise<{verdict: string, identity?: object, answeredAs?: string, reason?: string}>}
 */
async function verifyPeer(socketAddress, options = {}) {
  const dialled = normalizeSocketAddress(socketAddress);
  if (!dialled) return { verdict: IdentityVerdict.UNVERIFIABLE, reason: 'no address' };

  if (!options.fresh) {
    const held = heldVerdict(dialled);
    if (held) return held;
    const pending = inFlight.get(dialled);
    if (pending) return pending;
  }

  const asking = askAndRecord(dialled);
  inFlight.set(dialled, asking);
  try {
    return await asking;
  } finally {
    if (inFlight.get(dialled) === asking) inFlight.delete(dialled);
  }
}

/**
 * A reply that does not prove it came from the node at `dialled`.
 *
 * The node the list holds at an address either proves who it is or cannot:
 * `mayReadUnsigned` is true only when it cannot, and then an unsigned read is
 * all there is to act on. A node that can prove itself and whose reply does
 * not was not the node that replied.
 *
 * @param {string} dialled Normalised socket address.
 * @param {{status: number, data: *}} reply What came back.
 * @returns {Promise<object>} A verdict result.
 */
async function unprovenReply(dialled, reply) {
  const identity = await verifyPeer(dialled);
  if (identity.verdict === IdentityVerdict.MISROUTED) return identity;
  return {
    verdict: IdentityVerdict.UNVERIFIABLE,
    ...reply,
    mayReadUnsigned: identity.verdict === IdentityVerdict.UNVERIFIABLE,
  };
}

/**
 * Ask the node at `socketAddress` a question it answers signed, and judge the
 * answer against that address.
 *
 * Every answer is proven on its own, over a challenge only this call carries,
 * so nothing proven of an earlier call vouches for this one. A misroute it
 * shows is held for every later caller.
 *
 * @param {string} socketAddress The address to ask.
 * @param {string} path The endpoint, e.g. /apps/heldcomponents.
 * @param {string} purpose One of AnswerPurpose.
 * @param {object|function(string): Promise<object>} [body] Whatever else the
 *   question carries, or what builds it from this call's challenge - for a body
 *   the caller signs, whose signature has to cover the challenge it is sent with.
 * @param {{timeout?: number}} [options]
 * @returns {Promise<object>} VERIFIED with the `answer`; MISROUTED with
 *   `answeredAs`; UNREACHABLE when nothing replied; else UNVERIFIABLE with the
 *   reply's `status` and `data`, and `mayReadUnsigned`.
 */
async function askSigned(socketAddress, path, purpose, body = {}, options = {}) {
  const dialled = normalizeSocketAddress(socketAddress);
  if (!dialled) return { verdict: IdentityVerdict.UNVERIFIABLE, reason: 'no address', mayReadUnsigned: false };

  const challenge = crypto.randomBytes(16).toString('hex');
  const url = `http://${extractIp(dialled)}:${extractPort(dialled)}${path}`;
  const fields = typeof body === 'function' ? await body(challenge) : body;
  let response;
  try {
    response = await axios.post(url, { ...fields, challenge }, {
      timeout: options.timeout ?? TIMEOUT_MS,
      maxContentLength: MAX_SIGNED_ANSWER_BYTES,
    });
  } catch (error) {
    if (!replied(error)) return { verdict: IdentityVerdict.UNREACHABLE, reason: error.message };
    if (!error.response) return { verdict: IdentityVerdict.UNVERIFIABLE, reason: error.message, mayReadUnsigned: false };
    if (saysWhereItStands(error)) {
      return {
        verdict: IdentityVerdict.UNVERIFIABLE, status: error.response.status, data: error.response.data, mayReadUnsigned: false,
      };
    }
    return unprovenReply(dialled, { status: error.response.status, data: error.response.data });
  }

  if (response.data?.status === 'success') {
    const answer = response.data.data;
    const judged = await judgeAnswer(dialled, challenge, answer, purpose).catch((error) => ({
      verdict: IdentityVerdict.UNVERIFIABLE, reason: error.message,
    }));
    if (judged.verdict === IdentityVerdict.VERIFIED) return { verdict: IdentityVerdict.VERIFIED, answer };
    if (judged.verdict === IdentityVerdict.MISROUTED) {
      recordVerdict(dialled, judged, syncthingService.heldDeviceId());
      return judged;
    }
  }
  return unprovenReply(dialled, { status: response.status, data: response.data });
}

/**
 * Forget every held verdict.
 * @returns {void}
 */
function clearVerdicts() {
  verdicts.clear();
  inFlight.clear();
  provenKeys.clear();
  introductions.clear();
}

module.exports = {
  AnswerPurpose,
  IDENTITY_PURPOSE,
  INTRODUCTION_PURPOSE,
  IdentityVerdict,
  MAX_SIGNED_ANSWER_BYTES,
  acceptIntroduction,
  answerSealer,
  askSigned,
  clearVerdicts,
  identityAnswer,
  identityAnswerAPI,
  introducedPeer,
  signedAnswer,
  verifyPeer,
};
