/**
 * What a node does with an installed app a component of which has a data volume that does not
 * mount, once ensureAppVolumeMounted has made the repairs that lose nothing.
 *
 * LOST - its image is not on the node, is not the one the node made, or is on a disk that is gone
 * or failing. There is nothing to repair: the app is given up, and the network places it on a
 * node that can run it.
 *
 * DAMAGED - its filesystem needs a repair that can lose files without saying so. A synced
 * component whose data another node holds is given up: the good copy is there, and files lost
 * here would be deleted from it. Data no other node holds is repaired, as what the repair saves
 * is all there is; the app is given up only when the repair does not make the filesystem whole.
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
 * Whether another node holds a component's data: a copy its syncthing sends, or bytes of a copy
 * it has yet to. Another node listed for the app is no such proof, as after a cold start its
 * copy may be empty and the damaged one here the only one with the owner's data.
 * @param {string} identifier Component identifier.
 * @param {string} appName
 * @returns {Promise<boolean|null>} Null when it cannot be told: the app database is not current,
 *   or a holder did not say that it holds none, as one that has not measured its copy or cannot
 *   mount its own volume does not.
 */
async function isDataHeldElsewhere(identifier, appName) {
  if (!globalState.appDatabase.ready) return null;
  try {
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddr) return null;
    const folder = dockerService.getAppIdentifier(identifier);
    const holders = (await registryManager.appLocation(appName)).filter(({ ip }) => !socketAddressesMatch(ip, localSocketAddr));
    const liveness = createPeerFolderLiveness();
    const answers = await Promise.all(holders.map(({ ip }) => liveness.read(ip)));
    const holdsIt = (answer) => answer.ready && (answer.folders.includes(folder) || (answer.holding[folder]?.bytes || 0) > 0);
    if (answers.some(holdsIt)) return true;
    const holdsNone = (answer) => answer.ready && (answer.holding[folder]?.bytes === 0 || answer.volumeGone.includes(folder));
    return answers.every(holdsNone) ? false : null;
  } catch (error) {
    log.warn(`unusableVolume - whether another node holds the data of ${identifier} could not be read: ${error.message}`);
    return null;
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
 * @param {boolean} component.synced Whether the component's data syncs (g: or r:).
 * @param {string} component.reason Why ensureAppVolumeMounted did not mount it.
 * @returns {Promise<string>} One of VolumeDecision.
 */
async function decide({
  identifier, appName, synced, reason,
}) {
  if (volumeService.isVolumeLost(reason)) return VolumeDecision.GIVE_UP;
  if (!volumeService.isVolumeDamaged(reason)) return VolumeDecision.NONE;
  if (!synced) return VolumeDecision.REPAIR;
  const heldElsewhere = await isDataHeldElsewhere(identifier, appName);
  if (heldElsewhere === null) return VolumeDecision.NONE;
  return heldElsewhere ? VolumeDecision.GIVE_UP : VolumeDecision.REPAIR;
}

module.exports = { VolumeDecision, decide, giveUp };
