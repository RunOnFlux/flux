const log = require('../../lib/log');
const dockerService = require('../dockerService');
const appInspector = require('../appManagement/appInspector');

/**
 * A component's volume that other components of its app mount too (`0:`, `c:`,
 * `cf:`) is replaced only while none of their containers runs. Docker holds one
 * mount of a volume for as long as any container has it, and gives every container
 * that starts meanwhile that same mount, so a new volume reaches nobody until all
 * of them are down.
 */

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
 * volume, once the volume is there: one that was waiting for it starts.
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

module.exports = { stopContainersSharing, recheckContainersSharing };
