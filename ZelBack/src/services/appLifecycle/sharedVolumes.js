const log = require('../../lib/log');
const dockerService = require('../dockerService');
const appInspector = require('../appManagement/appInspector');
const globalState = require('../utils/globalState');
const mountParser = require('../utils/mountParser');

/**
 * A component's volume that other components of its app mount too (`0:`, `c:`,
 * `cf:`) is replaced only while none of their containers runs. Docker holds one
 * mount of a volume for as long as any container has it, and gives every container
 * that starts meanwhile that same mount, so a new volume reaches nobody until all
 * of them are down.
 *
 * And a component starts only once every replicated volume it mounts has caught up
 * on this node. A mount source has to exist when a container starts, so one started
 * sooner would be given an empty file made in place of the one still on its way,
 * and would keep it: a container holds the file it was started on.
 */

/**
 * Whether a component's own volume replicates and has yet to catch up on this node:
 * its folder does not send, and the syncthing monitor has neither found it whole nor
 * chosen it to seed the others. An `s:` volume sends from every holder at once and
 * is never waited for.
 * @param {object} component The component's specification.
 * @param {string} appId Its identifier, e.g. fluxdb_myapp.
 * @returns {boolean}
 */
function volumeIsCatchingUp(component, appId) {
  if (!['g', 'r'].includes(mountParser.getComponentSyncMode(component.containerData))) return false;
  return globalState.receiveOnlySyncthingAppsCache.get(appId)?.restarted !== true
    && !globalState.promotedFolderIds?.has(appId);
}

/**
 * The components whose volumes a component mounts and that are still catching up on
 * this node.
 * @param {object} appSpecifications The app's specification.
 * @param {object} component The component's specification.
 * @returns {string[]} Their identifiers, e.g. fluxdb_myapp; none for a specification that cannot be read.
 */
function volumesCatchingUp(appSpecifications, component) {
  const compose = Array.isArray(appSpecifications?.compose) ? appSpecifications.compose : [];
  let mounts;
  try {
    mounts = mountParser.parseContainerData(component.containerData).allMounts;
  } catch {
    return [];
  }
  const owners = new Set(mounts.map(({ componentIndex }) => compose[componentIndex]).filter((owner) => owner && owner.name !== component.name));
  return [...owners]
    .map((owner) => ({ owner, appId: dockerService.getAppIdentifier(`${owner.name}_${appSpecifications.name}`) }))
    .filter(({ owner, appId }) => volumeIsCatchingUp(owner, appId))
    .map(({ appId }) => appId);
}

// The states of a container that has its mounts.
const UP = new Set(['running', 'paused', 'restarting']);

const nameOf = (container) => container.Names[0].slice(1);

/**
 * Has the reconciler look at a component again: at once, or when the operation
 * holding its app ends.
 * @param {string} containerName
 */
function recheck(containerName) {
  // appReconciler requires this module's callers
  // eslint-disable-next-line global-require
  const appReconciler = require('../appMonitoring/appReconciler');
  appReconciler.enqueue(containerName);
}

/**
 * Stops the other containers that mount a component's volume, before it is taken down
 * or a new one is made. Starting them again is the reconciler's, which starts
 * none while a volume it mounts is missing; one its owner stopped, or a standby,
 * stays down.
 * @param {string} appId The component whose volume it is, e.g. fluxdb_myapp.
 * @param {function(string): void} [report] Told each container it stops.
 * @returns {Promise<void>} Rejects while one of them still runs, or when docker cannot say.
 */
async function stopContainersSharing(appId, report = (status) => log.info(status)) {
  const running = async () => (await dockerService.containersSharingVolumeOf(appId)).filter((container) => UP.has(container.State)).map(nameOf);
  const names = await running();
  if (!names.length) return;
  await Promise.all(names.map(async (name) => {
    report(`Stopping ${name}, which mounts the volume of ${appId}...`);
    try {
      await dockerService.appDockerStop(name);
      appInspector.stopAppMonitoring(dockerService.getBaseAppName(name), false);
    } catch (error) {
      log.error(`sharedVolumes - ${name} was not stopped: ${error.message}`);
    }
    recheck(name);
  }));
  const left = await running();
  if (left.length) throw new Error(`The volume of ${appId} is in use by ${left.join(', ')}, which could not be stopped`);
}

/**
 * Has the reconciler look again at the other containers that mount a component's
 * volume, once the volume is there and once it has caught up: one that was waiting
 * for it starts.
 * @param {string} appId The component whose volume it is.
 * @returns {Promise<void>}
 */
async function recheckContainersSharing(appId) {
  try {
    (await dockerService.containersSharingVolumeOf(appId)).map(nameOf).forEach(recheck);
  } catch (error) {
    log.warn(`sharedVolumes - what mounts the volume of ${appId} could not be read, and starts at the reconciler's next sweep: ${error.message}`);
  }
}

module.exports = {
  volumeIsCatchingUp, volumesCatchingUp, stopContainersSharing, recheckContainersSharing, recheck,
};
