// The volumes this node owes a size: an update's switch resizes a component's volume, and the app
// goes on at the update's version whether or not that works, as an update can change more than a
// disk. What is owed is kept in the component's runtime state from before the switch records the
// update, so a restart at any point finds it.
//
// A volume that is to grow is tried again while the app runs, after 1, 2, 4 ... blocks, at most
// MAX_RETRY_BLOCKS. One that is to shrink is shrunk by the method its update prepared
// (shrinkCopies): its copy put in place, or in place; one owed a shrink otherwise is shrunk when its
// containers are down for something else and a copy of it is ready.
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
const syncthingService = require('../syncthingService');
const syncthingFolderWrites = require('../appMonitoring/syncthingFolderWrites');
const shrinkCopies = require('./shrinkCopies');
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
 * Brings a volume to the size owed to it. One that cannot be is left owed, and so is one a
 * removal of the app stops.
 * @param {string} appId
 * @param {number} hdd
 * @param {AbortSignal|null} [signal] The signal of the operation holding the app.
 * @returns {Promise<void>}
 */
async function settle(appId, hdd, signal = null) {
  if (signal?.aborted) return;
  const identifier = dockerService.getBaseAppName(appId);
  try {
    await volumeService.resizeVolume(appId, hdd, signal);
    await settled(identifier, hdd);
  } catch (error) {
    if (signal?.aborted) return;
    retryLater(identifier, hdd, error);
  }
}

/**
 * Pauses a volume's syncthing folder, when it has one that is not paused already. Answers what
 * resumes it, or null when syncthing cannot be asked or refuses, so nothing may write to the
 * volume unseen.
 * @param {string} appId
 * @returns {Promise<(function(): Promise<void>)|null>}
 */
async function pauseFolder(appId) {
  const folders = await syncthingService.getConfigFolders().catch((error) => {
    log.error(`volumeResizes - syncthing could not be asked about ${appId}: ${error.message}`);
    return null;
  });
  if (folders === null) return null;
  const folder = folders.find((candidate) => candidate.id === appId);
  if (!folder || folder.paused) return async () => {};
  const response = await syncthingFolderWrites.patchFolder(appId, { paused: true }).catch((error) => ({ status: 'error', data: { message: error.message } }));
  if (response?.status !== 'success') {
    log.error(`volumeResizes - the syncthing folder of ${appId} could not be paused: ${response?.data?.message}`);
    return null;
  }
  return async () => {
    const resumed = await syncthingFolderWrites.patchFolder(appId, { paused: false }).catch((error) => ({ status: 'error', data: { message: error.message } }));
    if (resumed?.status !== 'success') log.error(`volumeResizes - the syncthing folder of ${appId} could not be resumed: ${resumed?.data?.message}`);
  };
}

/**
 * Shrinks a volume an update shrinks, with every container that mounts it down, by the method the
 * update prepared: its copy put in place, its syncthing folder paused across the last pass and the
 * swap; or in place. Otherwise it keeps its size, owed.
 * @param {string} appId
 * @param {number} hdd
 * @param {AbortSignal|null} [signal] The signal of the operation holding the app.
 * @returns {Promise<void>}
 */
async function shrink(appId, hdd, signal = null) {
  const method = shrinkCopies.methodFor(appId);
  if (method === 'inPlace') {
    await settle(appId, hdd, signal);
    return;
  }
  if (method !== 'copy') return;
  const resume = await pauseFolder(appId);
  if (!resume) return;
  try {
    if (await shrinkCopies.swap(appId)) await settled(dockerService.getBaseAppName(appId), hdd);
  } finally {
    await resume();
  }
}

/**
 * Puts in place the ready copies of volumes owed a shrink that only containers now down mount.
 * Called with an app's containers taken down for a reason of their own, before they are made again.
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
    if (isDown(component) && components.every((other) => isDown(other) || !mounts(other, index)) && shrinkCopies.methodFor(appId) === 'copy') {
      try {
        // eslint-disable-next-line no-await-in-loop
        const hdd = await appsRuntimeState.getResizeOwed(appId);
        if (hdd) {
          const release = volumeExecutor.reserveVolume(appId);
          try {
            // eslint-disable-next-line no-await-in-loop
            if (release) await shrink(appId, hdd);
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
    await operationRegistry.submit(appName, 'control', async (op) => {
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
      await volumeService.resizeVolume(appId, hdd, op.signal);
      await settled(identifier, hdd);
    }, { owner: 'volumeResizes' });
  } catch (error) {
    // Refused while another operation holds the app: asked again at the next block, and said so.
    if (error instanceof operationRegistry.OperationRefusedError || error instanceof operationRegistry.OperationPreemptedError) {
      const height = daemonServiceMiscRpcs.isDaemonSynced()?.data?.height ?? 0;
      tries.set(identifier, { attempts: tries.get(identifier)?.attempts ?? 0, retryAt: height + 1 });
      fluxEventBus.publish('volume:resizeDeferred', {
        identifier, hdd, height, retryAt: height + 1, reason: error.message,
      });
      return;
    }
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
  shrink,
  settleWhileDown,
  onBlock,
  clearForTests: () => {
    tries.clear();
    running = false;
  },
};
