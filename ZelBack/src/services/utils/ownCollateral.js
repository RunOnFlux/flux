const log = require('../../lib/log');
const fluxEventBus = require('./fluxEventBus');

/**
 * This node's name: its collateral, `<txid>:<index>`, as fluxd reports it in the
 * node's status, whatever that status is. Known from the first status that names
 * it, and replaced only when fluxd names another: a node that loses its
 * confirmation is still the node it was. nodeConfirmationService sets it.
 */
let collateral = null;
const knownListeners = [];
const changeListeners = [];
const OUTPOINT = /^COutPoint\(([0-9a-f]{64}), (\d+)\)$/;

/**
 * The collateral fluxd's status names, `<txid>:<index>`.
 * @param {object} status getfluxnodestatus's answer.
 * @returns {string|null}
 */
function fromStatus(status) {
  const match = OUTPOINT.exec(status?.collateral ?? '');
  return match ? `${match[1]}:${Number(match[2])}` : null;
}

/**
 * @returns {string|null} Null until fluxd has named this node's collateral.
 */
function get() {
  return collateral;
}

/**
 * Whether a request names this node as the one it is for.
 * @param {*} to The request's `to`.
 * @returns {boolean}
 */
function isFor(to) {
  const own = module.exports.get();
  return own !== null && to === own;
}

/**
 * Calls `callback` when this node's collateral first becomes known.
 * @param {function(string): void} callback Given the collateral.
 */
function onKnown(callback) {
  knownListeners.push(callback);
}

/**
 * Calls `callback` when fluxd names another collateral for this node: another
 * node, which joins the network again under its own name.
 * @param {function(string, string): void} callback Given the new collateral and the old.
 */
function onChange(callback) {
  changeListeners.push(callback);
}

/**
 * Takes the collateral fluxd's status names. A status that names none changes nothing.
 * @param {string|null} value
 */
function set(value) {
  if (!value || value === collateral) return;
  const was = collateral;
  collateral = value;
  if (was === null) {
    for (const cb of knownListeners) {
      try { cb(collateral); } catch (e) { log.error(e); }
    }
    return;
  }
  log.info(`ownCollateral - This node's collateral is now ${collateral}, was ${was}`);
  fluxEventBus.publish('identity:changed', { collateral, was });
  for (const cb of changeListeners) {
    try { cb(collateral, was); } catch (e) { log.error(e); }
  }
}

module.exports = {
  fromStatus, get, isFor, onChange, onKnown, set,
};
