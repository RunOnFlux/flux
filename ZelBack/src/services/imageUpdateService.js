/**
 * Image Update Service
 *
 * Native FluxOS service that monitors installed apps for image updates
 * and triggers soft redeploys when newer images are available.
 * Replaces the external containrrr/watchtower Docker container.
 */

const crypto = require('crypto');
const config = require('config');
const log = require('../lib/log');
const dockerService = require('./dockerService');
const appQueryService = require('./appQuery/appQueryService');
const advancedWorkflows = require('./appLifecycle/advancedWorkflows');
const registryCredentialHelper = require('./utils/registryCredentialHelper');
const { ImageVerifier } = require('./utils/imageVerifier');
const serviceHelper = require('./serviceHelper');
const fluxEventBus = require('./utils/fluxEventBus');
const appTurns = require('./appNeighbours/appTurns');

const CHECK_INTERVAL = config.fluxapps.imageUpdateCheckIntervalMs || 6 * 60 * 60 * 1000;
const DELAY_BETWEEN_APPS = config.fluxapps.imageUpdateDelayBetweenAppsMs || 5000;
const DELAY_AFTER_REDEPLOY = config.fluxapps.imageUpdateDelayAfterRedeployMs || 2 * 60 * 1000;
const INITIAL_DELAY_MIN = config.fluxapps.imageUpdateInitialDelayMinMs || 10 * 60 * 1000;
const INITIAL_DELAY_MAX = config.fluxapps.imageUpdateInitialDelayMaxMs || 30 * 60 * 1000;
const DELAY_BETWEEN_COMPONENTS = config.fluxapps.imageUpdateDelayBetweenComponentsMs || 1000;
// How soon an app waiting for its turn asks again when its schedule cannot be told.
const TURN_RECHECK_MS = 60 * 1000;

// Apps whose new images wait for this holder's turn: appName -> { operation, timer }.
const waitingForTurn = new Map();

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
 * Gets the remote manifest digest from a registry.
 * @param {string} repotag Image tag (e.g., 'nginx:latest')
 * @param {string|null} repoauth Authentication string (encrypted for v7, plain for v8+)
 * @param {number} specVersion Application specification version
 * @param {string} appName Application name (for credential caching)
 * @returns {Promise<{error: string|null, digest: string|null}>} Result object with error and digest
 */
async function getRemoteManifestDigest(repotag, repoauth, specVersion, appName) {
  try {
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
        return { error: 'credentials_failed', digest: null };
      }
    }

    const verifier = new ImageVerifier(repotag, verifierOptions);

    if (verifier.parseError) {
      log.warn(`Failed to parse image tag ${repotag}: ${verifier.errorDetail}`);
      return { error: 'parse_error', digest: null };
    }

    const digest = await verifier.fetchManifestDigestOnly();

    if (verifier.error) {
      const { errorMeta } = verifier;
      if (errorMeta && errorMeta.errorType === 'rate_limit') {
        log.warn(`Rate limited while checking ${repotag}`);
        return { error: 'rate_limited', digest: null };
      }
      log.warn(`Failed to fetch manifest digest for ${repotag}: ${verifier.errorDetail}`);
      return { error: 'fetch_failed', digest: null };
    }

    return { error: null, digest };
  } catch (error) {
    log.warn(`Error getting remote manifest digest for ${repotag}: ${error.message}`);
    return { error: 'exception', digest: null };
  }
}

/**
 * The reference naming a digest in a tag's repository.
 * @param {string} repotag `repo:tag`, `repo` or `repo@sha256:...`
 * @param {string} digest
 * @returns {string} `repo@digest`
 */
function digestReference(repotag, digest) {
  const [named] = repotag.split('@');
  const tagAt = named.lastIndexOf(':');
  const repository = tagAt > named.lastIndexOf('/') ? named.slice(0, tagAt) : named;
  return `${repository}@${digest}`;
}

/**
 * Compares one container's image with its tag in the registry. The registry is
 * asked only for the tag's digest; whether that digest names the image the
 * container runs is docker's answer, so an image known under several digests, or
 * one already pulled under a new one, is current without a pull.
 * @param {string} containerName Full container name
 * @param {string} label App name, or app/component, for the log
 * @param {string} repotag Image tag of the container
 * @param {string|null} repoauth Registry authentication
 * @param {number} specVersion Application specification version
 * @param {string} appName Application name (for credential caching)
 * @returns {Promise<{rateLimited: boolean, update: object|null}>} The update found, if any
 */
async function checkContainerForUpdate(containerName, label, repotag, repoauth, specVersion, appName) {
  const remoteResult = await getRemoteManifestDigest(repotag, repoauth || null, specVersion, appName);

  if (remoteResult.error === 'rate_limited') {
    return { rateLimited: true, update: null };
  }

  if (!remoteResult.digest) {
    log.warn(`Could not get remote digest for ${label}, skipping`);
    return { rateLimited: false, update: null };
  }

  let match;
  try {
    match = await dockerService.containerImageMatch(containerName, digestReference(repotag, remoteResult.digest));
  } catch (error) {
    log.warn(`Could not compare ${label} with ${remoteResult.digest}, skipping: ${error.message}`);
    return { rateLimited: false, update: null };
  }
  fluxEventBus.count('imageUpdate:imageMatch', containerName, match);

  if (match === dockerService.ImageMatch.SAME) return { rateLimited: false, update: null };

  log.info(`Update available for ${label}: ${repotag} names ${remoteResult.digest}, ${match === dockerService.ImageMatch.ABSENT ? 'not on this node' : 'another image than the one running'}`);
  return { rateLimited: false, update: { repotag, remoteDigest: remoteResult.digest } };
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
 * Redeploys an app onto the images its tags name now. The images are pulled with
 * the app running; the app is taken down only when one is not the image its
 * container runs. Publishes what happened, once it has: imageUpdate:imageUnchanged,
 * imageUpdate:redeployed, imageUpdate:redeployNotStarted (the app is as it was)
 * or imageUpdate:redeployFailed (the reconciler converges the app from its row).
 * @param {object} appSpec Application specification
 * @returns {Promise<boolean>} True when the app was taken down to be redeployed
 */
async function triggerAppUpdate(appSpec) {
  try {
    log.info(`Updating ${appSpec.name} onto the images its tags name`);

    const outcome = await advancedWorkflows.softRedeployOntoTaggedImages(appSpec.name);
    // an app another operation holds is left for the next check
    if (!outcome) return false;
    const { SoftRedeployOutcome } = advancedWorkflows;
    const event = {
      [SoftRedeployOutcome.UNCHANGED]: 'imageUpdate:imageUnchanged',
      [SoftRedeployOutcome.REDEPLOYED]: 'imageUpdate:redeployed',
      [SoftRedeployOutcome.NOT_STARTED]: 'imageUpdate:redeployNotStarted',
      [SoftRedeployOutcome.FAILED]: 'imageUpdate:redeployFailed',
    }[outcome];
    fluxEventBus.publish(event, { appName: appSpec.name });

    return outcome === SoftRedeployOutcome.REDEPLOYED || outcome === SoftRedeployOutcome.FAILED;
  } catch (error) {
    log.error(`Error triggering redeploy for ${appSpec.name}: ${error.message}`);
    return false;
  }
}

/**
 * What an app's holders go down for when they move onto new images: the same on every holder that
 * finds the same digests, so holders stuck on one set of images count toward the stop together.
 * @param {Array<{name: string, remoteDigest: string}>} components The components with new images.
 * @returns {string}
 */
function imageOperationOf(components) {
  const digests = components.map(({ name, remoteDigest }) => `${name}@${remoteDigest}`).sort().join('|');
  return `image:${crypto.createHash('sha256').update(digests).digest('hex').slice(0, 32)}`;
}

/**
 * Asks again at `at` whether this holder may move the app onto its new images.
 * @param {object} appSpec
 * @param {string} operation
 * @param {number} at Epoch ms.
 */
function askAgainAt(appSpec, operation, at) {
  clearTimeout(waitingForTurn.get(appSpec.name)?.timer);
  // eslint-disable-next-line no-use-before-define
  const timer = setTimeout(() => updateInTurn(appSpec, operation).catch((error) => log.error(`imageUpdateService - ${appSpec.name}: ${error.message}`)), Math.max(0, at - Date.now()));
  timer.unref?.();
  waitingForTurn.set(appSpec.name, { operation, timer });
}

/**
 * Moves an app onto its new images in this holder's group's turn, once a neighbour has taken its
 * "down"; otherwise asks again when the turn allows. Tells the app's holders it is up once the
 * redeploy has ended, whatever its outcome.
 * @param {object} appSpec
 * @param {string} operation
 * @returns {Promise<boolean>} True when the app was taken down to be redeployed.
 */
async function updateInTurn(appSpec, operation) {
  const decision = await appTurns.decide(appSpec.name, 'short', operation);
  const heard = decision.go && await appTurns.goingDown(appSpec.name, 'short', operation);
  fluxEventBus.publish('imageUpdate:turn', {
    appName: appSpec.name, operation, go: heard, why: decision.go && !heard ? 'no neighbour took its down entry' : decision.why, at: Date.now(),
  });
  if (!heard) {
    askAgainAt(appSpec, operation, decision.askAt ?? Date.now() + TURN_RECHECK_MS);
    return false;
  }
  clearTimeout(waitingForTurn.get(appSpec.name)?.timer);
  waitingForTurn.delete(appSpec.name);
  try {
    return await triggerAppUpdate(appSpec);
  } finally {
    await appTurns.backUp(appSpec.name).catch((error) => log.error(`imageUpdateService - ${appSpec.name}: its holders were not told it is up: ${error.message}`));
  }
}

/**
 * Moves an app onto the images its tags name now: in this holder's turn while app neighbours are
 * in force and the app takes turns, at once otherwise. An app already waiting for its turn for
 * the same images is left waiting.
 * @param {object} appSpec
 * @param {Array<{name: string, remoteDigest: string}>} components The components with new images.
 * @returns {Promise<boolean>} True when the app was taken down to be redeployed.
 */
async function updateApp(appSpec, components) {
  if (!appTurns.inForce() || !await appTurns.takesTurns(appSpec.name)) return triggerAppUpdate(appSpec);
  const operation = imageOperationOf(components);
  if (waitingForTurn.get(appSpec.name)?.operation === operation) return false;
  return updateInTurn(appSpec, operation);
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

        if (!updateStatus.needsUpdate && waitingForTurn.has(appSpec.name)) {
          clearTimeout(waitingForTurn.get(appSpec.name).timer);
          waitingForTurn.delete(appSpec.name);
        }

        if (updateStatus.needsUpdate) {
          // eslint-disable-next-line no-await-in-loop
          const redeployTriggered = await updateApp(appSpec, updateStatus.components);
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
  waitingForTurn.forEach(({ timer }) => clearTimeout(timer));
  waitingForTurn.clear();
  log.info('Image update service stopped');
}

module.exports = {
  removeWatchtowerContainer,
  startImageUpdateService,
  stopImageUpdateService,
  checkForImageUpdates,
  // Exported for testing
  getRemoteManifestDigest,
  digestReference,
  checkAppForUpdates,
  triggerAppUpdate,
  imageOperationOf,
  updateApp,
};
