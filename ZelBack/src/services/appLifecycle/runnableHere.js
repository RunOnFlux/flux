/**
 * Whether this node can run an app: the one answer the primary election acts on and gives the
 * other holders. A component cannot run here while
 *
 *   its container is gone and could not be rebuilt,
 *   its volume is not mounted, or
 *   its volume is owed the mount check every start begins with.
 *
 * Asked of every component, synced or not: an app one of whose components cannot run is broken
 * on this node, whatever the others do.
 */

const dockerService = require('../dockerService');
const mountParser = require('../utils/mountParser');
const volumeService = require('../utils/volumeService');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const mountCheckOwed = require('../appMonitoring/mountCheckOwed');

/**
 * Reads what stops components from running here, once for any number of apps. Rejects when the
 * failed rebuilds cannot be read.
 * @returns {Promise<function(object): Array<{identifier: string, reason: string}>>} Given an
 *   installed app specification, decrypted: its components that cannot run here, in compose order.
 */
async function readCannotRunHere() {
  const notRebuilt = new Set(await appsRuntimeState.failedRebuildIdentifiers());
  return (installedApp) => mountParser.componentIdentifiers(installedApp).flatMap((identifier) => {
    if (notRebuilt.has(identifier)) return [{ identifier, reason: 'container_not_rebuilt' }];
    const appId = dockerService.getAppIdentifier(identifier);
    const reason = volumeService.mountFault(appId) ?? (mountCheckOwed.isOwed(appId) ? 'mount_check_owed' : null);
    return reason ? [{ identifier, reason }] : [];
  });
}

module.exports = { readCannotRunHere };
