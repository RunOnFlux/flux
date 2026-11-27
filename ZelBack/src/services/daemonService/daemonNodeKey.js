const daemonServiceUtils = require('./daemonServiceUtils');

/**
 * The node key, where fluxd holds it.
 *
 * A fluxd that keeps the node key reports its public half in its status, and
 * FluxOS holds no key. A fluxd that does not leaves the key in its
 * configuration, where FluxOS reads it.
 */

// How long fluxd's answer about its key is taken as current.
const REMEMBER_MS = 60 * 1000;

let remembered = null;

/**
 * The public half of the node key fluxd holds for this node.
 * @param {number} [now]
 * @returns {Promise<string|null>} Hex, or null when fluxd reports no such key:
 *   it does not hold one, or it did not answer.
 */
async function publicKey(now = Date.now()) {
  if (remembered && now - remembered.at < REMEMBER_MS) return remembered.pubKey;

  const answer = await daemonServiceUtils.executeCall('getzelnodestatus', [], { useCache: false });
  if (answer.status !== 'success') return null;

  const reported = answer.data?.node_pubkey;
  const pubKey = typeof reported === 'string' && reported ? reported : null;
  remembered = { pubKey, at: now };
  return pubKey;
}

/**
 * Forgets what fluxd last reported.
 */
function forget() {
  remembered = null;
}

module.exports = { publicKey, forget };
