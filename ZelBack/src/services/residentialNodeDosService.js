// A node on a residential connection is only fit to serve the network when it
// runs ArcaneOS. This service decides whether a node is such a node, and moves
// it off the network through its own EvacuationStaging: hold, evacuate, then
// DOS once it is empty (evacuationStaging).
//
// Nothing here enforces against a node that is not PROVABLY residential.
// geolocationService's classification is four-state and only RESIDENTIAL acts:
// CONFLICTED and UNKNOWN are left alone, as is a node whose bench cannot be read.

const config = require('config');
const log = require('../lib/log');
const geolocationService = require('./geolocationService');
const benchmarkService = require('./benchmarkService');
const nodeDosState = require('./nodeDosState');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const { CLASSIFICATION } = require('./utils/networkClassifier');
const fluxEventBus = require('./utils/fluxEventBus');
const evacuationStaging = require('./evacuationStaging');

const DOS_MESSAGE_PREFIX = 'Residential node not running ArcaneOS';
const HOLD_REASON = 'residential node not running ArcaneOS';

const CHECK_INTERVAL_MS = config.fluxapps.residentialCheckIntervalMs;
const RETRY_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
// Before the first app is given up, the verdict must have held this long.
// The placement hold deletes nothing and needs no window; this paces only the
// part that moves customer data, so a momentary misread can correct itself.
const SETTLE_MS = config.fluxapps.residentialSettleMs;
// Minimum gap between this node's departures. The give-up-an-app pass runs every
// 11 blocks (~22 min), which unpaced would empty the busiest node in the fleet in
// about four hours; there is no deadline here and slower is strictly safer.
const EVACUATION_INTERVAL_MS = config.fluxapps.residentialEvacuationIntervalMs;

const staging = new evacuationStaging.EvacuationStaging({
  name: 'residentialNodeDos',
  markerKey: 'residentialDos',
  sinceField: 'residentialSince',
  dosOwner: nodeDosState.StickyDosOwner.RESIDENTIAL_DOS,
  holdOwner: fluxNetworkHelper.PlacementHoldOwner.RESIDENTIAL_DOS,
  holdReason: HOLD_REASON,
  dosMessage: `${DOS_MESSAGE_PREFIX}. Migrate this node to ArcaneOS or move it to a data center connection.`,
  stagingEvent: 'residential:staging',
  settleMs: SETTLE_MS,
  checkIntervalMs: CHECK_INTERVAL_MS,
  evacuationIntervalMs: EVACUATION_INTERVAL_MS,
});

let timerHandle = null;
let started = false;
let stopping = false;
let inconclusiveStreak = 0;
// The network verdict behind the most recent isResidential(), carried into the
// decision event so a consumer can tell the three nulls apart.
let lastVerdict = { classification: null, source: null };
// What the last evaluation concluded, in full. The tick answers with it, so a
// caller that needs to know WHICH decision was reached does not have to read
// the harness event stream to find out.
let lastDecision = null;

/**
 * Three-state ArcaneOS check via fluxbenchd.
 *   true  - confirmed ArcaneOS, nothing to enforce
 *   false - confirmed NOT ArcaneOS
 *   null  - fluxbenchd unreachable or malformed, decide nothing
 *
 * Read from bench rather than `process.env.FLUXOS_PATH` because the env var is
 * set by whoever launches FluxOS, and this check is exactly what a residential
 * operator has an incentive to fake.
 * @returns {Promise<boolean|null>}
 */
async function isArcaneOs() {
  try {
    const benchmarkResponse = await benchmarkService.getBenchmarks();
    if (!benchmarkResponse || benchmarkResponse.status !== 'success' || !benchmarkResponse.data) {
      return null;
    }
    const { systemsecure } = benchmarkResponse.data;
    if (typeof systemsecure !== 'boolean') return null;
    return systemsecure;
  } catch (error) {
    log.warn(`residentialNodeDos - benchmark check failed: ${error.message}`);
    return null;
  }
}

/**
 * Three-state residential check.
 *   true  - RESIDENTIAL: positive evidence with no contradiction
 *   false - DATACENTER
 *   null  - decide nothing. Either CONFLICTED/UNKNOWN, or there is no verdict
 *           to be had: nothing observed yet, or no published location table has
 *           been consulted. A node that has not read the table does not know
 *           what kind of network it is on, and enforcing on its own reading
 *           alone is what this whole staging exists to avoid.
 *
 * Awaiting getNodeGeolocation() first is what restores the observations from the
 * db after a restart.
 * @returns {Promise<boolean|null>}
 */
async function isResidential() {
  try {
    await geolocationService.getNodeGeolocation();
    const verdict = await geolocationService.getNetworkClassification();
    // Kept for the decision event. The boolean below collapses CONFLICTED,
    // UNKNOWN and no-table-consulted into one null, which is right for the
    // enforcement decision and useless to anything trying to understand it - a
    // node declining a published verdict about its own address and a node that
    // has not read the table yet are the same answer here and nothing alike.
    lastVerdict = verdict
      ? { classification: verdict.classification, source: verdict.source }
      : { classification: null, source: null };
    if (!verdict) return null;
    if (verdict.classification === CLASSIFICATION.RESIDENTIAL) return true;
    if (verdict.classification === CLASSIFICATION.DATACENTER) return false;
    return null;
  } catch (error) {
    lastVerdict = { classification: null, source: null };
    log.warn(`residentialNodeDos - geolocation check failed: ${error.message}`);
    return null;
  }
}

/**
 * What this tick concluded, whichever way it went.
 *
 * Deciding NOT to enforce leaves no trace: no placement hold, no settle marker,
 * no DOS - the outcome IS the absence of all three. So a caller with no event
 * here could only wait out a duration and infer from nothing having happened,
 * which is indistinguishable from the tick never having run.
 *
 * `enforce: null` is a tick that could not decide, with `undecidedBecause`
 * naming the input that was missing. Kept apart from `false` because they are
 * opposite states: one says this node is fit to serve, the other says nobody
 * knows yet.
 *
 * fluxEventBus is inert on a real node - config.testEventStream is false - so
 * this exists for the harness and costs production nothing.
 * @param {{residential: boolean|null, arcaneOs: boolean|null,
 *   enforce: boolean|null, undecidedBecause: string|null}} verdict
 */
function publishDecision(verdict) {
  lastDecision = {
    ...verdict,
    // Which network verdict produced this, and which authority reached it -
    // 'published-table' or 'node-veto'. Without these, enforce: null covers
    // CONFLICTED, UNKNOWN and "no table consulted" alike, and a suite waiting
    // on a veto cannot tell it from a node that has read nothing.
    classification: lastVerdict.classification,
    source: lastVerdict.source,
  };
  // One object, answered to the caller and published to the harness. Two copies
  // of a decision are two things that can disagree.
  fluxEventBus.publish('residential:decided', lastDecision);
}

/**
 * One evaluation of the policy.
 *
 * @param {object} deps Injected collaborators.
 * @param {Function} deps.installedAppsFn Lists apps installed on this node.
 * @returns {Promise<boolean>} True when the tick reached a decision, false when
 *   an input was unavailable and the caller should retry sooner.
 */
async function runResidentialPolicy(deps) {
  const [arcane, residential] = await Promise.all([isArcaneOs(), isResidential()]);

  // A tick that cannot decide stops the DRAIN but leaves the placement hold
  // (EvacuationStaging#pause).
  if (arcane === null) {
    staging.pause();
    log.info('residentialNodeDos - benchmark unreachable, skipping this tick');
    publishDecision({ residential, arcaneOs: arcane, enforce: null, undecidedBecause: 'benchmark' });
    return false;
  }
  if (residential === null) {
    staging.pause();
    log.info('residentialNodeDos - no network verdict to act on yet, skipping this tick');
    publishDecision({ residential, arcaneOs: arcane, enforce: null, undecidedBecause: 'classification' });
    return false;
  }

  const shouldEnforce = residential && !arcane;
  log.info(`residentialNodeDos - residential=${residential} arcaneOs=${arcane} enforce=${shouldEnforce}`);
  publishDecision({ residential, arcaneOs: arcane, enforce: shouldEnforce, undecidedBecause: null });

  if (!shouldEnforce) {
    await staging.release(`residential=${residential}, arcaneOs=${arcane}`);
    return true;
  }
  return staging.enforce(deps.installedAppsFn);
}

/**
 * Delay before the next tick. A decided tick waits out the full interval; an
 * inconclusive one comes back on the short retry, doubling each time it stays
 * inconclusive, so a node that can never decide stops saying so 288 times a day.
 * @param {boolean} decided Whether the tick reached a decision.
 * @param {number} streak Consecutive inconclusive ticks, this one included.
 * @returns {number} Milliseconds until the next tick.
 */
function nextDelay(decided, streak) {
  if (decided) return CHECK_INTERVAL_MS;
  return Math.min(RETRY_INTERVAL_MS * 2 ** (streak - 1), CHECK_INTERVAL_MS);
}

/**
 * One evaluation of the policy, answered as what it concluded.
 *
 * `decided` is the caller's question - was every input available, or should the
 * next tick come sooner. `decision` is what was actually concluded, and it is
 * the same object published to the harness: enforce false and enforce null are
 * opposite claims.
 *
 * @param {object} deps Injected collaborators.
 * @returns {Promise<{decided: boolean, decision: object|null}>}
 */
async function enforceResidentialPolicy(deps) {
  lastDecision = null;
  const decided = await runResidentialPolicy(deps);
  staging.publishStaging();
  return { decided, decision: lastDecision };
}

/**
 * Run one tick and schedule the next one.
 * @param {object} deps Injected collaborators, as enforceResidentialPolicy.
 */
async function tick(deps) {
  let decided = false;
  try {
    ({ decided } = await enforceResidentialPolicy(deps));
  } catch (error) {
    log.error(`residentialNodeDos - tick error: ${error.message}`);
  }
  inconclusiveStreak = decided ? 0 : inconclusiveStreak + 1;
  if (stopping) return;
  timerHandle = setTimeout(() => tick(deps), nextDelay(decided, inconclusiveStreak));
}

/**
 * Start the enforcer. Performs the first check immediately, then reschedules
 * itself. Safe to call multiple times.
 * @param {object} deps Injected collaborators, as enforceResidentialPolicy.
 */
async function start(deps) {
  // The guard is `started`, not `timerHandle`: the first tick is awaited before
  // any timer exists, so a second start() landing inside it would run a second
  // self-rescheduling chain.
  if (started) return;
  started = true;
  stopping = false;
  inconclusiveStreak = 0;
  log.info('residentialNodeDos - enforcer starting');
  await tick(deps);
}

function stop() {
  stopping = true;
  started = false;
  staging.stop();
  if (timerHandle) {
    clearTimeout(timerHandle);
    timerHandle = null;
  }
}

module.exports = {
  start,
  stop,
  enforceResidentialPolicy,
  isArcaneOs,
  isResidential,
  isDosActive: () => staging.isDosActive(),
  isEvacuating: () => staging.isEvacuating(),
  getDosStaging: () => staging.getDosStaging(),
  mayEvacuateApp: (holders, own, minInstances, pass, now) => staging.mayEvacuateApp(holders, own, minInstances, pass, now),
  noteEvacuated: (appName, now) => staging.noteEvacuated(appName, now),
  turnOf: evacuationStaging.turnOf,
  ownsTurn: evacuationStaging.ownsTurn,
  listInstalledApps: evacuationStaging.listInstalledApps,
  setNodeReadyForTests: evacuationStaging.setNodeReadyForTests,
  DOS_MESSAGE_PREFIX,
  HOLD_REASON,
  CHECK_INTERVAL_MS,
  RETRY_INTERVAL_MS,
  SETTLE_MS,
  TURN_MS: evacuationStaging.TURN_MS,
  EVACUATION_INTERVAL_MS,
};
