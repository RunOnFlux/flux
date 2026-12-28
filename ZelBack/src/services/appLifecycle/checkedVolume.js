// What follows a check of an app volume that no caller waited for: boot's mount pass and the
// syncthing monitor go on to the next volume when one starts (volumeService.ensureAppVolumeMounted).

const log = require('../../lib/log');
const appTamperingDetectionService = require('../appTamperingDetectionService');
const appReconciler = require('../appMonitoring/appReconciler');
const fileOperationRecovery = require('../appSystem/fileOperationRecovery');

/**
 * Has the component passed now that its volume is checked: a volume that mounted lets it run, and
 * one that did not is repaired or given up. What a file operation left on a volume that mounted is
 * reclaimed first, as boot's own recovery reads mounted volumes only.
 * @param {string} appId Docker app identifier.
 * @param {{mounted: boolean, imageMoved?: boolean, reason?: string}} result As ensureAppVolumeMounted gives it.
 * @returns {Promise<void>}
 */
async function settled(appId, result) {
  if (result.imageMoved) {
    await appTamperingDetectionService.recordEvent(
      appId,
      'volume_image_moved',
      'Volume image was found somewhere other than where this node recorded it',
    );
  }
  if (result.mounted) {
    await fileOperationRecovery.recoverInterruptedFileOperations()
      .catch((error) => log.error(`checkedVolume - what file operations left on ${appId} was not reclaimed: ${error.message}`));
  }
  appReconciler.enqueue(appId);
}

module.exports = { settled };
