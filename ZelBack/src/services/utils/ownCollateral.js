/**
 * This node's name: its collateral, `<txid>:<index>`, as fluxd reported it when it
 * reported the node CONFIRMED. nodeConfirmationService sets it; the node opens to
 * the network only once it is set, so a request another node signs is never read
 * before it is.
 */

let collateral = null;

/**
 * @returns {string|null} Null until fluxd has reported the node CONFIRMED.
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
 * @param {string|null} value
 */
function set(value) {
  collateral = value;
}

module.exports = { get, isFor, set };
