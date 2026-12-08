const secp256k1 = require('secp256k1');

const bitcoinMessage = require('./bitcoinMessage');
const runtimeCertificate = require('./runtimeCertificate');

/**
 * A signature by a runtime key, and the certificate that says whose node the
 * key speaks for.
 *
 * Nothing here reads the node list or keeps anything: the caller names the node
 * keys the list shows for the collateral, the one in force and the one pending,
 * and is told the runtime key that signed, which of them certified it and until
 * when. It runs in the verify workers as it does inline.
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
 * certifies for the collateral `from` on the chain `chainId`, signed by one of
 * `nodeKeys`.
 * @param {{messageToVerify: string, signature: string, from: string, cert: string, nodeKeys: string[], chainId: string|null}} item
 * @returns {{runtimeKey: string, notAfter: number, nodeKey: string}|false} The key
 *   that signed, the certificate's last second, Unix time, and the node key that
 *   signed the certificate.
 */
function check({
  messageToVerify, signature, from, cert, nodeKeys, chainId,
}) {
  const runtimeKey = runtimeKeyOf(messageToVerify, signature);
  if (!runtimeKey) return false;
  const certified = runtimeCertificate.signer(cert, from, runtimeKey, chainId);
  if (!certified || !nodeKeys.includes(certified.nodeKey)) return false;
  return { runtimeKey, notAfter: certified.notAfter, nodeKey: certified.nodeKey };
}

module.exports = { check, runtimeKeyOf };
