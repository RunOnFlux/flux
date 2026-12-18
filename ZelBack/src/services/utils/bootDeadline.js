const config = require('config');
const log = require('../../lib/log');
const fluxEventBus = require('./fluxEventBus');
const nodeDosState = require('../nodeDosState');
const ownCollateral = require('./ownCollateral');
const globalState = require('./globalState');

/**
 * Boot's one deadline: bootDeadlineMs from FluxOS's start. A node that announced its
 * shutdown keeps its locations for the shutdown grace (ABSENCE_GRACE_MS); this
 * deadline is that grace less the time a machine takes to come back, so a node that
 * meets it is announcing again before its locations lapse.
 *
 * Boot's conditions are of two kinds. One the node needs to be in service: not met by
 * the deadline, the node is out of service, held by StickyDosOwner.BOOT under a reason
 * naming every such condition not met, and the hold's removal unloads its apps; the
 * hold lifts once every one of them is met. One the node needs only to decide its apps:
 * not met by the deadline, boot removes the apps and the node serves on. Until the
 * deadline the node is starting.
 *
 * Boot's verdict is given once, when every condition is met or at the deadline,
 * whichever is first, and at the deadline only after the node is held. A condition
 * lost after every one was met is answered by what loses it, not by boot.
 *
 * The local database not answering at the deadline holds nothing: every condition
 * waits on it, so what is unmet says nothing of the node. The verdict names it
 * (LOCAL_DATABASE) and leaves the apps undecided, and the conditions are judged once
 * it answers - the node held then for any that holds and is still not met.
 */
const DEADLINE_MS = config.system.bootDeadlineMs ?? 300000;
// FluxOS's own start: the process's, the earliest point FluxOS controls.
const STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
const COLLATERAL = 'fluxd naming this node\'s collateral';
const LOCAL_DATABASE = 'the local database answering';

let conditions = null;
// The conditions boot has not met yet: name -> whether missing it holds the node.
const unmet = new Map();
let deadline = null;
let passed = false;
let giveVerdict;
const verdictGiven = new Promise((resolve) => { giveVerdict = resolve; });

/** @returns {number} When the deadline falls, epoch ms. */
function at() {
  return STARTED_AT + DEADLINE_MS;
}

/**
 * What is left of the deadline.
 * @returns {number} ms, 0 once it has passed.
 */
function msLeft() {
  return Math.max(0, at() - Date.now());
}

function unmetHolding() {
  return [...unmet].filter(([, holds]) => holds).map(([name]) => name);
}

function holdReason() {
  return `boot did not meet ${unmetHolding().join(', ')} within ${DEADLINE_MS / 1000}s of FluxOS's start`;
}

function deliverVerdict() {
  const names = [...unmet.keys()];
  const held = unmetHolding();
  giveVerdict({ held: held.length > 0, unmet: names, appsUndecided: names.length > 0 && held.length === 0 });
}

function everyHoldingConditionMet() {
  log.info('bootDeadline - boot met every condition the node needs to be in service');
  fluxEventBus.publish('boot:deadline', { unmet: [] });
}

function conditionMet(name) {
  if (!unmet.has(name)) return;
  const holds = unmet.get(name);
  unmet.delete(name);
  if (!passed) {
    if (holds && unmetHolding().length === 0) everyHoldingConditionMet();
    if (unmet.size === 0) {
      clearTimeout(deadline);
      deadline = null;
      deliverVerdict();
    }
    return;
  }
  if (!holds) return;
  if (unmetHolding().length) {
    nodeDosState.setStickyDos(nodeDosState.StickyDosOwner.BOOT, holdReason());
    return;
  }
  log.info('bootDeadline - every boot condition is met; the node is back in service');
  nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.BOOT);
}

function holdForUnmet() {
  if (!unmetHolding().length) return;
  log.error(`bootDeadline - ${holdReason()}`);
  fluxEventBus.publish('boot:deadline', { unmet: unmetHolding() });
  nodeDosState.setStickyDos(nodeDosState.StickyDosOwner.BOOT, holdReason());
}

function deadlinePassed() {
  deadline = null;
  passed = true;
  if (!globalState.localDatabase.ready) {
    log.warn(`bootDeadline - the local database does not answer at boot's deadline; ${[...unmet.keys()].join(', ')} judged once it answers`);
    fluxEventBus.publish('boot:deadline', { unmet: [LOCAL_DATABASE, ...unmet.keys()] });
    giveVerdict({ held: false, unmet: [LOCAL_DATABASE, ...unmet.keys()], appsUndecided: true });
    globalState.localDatabase.wait().then(holdForUnmet);
    return;
  }
  holdForUnmet();
  deliverVerdict();
}

/**
 * Starts the deadline over what boot needs. Each condition says whether it is met,
 * resolves once it is, and whether missing it at the deadline holds the node (`holds`,
 * true unless false); one met already is not waited on.
 * @param {Array<{name: string, isMet: function(): boolean, whenMet: function(): Promise<*>, holds?: boolean}>} needed
 *   Beside fluxd naming this node's collateral, which is always needed and holds.
 * @returns {void}
 */
function start(needed) {
  if (conditions !== null) return;
  conditions = [{
    name: COLLATERAL,
    isMet: () => ownCollateral.get() !== null,
    whenMet: () => new Promise((resolve) => { ownCollateral.onKnown(resolve); }),
  }, ...needed];
  conditions.forEach(({
    name, isMet, whenMet, holds = true,
  }) => {
    if (isMet()) return;
    unmet.set(name, holds);
    whenMet().then(() => conditionMet(name));
  });
  if (unmetHolding().length === 0) fluxEventBus.publish('boot:deadline', { unmet: [] });
  if (unmet.size) deadline = setTimeout(deadlinePassed, msLeft());
  else deliverVerdict();
}

/**
 * Boot's verdict, once every condition is met or the deadline has passed: whether the
 * node is held out of service, the conditions not met, and whether the apps are left
 * undecided (a condition not met, none of which holds the node).
 * @returns {Promise<{held: boolean, unmet: string[], appsUndecided: boolean}>}
 */
function verdict() {
  return verdictGiven;
}

/**
 * Where this node stands on knowing its collateral: starting until the deadline,
 * out of service after it until fluxd names it.
 * @returns {{state: 'known'}|{state: 'starting', secondsLeft: number}|{state: 'outOfService'}}
 */
function standing() {
  if (ownCollateral.get() !== null) return { state: 'known' };
  const left = msLeft();
  if (left > 0) return { state: 'starting', secondsLeft: Math.ceil(left / 1000) };
  return { state: 'outOfService' };
}

module.exports = {
  OUT_OF_SERVICE: 'fluxd has not named this node\'s collateral',
  LOCAL_DATABASE,
  at,
  msLeft,
  standing,
  start,
  verdict,
};
