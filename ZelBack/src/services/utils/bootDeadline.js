const config = require('config');
const log = require('../../lib/log');
const nodeDosState = require('../nodeDosState');
const ownCollateral = require('./ownCollateral');

/**
 * Boot's one deadline: bootDeadlineMs from FluxOS's start. A node that announced its
 * shutdown keeps its locations for the shutdown grace (SIGTERM_EXPIRY_MS); this
 * deadline is that grace less the time a machine takes to come back, so a node that
 * meets it is announcing again before its locations lapse.
 *
 * Every condition boot needs is met by the deadline, or the node is out of service,
 * held by StickyDosOwner.BOOT under a reason naming the conditions not met, and the
 * hold's removal unloads its apps. The hold lifts once every one of them is met.
 * Until the deadline the node is starting.
 */
const DEADLINE_MS = config.system.bootDeadlineMs ?? 300000;
// FluxOS's own start: the process's, the earliest point FluxOS controls.
const STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
const COLLATERAL = 'fluxd naming this node\'s collateral';

let conditions = null;
const unmet = new Set();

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

function holdReason() {
  return `boot did not meet ${[...unmet].join(', ')} within ${DEADLINE_MS / 1000}s of FluxOS's start`;
}

function judge() {
  conditions.forEach(({ name, isMet, whenMet }) => {
    if (isMet()) return;
    unmet.add(name);
    whenMet().then(() => {
      unmet.delete(name);
      if (unmet.size) {
        nodeDosState.setStickyDos(nodeDosState.StickyDosOwner.BOOT, holdReason());
        return;
      }
      log.info('bootDeadline - every boot condition is met; the node is back in service');
      nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.BOOT);
    });
  });
  if (!unmet.size) return;
  log.error(`bootDeadline - ${holdReason()}`);
  nodeDosState.setStickyDos(nodeDosState.StickyDosOwner.BOOT, holdReason());
}

/**
 * Starts the deadline over what boot needs. Each condition says whether it is met and
 * resolves once it is; one already met at the deadline is not waited on.
 * @param {Array<{name: string, isMet: function(): boolean, whenMet: function(): Promise<*>}>} needed
 *   Beside fluxd naming this node's collateral, which is always needed.
 * @returns {void}
 */
function start(needed) {
  if (conditions !== null) return;
  conditions = [{
    name: COLLATERAL,
    isMet: () => ownCollateral.get() !== null,
    whenMet: () => new Promise((resolve) => { ownCollateral.onKnown(resolve); }),
  }, ...needed];
  setTimeout(judge, msLeft());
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
  at,
  msLeft,
  standing,
  start,
};
