const log = require('../../lib/log');
const fluxEventBus = require('./fluxEventBus');

/**
 * This node's name: its collateral, `<txid>:<index>`, as fluxd reports it in the
 * node's status, whatever that status is. Known from the first status that names
 * it, and replaced only when fluxd names another: a node that loses its
 * confirmation is still the node it was. nodeConfirmationService sets it.
 */
let collateral = null;
const changeListeners = [];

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
  if (was === null) return;
  log.info(`ownCollateral - This node's collateral is now ${collateral}, was ${was}`);
  fluxEventBus.publish('identity:changed', { collateral, was });
  for (const cb of changeListeners) {
    try { cb(collateral, was); } catch (e) { log.error(e); }
  }
}

module.exports = {
  get, isFor, onChange, set,
};
