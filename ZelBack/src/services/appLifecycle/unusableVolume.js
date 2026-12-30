/**
 * What a node does with an installed app a component of which has a data volume that does not
 * mount, once ensureAppVolumeMounted has made the repairs e2fsck makes unasked.
 *
 * LOST - its image is not on the node, is not the one the node made, or is on a disk that is gone
 * or failing. There is nothing to repair: the app is given up, and the network places it on a
 * node that can run it.
 *
 * DAMAGED - its filesystem needs a repair that can lose files without saying so. A synced
 * component is given up when another holder says of its own copy that its volume holds its
 * data, that it needs nothing and that its index lists data: files lost here would be deleted
 * from it. It is repaired when every other holder says its index lists none of the data, or
 * that its volume is gone, as what the repair saves is all there is. A holder whose node has
 * not looked at the folder yet, or cannot mount its volume, says neither: a folder made again
 * over a volume that holds the data lists nothing until its first scan has ended. While neither
 * is said, neither is done: the rest may be only here. Data that does not sync is repaired. The app is
 * given up when the repair does not make the filesystem whole.
 *
 * What a holder lists is no proof that its volume holds it, so the folder is named in what
 * this node asks its other holders for as long as its volume is damaged (askedFolders). Each
 * answers from its own syncthing and from a look at its own volume begun after it was first
 * asked, so the first answers say nothing of its disk, and a later pass decides.
 *
 * Anything else, and anything that cannot be told, decides nothing: the app stays as it is.
 */

const log = require('../../lib/log');
const dockerService = require('../dockerService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const registryManager = require('../appDatabase/registryManager');
const fluxEventBus = require('../utils/fluxEventBus');
const volumeService = require('../utils/volumeService');
const askedFolders = require('../appMonitoring/askedFolders');
const globalState = require('../utils/globalState');
const { createPeerFolderLiveness } = require('../appMonitoring/peerFolderLiveness');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const localRemovalQueue = require('./localRemovalQueue');

const VolumeDecision = Object.freeze({ NONE: 'none', REPAIR: 'repair', GIVE_UP: 'giveUp' });

// Why this node names a folder to its other holders (askedFolders).
const VOLUME_DAMAGED = 'volumeDamaged';

/**
 * What each other holder of a component says of its own copy of a folder this node names to it.
 * @param {string} folder The component's folder id.
 * @param {string} appName
 * @returns {Promise<Array<{gone: boolean, looked: boolean, own: object|null}>|null>} By holder:
 *   `gone` when its volume's image is gone; `looked` once its node has looked at the folder since
 *   it started and has its volume mounted; `own` as it answered (appQueryService.askedFolderAnswer),
 *   null from a holder that did not answer for the folder. Null when it cannot be told who holds
 *   the app: the app database is not current, or this node's address or the app's locations cannot
 *   be read.
 */
async function otherHoldersSay(folder, appName) {
  if (!globalState.appDatabase.ready) return null;
  try {
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddr) return null;
    const holders = (await registryManager.appLocation(appName)).filter(({ ip }) => !socketAddressesMatch(ip, localSocketAddr));
    const liveness = createPeerFolderLiveness(localSocketAddr);
    const answers = await Promise.all(holders.map(({ ip }) => liveness.read(ip)));
    return answers.map((answer) => ({
      gone: Boolean(answer?.volumeGone?.includes(folder)),
      looked: answer?.ready === true && !answer.notLookedAt?.includes(folder) && !answer.heldOut?.includes(folder),
      own: answer?.asked?.[folder]?.own ?? null,
    }));
  } catch (error) {
    log.warn(`unusableVolume - what the other holders of ${folder} say could not be read: ${error.message}`);
    return null;
  }
}

// A holder whose volume holds its data, and whose copy needs nothing and lists data.
const holdsEverything = ({ own }) => own?.diskHoldsItsData === true && own.needsNothing === true && own.listsData === true;
// A holder whose volume is gone, or whose node has looked at the folder and whose index lists
// none of the data.
const holdsNone = ({ gone, looked, own }) => gone || (looked && own?.listsData === false);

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
  const folder = dockerService.getAppIdentifier(identifier);
  const asksItsHolders = synced && !volumeService.isVolumeLost(reason) && volumeService.isVolumeDamaged(reason);
  if (!asksItsHolders) askedFolders.stopAsking(folder, VOLUME_DAMAGED);
  if (volumeService.isVolumeLost(reason)) return VolumeDecision.GIVE_UP;
  if (!volumeService.isVolumeDamaged(reason)) return VolumeDecision.NONE;
  if (!synced) return VolumeDecision.REPAIR;
  askedFolders.ask(folder, VOLUME_DAMAGED);
  const said = await otherHoldersSay(folder, appName);
  if (!said) return VolumeDecision.NONE;
  if (said.some(holdsEverything)) return VolumeDecision.GIVE_UP;
  return said.every(holdsNone) ? VolumeDecision.REPAIR : VolumeDecision.NONE;
}

/**
 * Ends what decide began for a component whose volume is mounted again: its folder is no longer
 * named to the other holders for a damaged volume.
 * @param {string} identifier
 */
function mounted(identifier) {
  askedFolders.stopAsking(dockerService.getAppIdentifier(identifier), VOLUME_DAMAGED);
}

module.exports = {
  VolumeDecision, decide, giveUp, mounted,
};
