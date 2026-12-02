const config = require('config');
const log = require('../../lib/log');
const nodeDosState = require('../nodeDosState');
const ownCollateral = require('./ownCollateral');

/**
 * How long boot gives fluxd to name this node's collateral, and what the node is
 * while it has not: starting until the window closes, out of service after it,
 * until fluxd names it.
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
 * Where this node stands on knowing its collateral.
 * @returns {{state: 'known'}|{state: 'starting', secondsLeft: number}|{state: 'outOfService'}}
 */
function standing() {
  if (ownCollateral.get() !== null) return { state: 'known' };
  const left = (closesAt ?? Date.now() + WINDOW_MS) - Date.now();
  if (left > 0) return { state: 'starting', secondsLeft: Math.ceil(left / 1000) };
  return { state: 'outOfService' };
}

module.exports = { OUT_OF_SERVICE, standing, start };
