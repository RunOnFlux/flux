const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const secp256k1 = require('secp256k1');

const daemonServiceUtils = require('./daemonServiceUtils');
const daemonServiceMiscRpcs = require('./daemonServiceMiscRpcs');
const networkStateService = require('../networkStateService');
const ownCollateral = require('../utils/ownCollateral');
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
 * A certificate is asked for only of a fluxd that reports the identity upgrade:
 * at each of fluxd's reports while this node holds none in its life, and when
 * fluxd answers after it did not; it is renewed on its schedule (renewalDue), and
 * asked for again when the node list shows this node under another node key, in
 * force or pending, or another collateral than it certifies. One ask is in flight
 * at a time. Beside any other fluxd there is no certificate, and `signer`
 * answers nothing: such a node signs with the node key of its configuration.
 */

// A certificate is renewed this long after it was given, or halfway through its
// life where that is sooner. fluxd gives seven days, so one in use has six left
// for a failing renewal to be mended in.
const RENEW_MS = 24 * 60 * 60 * 1000;
// A failed renewal is asked for again halfway through what is left, while that
// is at least this long.
const LAST_RETRY_MS = 1000;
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
// The chain's height as fluxd last reported it.
let height = null;
// The next renewal.
let renewal = null;
// The ask in flight, or null.
let asking = null;
// Why fluxd last gave no certificate that checks out, or null: each reason is
// logged once, until fluxd gives one or another reason.
let refusal = null;
// What start() listens to, to stop listening.
let listening = [];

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
 * Logs why fluxd gave no certificate, where it is not the reason last logged.
 * @param {string} reason
 * @returns {false}
 */
function refused(reason) {
  if (reason !== refusal) log.error(`runtimeKey - ${reason}`);
  refusal = reason;
  return false;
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
      return refused(`fluxd certifies on its socket in ${shut}, which FluxOS cannot open: this node has no certificate`);
    }
    return refused(`fluxd gave no certificate: ${answer.data?.message || 'no reason given'}`);
  }

  const {
    collateral, certificate: cert, node_pubkey: nodeKey, not_after: notAfter,
    pending_certificate: pendingCert, pending_node_pubkey: pendingNodeKey, pending_since: pendingSince,
  } = answer.data || {};
  const chainId = daemonServiceMiscRpcs.getChainId();
  const signed = runtimeCertificate.signer(cert, collateral, publicKey, chainId);
  if (!signed || signed.nodeKey !== nodeKey || signed.notAfter !== notAfter) {
    return refused('fluxd\'s certificate is not the node key\'s for this key and time');
  }
  if (notAfter * 1000 <= now) return refused('fluxd\'s certificate has already ended');
  if (refusal) log.info('runtimeKey - fluxd certified this node\'s key');
  refusal = null;

  if (certificate && certificate.nodeKey !== nodeKey) log.info('runtimeKey - the node key changed; the certificate is the new key\'s');
  certificate = {
    collateral, cert, nodeKey, notAfter, takenAt: now,
  };

  pending = null;
  if (pendingCert !== undefined) {
    const signedPending = runtimeCertificate.signer(pendingCert, collateral, publicKey, chainId);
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
 * When the certificate in hand is renewed: RENEW_MS after it was taken, or
 * halfway through its life where that is sooner.
 * @returns {number} Milliseconds since the epoch.
 */
function renewalDue() {
  const life = certificate.notAfter * 1000 - certificate.takenAt;
  return certificate.takenAt + Math.min(RENEW_MS, life / 2);
}

/**
 * Has the certificate asked for again at `at`.
 * @param {number} at Milliseconds since the epoch.
 */
function renewAt(at) {
  clearTimeout(renewal);
  // eslint-disable-next-line no-use-before-define
  renewal = setTimeout(() => refresh().catch((error) => log.error(`runtimeKey - ${error.message}`)), Math.max(0, at - Date.now()));
  renewal.unref();
}

/**
 * Asks fluxd for a certificate, where fluxd reports the identity upgrade, and
 * sets the next renewal: on the certificate's schedule when one was given, and
 * halfway through what is left of the one in hand when none was.
 * @param {number} now
 * @returns {Promise<void>}
 */
async function ask(now) {
  if (!daemonServiceMiscRpcs.getIdentityUpgrade()) return;
  keepKey();
  const taken = await certify(now);
  if (!certificate) return;
  if (taken) {
    renewAt(renewalDue());
    return;
  }
  const left = certificate.notAfter * 1000 - Date.now();
  if (left / 2 >= LAST_RETRY_MS) renewAt(Date.now() + left / 2);
}

/**
 * Asks fluxd for a certificate (ask), or joins the ask in flight.
 * @param {number} [now]
 * @returns {Promise<void>}
 */
function refresh(now = Date.now()) {
  if (!asking) asking = ask(now).finally(() => { asking = null; });
  return asking;
}

/**
 * Whether this node holds a certificate in its life.
 * @returns {boolean}
 */
function certificateInLife() {
  return certificate !== null && Date.now() <= certificate.notAfter * 1000;
}

/**
 * Asks for a certificate where the node list shows this node under another node
 * key than the certificate is signed by, in force or pending, or under another
 * collateral than it is for. fluxd certifies with a pending key only where it
 * holds it, so it is asked once for each pending key and not until it answers
 * with one.
 * @returns {Promise<void>}
 */
async function followNodeList() {
  const own = ownCollateral.get();
  if (!certificate || !own) return;
  const node = await networkStateService.getFluxnodeByCollateral(own);
  if (!node) return;
  const listedPending = node.identity_pending_node_pubkey || null;
  const keyChanged = typeof node.pubkey === 'string' && node.pubkey !== '' && node.pubkey !== certificate.nodeKey;
  const pendingChanged = listedPending !== askedPending;
  askedPending = listedPending;
  if (keyChanged || pendingChanged || certificate.collateral !== own) await refresh();
}

/**
 * Whether fluxd has certified this FluxOS's key.
 * @returns {boolean}
 */
function certified() {
  return certificate !== null;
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
 * @returns {{from: string, cert: string, sign: (message: string) => ?string}|null}
 *   Null where there is no certificate in its life; `sign` answers null once it
 *   has ended.
 */
function signer(now = Date.now()) {
  // A message stamped past notAfter is refused by every node that reads it, and a
  // message is stamped before it is signed: nothing is signed past it.
  if (!certificate || now > certificate.notAfter * 1000) return null;
  const { privateKey } = runtimeKey();
  const endsAt = certificate.notAfter * 1000;
  return {
    from: certificate.collateral,
    cert: signingCertificate().cert,
    sign: (message) => (Date.now() > endsAt ? null : bitcoinMessage.sign(message, privateKey, true, randomBytes(32)).toString('base64')),
  };
}

/**
 * Keeps a certificate from fluxd's reports until `stop`: taken at each of
 * fluxd's reports while this node holds none in its life, and when fluxd answers
 * after it did not; renewed on its schedule; taken again on a change the node
 * list shows.
 */
function start() {
  if (listening.length) return;
  const failed = (error) => log.error(`runtimeKey - ${error.message}`);
  listening = [
    daemonServiceMiscRpcs.onDaemonHeight((reported) => {
      height = reported;
      if (!certificateInLife()) refresh().catch(failed);
    }),
    daemonServiceMiscRpcs.onDaemonRecovered(() => {
      if (certificate && Date.now() < renewalDue()) return;
      refresh().catch(failed);
    }),
    networkStateService.onUpdated(() => { followNodeList().catch(failed); }),
  ];
}

/**
 * Stops keeping the certificate current, and forgets the certificate and the
 * key in hand. The key in the run directory stays, as it does when FluxOS exits.
 */
function stop() {
  listening.forEach((unlisten) => unlisten());
  listening = [];
  clearTimeout(renewal);
  renewal = null;
  asking = null;
  refusal = null;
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
  KEY_CHANGE_SPREAD_BLOCKS,
  KEY_CHANGE_WAIT_BLOCKS,
  RENEW_MS,
  certified,
  certify,
  followNodeList,
  refresh,
  runtimeKey,
  signer,
  start,
  stop,
};
