const { senderTo, signedRequestTo } = require('../../ZelBack/src/services/utils/nodeSigner');

/**
 * A signer as nodeSigner answers one for a node that signs with its node key.
 * @param {string} pubKey
 * @param {function(string): (string|null)} sign
 * @returns {object}
 */
function version1Signer(pubKey, sign) {
  return {
    version: 1, pubKey, sender: { pubKey }, sign,
  };
}

module.exports = { senderTo, signedRequestTo, version1Signer };
