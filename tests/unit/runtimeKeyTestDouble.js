const createHash = require('create-hash');
const secp256k1 = require('secp256k1');

const bitcoinMessage = require('../../ZelBack/src/services/utils/bitcoinMessage');

const sha256 = (buffer) => createHash('sha256').update(buffer).digest();

// The chain the doubles' certificates are signed on: fluxd's regtest chain_id.
const CHAIN_ID = 'cee0d18d04f3af9e09d942226104b6e0901d8cf1d2695f71b5c28da860879901';

/**
 * A node as its peers meet it: a collateral, the node key its fluxd holds and
 * the runtime key its FluxOS signs with. It certifies as fluxd does and signs as
 * FluxOS does.
 * @param {number} seed 1 to 255: each seed is another node.
 * @param {{compressedNodeKey?: boolean}} [options]
 */
function nodeWithRuntimeKey(seed, { compressedNodeKey = true } = {}) {
  const nodeSecret = Buffer.alloc(32, seed);
  const runtimeSecret = sha256(Buffer.from(`runtime key ${seed}`));
  const txid = seed.toString(16).padStart(2, '0').repeat(32);
  const collateral = `${txid}:0`;
  const publicOf = (secret, compressed = true) => Buffer.from(secp256k1.publicKeyCreate(secret, compressed)).toString('hex');
  const runtimeKey = publicOf(runtimeSecret);

  const certificate = (notAfter, {
    by = nodeSecret, forCollateral = collateral, forKey = runtimeKey, compressed = compressedNodeKey, onChain = CHAIN_ID,
  } = {}) => {
    const expiry = Buffer.alloc(4);
    expiry.writeUInt32LE(notAfter);
    const [id, index] = forCollateral.split(':');
    const n = Buffer.alloc(4);
    n.writeUInt32LE(Number(index));
    const covered = sha256(Buffer.concat([Buffer.from(id, 'hex').reverse(), n, Buffer.from(forKey, 'hex'), expiry]));
    const { signature, recid } = secp256k1.ecdsaSign(sha256(sha256(Buffer.concat([Buffer.from('FLUXRTK1'), Buffer.from(onChain, 'hex'), covered]))), by);
    return Buffer.concat([expiry, Buffer.from([27 + recid + (compressed ? 4 : 0)]), Buffer.from(signature)]).toString('base64');
  };

  return {
    collateral,
    txhash: txid,
    outidx: '0',
    nodeSecret,
    nodeKey: publicOf(nodeSecret, compressedNodeKey),
    runtimeSecret,
    runtimeKey,
    certificate,
    sign: (text, secret = runtimeSecret, compressed = true) => bitcoinMessage.sign(text, secret, compressed).toString('base64'),
  };
}

module.exports = { nodeWithRuntimeKey, CHAIN_ID };
