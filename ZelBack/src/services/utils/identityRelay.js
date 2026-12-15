const axios = require('axios');
const config = require('config');
const { extractIp, extractPort } = require('./socketAddressUtils');

/**
 * The challenge a caller sends, and the only caller-chosen text a node signs in
 * its identity. Fixed shape so the signed message cannot be steered into
 * anything but a fresh random value.
 */
const CHALLENGE_PATTERN = /^[0-9a-f]{32}$/;

// An identity answer is a few hundred bytes. Bounded because an address is only
// as trustworthy as whatever is answering on it.
const MAX_ANSWER_BYTES = 16 * 1024;

const TIMEOUT_MS = config.fluxapps.peerIdentityTimeoutMs ?? 5 * 1000;

/**
 * What answers at `socketAddress` when asked to sign a challenge another node
 * chose.
 *
 * The answer is handed back unjudged. The node that chose the challenge knows
 * who it is, and judges whether the answer is its own
 * (peerIdentityService.judgeAnswer).
 *
 * @param {string} socketAddress Normalised socket address.
 * @param {string} challenge 32 lowercase hex characters.
 * @returns {Promise<object|null>} The answer's `data`, or null when nothing at
 *   the address gave one.
 */
async function identityAt(socketAddress, challenge) {
  if (typeof challenge !== 'string' || !CHALLENGE_PATTERN.test(challenge)) return null;
  const url = `http://${extractIp(socketAddress)}:${extractPort(socketAddress)}/flux/identity`;
  try {
    const response = await axios.post(url, { challenge }, {
      timeout: TIMEOUT_MS,
      maxContentLength: MAX_ANSWER_BYTES,
      maxBodyLength: MAX_ANSWER_BYTES,
    });
    if (response.data?.status !== 'success') return null;
    const answer = response.data.data;
    return answer && typeof answer === 'object' ? answer : null;
  } catch {
    return null;
  }
}

module.exports = {
  CHALLENGE_PATTERN, MAX_ANSWER_BYTES, TIMEOUT_MS, identityAt,
};
