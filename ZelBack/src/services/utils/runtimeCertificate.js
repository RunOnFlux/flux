const createHash = require('create-hash');
const secp256k1 = require('secp256k1');

/**
 * The certificate a node key signs for a runtime key: "this key speaks for this
 * node until this time".
 *
 * 69 bytes, carried as base64: the expiry (Unix seconds, uint32 little-endian),
 * then the node key's 65-byte compact signature over
 * SHA256d("FLUXRTK1" || chain || SHA256(txid || index || runtime key || expiry)),
 * the chain the 32 bytes fluxd names it by (`chain_id`), the collateral's txid in
 * the byte order a transaction carries it (the reverse of its hex) and its index
 * as uint32 little-endian. fluxd makes it (`certifyruntimekey`); every node checks
 * it, against the chain its own fluxd is on.
 */

const LABEL = Buffer.from('FLUXRTK1', 'ascii');
const CERTIFICATE_BYTES = 69;
const CERTIFICATE_CHARS = 92;
const COLLATERAL = /^([0-9a-f]{64}):(0|[1-9][0-9]{0,9})$/;
const COMPRESSED_KEY = /^0[23][0-9a-f]{64}$/;
const CHAIN_ID = /^[0-9a-f]{64}$/;

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest();
}

/**
 * Splits a collateral, `<txid>:<index>`.
 * @param {string} collateral
 * @returns {{txid: string, index: number}|null} Null for anything that is not
 *   one: a txid not 64 lowercase hex characters, an index not a uint32 in its
 *   one decimal spelling.
 */
function parseCollateral(collateral) {
  const match = typeof collateral === 'string' ? COLLATERAL.exec(collateral) : null;
  if (!match) return null;
  const index = Number(match[2]);
  return index > 0xffffffff ? null : { txid: match[1], index };
}

/**
 * Splits a certificate.
 * @param {string} certificate Base64.
 * @returns {{notAfter: number, header: number, signature: Buffer, expiry: Buffer}|null}
 *   Null for anything that is not 69 bytes in their one base64 spelling.
 */
function parse(certificate) {
  if (typeof certificate !== 'string' || certificate.length !== CERTIFICATE_CHARS) return null;
  const bytes = Buffer.from(certificate, 'base64');
  if (bytes.length !== CERTIFICATE_BYTES || bytes.toString('base64') !== certificate) return null;
  return {
    notAfter: bytes.readUInt32LE(0),
    expiry: bytes.subarray(0, 4),
    header: bytes[4],
    signature: bytes.subarray(5),
  };
}

/**
 * The node key that signed a certificate for this collateral and runtime key on
 * this chain.
 * @param {string} certificate Base64.
 * @param {string} collateral `<txid>:<index>`.
 * @param {string} runtimeKey The runtime key, 33 bytes compressed, lowercase hex.
 * @param {string|null} chainId The chain, as fluxd gives it (daemonServiceMiscRpcs.getChainId).
 * @returns {{nodeKey: string, notAfter: number}|null} The signer as the node
 *   list spells a key (hex, compressed or not as the signature says), and the
 *   expiry. Null when any part is malformed, the chain is not known, or no key
 *   signed it.
 */
function signer(certificate, collateral, runtimeKey, chainId) {
  const parsed = parse(certificate);
  const outpoint = parseCollateral(collateral);
  if (!parsed || !outpoint || typeof runtimeKey !== 'string' || !COMPRESSED_KEY.test(runtimeKey)) return null;
  if (typeof chainId !== 'string' || !CHAIN_ID.test(chainId)) return null;

  const flag = parsed.header - 27;
  if (flag < 0 || flag > 7) return null;

  const index = Buffer.alloc(4);
  index.writeUInt32LE(outpoint.index);
  const covered = sha256(Buffer.concat([
    Buffer.from(outpoint.txid, 'hex').reverse(),
    index,
    Buffer.from(runtimeKey, 'hex'),
    parsed.expiry,
  ]));
  const digest = sha256(sha256(Buffer.concat([LABEL, Buffer.from(chainId, 'hex'), covered])));

  try {
    const recovered = secp256k1.ecdsaRecover(parsed.signature, flag & 3, digest, (flag & 4) !== 0);
    return { nodeKey: Buffer.from(recovered).toString('hex'), notAfter: parsed.notAfter };
  } catch {
    return null;
  }
}

module.exports = {
  CERTIFICATE_CHARS,
  parse,
  parseCollateral,
  signer,
};
