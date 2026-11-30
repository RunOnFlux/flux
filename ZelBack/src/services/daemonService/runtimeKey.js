const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const secp256k1 = require('secp256k1');

const daemonServiceUtils = require('./daemonServiceUtils');
const bitcoinMessage = require('../utils/bitcoinMessage');
const runtimeCertificate = require('../utils/runtimeCertificate');
const fluxEventBus = require('../utils/fluxEventBus');
const runtimePaths = require('../../../runtimePaths');
const log = require('../../lib/log');

/**
 * The key this FluxOS signs with, and fluxd's certificate for it.
 *
 * The runtime key is made here and kept in a file in FluxOS's run directory,
 * which is memory and never a disk: a restart of FluxOS reads it back, so a
 * restart makes no new key, and a reboot makes another. fluxd, which holds the
 * node key, certifies it for this node's collateral until a time fluxd sets,
 * seven days on. A message signed with the runtime key carries the certificate,
 * and a receiver checks the certificate against the node key the node list shows
 * for the collateral: the one in force, or the one pending.
 *
 * While a change of the node's keys is pending, fluxd certifies the runtime key
 * with each node key. FluxOS signs under the certificate of the key in force
 * until the pending key has been listed for KEY_CHANGE_SPREAD_BLOCKS, and under
 * the pending key's from then, so that every peer has the key a certificate is
 * signed by before it is sent one.
 *
 * Beside a fluxd that does not certify there is no certificate, and `signer`
 * answers nothing: such a node signs with the node key of its configuration.
 */

// A certificate is asked for again this long after it was given, and once its
// expiry, fluxd's to set, is nearer than this. fluxd gives seven days, so one in
// use has six left for a failing renewal to be mended in.
const RENEW_MS = 24 * 60 * 60 * 1000;
// How often the certificate is looked at: whether it is due, and whether the
// chain now records another node key, in force or pending, than fluxd certified with.
const CHECK_MS = 60 * 1000;
// The blocks a pending node key is listed for before FluxOS signs under its
// certificate: fluxd's KEY_CHANGE_SPREAD_BLOCKS.
const KEY_CHANGE_SPREAD_BLOCKS = 20;
// The blocks fluxd leaves a change of a running node's keys pending: fluxd's
// KEY_CHANGE_WAIT_BLOCKS. What this node signed under the old node key must have
// expired at every peer by then.
const KEY_CHANGE_WAIT_BLOCKS = 3000;
const KEY_FILE = 'runtime.key';
const RPC_METHOD_NOT_FOUND = -32601;

let key = null;
// Whether the key in hand is the one in the run directory's file.
let keyKept = false;
let certificate = null;
// fluxd's certificate under the pending node key, and the height the key was set at.
let pending = null;
// The pending node key fluxd was last asked to certify with, or null: asked once for each.
let askedPending = null;
// The chain's height when the certificate was last looked at.
let height = null;
let timer = null;

function keyFromSecret(privateKey) {
  return { privateKey, publicKey: Buffer.from(secp256k1.publicKeyCreate(privateKey, true)).toString('hex') };
}

/**
 * The key in the run directory's file, or null where there is none that is a key.
 * @returns {{privateKey: Buffer, publicKey: string}|null}
 */
function keptKey() {
  try {
    const privateKey = fs.readFileSync(path.join(runtimePaths.runDir(), KEY_FILE));
    return privateKey.length === 32 && secp256k1.privateKeyVerify(privateKey) ? keyFromSecret(privateKey) : null;
  } catch {
    return null;
  }
}

/**
 * Keeps the key in hand in the run directory, for the FluxOS that starts next.
 * The directory is made after FluxOS on a node that has just been set up, so
 * this is tried until it has been done.
 */
function keepKey() {
  if (!key || keyKept) return;
  const file = path.join(runtimePaths.runDir(), KEY_FILE);
  try {
    fs.writeFileSync(`${file}.new`, key.privateKey, { mode: 0o600 });
    fs.renameSync(`${file}.new`, file);
    keyKept = true;
  } catch (error) {
    if (error.code !== 'ENOENT') log.error(`runtimeKey - the key could not be kept in ${file}: ${error.message}`);
  }
}

/**
 * This FluxOS's runtime key: the one its run directory holds, or one made now.
 * @returns {{privateKey: Buffer, publicKey: string}} The public half compressed, as hex.
 */
function runtimeKey() {
  if (!key) {
    key = keptKey();
    keyKept = key !== null;
    if (!key) {
      let privateKey;
      do { privateKey = randomBytes(32); } while (!secp256k1.privateKeyVerify(privateKey));
      key = keyFromSecret(privateKey);
      keepKey();
    }
  }
  return key;
}

/**
 * Asks fluxd for a certificate for the runtime key, and keeps it once it checks
 * out: signed by the node key fluxd names, for the expiry fluxd names. The
 * certificate fluxd gives under a pending node key is kept the same way.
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
    pending_certificate: pendingCert, pending_node_pubkey: pendingNodeKey, pending_since: pendingSince,
  } = answer.data || {};
  const signed = runtimeCertificate.signer(cert, collateral, publicKey);
  if (!signed || signed.nodeKey !== nodeKey || signed.notAfter !== notAfter) {
    log.error('runtimeKey - fluxd\'s certificate is not the node key\'s for this key and time');
    return false;
  }

  if (certificate && certificate.nodeKey !== nodeKey) log.info('runtimeKey - the node key changed; the certificate is the new key\'s');
  certificate = {
    collateral, cert, nodeKey, notAfter, takenAt: now,
  };

  pending = null;
  if (pendingCert !== undefined) {
    const signedPending = runtimeCertificate.signer(pendingCert, collateral, publicKey);
    if (signedPending && signedPending.nodeKey === pendingNodeKey && signedPending.notAfter === notAfter && Number.isSafeInteger(pendingSince)) {
      pending = { cert: pendingCert, nodeKey: pendingNodeKey, since: pendingSince };
    } else {
      log.error('runtimeKey - fluxd\'s certificate under the pending node key is not that key\'s for this key and time');
    }
  }
  fluxEventBus.publish('runtimeKey:certified', {
    nodeKey, notAfter, pendingNodeKey: pending?.nodeKey ?? null, takenAt: now,
  });
  return true;
}

/**
 * Takes a certificate when there is none, when the one held is due for renewal
 * (RENEW_MS after it was taken, or RENEW_MS before its expiry), or when fluxd's status shows another node key, in force or pending, than the
 * certificates held are signed by. Notes the chain's height while a change is
 * pending.
 * @param {number} [now]
 * @returns {Promise<void>}
 */
async function refresh(now = Date.now()) {
  keepKey();
  if (!certificate || now - certificate.takenAt >= RENEW_MS || certificate.notAfter * 1000 - now < RENEW_MS) {
    await certify(now);
  } else {
    const status = await daemonServiceUtils.executeCall('getfluxnodestatus', [], { useCache: false });
    if (status.status === 'success') {
      const inUse = status.data?.node_pubkey;
      const listedPending = status.data?.identity_pending_node_pubkey || null;
      const keyChanged = typeof inUse === 'string' && inUse && inUse !== certificate.nodeKey;
      // Another pending key than the one fluxd was last asked about, or none where
      // there was one. fluxd certifies with a pending key only where it holds it,
      // so it is asked once for each and not until it answers with one.
      const pendingChanged = listedPending !== askedPending;
      askedPending = listedPending;
      if (keyChanged || pendingChanged) await certify(now);
    }
  }
  if (!pending) return;
  const count = await daemonServiceUtils.executeCall('getblockcount', [], { useCache: false });
  if (count.status === 'success' && Number.isSafeInteger(count.data)) height = count.data;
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
 * The certificate this node signs under: the pending node key's once that key
 * has been listed for KEY_CHANGE_SPREAD_BLOCKS, the key in force's until then.
 * @returns {{cert: string, nodeKey: string}|null} Null where there is no certificate.
 */
function signingCertificate() {
  if (!certificate) return null;
  const spread = pending !== null && height !== null && height >= pending.since + KEY_CHANGE_SPREAD_BLOCKS;
  return spread ? { cert: pending.cert, nodeKey: pending.nodeKey } : { cert: certificate.cert, nodeKey: certificate.nodeKey };
}

/**
 * What signs a message as this node: its collateral, the certificate
 * (signingCertificate), and the runtime key's signature.
 * @param {number} [now]
 * @returns {{from: string, cert: string, sign: (message: string) => string}|null}
 *   Null where there is no certificate in its life.
 */
function signer(now = Date.now()) {
  if (!certificate || Math.floor(now / 1000) > certificate.notAfter) return null;
  const { privateKey } = runtimeKey();
  return {
    from: certificate.collateral,
    cert: signingCertificate().cert,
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
 * Stops keeping the certificate current, and forgets the certificate and the
 * key in hand. The key in the run directory stays, as it does when FluxOS exits.
 */
function stop() {
  clearInterval(timer);
  timer = null;
  key = null;
  keyKept = false;
  certificate = null;
  pending = null;
  askedPending = null;
  height = null;
}

fluxEventBus.snapshot('runtimeKey', () => ({
  certified: certificate !== null,
  nodeKey: certificate?.nodeKey ?? null,
  notAfter: certificate?.notAfter ?? null,
  pendingNodeKey: pending?.nodeKey ?? null,
  signsUnder: signingCertificate()?.nodeKey ?? null,
}));

module.exports = {
  CHECK_MS,
  KEY_CHANGE_SPREAD_BLOCKS,
  KEY_CHANGE_WAIT_BLOCKS,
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
