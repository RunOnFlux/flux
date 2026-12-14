// The volumes this node owes a size: an update's switch resizes a component's volume, and the app
// goes on at the update's version whether or not that works, as an update can change more than a
// disk. What is owed is kept in the component's runtime state from before the switch records the
// update, so a restart at any point finds it.
//
// A volume that is to grow is tried again while the app runs, after 1, 2, 4 ... blocks, at most
// MAX_RETRY_BLOCKS. One that is to shrink has to be in use by nothing, so it waits until the app's
// containers that mount it are down for something else (settleWhileDown).
const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const dockerService = require('../dockerService');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const mountParser = require('../utils/mountParser');
const operationRegistry = require('../utils/operationRegistry');
const volumeService = require('../utils/volumeService');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const volumeExecutor = require('../appSystem/volumeExecutor');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
const { localAppsInformation } = require('../utils/appConstants');

const MAX_RETRY_BLOCKS = 64;

// component identifier -> { attempts, retryAt }, the block its next try is due at; Infinity for a
// volume that is to shrink.
const tries = new Map();
let running = false;

function retryLater(identifier, hdd, error) {
  const height = daemonServiceMiscRpcs.isDaemonSynced()?.data?.height ?? 0;
  const attempts = (tries.get(identifier)?.attempts ?? 0) + 1;
  const retryAt = height + Math.min(2 ** (attempts - 1), MAX_RETRY_BLOCKS);
  tries.set(identifier, { attempts, retryAt });
  log.error(`volumeResizes - the volume of ${identifier} is not ${hdd} GB yet, and keeps what it holds: ${error.message}`);
  fluxEventBus.publish('volume:resizeFailed', {
    identifier, hdd, height, retryAt, reason: error.message,
  });
}

async function settled(identifier, hdd) {
  await appsRuntimeState.setResizeOwed(identifier, null);
  tries.delete(identifier);
  fluxEventBus.publish('volume:resized', { identifier, hdd });
}

/**
 * Records the sizes an update gives its components' volumes as owed, before the update is recorded
 * as installed. Rejects when one cannot be recorded.
 * @param {Array<{appId: string, hdd: number}>} resizes
 * @returns {Promise<void>}
 */
async function owe(resizes) {
  for (const { appId, hdd } of resizes) {
    // eslint-disable-next-line no-await-in-loop
    await appsRuntimeState.setResizeOwed(appId, hdd);
    tries.delete(dockerService.getBaseAppName(appId));
  }
}

/**
 * Brings a volume to the size owed to it. One that cannot be is left owed.
 * @param {string} appId
 * @param {number} hdd
 * @returns {Promise<void>}
 */
async function settle(appId, hdd) {
  const identifier = dockerService.getBaseAppName(appId);
  try {
    await volumeService.resizeVolume(appId, hdd);
    await settled(identifier, hdd);
  } catch (error) {
    retryLater(identifier, hdd, error);
  }
}

/**
 * Shrinks the volumes that are owed it and that only containers now down mount. Called with an app's
 * containers taken down for a reason of their own, before they are made again. A volume that a file
 * operation is using, or that still does not shrink, is left owed.
 * @param {object} appSpecs the app's specification
 * @param {string[]} [down] the names of the components that are down, every one by default
 * @returns {Promise<void>}
 */
async function settleWhileDown(appSpecs, down = null) {
  const components = appSpecs.version >= 4 ? appSpecs.compose : [appSpecs];
  const isDown = (component) => down === null || down.includes(component.name);
  const mounts = (component, index) => {
    try {
      return mountParser.parseContainerData(component.containerData).allMounts.some(({ componentIndex }) => componentIndex === index);
    } catch {
      return false;
    }
  };
  for (const [index, component] of components.entries()) {
    const appId = dockerService.getAppIdentifier(appSpecs.version >= 4 ? `${component.name}_${appSpecs.name}` : appSpecs.name);
    if (isDown(component) && components.every((other) => isDown(other) || !mounts(other, index))) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const hdd = await appsRuntimeState.getResizeOwed(appId);
        // eslint-disable-next-line no-await-in-loop
        if (hdd && await volumeService.wouldShrink(appId, hdd) && (await volumeService.checkResize(appId, hdd)).fits) {
          const release = volumeExecutor.reserveVolume(appId);
          try {
            // eslint-disable-next-line no-await-in-loop
            if (release) await settle(appId, hdd);
          } finally {
            release?.();
          }
        }
      } catch (error) {
        log.error(`volumeResizes - the size owed to the volume of ${appId} was not looked at: ${error.message}`);
      }
    }
  }
}

/**
 * The size an app's installed specification gives a component's volume; undefined when the app or
 * the component is not installed.
 */
async function installedHdd(appName, identifier) {
  const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
  const row = await dbHelper.findOneInDatabase(database, localAppsInformation, { name: appName }, { projection: { _id: 0 } });
  if (!row) return undefined;
  // eslint-disable-next-line global-require
  const appQueryService = require('../appQuery/appQueryService');
  const { readable: [app] } = await appQueryService.decryptEnterpriseApps([row], { formatSpecs: false });
  if (!app) throw new Error('its installed specification cannot be decrypted');
  if (app.version <= 3) return app.hdd;
  return app.compose.find((component) => `${component.name}_${app.name}` === identifier)?.hdd;
}

// Tries one volume that is owed a size, as an operation holding its app.
async function tryAgain(identifier, hdd) {
  const appName = identifier.split('_').pop();
  const appId = dockerService.getAppIdentifier(identifier);
  try {
    await operationRegistry.submit(appName, 'control', async () => {
      const installed = await installedHdd(appName, identifier);
      if (installed !== hdd) {
        // The update it was owed by is not the one installed; what is installed owes its own.
        await appsRuntimeState.setResizeOwed(identifier, null);
        tries.delete(identifier);
        return;
      }
      if (await volumeService.wouldShrink(appId, hdd)) {
        tries.set(identifier, { attempts: 0, retryAt: Infinity });
        return;
      }
      const { fits, refusal } = await volumeService.checkResize(appId, hdd);
      if (!fits) throw new Error(refusal);
      await volumeService.resizeVolume(appId, hdd);
      await settled(identifier, hdd);
    }, { owner: 'volumeResizes' });
  } catch (error) {
    // Refused while another operation holds the app: asked again at the next block.
    if (error instanceof operationRegistry.OperationRefusedError || error instanceof operationRegistry.OperationPreemptedError) return;
    retryLater(identifier, hdd, error);
  }
}

/**
 * A block processed at the tip: tries each volume owed a size whose next try is due.
 * @param {number} height
 * @returns {Promise<void>}
 */
async function onBlock(height) {
  if (running || !globalState.bootAppsDecided) return;
  running = true;
  try {
    for (const { identifier, resizeOwed } of await appsRuntimeState.resizesOwed()) {
      // eslint-disable-next-line no-await-in-loop
      if (height >= (tries.get(identifier)?.retryAt ?? 0)) await tryAgain(identifier, resizeOwed);
    }
  } catch (error) {
    log.error(`volumeResizes - the sizes owed could not be read, again at the next block: ${error.message}`);
  } finally {
    running = false;
  }
}

module.exports = {
  owe,
  settle,
  settleWhileDown,
  onBlock,
  clearForTests: () => {
    tries.clear();
    running = false;
  },
};
