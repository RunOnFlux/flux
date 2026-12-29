/**
 * What a node does with an installed app a component of which has a data volume that does not
 * mount, once ensureAppVolumeMounted has made the repairs e2fsck makes unasked.
 *
 * LOST - its image is not on the node, is not the one the node made, or is on a disk that is gone
 * or failing. There is nothing to repair: the app is given up, and the network places it on a
 * node that can run it.
 *
 * DAMAGED - its filesystem needs a repair that can lose files without saying so. A synced
 * component is given up when a connected node holds a whole copy: files lost here would be
 * deleted from it. It is repaired when every other holder holds none of the data, as what the
 * repair saves is all there is. While another node holds a part, neither is done: the rest may
 * be only here. Data that does not sync is repaired. The app is given up when the repair does
 * not make the filesystem whole.
 *
 * Anything else, and anything that cannot be told, decides nothing: the app stays as it is.
 */

const log = require('../../lib/log');
const dockerService = require('../dockerService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const registryManager = require('../appDatabase/registryManager');
const fluxEventBus = require('../utils/fluxEventBus');
const volumeService = require('../utils/volumeService');
const globalState = require('../utils/globalState');
const { createPeerFolderLiveness } = require('../appMonitoring/peerFolderLiveness');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const localRemovalQueue = require('./localRemovalQueue');

const VolumeDecision = Object.freeze({ NONE: 'none', REPAIR: 'repair', GIVE_UP: 'giveUp' });

/**
 * Whether every other holder of a component says it holds none of its data. Another node listed
 * for the app may hold any part of it, and a silent one says nothing.
 * @param {string} folder The component's folder id.
 * @param {string} appName
 * @returns {Promise<boolean>} False also when it cannot be told: the app database is not
 *   current, or a holder did not say.
 */
async function everyOtherHolderHoldsNone(folder, appName) {
  if (!globalState.appDatabase.ready) return false;
  try {
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddr) return false;
    const holders = (await registryManager.appLocation(appName)).filter(({ ip }) => !socketAddressesMatch(ip, localSocketAddr));
    const liveness = createPeerFolderLiveness();
    const answers = await Promise.all(holders.map(({ ip }) => liveness.read(ip)));
    // A receiving folder is measured, a sending one holds what the index does, and a volume
    // whose image is gone holds nothing.
    return answers.every((answer) => answer.ready && (answer.holding[folder]?.bytes === 0
      || answer.published[folder] === 0 || answer.volumeGone.includes(folder)));
  } catch (error) {
    log.warn(`unusableVolume - what the other holders of ${folder} hold could not be read: ${error.message}`);
    return false;
  }
}

/**
 * Gives an app up: its removal is queued, and told to the network.
 * @param {string} identifier The component whose volume cannot be used.
 * @param {string} appName
 * @param {string} reason
 */
function giveUp(identifier, appName, reason) {
  log.warn(`unusableVolume - the volume of ${identifier} cannot be used (${reason}); removing ${appName} from this node`);
  fluxEventBus.publish('app:volumeUnusable', { identifier, appName, reason });
  localRemovalQueue.queueRemovals([appName]);
}

/**
 * What becomes of a component whose volume did not mount.
 * @param {object} component
 * @param {string} component.identifier
 * @param {string} component.appName
 * @param {boolean} component.synced Whether the component's data syncs, in any mode.
 * @param {string} component.reason Why ensureAppVolumeMounted did not mount it.
 * @returns {Promise<string>} One of VolumeDecision.
 */
async function decide({
  identifier, appName, synced, reason,
}) {
  if (volumeService.isVolumeLost(reason)) return VolumeDecision.GIVE_UP;
  if (!volumeService.isVolumeDamaged(reason)) return VolumeDecision.NONE;
  if (!synced) return VolumeDecision.REPAIR;
  // Required here: the state machine requires the reconciler, which requires this module.
  // eslint-disable-next-line global-require
  const { findSyncedPeer } = require('../appMonitoring/syncthingFolderStateMachine');
  const folder = dockerService.getAppIdentifier(identifier);
  if (await findSyncedPeer(folder)) return VolumeDecision.GIVE_UP;
  return await everyOtherHolderHoldsNone(folder, appName) ? VolumeDecision.REPAIR : VolumeDecision.NONE;
}

module.exports = { VolumeDecision, decide, giveUp };
