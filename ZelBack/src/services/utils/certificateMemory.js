const config = require('config');

/**
 * The certificates this node has checked, so that a node's next message costs
 * one signature check and not two.
 *
 * An entry is a certificate that passed: this runtime key, for this collateral,
 * signed by this node key, until this time. It is found by the certificate's
 * text, and by the runtime key for a reader that has a signature and nothing
 * else. Nothing depends on an entry being here: without one the certificate is
 * checked again.
 */

// A signed broadcast is kept and handed on for this long, so a certificate is
// remembered this long past its expiry.
const KEPT_AFTER_EXPIRY_S = config.fluxapps.locationTtlS ?? 7500;

const byCertificate = new Map();
const byRuntimeKey = new Map();
let capacity = 0;

/**
 * How many certificates are kept: a little above the number of listed nodes.
 * @param {number} listedNodes
 */
function sizeFor(listedNodes) {
  capacity = Math.ceil(listedNodes * 1.1) + 100;
}

function forget(entry) {
  byCertificate.delete(entry.cert);
  if (byRuntimeKey.get(entry.runtimeKey) === entry) byRuntimeKey.delete(entry.runtimeKey);
}

function forgetExpired(nowS) {
  byCertificate.forEach((entry) => {
    if (nowS > entry.notAfter + KEPT_AFTER_EXPIRY_S) forget(entry);
  });
}

/**
 * Keeps a certificate that has been checked. Not kept when the memory is full
 * of certificates still in their life.
 * @param {{cert: string, from: string, nodeKey: string, runtimeKey: string, notAfter: number}} certificate
 * @param {number} [now]
 */
function remember({
  cert, from, nodeKey, runtimeKey, notAfter,
}, now = Date.now()) {
  const nowS = Math.floor(now / 1000);
  if (nowS > notAfter + KEPT_AFTER_EXPIRY_S) return;
  if (byCertificate.size >= capacity) forgetExpired(nowS);
  if (byCertificate.size >= capacity) return;
  const entry = {
    cert, from, nodeKey, runtimeKey, notAfter,
  };
  // A runtime key's renewed certificate takes the place of the one before it.
  const earlier = byRuntimeKey.get(runtimeKey);
  if (earlier && earlier.notAfter <= notAfter) forget(earlier);
  byCertificate.set(cert, entry);
  if (!byRuntimeKey.has(runtimeKey)) byRuntimeKey.set(runtimeKey, entry);
}

/**
 * The remembered certificate with this text, where it was checked for this
 * collateral and this node key.
 * @param {string} cert
 * @param {string} from
 * @param {string} nodeKey The node key the list shows for the collateral now.
 * @returns {{runtimeKey: string, notAfter: number}|null}
 */
function recall(cert, from, nodeKey) {
  const entry = byCertificate.get(cert);
  if (!entry || entry.from !== from || entry.nodeKey !== nodeKey) return null;
  return { runtimeKey: entry.runtimeKey, notAfter: entry.notAfter };
}

/**
 * The collateral a runtime key is remembered as speaking for.
 * @param {string} runtimeKey
 * @returns {string|null}
 */
function collateralOf(runtimeKey) {
  return byRuntimeKey.get(runtimeKey)?.from ?? null;
}

function size() {
  return byCertificate.size;
}

function clear() {
  byCertificate.clear();
  byRuntimeKey.clear();
}

module.exports = {
  KEPT_AFTER_EXPIRY_S,
  clear,
  collateralOf,
  recall,
  remember,
  size,
  sizeFor,
};
