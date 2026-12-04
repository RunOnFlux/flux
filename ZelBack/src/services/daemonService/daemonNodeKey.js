const log = require('../../lib/log');

/**
 * Where this node's key is, as fluxd's status reports it. A fluxd with node
 * identity keeps the node's keys and reports `identity_state` in every status,
 * with `node_pubkey` while its key store can sign. A fluxd without node identity
 * reports neither, and the key is the one in its configuration.
 *
 * Taken from every status fluxd gives about this node; boot holds the node out of
 * service until the first.
 */
let reported = null;
const knownListeners = [];
const changeListeners = [];

/**
 * Takes what a status of fluxd's says about the node key. A status that names no
 * collateral is not a status of this node, and changes nothing.
 * @param {object} status getfluxnodestatus's answer.
 */
function take(status) {
  if (typeof status?.collateral !== 'string' || !status.collateral) return;
  const key = typeof status.node_pubkey === 'string' && status.node_pubkey ? status.node_pubkey : null;
  const next = (key || typeof status.identity_state === 'string')
    ? { heldByFluxd: true, pubKey: key }
    : { heldByFluxd: false, pubKey: null };
  if (reported && reported.heldByFluxd === next.heldByFluxd && reported.pubKey === next.pubKey) return;

  const was = reported;
  reported = next;
  if (!next.heldByFluxd) log.info('daemonNodeKey - fluxd does not keep the node key: it is the one in flux.conf');
  else if (next.pubKey) log.info(`daemonNodeKey - fluxd holds the node key ${next.pubKey}`);
  else log.warn('daemonNodeKey - fluxd keeps the node key and cannot sign with it now');
  if (was === null) {
    for (const cb of knownListeners.splice(0)) {
      try { cb(); } catch (e) { log.error(e); }
    }
    return;
  }
  for (const cb of changeListeners) {
    try { cb(); } catch (e) { log.error(e); }
  }
}

/**
 * @returns {{heldByFluxd: boolean, pubKey: string|null}|null} Null until fluxd's
 *   status is read. Where fluxd holds the key, `pubKey` is its public half, or null
 *   while fluxd cannot sign with it.
 */
function get() {
  return reported;
}

/**
 * Calls `callback` once fluxd's status has been read: at once if it has been.
 * @param {function(): void} callback
 */
function onKnown(callback) {
  if (reported) {
    callback();
    return;
  }
  knownListeners.push(callback);
}

/**
 * Calls `callback` when fluxd reports another node key, or another place for it,
 * than it did.
 * @param {function(): void} callback
 */
function onChange(callback) {
  changeListeners.push(callback);
}

/**
 * Forgets what fluxd reported.
 */
function forget() {
  reported = null;
}

module.exports = {
  forget, get, onChange, onKnown, take,
};
