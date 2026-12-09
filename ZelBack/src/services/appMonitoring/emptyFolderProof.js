const log = require('../../lib/log');
const syncthingService = require('../syncthingService');
const peerIdentityService = require('../peerIdentityService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const registryManager = require('../appDatabase/registryManager');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const syncthingFolderWrites = require('./syncthingFolderWrites');
const { signedPeerRequest } = require('./peerFolderLiveness');

// Whether a folder whose index holds no file bytes is empty on every node sharing it.
//
// The index is this node's view: a node that has not received a peer's index sees
// nothing where the peer holds files. Syncthing marks a peer connected before its index
// arrives, and a peer with nothing new sends none, so neither says the index here is
// whole. The peer's own position in its index does: a node holding a peer's index up to
// the position the peer reports holds all of it.

const ASK_TIMEOUT_MS = 20 * 1000;

const EmptyFolderCode = Object.freeze({
  EMPTY_EVERYWHERE: 'EMPTY_EVERYWHERE',
  NOT_SETTLED: 'NOT_SETTLED',
  NO_FOLDER: 'NO_FOLDER',
  NO_PEER: 'NO_PEER',
  NO_ADDRESS: 'NO_ADDRESS',
  PEER_UNANSWERED: 'PEER_UNANSWERED',
  PEER_NOT_CONNECTED: 'PEER_NOT_CONNECTED',
  PEER_INDEX_BEHIND: 'PEER_INDEX_BEHIND',
  UNREADABLE: 'UNREADABLE',
});

/**
 * A holder's syncthing device and its position in its own index of the folder, as
 * it answers signed.
 * @param {string} holder The holder's socket address.
 * @param {string} folderId
 * @param {string} localSocketAddr
 * @returns {Promise<{deviceID: string, sequence: number}|null>} null when the holder
 *   did not answer as itself, or answered without its position.
 */
async function positionAt(holder, folderId, localSocketAddr) {
  const asked = await peerIdentityService.askSigned(
    holder,
    '/apps/folderrecords',
    peerIdentityService.AnswerPurpose.FOLDER_RECORDS,
    // A version 2 request's `from` is its signer's collateral, so the address goes as `asker`.
    async (challenge) => (await signedPeerRequest(holder, challenge, (version) => ({
      folder: folderId, items: [], [version === 2 ? 'asker' : 'from']: localSocketAddr,
    }))) ?? {},
    { timeout: ASK_TIMEOUT_MS },
  );
  const answer = asked.verdict === peerIdentityService.IdentityVerdict.VERIFIED ? asked.answer : null;
  if (answer?.folder !== folderId || typeof answer.deviceID !== 'string' || !Number.isSafeInteger(answer.sequence)) {
    return null;
  }
  return { deviceID: answer.deviceID, sequence: answer.sequence };
}

/**
 * Whether this node's empty index of a folder is the index of every device sharing it:
 * this node is settled, and holds each other device's index up to the position that
 * device's node reports. Anything that cannot be established answers no.
 * @param {string} folderId
 * @param {string} appName The app whose holders are asked.
 * @returns {Promise<{code: string, reason: string}>} `code` is an EmptyFolderCode.
 */
async function emptyOnEveryNode(folderId, appName) {
  const answer = (code, reason) => ({ code, reason });
  try {
    const status = await syncthingService.getDbStatus(folderId);
    if (status?.state !== 'idle' || status.needTotalItems !== 0) {
      return answer(EmptyFolderCode.NOT_SETTLED, 'this node is still syncing the folder');
    }
    const folder = await syncthingFolderWrites.folderConfig(folderId);
    const localDevice = await syncthingService.getDeviceId();
    if (!folder || !localDevice) return answer(EmptyFolderCode.NO_FOLDER, 'syncthing does not hold the folder');
    const devices = (folder.devices ?? []).map((device) => device.deviceID).filter((id) => id && id !== localDevice);
    if (!devices.length) return answer(EmptyFolderCode.NO_PEER, 'the folder is shared with no other node');

    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress().catch(() => null);
    if (!localSocketAddr) return answer(EmptyFolderCode.NO_ADDRESS, 'this node does not know its own address');
    const holders = (await registryManager.appLocation(appName))
      .map((location) => location.ip)
      .filter((ip) => ip && !socketAddressesMatch(ip, localSocketAddr));
    const positions = await Promise.all(holders.map((holder) => positionAt(holder, folderId, localSocketAddr)));

    // eslint-disable-next-line no-restricted-syntax
    for (const device of devices) {
      const short = device.substring(0, 7);
      const position = positions.find((held) => held?.deviceID === device);
      if (!position) return answer(EmptyFolderCode.PEER_UNANSWERED, `no node holding the app answered for device ${short}`);
      // eslint-disable-next-line no-await-in-loop
      const { remoteState, sequence } = await syncthingService.getDbCompletion({ folder: folderId, device });
      if (remoteState !== 'valid') return answer(EmptyFolderCode.PEER_NOT_CONNECTED, `device ${short} is not connected`);
      if (sequence !== position.sequence) {
        return answer(EmptyFolderCode.PEER_INDEX_BEHIND, `device ${short}'s index is held to ${sequence} of ${position.sequence}`);
      }
    }
    return answer(EmptyFolderCode.EMPTY_EVERYWHERE, `empty on this node and ${devices.length} others`);
  } catch (error) {
    log.warn(`emptyFolderProof - ${folderId}: ${error.message}`);
    return answer(EmptyFolderCode.UNREADABLE, error.message);
  }
}

module.exports = {
  EmptyFolderCode,
  emptyOnEveryNode,
};
