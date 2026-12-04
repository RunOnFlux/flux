const config = require('config');
const log = require('../../lib/log');
const nodeDosState = require('../nodeDosState');
const ownCollateral = require('./ownCollateral');

/**
 * Boot's one deadline, bootDaemonTimeoutMs from the start of boot. Boot's wait for
 * fluxd ends at it (appStartupManager), and a node whose fluxd has not named its
 * collateral by it is out of service until fluxd names it; until then the node is
 * starting.
 */
const WINDOW_MS = config.system.bootDaemonTimeoutMs ?? 300000;
const OUT_OF_SERVICE = 'fluxd has not named this node\'s collateral';

let closesAt = null;
let closing = null;

/**
 * Opens the window at boot.
 * @returns {void}
 */
function start() {
  if (closesAt !== null) return;
  closesAt = Date.now() + WINDOW_MS;
  ownCollateral.onKnown(() => {
    clearTimeout(closing);
    nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.IDENTITY);
  });
  if (ownCollateral.get() !== null) return;
  closing = setTimeout(() => {
    if (ownCollateral.get() !== null) return;
    log.error(`identityWindow - ${OUT_OF_SERVICE} within ${WINDOW_MS / 1000}s of boot`);
    nodeDosState.setStickyDos(nodeDosState.StickyDosOwner.IDENTITY, OUT_OF_SERVICE);
  }, WINDOW_MS);
}

/**
 * What is left of boot's deadline.
 * @returns {number} ms, 0 once it has passed.
 */
function msLeft() {
  return Math.max(0, (closesAt ?? Date.now() + WINDOW_MS) - Date.now());
}

/**
 * Where this node stands on knowing its collateral.
 * @returns {{state: 'known'}|{state: 'starting', secondsLeft: number}|{state: 'outOfService'}}
 */
function standing() {
  if (ownCollateral.get() !== null) return { state: 'known' };
  const left = (closesAt ?? Date.now() + WINDOW_MS) - Date.now();
  if (left > 0) return { state: 'starting', secondsLeft: Math.ceil(left / 1000) };
  return { state: 'outOfService' };
}

module.exports = {
  OUT_OF_SERVICE, msLeft, standing, start,
};
