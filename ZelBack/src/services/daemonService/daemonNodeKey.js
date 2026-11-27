const daemonServiceUtils = require('./daemonServiceUtils');
const log = require('../../lib/log');

/**
 * The node key, where fluxd holds it.
 *
 * A fluxd that keeps the node key reports its public half in its status and signs
 * with it on request, and FluxOS holds no key. A fluxd that does neither leaves
 * the key in its configuration, where FluxOS reads it.
 */

// How long fluxd's answer about its key is taken as current. A key that changes
// inside it is noticed at the next signature, which names the key that signed.
const REMEMBER_MS = 60 * 1000;

let remembered = null;

/**
 * The public half of the node key fluxd signs with.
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
 * fluxd's signature over a message with the node key, as a node signs to its peers.
 * @param {string} message
 * @param {string} pubKey The key the signature is to be by.
 * @returns {Promise<string|null>} Base64, or null when fluxd did not sign with that key.
 */
async function sign(message, pubKey) {
  const answer = await daemonServiceUtils.executeCall('signwithnodekey', [message], { useCache: false });
  if (answer.status !== 'success') {
    log.warn(`daemonNodeKey - fluxd did not sign: ${answer.data?.message || 'no reason given'}`);
    return null;
  }
  if (answer.data?.node_pubkey !== pubKey) {
    remembered = null;
    log.warn('daemonNodeKey - fluxd signed with another node key than the one this message names');
    return null;
  }
  const { signature } = answer.data;
  return typeof signature === 'string' && signature ? signature : null;
}

/**
 * Forgets what fluxd last reported.
 */
function forget() {
  remembered = null;
}

module.exports = { publicKey, sign, forget };
