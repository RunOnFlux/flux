const daemonServiceUtils = require('./daemonService/daemonServiceUtils');
const runtimeKey = require('./daemonService/runtimeKey');
const networkStateService = require('./networkStateService');

/**
 * A node's name: its collateral, `<txid>:<index>`. This node's own, and the one
 * the node list shows at an address.
 *
 * What a node signs for another node names that node by its collateral, so that
 * it is good for no other.
 */

// How long fluxd's answer about this node's collateral is taken as current.
const REMEMBER_MS = 60 * 1000;
// How long fluxd is left alone after it did not answer. Every request another
// node signs for this one asks here, so a fluxd that is down is not called once
// for each of them.
const RETRY_MS = 5 * 1000;
const OUTPOINT = /^COutPoint\(([0-9a-f]{64}), (\d+)\)$/;

let remembered = null;
// The one call to fluxd in flight, which every caller meanwhile waits on.
let asking = null;

/**
 * This node's collateral: the one its certificate is for, or the one fluxd
 * reports where it has no certificate.
 * @param {number} [now]
 * @returns {Promise<string|null>} Null when fluxd reports none, or did not answer.
 */
async function own(now = Date.now()) {
  const certified = runtimeKey.collateral();
  if (certified) return certified;
  if (remembered && now - remembered.at < remembered.goodFor) return remembered.collateral;
  if (asking) return asking;

  asking = (async () => {
    const answer = await daemonServiceUtils.executeCall('getzelnodestatus', [], { useCache: false });
    const answered = answer.status === 'success';
    const match = answered ? OUTPOINT.exec(answer.data?.collateral ?? '') : null;
    const collateral = match ? `${match[1]}:${Number(match[2])}` : null;
    remembered = { collateral, at: now, goodFor: answered ? REMEMBER_MS : RETRY_MS };
    return collateral;
  })().finally(() => { asking = null; });
  return asking;
}

/**
 * The collateral of the node the list shows at an address.
 * @param {string} socketAddress
 * @returns {Promise<string|null>}
 */
async function at(socketAddress) {
  const node = await networkStateService.getFluxnodeBySocketAddress(socketAddress);
  return node ? `${node.txhash}:${Number(node.outidx)}` : null;
}

/**
 * Forgets what fluxd last reported.
 */
function forget() {
  remembered = null;
  asking = null;
}

module.exports = { at, forget, own };
