// The network reaches a node only at the address the node list holds for it:
// every peer, install, election and sync goes there. A router that forwards
// that address to another machine - two nodes behind one operator's router with
// their forwards crossed - leaves the node running and unreachable, and nothing
// it checks about itself shows it, because it reaches the internet from the
// address it really has.
//
// The apps port check asks a peer to test this node at its listed address and
// to have whatever answers there sign a challenge this node chose
// (availabilityChecker). This service holds what those answers say and moves a
// node another Flux node answers for off the network through its own
// EvacuationStaging: hold, evacuate, then DOS once it is empty.
//
// Two peers on different addresses must have found another node there before
// the node is held, and one that finds the node itself clears it. The node found
// there is not one of the two: where two nodes are listed at each other's address,
// asking it reaches this node, which would then be its own witness. A verdict no
// answer has renewed for two checks decides nothing: the hold stays and the
// window stops counting.

const config = require('config');
const log = require('../lib/log');
const nodeDosState = require('./nodeDosState');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const fluxEventBus = require('./utils/fluxEventBus');
const evacuationStaging = require('./evacuationStaging');
const { extractIp, socketAddressesMatch } = require('./utils/socketAddressUtils');

const CHECK_INTERVAL_MS = config.fluxapps.listedAddressCheckIntervalMs;
const SETTLE_MS = config.fluxapps.listedAddressSettleMs;
const EVACUATION_INTERVAL_MS = config.fluxapps.listedAddressEvacuationIntervalMs;
// How many peers, each on its own address, must have found another node at the
// listed address. One peer's reading can be its own fault; a router forwarding
// the address elsewhere does it for every peer.
const WITNESSES_NEEDED = 2;
// A reading older than this no longer counts towards the verdict.
const READING_LIFE_MS = 2 * CHECK_INTERVAL_MS;

const HOLD_REASON = 'another Flux node answers at the address the node list holds for this node';

const Verdict = Object.freeze({
  // Peers on WITNESSES_NEEDED addresses found another node at the listed address.
  ANSWERED_BY_ANOTHER: 'answeredByAnother',
  // A peer found this node there.
  REACHES_THIS_NODE: 'reachesThisNode',
  // Nothing current to decide on.
  UNKNOWN: 'unknown',
});

const staging = new evacuationStaging.EvacuationStaging({
  name: 'listedAddress',
  markerKey: 'listedAddressDos',
  sinceField: 'answeredByAnotherSince',
  dosOwner: nodeDosState.StickyDosOwner.LISTED_ADDRESS,
  holdOwner: fluxNetworkHelper.PlacementHoldOwner.LISTED_ADDRESS,
  holdReason: HOLD_REASON,
  dosMessage: 'Another Flux node answers at the address the node list holds for this node. '
    + 'Forward that address to this machine, or confirm the node at the address it really has.',
  stagingEvent: 'listedAddress:staging',
  settleMs: SETTLE_MS,
  checkIntervalMs: CHECK_INTERVAL_MS,
  evacuationIntervalMs: EVACUATION_INTERVAL_MS,
});

// Peer IP -> { listed, answeredAs, at }: each peer's latest finding of another
// node at the listed address. Keyed by IP, so two peers sharing one address
// count once.
const answeredByAnother = new Map();
// When a peer last found this node at its listed address, and where.
let reachedItself = null;

let deps = null;
let timerHandle = null;
let started = false;
let evaluating = null;
let lastDecision = null;

/**
 * Milliseconds on the monotonic clock.
 * @returns {number}
 */
function monotonicMs() {
  return evacuationStaging.monotonicMs();
}

/**
 * What the readings say now.
 * @param {number} [now] Monotonic ms.
 * @returns {{verdict: string, listed: string|null, answeredAs: string[], peers: string[]}}
 */
function currentVerdict(now = monotonicMs()) {
  [...answeredByAnother].forEach(([peer, reading]) => {
    if (now - reading.at > READING_LIFE_MS) answeredByAnother.delete(peer);
  });
  const readings = [...answeredByAnother.values()];
  if (readings.length >= WITNESSES_NEEDED) {
    return {
      verdict: Verdict.ANSWERED_BY_ANOTHER,
      listed: readings[readings.length - 1].listed,
      answeredAs: [...new Set(readings.map((reading) => reading.answeredAs))],
      peers: [...answeredByAnother.keys()],
    };
  }
  if (reachedItself && now - reachedItself.at <= READING_LIFE_MS) {
    return {
      verdict: Verdict.REACHES_THIS_NODE, listed: reachedItself.listed, answeredAs: [], peers: [],
    };
  }
  return {
    verdict: Verdict.UNKNOWN, listed: null, answeredAs: [], peers: [...answeredByAnother.keys()],
  };
}

/**
 * Apply the verdict: hold and stage the node out while another node answers for
 * it, release it once a peer finds the node itself, and pause otherwise.
 * @returns {Promise<{decided: boolean, decision: object}>}
 */
async function runEvaluation() {
  const decision = currentVerdict();
  lastDecision = decision;
  fluxEventBus.publish('listedAddress:decided', decision);
  let decided = true;
  if (decision.verdict === Verdict.ANSWERED_BY_ANOTHER) {
    log.warn(`listedAddress - ${decision.answeredAs.join(', ')} answered at ${decision.listed}, this node's listed address, as found by ${decision.peers.join(', ')}`);
    decided = deps ? await staging.enforce(deps.installedAppsFn) : false;
  } else if (decision.verdict === Verdict.REACHES_THIS_NODE) {
    await staging.release(`a peer reached this node at ${decision.listed}`);
  } else {
    staging.pause();
    decided = false;
  }
  staging.publishStaging();
  return { decided, decision };
}

/**
 * Evaluate now, one evaluation at a time: a reading that lands while one runs
 * is taken by the next.
 * @returns {Promise<{decided: boolean, decision: object}>}
 */
async function evaluate() {
  while (evaluating) {
    // eslint-disable-next-line no-await-in-loop
    await evaluating.catch(() => {});
  }
  evaluating = runEvaluation();
  try {
    return await evaluating;
  } finally {
    evaluating = null;
  }
}

/**
 * Evaluate, logging rather than throwing: called from a reading and a timer.
 * @returns {Promise<void>}
 */
async function evaluateQuietly() {
  try {
    await evaluate();
  } catch (error) {
    log.error(`listedAddress - evaluation error: ${error.message}`);
  }
}

/**
 * A peer tested this node at its listed address and another Flux node signed
 * this node's challenge there. Asked of the node found there itself, it counts as
 * no witness.
 * @param {string} peer The peer's socket address.
 * @param {string} listed The listed address tested.
 * @param {string} answeredAs The address the answering node signs as its own.
 * @returns {Promise<void>}
 */
async function noteAnsweredByAnother(peer, listed, answeredAs) {
  if (socketAddressesMatch(peer, answeredAs)) return;
  const before = currentVerdict().verdict;
  answeredByAnother.set(extractIp(peer), { listed, answeredAs, at: monotonicMs() });
  reachedItself = null;
  if (currentVerdict().verdict !== before) await evaluateQuietly();
}

/**
 * A peer tested this node at its listed address and this node answered.
 * @param {string} listed The listed address tested.
 * @returns {Promise<void>}
 */
async function noteReachedItself(listed) {
  const before = currentVerdict().verdict;
  answeredByAnother.clear();
  reachedItself = { listed, at: monotonicMs() };
  if (currentVerdict().verdict !== before) await evaluateQuietly();
}

/**
 * Evaluate, then again every check interval.
 * @returns {Promise<void>}
 */
async function tick() {
  await evaluateQuietly();
  if (!started) return;
  timerHandle = setTimeout(tick, CHECK_INTERVAL_MS);
}

/**
 * Start evaluating. Safe to call more than once.
 * @param {{installedAppsFn: Function}} collaborators Lists apps installed on this node.
 * @returns {Promise<void>}
 */
async function start(collaborators) {
  if (started) return;
  started = true;
  deps = collaborators;
  log.info('listedAddress - starting');
  await tick();
}

function stop() {
  started = false;
  deps = null;
  staging.stop();
  if (timerHandle) {
    clearTimeout(timerHandle);
    timerHandle = null;
  }
}

/**
 * Forget every reading, as a fresh process does.
 */
function clearReadings() {
  answeredByAnother.clear();
  reachedItself = null;
}

module.exports = {
  CHECK_INTERVAL_MS,
  EVACUATION_INTERVAL_MS,
  HOLD_REASON,
  READING_LIFE_MS,
  SETTLE_MS,
  Verdict,
  WITNESSES_NEEDED,
  clearReadings,
  currentVerdict,
  evaluate,
  getDosStaging: () => staging.getDosStaging(),
  isDosActive: () => staging.isDosActive(),
  isEvacuating: () => staging.isEvacuating(),
  lastDecision: () => lastDecision,
  noteAnsweredByAnother,
  noteReachedItself,
  start,
  stop,
};
