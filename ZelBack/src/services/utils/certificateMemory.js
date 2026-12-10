const config = require('config');

/**
 * The certificates this node has checked, so that a node's next message costs
 * one signature check and not two.
 *
 * One certificate is kept for a collateral: the latest to pass, with the runtime
 * key it names and the node key that signed it. A node can have fluxd certify
 * any number of runtime keys, so the memory is the node's one slot and never a
 * key's: what one node sends changes nothing remembered of another. Nothing
 * depends on an entry being here: without one the certificate is checked again.
 */

// A signed broadcast is kept and handed on for this long, so a certificate is
// remembered this long past its expiry.
const KEPT_AFTER_EXPIRY_S = config.fluxapps.locationTtlS ?? 7500;
// A full memory is searched for expired certificates no more often than this.
const SWEEP_EVERY_MS = 60 * 1000;

const byCollateral = new Map();
// runtime key -> the collateral it is remembered for.
const byRuntimeKey = new Map();
let capacity = 0;
let sweptAt = -Infinity;

/**
 * How many certificates are kept: a little above the number of listed nodes.
 * @param {number} listedNodes
 */
function sizeFor(listedNodes) {
  capacity = Math.ceil(listedNodes * 1.1) + 100;
}

function forget(from) {
  const entry = byCollateral.get(from);
  if (!entry) return;
  byCollateral.delete(from);
  if (byRuntimeKey.get(entry.runtimeKey) === from) byRuntimeKey.delete(entry.runtimeKey);
}

function forgetExpired(now) {
  if (now - sweptAt < SWEEP_EVERY_MS) return;
  sweptAt = now;
  const nowS = Math.floor(now / 1000);
  byCollateral.forEach((entry, from) => {
    if (nowS > entry.notAfter + KEPT_AFTER_EXPIRY_S) forget(from);
  });
}

/**
 * Keeps a certificate that has been checked, in place of the one kept for its
 * collateral unless that one lasts longer under the same node key. A collateral
 * with none kept is not given a slot while the memory is full of certificates
 * still in their life.
 * @param {{cert: string, from: string, nodeKey: string, runtimeKey: string, notAfter: number, chainId: string}} certificate
 *   `chainId` is the chain it was checked on.
 * @param {number} [now]
 */
function remember({
  cert, from, nodeKey, runtimeKey, notAfter, chainId,
}, now = Date.now()) {
  if (Math.floor(now / 1000) > notAfter + KEPT_AFTER_EXPIRY_S) return;
  const kept = byCollateral.get(from);
  if (kept) {
    if (kept.nodeKey === nodeKey && kept.notAfter > notAfter) return;
    forget(from);
  } else {
    if (byCollateral.size >= capacity) forgetExpired(now);
    if (byCollateral.size >= capacity) return;
  }
  byCollateral.set(from, {
    cert, nodeKey, runtimeKey, notAfter, chainId,
  });
  byRuntimeKey.set(runtimeKey, from);
}

/**
 * The certificate remembered for a collateral, where it is this one and was
 * checked against this node key on this chain.
 * @param {string} cert
 * @param {string} from
 * @param {string} nodeKey The node key the list shows for the collateral now.
 * @param {string|null} chainId The chain fluxd is on now.
 * @returns {{runtimeKey: string, notAfter: number}|null}
 */
function recall(cert, from, nodeKey, chainId) {
  const entry = byCollateral.get(from);
  if (!entry || entry.cert !== cert || entry.nodeKey !== nodeKey || entry.chainId !== chainId) return null;
  return { runtimeKey: entry.runtimeKey, notAfter: entry.notAfter };
}

/**
 * The collateral a runtime key is remembered as speaking for.
 * @param {string} runtimeKey
 * @returns {string|null}
 */
function collateralOf(runtimeKey) {
  return byRuntimeKey.get(runtimeKey) ?? null;
}

function size() {
  return byCollateral.size;
}

function clear() {
  byCollateral.clear();
  byRuntimeKey.clear();
  sweptAt = -Infinity;
}

module.exports = {
  KEPT_AFTER_EXPIRY_S,
  SWEEP_EVERY_MS,
  clear,
  collateralOf,
  recall,
  remember,
  size,
  sizeFor,
};
