// Runtime keys and their certificates, as fluxd makes them and FluxOS checks them
// (ZelBack/src/services/utils/runtimeCertificate.js): for suites that need a
// certificate or a version 2 message no node made.
import { readFileSync } from 'node:fs';
import { signAsync, getPublicKey, utils } from '@noble/secp256k1';
import { sha256 } from '@noble/hashes/sha2.js';
import { signBtcMessage } from '../auth.js';

const LABEL = Buffer.from('FLUXRTK1', 'ascii');
// The chain the daemon stub reports and signs on.
const { chainId: CHAIN_ID } = JSON.parse(readFileSync(new URL('../../daemon-stub/chain-id.json', import.meta.url), 'utf-8'));

/**
 * A fresh key: its private half and compressed public half, hex.
 * @returns {{privkey: string, pubkey: string}}
 */
export function freshKey() {
  const privkey = Buffer.from(utils.randomPrivateKey()).toString('hex');
  return { privkey, pubkey: Buffer.from(getPublicKey(privkey, true)).toString('hex') };
}

/**
 * fluxd's certificate for `runtimeKey`, on the daemon stub's chain: `nodePrivkey` signs that the key speaks for
 * `collateral` until `notAfter`.
 * @param {{collateral: string, runtimeKey: string, nodePrivkey: string, notAfter: number}} what
 * @returns {Promise<string>} Base64, 69 bytes.
 */
export async function certificate({
  collateral, runtimeKey, nodePrivkey, notAfter,
}) {
  const [txid, index] = collateral.split(':');
  const indexBytes = Buffer.alloc(4);
  indexBytes.writeUInt32LE(Number(index));
  const expiry = Buffer.alloc(4);
  expiry.writeUInt32LE(notAfter);
  const covered = sha256(Buffer.concat([
    Buffer.from(txid, 'hex').reverse(), indexBytes, Buffer.from(runtimeKey, 'hex'), expiry,
  ]));
  const digest = sha256(sha256(Buffer.concat([LABEL, Buffer.from(CHAIN_ID, 'hex'), Buffer.from(covered)])));
  const signature = await signAsync(digest, nodePrivkey);
  return Buffer.concat([
    expiry, Buffer.from([31 + signature.recovery]), Buffer.from(signature.toCompactRawBytes()),
  ]).toString('base64');
}

/**
 * A version 2 broadcast naming `collateral`, signed by a fresh runtime key under a
 * certificate `certifiedBy` (a private key, hex) made: genuine where that is the
 * node key the list shows for the collateral, forged otherwise.
 * @param {{collateral: string, certifiedBy: string, data: object}} what
 * @returns {Promise<string>} The frame as a peer sends it.
 */
export async function version2Broadcast({ collateral, certifiedBy, data }) {
  const runtime = freshKey();
  const timestamp = Date.now();
  const cert = await certificate({
    collateral, runtimeKey: runtime.pubkey, nodePrivkey: certifiedBy, notAfter: Math.floor(timestamp / 1000) + 3600,
  });
  const payload = JSON.stringify(data);
  const signature = await signBtcMessage(`2${collateral}${payload}${timestamp}`, runtime.privkey);
  return JSON.stringify({
    version: 2, timestamp, from: collateral, cert, signature, data,
  });
}

/**
 * A version 2 request body from the node at `collateral`, for the node whose
 * collateral is `to` (none named where it is undefined): `fields`, then who signed
 * it, then a fresh runtime key's signature over all of that as JSON, under a
 * certificate `nodePrivkey` made.
 * @param {{collateral: string, nodePrivkey: string, to?: string, fields: object}} what
 * @returns {Promise<object>}
 */
export async function version2Request({
  collateral, nodePrivkey, to, fields,
}) {
  const runtime = freshKey();
  const cert = await certificate({
    collateral, runtimeKey: runtime.pubkey, nodePrivkey, notAfter: Math.floor(Date.now() / 1000) + 3600,
  });
  const body = {
    ...fields, version: 2, from: collateral, cert, ...(to !== undefined && { to }),
  };
  const signature = await signBtcMessage(JSON.stringify(body), runtime.privkey);
  return { ...body, signature };
}
