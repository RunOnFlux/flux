/**
 * Image Update Service
 *
 * Native FluxOS service that monitors installed apps for image updates
 * and triggers soft redeploys when newer images are available.
 * Replaces the external containrrr/watchtower Docker container.
 */

const config = require('config');
const log = require('../lib/log');
const dockerService = require('./dockerService');
const appQueryService = require('./appQuery/appQueryService');
const advancedWorkflows = require('./appLifecycle/advancedWorkflows');
const registryCredentialHelper = require('./utils/registryCredentialHelper');
const { ImageVerifier } = require('./utils/imageVerifier');
const serviceHelper = require('./serviceHelper');
const fluxEventBus = require('./utils/fluxEventBus');
const imageReaper = require('./appLifecycle/imageReaper');

const CHECK_INTERVAL = config.fluxapps.imageUpdateCheckIntervalMs || 6 * 60 * 60 * 1000;
const DELAY_BETWEEN_APPS = config.fluxapps.imageUpdateDelayBetweenAppsMs || 5000;
const DELAY_AFTER_REDEPLOY = config.fluxapps.imageUpdateDelayAfterRedeployMs || 2 * 60 * 1000;
const INITIAL_DELAY_MIN = config.fluxapps.imageUpdateInitialDelayMinMs || 10 * 60 * 1000;
const INITIAL_DELAY_MAX = config.fluxapps.imageUpdateInitialDelayMaxMs || 30 * 60 * 1000;
const DELAY_BETWEEN_COMPONENTS = config.fluxapps.imageUpdateDelayBetweenComponentsMs || 1000;

// Track the timers
let checkIntervalTimer = null;
let initialDelayTimer = null;

/**
 * Removes the existing flux_watchtower container if it exists.
 * Called during startup to clean up the old Watchtower approach.
 * @returns {Promise<boolean>} True if container was found and removed, false otherwise
 */
async function removeWatchtowerContainer() {
  try {
    const containers = await dockerService.dockerListContainers(true);
    const watchtowerContainer = containers.find(
      (container) => container.Names.some((name) => name === '/flux_watchtower'),
    );

    if (!watchtowerContainer) {
      log.info('No flux_watchtower container found to remove');
      return false;
    }

    log.info('Found flux_watchtower container, stopping and removing...');

    try {
      // Get the container object and stop it
      const container = dockerService.getDockerContainer(watchtowerContainer.Id);
      if (watchtowerContainer.State === 'running') {
        await container.stop();
        log.info('flux_watchtower container stopped');
      }
      await container.remove();
      log.info('flux_watchtower container removed');
    } catch (stopError) {
      // Container might already be stopped, try to remove directly
      log.warn(`Error stopping watchtower container: ${stopError.message}, attempting remove`);
      try {
        const container = dockerService.getDockerContainer(watchtowerContainer.Id);
        await container.remove({ force: true });
        log.info('flux_watchtower container force removed');
      } catch (removeError) {
        log.error(`Failed to remove flux_watchtower container: ${removeError.message}`);
        return false;
      }
    }

    // Optionally remove the watchtower image
    try {
      const images = await dockerService.dockerListImages();
      const watchtowerImage = images.find(
        (img) => img.RepoTags && img.RepoTags.some((tag) => tag.startsWith('containrrr/watchtower')),
      );
      if (watchtowerImage) {
        await dockerService.appDockerImageRemove(watchtowerImage.Id);
        log.info('containrrr/watchtower image removed');
      }
    } catch (imageError) {
      // Image removal is optional, don't fail if it doesn't work
      log.warn(`Could not remove watchtower image: ${imageError.message}`);
    }

    return true;
  } catch (error) {
    log.error(`Error in removeWatchtowerContainer: ${error.message}`);
    return false;
  }
}

/**
 * Gets the image of a container: its id and every registry digest it is known by.
 *
 * One image id can carry several RepoDigests: a registry can publish the same
 * image under a new manifest (an index rebuilt with a fresh attestation, a
 * re-push, a copy under another name), and each pull that resolves to the
 * same id appends its digest to the list in pull order. Any one of them names
 * this image, so the list is returned whole - comparing only the first one
 * makes an image that is already current look outdated forever, and every
 * check then soft redeploys the app.
 * @param {string} containerName Full container name (e.g., 'fluxMyApp' or 'fluxweb_MyApp')
 * @returns {Promise<{id: string, digests: string[]}|null>} The image id and its digests
 *   (sha256:xxx), or null if the image has no digest
 */
async function getLocalImage(containerName) {
  try {
    const containerInfo = await dockerService.dockerContainerInspect(containerName);
    if (!containerInfo || !containerInfo.Image) {
      log.warn(`Container ${containerName} not found or has no image`);
      return null;
    }

    const images = await dockerService.dockerListImages();
    const containerImage = images.find((img) => img.Id === containerInfo.Image);

    if (!containerImage) {
      log.warn(`Image for container ${containerName} not found in local images`);
      return null;
    }

    // RepoDigests contains entries like "repo@sha256:xxx"
    const digests = [];
    (containerImage.RepoDigests || []).forEach((repoDigest) => {
      const digestMatch = typeof repoDigest === 'string' && repoDigest.match(/@(sha256:[a-f0-9]+)$/);
      if (digestMatch && !digests.includes(digestMatch[1])) digests.push(digestMatch[1]);
    });

    if (digests.length) return { id: containerImage.Id, digests };

    log.warn(`No RepoDigests found for container ${containerName}`);
    return null;
  } catch (error) {
    log.warn(`Error getting local image digests for ${containerName}: ${error.message}`);
    return null;
  }
}

/**
 * Builds an ImageVerifier for an app's image, with the app's registry credentials.
 * @param {string} repotag Image tag (e.g., 'nginx:latest')
 * @param {string|null} repoauth Authentication string (encrypted for v7, plain for v8+)
 * @param {number} specVersion Application specification version
 * @param {string} appName Application name (for credential caching)
 * @returns {Promise<{error: string|null, verifier: ImageVerifier|null}>} The verifier, or why there is none
 */
async function createVerifier(repotag, repoauth, specVersion, appName) {
  const verifierOptions = {};

  // Get credentials if authentication is required
  if (repoauth && specVersion >= 7) {
    try {
      const credentials = await registryCredentialHelper.getCredentials(
        repotag,
        repoauth,
        specVersion,
        appName,
      );
      if (credentials) {
        verifierOptions.credentials = credentials;
      }
    } catch (credError) {
      log.warn(`Failed to get credentials for ${appName}/${repotag}: ${credError.message}`);
      return { error: 'credentials_failed', verifier: null };
    }
  }

  const verifier = new ImageVerifier(repotag, verifierOptions);

  if (verifier.parseError) {
    log.warn(`Failed to parse image tag ${repotag}: ${verifier.errorDetail}`);
    return { error: 'parse_error', verifier: null };
  }

  return { error: null, verifier };
}

/**
 * Gets the remote manifest digest from a registry.
 * @param {string} repotag Image tag (e.g., 'nginx:latest')
 * @param {string|null} repoauth Authentication string (encrypted for v7, plain for v8+)
 * @param {number} specVersion Application specification version
 * @param {string} appName Application name (for credential caching)
 * @returns {Promise<{error: string|null, digest: string|null, verifier: ImageVerifier|null}>} Result
 *   object with error and digest, and the verifier that asked (to ask the same registry more)
 */
async function getRemoteManifestDigest(repotag, repoauth, specVersion, appName) {
  try {
    const { error, verifier } = await createVerifier(repotag, repoauth, specVersion, appName);
    if (error) return { error, digest: null, verifier: null };

    const digest = await verifier.fetchManifestDigestOnly();

    if (verifier.error) {
      const { errorMeta } = verifier;
      if (errorMeta && errorMeta.errorType === 'rate_limit') {
        log.warn(`Rate limited while checking ${repotag}`);
        return { error: 'rate_limited', digest: null, verifier: null };
      }
      log.warn(`Failed to fetch manifest digest for ${repotag}: ${verifier.errorDetail}`);
      return { error: 'fetch_failed', digest: null, verifier: null };
    }

    return { error: null, digest, verifier };
  } catch (error) {
    log.warn(`Error getting remote manifest digest for ${repotag}: ${error.message}`);
    return { error: 'exception', digest: null, verifier: null };
  }
}

// Remote digests already found to name the very image a container runs, by
// container: { appName, imageId, digests }. A tag republished with identical content
// keeps a new digest that docker never recorded (nothing pulled it), so without
// this every cycle would read the registry's configs again to learn the same.
const sameImageDigests = new Map();
// A tag is republished a few times at most between two real updates; past this
// the oldest digest learned is forgotten (and read again if it ever comes back).
const SAME_IMAGE_DIGESTS_KEPT = 8;

/**
 * Forgets what was learned for containers of apps no longer installed here.
 * @param {Set<string>} installedAppNames Names of the apps installed now
 */
function pruneSameImageDigests(installedAppNames) {
  [...sameImageDigests.entries()].forEach(([containerName, entry]) => {
    if (!installedAppNames.has(entry.appName)) sameImageDigests.delete(containerName);
  });
}

// The registry's name for this node's architecture. FluxOS runs on the node
// itself, so its own process architecture is the node's.
const NODE_ARCHITECTURE = { x64: 'amd64', arm64: 'arm64' }[process.arch] || null;

/**
 * Whether a remote digest names the image a container already runs: the same
 * image republished under a new manifest (a fresh index or attestation) has a
 * new digest but the same config, and the config digest is the image's id.
 * Redeploying onto it would pull the image the node has and restart the app for
 * nothing.
 * @param {string} containerName Full container name
 * @param {string} appName Application name
 * @param {{id: string}} localImage The container's image
 * @param {string} remoteDigest The digest the tag names now
 * @param {ImageVerifier} verifier A verifier for the tag's repository
 * @returns {Promise<{rateLimited: boolean, same: boolean}>} Whether it is the same image
 */
async function isSameImage(containerName, appName, localImage, remoteDigest, verifier) {
  const known = sameImageDigests.get(containerName);
  if (known && known.imageId === localImage.id && known.digests.has(remoteDigest)) {
    return { rateLimited: false, same: true };
  }

  try {
    const configDigests = await verifier.fetchImageConfigDigests(remoteDigest, { architecture: NODE_ARCHITECTURE });
    if (verifier.error) {
      const { errorMeta } = verifier;
      if (errorMeta && errorMeta.errorType === 'rate_limit') return { rateLimited: true, same: false };
      log.warn(`Could not read the image configs of ${remoteDigest} for ${containerName}: ${verifier.errorDetail}`);
      return { rateLimited: false, same: false };
    }
    if (!configDigests || !configDigests.includes(localImage.id)) return { rateLimited: false, same: false };
  } catch (error) {
    log.warn(`Error reading the image configs of ${remoteDigest} for ${containerName}: ${error.message}`);
    return { rateLimited: false, same: false };
  }

  const entry = known && known.imageId === localImage.id ? known : { appName, imageId: localImage.id, digests: new Set() };
  entry.digests.add(remoteDigest);
  if (entry.digests.size > SAME_IMAGE_DIGESTS_KEPT) entry.digests.delete(entry.digests.values().next().value);
  sameImageDigests.set(containerName, entry);
  return { rateLimited: false, same: true };
}

/**
 * Compares one container's image with its tag in the registry.
 * @param {string} containerName Full container name
 * @param {string} label App name, or app/component, for the log
 * @param {string} repotag Image tag of the container
 * @param {string|null} repoauth Registry authentication
 * @param {number} specVersion Application specification version
 * @param {string} appName Application name (for credential caching)
 * @returns {Promise<{rateLimited: boolean, update: object|null}>} The update found, if any
 */
async function checkContainerForUpdate(containerName, label, repotag, repoauth, specVersion, appName) {
  const localImage = await getLocalImage(containerName);

  if (!localImage) {
    log.debug(`Could not get local digest for ${label}, skipping`);
    return { rateLimited: false, update: null };
  }

  const remoteResult = await getRemoteManifestDigest(repotag, repoauth || null, specVersion, appName);

  if (remoteResult.error === 'rate_limited') {
    return { rateLimited: true, update: null };
  }

  if (!remoteResult.digest) {
    log.warn(`Could not get remote digest for ${label}, skipping`);
    return { rateLimited: false, update: null };
  }

  // The tag still names this image when its digest is any of the image's
  // digests, not only the first one docker recorded.
  if (localImage.digests.includes(remoteResult.digest)) {
    return { rateLimited: false, update: null };
  }

  // A limit or an error while reading the configs leaves it unknown whether the
  // tag still names this image: redeploy, as this check did before it could tell.
  // The next HEAD meets the same limit and ends the cycle there.
  const sameImage = await isSameImage(containerName, appName, localImage, remoteResult.digest, remoteResult.verifier);
  if (sameImage.rateLimited) {
    log.warn(`Rate limited while reading the image configs of ${repotag}; treating ${remoteResult.digest} as an update`);
  }
  if (sameImage.same) {
    log.info(`${label}: ${repotag} moved to ${remoteResult.digest}, which is the image already running (${localImage.id}); no redeploy`);
    return { rateLimited: false, update: null };
  }

  log.info(`Update available for ${label}: ${localImage.digests.join(', ')} -> ${remoteResult.digest}`);
  return {
    rateLimited: false,
    update: {
      repotag,
      localDigests: localImage.digests,
      remoteDigest: remoteResult.digest,
    },
  };
}

/**
 * Checks if a specific app needs an update.
 * @param {object} appSpec Application specification
 * @returns {Promise<{needsUpdate: boolean, components: Array, rateLimited: boolean}>} Update status and components that need updates
 */
async function checkAppForUpdates(appSpec) {
  const result = { needsUpdate: false, components: [], rateLimited: false };

  try {
    // Handle v1-v3 apps (single container)
    if (appSpec.version < 4) {
      const checked = await checkContainerForUpdate(
        dockerService.getAppIdentifier(appSpec.name),
        appSpec.name,
        appSpec.repotag,
        appSpec.repoauth,
        appSpec.version,
        appSpec.name,
      );

      if (checked.rateLimited) {
        result.rateLimited = true;
        return result;
      }

      if (checked.update) {
        result.needsUpdate = true;
        result.components.push({ name: appSpec.name, ...checked.update });
      }

      return result;
    }

    // Handle v4+ apps (compose with multiple components)
    if (!appSpec.compose || !Array.isArray(appSpec.compose)) {
      log.warn(`App ${appSpec.name} has no compose array, skipping`);
      return result;
    }

    // eslint-disable-next-line no-restricted-syntax
    for (const component of appSpec.compose) {
      // Container naming: flux{componentName}_{appName}
      // eslint-disable-next-line no-await-in-loop
      const checked = await checkContainerForUpdate(
        `${dockerService.getAppIdentifier(component.name)}_${appSpec.name}`,
        `${appSpec.name}/${component.name}`,
        component.repotag,
        component.repoauth,
        appSpec.version,
        appSpec.name,
      );

      if (checked.rateLimited) {
        result.rateLimited = true;
        return result;
      }

      if (checked.update) {
        result.needsUpdate = true;
        result.components.push({ name: component.name, ...checked.update });
      }

      // Add delay between component checks for rate limiting
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(DELAY_BETWEEN_COMPONENTS);
    }

    return result;
  } catch (error) {
    log.warn(`Error checking updates for ${appSpec.name}: ${error.message}`);
    return result;
  }
}

/**
 * Triggers a soft redeploy for an app.
 * @param {object} appSpec Application specification
 * @returns {Promise<boolean>} True if redeploy was triggered, false otherwise
 */
async function triggerAppUpdate(appSpec) {
  try {
    log.info(`Triggering soft redeploy for ${appSpec.name}`);
    fluxEventBus.publish('imageUpdate:redeployTriggered', { appName: appSpec.name });

    // Call softRedeploy without response object (internal call); an app another
    // operation holds is left for the next check.
    if (!await advancedWorkflows.softRedeploy(appSpec, null, { wait: false })) return false;

    fluxEventBus.publish('imageUpdate:redeployComplete', { appName: appSpec.name });

    return true;
  } catch (error) {
    log.error(`Error triggering redeploy for ${appSpec.name}: ${error.message}`);
    return false;
  }
}

/**
 * Main function that checks all installed apps for updates.
 * Called periodically by the interval timer.
 */
async function checkForImageUpdates() {
  log.info('Starting image update check cycle');

  try {
    // Get all installed apps
    const installedAppsResponse = await appQueryService.installedApps();

    if (installedAppsResponse.status !== 'success' || !installedAppsResponse.data) {
      log.warn('Could not get installed apps list');
      return;
    }

    // Decrypt enterprise apps (version 8 with encrypted content)
    const { readable: apps, unreadable } = await appQueryService.decryptEnterpriseApps(installedAppsResponse.data, { formatSpecs: false });
    if (unreadable.length) {
      // their images are inside the blob - checking them would find none and
      // read as up to date
      log.warn(`Skipping image update checks for undecryptable apps: ${unreadable.map((app) => app.name).join(', ')}`);
    }
    log.info(`Checking ${apps.length} installed apps for image updates`);
    pruneSameImageDigests(new Set(installedAppsResponse.data.map((app) => app.name)));

    let updatesTriggered = 0;
    let appsChecked = 0;

    // eslint-disable-next-line no-restricted-syntax
    for (const appSpec of apps) {
      try {
        appsChecked += 1;

        // eslint-disable-next-line no-await-in-loop
        const updateStatus = await checkAppForUpdates(appSpec);

        if (updateStatus.rateLimited) {
          log.warn('Rate limited by registry, aborting remaining checks this cycle');
          break;
        }

        if (updateStatus.needsUpdate) {
          // eslint-disable-next-line no-await-in-loop
          const redeployTriggered = await triggerAppUpdate(appSpec);
          if (redeployTriggered) {
            updatesTriggered += 1;
            // Wait longer after triggering a redeploy
            // eslint-disable-next-line no-await-in-loop
            await serviceHelper.delay(DELAY_AFTER_REDEPLOY);
          }
        }

        // Add delay between apps for rate limiting
        // eslint-disable-next-line no-await-in-loop
        await serviceHelper.delay(DELAY_BETWEEN_APPS);
      } catch (error) {
        log.warn(`Error checking app ${appSpec.name}: ${error.message}`);
      }
    }

    log.info(`Image update check cycle complete: checked ${appsChecked} apps, triggered ${updatesTriggered} updates`);
    // what the updates replaced
    if (updatesTriggered) await imageReaper.pruneUnusedImages();
    fluxEventBus.publish('imageUpdate:checked', { appsChecked, updatesTriggered });
  } catch (error) {
    log.error(`Error in image update check cycle: ${error.message}`);
  }
}

/**
 * Starts the image update service.
 * Sets up the periodic check interval with staggered startup to prevent
 * synchronized checks across nodes.
 */
function startImageUpdateService() {
  log.info('Starting native image update service');

  // Clear any existing interval
  if (checkIntervalTimer) {
    clearInterval(checkIntervalTimer);
  }

  // Calculate random initial delay between 10-30 minutes
  // This prevents all nodes from hitting registries at the same time
  const initialDelay = INITIAL_DELAY_MIN + Math.floor(Math.random() * (INITIAL_DELAY_MAX - INITIAL_DELAY_MIN));
  const initialDelayMinutes = Math.round(initialDelay / 1000 / 60);

  log.info(`Image update service will run first check in ${initialDelayMinutes} minutes`);

  // Run initial check after random delay, then start the regular interval
  initialDelayTimer = setTimeout(async () => {
    initialDelayTimer = null;
    log.info('Running initial image update check');
    await checkForImageUpdates();

    // Start the regular interval after the first check completes
    checkIntervalTimer = setInterval(checkForImageUpdates, CHECK_INTERVAL);
    log.info(`Image update service interval started. Check interval: ${CHECK_INTERVAL / 1000 / 60 / 60} hours`);
  }, initialDelay);

  log.info('Image update service started');
}

/**
 * Stops the image update service.
 * Clears the periodic check interval.
 */
function stopImageUpdateService() {
  if (initialDelayTimer) {
    clearTimeout(initialDelayTimer);
    initialDelayTimer = null;
  }
  if (checkIntervalTimer) {
    clearInterval(checkIntervalTimer);
    checkIntervalTimer = null;
  }
  log.info('Image update service stopped');
}

module.exports = {
  removeWatchtowerContainer,
  startImageUpdateService,
  stopImageUpdateService,
  checkForImageUpdates,
  // Exported for testing
  getLocalImage,
  getRemoteManifestDigest,
  isSameImage,
  resetSameImageDigests: () => sameImageDigests.clear(),
  checkAppForUpdates,
  triggerAppUpdate,
};
