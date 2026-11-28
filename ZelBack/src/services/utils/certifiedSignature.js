const secp256k1 = require('secp256k1');

const bitcoinMessage = require('./bitcoinMessage');
const runtimeCertificate = require('./runtimeCertificate');

/**
 * A signature by a runtime key, and the certificate that says whose node the
 * key speaks for.
 *
 * Nothing here reads the node list or keeps anything: the caller names the node
 * key the list shows for the collateral, and is told the runtime key that
 * signed and until when it is certified. It runs in the verify workers as it
 * does inline.
 */

/**
 * The runtime key that signed `text`.
 * @param {string} text
 * @param {string} signature Base64, 65 bytes, in the form a node signs in.
 * @returns {string|null} 33 bytes compressed, hex. Null when no key signed it,
 *   or the signature declares an uncompressed key: a runtime key is compressed.
 */
function runtimeKeyOf(text, signature) {
  try {
    const raw = Buffer.from(signature, 'base64');
    const flag = raw[0] - 27;
    if (raw.length !== 65 || flag < 4 || flag > 7) return null;
    const key = secp256k1.ecdsaRecover(raw.subarray(1), flag & 3, bitcoinMessage.magicHash(text), true);
    return Buffer.from(key).toString('hex');
  } catch {
    return null;
  }
}

/**
 * Whether `signature` over `messageToVerify` is by a runtime key that `cert`
 * certifies for the collateral `from`, signed by `nodeKey`.
 * @param {{messageToVerify: string, signature: string, from: string, cert: string, nodeKey: string}} item
 * @returns {{runtimeKey: string, notAfter: number}|false} The key that signed
 *   and the certificate's last second, Unix time.
 */
function check({
  messageToVerify, signature, from, cert, nodeKey,
}) {
  const runtimeKey = runtimeKeyOf(messageToVerify, signature);
  if (!runtimeKey) return false;
  const certified = runtimeCertificate.signer(cert, from, runtimeKey);
  if (!certified || certified.nodeKey !== nodeKey) return false;
  return { runtimeKey, notAfter: certified.notAfter };
}

module.exports = { check, runtimeKeyOf };
