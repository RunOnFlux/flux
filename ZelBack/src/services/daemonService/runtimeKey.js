const { randomBytes } = require('node:crypto');
const secp256k1 = require('secp256k1');

const daemonServiceUtils = require('./daemonServiceUtils');
const bitcoinMessage = require('../utils/bitcoinMessage');
const runtimeCertificate = require('../utils/runtimeCertificate');
const log = require('../../lib/log');

/**
 * The key this FluxOS signs with, and fluxd's certificate for it.
 *
 * The runtime key is made here, held in memory and written nowhere: a restart
 * makes another. fluxd, which holds the node key, certifies it for this node's
 * collateral until a time fluxd sets, seven days on. A message signed with the
 * runtime key carries the certificate, and a receiver checks the certificate
 * against the node key the node list shows for the collateral.
 *
 * Beside a fluxd that does not certify there is no certificate, and `signer`
 * answers nothing: such a node signs with the node key of its configuration.
 */

// A certificate is asked for again this long after it was given. It lasts seven
// days, so one in use has six left for a failing renewal to be mended in.
const RENEW_MS = 24 * 60 * 60 * 1000;
// How often the certificate is looked at: whether it is due, and whether the
// chain now records another node key than the one that signed it.
const CHECK_MS = 60 * 1000;
// After the node key changes, nothing is signed for this long: a peer's copy of
// the node list may be this stale, and could not yet check the new certificate.
const QUIET_MS = 120 * 1000;
const RPC_METHOD_NOT_FOUND = -32601;

let key = null;
let certificate = null;
let quietUntil = 0;
let timer = null;

/**
 * This FluxOS's runtime key, made at first use.
 * @returns {{privateKey: Buffer, publicKey: string}} The public half compressed, as hex.
 */
function runtimeKey() {
  if (!key) {
    let privateKey;
    do { privateKey = randomBytes(32); } while (!secp256k1.privateKeyVerify(privateKey));
    key = { privateKey, publicKey: Buffer.from(secp256k1.publicKeyCreate(privateKey, true)).toString('hex') };
  }
  return key;
}

/**
 * Asks fluxd for a certificate for the runtime key, and keeps it once it checks
 * out: signed by the node key fluxd names, for the expiry fluxd names.
 *
 * A certificate by another node key than the one before it starts the quiet
 * time.
 * @param {number} [now]
 * @returns {Promise<boolean|null>} True when a certificate was taken; false when
 *   fluxd gave none that checks out, or certifies on a socket FluxOS cannot open;
 *   null when fluxd has no such command, which is a fluxd that does not certify.
 */
async function certify(now = Date.now()) {
  const { publicKey } = runtimeKey();
  // fluxd answers this on FluxOS's socket alone.
  await daemonServiceUtils.followFluxd();
  const answer = await daemonServiceUtils.executeCall('certifyruntimekey', [publicKey], { useCache: false });
  if (answer.status !== 'success') {
    if (answer.data?.code === RPC_METHOD_NOT_FOUND) {
      const shut = daemonServiceUtils.socketsShut();
      if (!shut) return null;
      // A fluxd that certifies, on a socket this FluxOS cannot open: not a fluxd
      // that does not certify, and nothing here may be signed as if it were.
      log.error(`runtimeKey - fluxd certifies on its socket in ${shut}, which FluxOS cannot open: this node has no certificate`);
      return false;
    }
    log.error(`runtimeKey - fluxd gave no certificate: ${answer.data?.message || 'no reason given'}`);
    return false;
  }

  const {
    collateral, certificate: cert, node_pubkey: nodeKey, not_after: notAfter,
  } = answer.data || {};
  const signed = runtimeCertificate.signer(cert, collateral, publicKey);
  if (!signed || signed.nodeKey !== nodeKey || signed.notAfter !== notAfter) {
    log.error('runtimeKey - fluxd\'s certificate is not the node key\'s for this key and time');
    return false;
  }

  if (certificate && certificate.nodeKey !== nodeKey) {
    quietUntil = now + QUIET_MS;
    log.info(`runtimeKey - the node key changed; signing again in ${QUIET_MS / 1000} s`);
  }
  certificate = {
    collateral, cert, nodeKey, notAfter, takenAt: now,
  };
  return true;
}

/**
 * Takes a certificate when there is none, when the one held is due for renewal,
 * or when fluxd's status shows another node key than the one that signed it.
 * @param {number} [now]
 * @returns {Promise<void>}
 */
async function refresh(now = Date.now()) {
  if (!certificate || now - certificate.takenAt >= RENEW_MS) {
    await certify(now);
    return;
  }
  const status = await daemonServiceUtils.executeCall('getfluxnodestatus', [], { useCache: false });
  const inUse = status.status === 'success' ? status.data?.node_pubkey : null;
  if (typeof inUse === 'string' && inUse && inUse !== certificate.nodeKey) await certify(now);
}

/**
 * Whether fluxd has certified this FluxOS's key.
 * @returns {boolean}
 */
function certified() {
  return certificate !== null;
}

/**
 * The collateral fluxd certified this FluxOS's key for.
 * @returns {string|null}
 */
function collateral() {
  return certificate?.collateral ?? null;
}

/**
 * What signs a message as this node: its collateral, the certificate, and the
 * runtime key's signature.
 * @param {number} [now]
 * @returns {{from: string, cert: string, sign: (message: string) => string}|null}
 *   Null where there is no certificate in its life, and through the quiet time
 *   after a node key change.
 */
function signer(now = Date.now()) {
  if (!certificate || now < quietUntil || Math.floor(now / 1000) > certificate.notAfter) return null;
  const { privateKey } = runtimeKey();
  return {
    from: certificate.collateral,
    cert: certificate.cert,
    sign: (message) => bitcoinMessage.sign(message, privateKey, true, randomBytes(32)).toString('base64'),
  };
}

/**
 * Takes a certificate and keeps it current until `stop`.
 * @returns {Promise<void>} Settles once the first attempt has been made.
 */
async function start() {
  if (timer) return;
  timer = setInterval(() => {
    refresh().catch((error) => log.error(`runtimeKey - ${error.message}`));
  }, CHECK_MS);
  timer.unref();
  await refresh().catch((error) => log.error(`runtimeKey - ${error.message}`));
}

/**
 * Stops keeping the certificate current, and forgets the key and the certificate.
 */
function stop() {
  clearInterval(timer);
  timer = null;
  key = null;
  certificate = null;
  quietUntil = 0;
}

module.exports = {
  CHECK_MS,
  QUIET_MS,
  RENEW_MS,
  certified,
  certify,
  collateral,
  refresh,
  runtimeKey,
  signer,
  start,
  stop,
};
