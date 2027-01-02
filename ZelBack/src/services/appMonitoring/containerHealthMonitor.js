const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const generalService = require('../generalService');
const appInstaller = require('../appLifecycle/appInstaller');
const { decryptEnterpriseApps } = require('../appQuery/appQueryService');
const { localAppsInformation } = require('../utils/appConstants');
const volumeService = require('../utils/volumeService');

/**
 * Whether a component whose container is recreated is to be given a new volume: only
 * when FluxOS owes it one. Its volume is mounted here when it is not.
 * @param {string} identifier `<component>_<app>`
 * @returns {Promise<boolean>}
 * @throws {Error} Marked transient, when its volume is neither mounted nor owed.
 */
async function needsNewVolume(identifier) {
  const volume = await volumeService.ensureAppVolumeMounted(identifier).catch((error) => ({ mounted: false, reason: error.message }));
  if (volume.mounted) return false;
  if (volume.reason === 'volume_owed') return true;
  const error = new Error(`the data volume of ${identifier} is not mounted (${volume.reason})`);
  error.transient = true;
  throw error;
}

/**
 * Recreates the container(s) for an app/component from its local spec, each on the
 * volume its component has.
 *
 * start: false creates a soft-installed container without starting it, for the
 * reconciler, whose next pass starts it against the component's desired state.
 *
 * signal: the operation's, which a removal aborts; the install stops at its next step.
 *
 * @param {string} componentIdentifier
 * @param {{start?: boolean, signal?: AbortSignal}} [options]
 */
async function recreateMissingContainers(componentIdentifier, options = {}) {
  const { start = true, signal = null } = options;
  const mainAppName = componentIdentifier.split('_')[1] || componentIdentifier;
  const dbopen = dbHelper.databaseConnection();
  const appsDatabase = dbopen.db(config.database.appslocal.database);

  const appsQuery = { name: mainAppName };
  const appsProjection = { projection: { _id: 0 } };
  let appSpec = await dbHelper.findOneInDatabase(appsDatabase, localAppsInformation, appsQuery, appsProjection);

  if (!appSpec) {
    throw new Error(`App ${mainAppName} not found in local database`);
  }

  const { readable: [decryptedSpec] } = await decryptEnterpriseApps([appSpec], { formatSpecs: false });
  if (!decryptedSpec) {
    // its components are inside the blob, so there is nothing to recreate from
    throw new Error(`App ${mainAppName} could not be decrypted`);
  }
  appSpec = decryptedSpec;

  if (!appSpec.compose || appSpec.compose.length === 0) {
    throw new Error(`App ${mainAppName} has no components to install`);
  }

  // A container can only be (re)created onto an existing docker network, but the
  // per-app network (fluxDockerNetwork_<app>) is otherwise created only at install
  // time (registerAppLocally). If it was pruned - docker prune, daemon restart -
  // every recreate below would loop forever on "network not found". Recreate it
  // first; ensureAppDockerNetwork returns early (no create, no firewall work) when
  // the network already exists, so the common intact-network recreate stays cheap.
  await appInstaller.ensureAppDockerNetwork(mainAppName);

  const tier = await generalService.nodeTier();
  const isComponent = componentIdentifier.includes('_');

  const components = isComponent
    ? appSpec.compose.filter((c) => c.name === componentIdentifier.split('_')[0])
    : appSpec.compose;
  if (!components.length) {
    throw new Error(`Component ${componentIdentifier.split('_')[0]} not found in app ${mainAppName}`);
  }

  for (const componentSpec of components) {
    componentSpec.cpu = componentSpec[`cpu${tier}`] || componentSpec.cpu;
    componentSpec.ram = componentSpec[`ram${tier}`] || componentSpec.ram;
    componentSpec.hdd = componentSpec[`hdd${tier}`] || componentSpec.hdd;
    // eslint-disable-next-line no-await-in-loop
    if (await needsNewVolume(`${componentSpec.name}_${mainAppName}`)) {
      // eslint-disable-next-line no-await-in-loop
      await appInstaller.installApplicationHard(componentSpec, mainAppName, true, null, appSpec, { signal });
    } else {
      // eslint-disable-next-line no-await-in-loop
      await appInstaller.installApplicationSoft(componentSpec, mainAppName, true, null, appSpec, { start, signal });
    }
  }

  log.info(`Successfully recreated missing containers for ${componentIdentifier}`);
}

module.exports = {
  recreateMissingContainers,
};
