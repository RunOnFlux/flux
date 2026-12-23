import {
  signAsync, getPublicKey, recoverPublicKey, Point,
} from '@noble/secp256k1';
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { waitFor } from './framework/wait.js';

function hash256(data) {
  return sha256(sha256(data));
}

// Bitcoin's CompactSize: one byte below 253, then 0xfd + 2 bytes, 0xfe + 4.
function encodeVarint(n) {
  if (n < 253) return Buffer.from([n]);
  if (n <= 0xffff) {
    const buf = Buffer.alloc(3);
    buf[0] = 0xfd;
    buf.writeUInt16LE(n, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = 0xfe;
  buf.writeUInt32LE(n, 1);
  return buf;
}

function btcMagicHash(message) {
  const prefix = Buffer.from('\x18Bitcoin Signed Message:\n', 'utf8');
  const messageBuffer = Buffer.from(message, 'utf8');
  const varint = encodeVarint(messageBuffer.length);
  return hash256(Buffer.concat([prefix, varint, messageBuffer]));
}

/**
 * A low-S signature over a 32-byte digest, which is signed as it stands.
 * @param {Uint8Array} digest
 * @param {string} privkeyHex
 * @returns {Promise<{recovery: number, compact: Buffer}>} The recovery id and r || s.
 */
async function signDigest(digest, privkeyHex) {
  const recovered = await signAsync(digest, Buffer.from(privkeyHex, 'hex'), {
    prehash: false, lowS: true, format: 'recovered',
  });
  return { recovery: recovered[0], compact: Buffer.from(recovered.subarray(1)) };
}

async function signBtcMessage(message, privkeyHex, compressed = true) {
  const { recovery, compact } = await signDigest(btcMagicHash(message), privkeyHex);
  const flag = 27 + recovery + (compressed ? 4 : 0);
  return Buffer.concat([Buffer.from([flag]), compact]).toString('base64');
}

function privkeyToZelid(privkeyHex) {
  const pubBytes = getPublicKey(Buffer.from(privkeyHex, 'hex'), true);
  const h = ripemd160(sha256(pubBytes));
  const versioned = Buffer.concat([Buffer.from([0x00]), Buffer.from(h)]);
  const checksum = sha256(sha256(versioned)).slice(0, 4);
  const data = Buffer.concat([versioned, Buffer.from(checksum)]);

  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let num = BigInt('0x' + Buffer.from(data).toString('hex'));
  let encoded = '';
  while (num > 0n) {
    encoded = ALPHABET[Number(num % 58n)] + encoded;
    num = num / 58n;
  }
  for (let i = 0; i < data.length && data[i] === 0; i++) encoded = '1' + encoded;

  return encoded;
}

export async function authenticate(nodeUrl, keypair) {
  const { privkey, zelid } = keypair;

  // A node that cannot answer yet - it has not connected its database - says so
  // with a 503 and a Retry-After, and is asked again.
  let phraseData;
  await waitFor(async () => {
    const phraseRes = await fetch(`${nodeUrl}/id/loginphrase`);
    phraseData = await phraseRes.json();
    return phraseRes.status !== 503 || !phraseRes.headers.get('retry-after');
  }, { timeout: 60000, interval: 1000, label: `${nodeUrl} answers a login` });

  if (phraseData.status !== 'success') {
    throw new Error(`Failed to get login phrase: ${JSON.stringify(phraseData)}`);
  }

  const loginPhrase = phraseData.data;
  const signature = await signBtcMessage(loginPhrase, privkey);

  const verifyRes = await fetch(`${nodeUrl}/id/verifylogin`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ zelid, loginPhrase, signature }),
  });

  const verifyData = await verifyRes.json();

  if (verifyData.status !== 'success') {
    throw new Error(`Failed to verify login: ${JSON.stringify(verifyData)}`);
  }

  const zelidauth = JSON.stringify({ zelid, loginPhrase, signature });
  return { zelidauth, zelid, loginPhrase, signature };
}

// Whether `signatureB64` is a Bitcoin message signature over `message` by
// `pubkeyHex` - the key recovered from the signature, compared in the
// compression the signature itself declares.
function verifyBtcMessage(message, signatureB64, pubkeyHex) {
  try {
    const raw = Buffer.from(signatureB64, 'base64');
    if (raw.length !== 65) return false;
    const flag = raw[0] - 27;
    const compressed = flag >= 4;
    const recovery = flag % 4;
    const signature = Buffer.concat([Buffer.from([recovery]), raw.subarray(1)]);
    const key = recoverPublicKey(signature, btcMagicHash(message), { prehash: false });
    const recovered = Point.fromBytes(key).toHex(compressed);
    return recovered === pubkeyHex.toLowerCase();
  } catch {
    return false;
  }
}

export {
  signDigest, signBtcMessage, privkeyToZelid, verifyBtcMessage,
};
