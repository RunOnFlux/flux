// When a docker image may leave this node: when nothing wants it.
//
// An image is its id. It is wanted while
//   - a container runs it or was created from it, running or stopped: its id is
//     the container's ImageID, or it holds the platform manifest the container
//     was created from (ImageManifestDescriptor). On the containerd store an
//     image pulled under a new index is another image holding the same one,
//   - it is FluxOS's own file-operation image (fluxapps.volumeOperations: its
//     reference and pinned ids), which runs only while a file operation does, or
//   - anything may be between pulling an image and creating its container: an
//     install, redeploy or rebuild holding its app, or a test run in progress
//     (holdImages). While one is, nothing is removed and a later pass takes it.
// Every image this node removes goes through reclaim, so no removal site decides
// on its own. reclaimImages offers the images an app's containers ran, once they
// are gone; pruneUnusedImages offers every image on the node, at boot, every
// imageReapPeriod blocks and after a test run.
//
// The check that nothing is being built and the call that removes the image run
// in one synchronous step, with no await between them: an operation that starts
// after the check pulls after the removal was sent, and so pulls the image again.
// Keep it so.
//
// A tagged image is removed by its tags, the last of which removes the image; an
// image with no tag by its id (docker refuses an id that more than one tag names).
// A removal docker refuses because something still uses the image (409), or of an
// image already gone (404), is the answer it should be, not a fault. Nothing is
// forced.
//
// Every offer publishes images:reaped: why it was made (cause: pass, redeploy,
// uninstall) and what became of each image offered.

const config = require('config');
const log = require('../../lib/log');
const dockerService = require('../dockerService');
const operationRegistry = require('../utils/operationRegistry');
const fluxEventBus = require('../utils/fluxEventBus');

// what needs images outside the operation registry, while it runs
let holders = 0;

/**
 * Holds every image on the node for work that pulls images without holding an
 * app (a test run), until the returned function is called.
 * @returns {function(): void} Lets the hold go; a second call does nothing.
 */
function holdImages() {
  holders += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holders -= 1;
  };
}

// FluxOS's own image, by the reference it is pulled as and the ids it is pinned to
function ownImage() {
  const { image, imageIds = {}, indexId } = config.fluxapps.volumeOperations;
  return { ids: new Set([...Object.values(imageIds), indexId].filter(Boolean)), references: new Set([image].filter(Boolean)) };
}

function somethingBuilding() {
  return holders > 0 || operationRegistry.anyHeldOfType('install', 'redeploy', 'rebuild');
}

// the image ids and platform manifests containers run or were created from
async function imagesInUse() {
  const containers = await dockerService.dockerListContainers(true);
  return new Set((containers || [])
    .flatMap((container) => [container.ImageID, container.ImageManifestDescriptor?.digest])
    .filter(Boolean));
}

/**
 * What became of an image offered for removal.
 */
const Reaped = Object.freeze({
  REMOVED: 'removed',
  OWN: 'own',
  IN_USE: 'inUse',
  // docker refused the removal: something it knows of uses the image
  REFUSED: 'refused',
  FAILED: 'failed',
  DEFERRED: 'deferred',
});

// an image docker lists, as its id, the manifests it holds and the references to
// remove it by
function describe(image) {
  const tags = (image.RepoTags || []).filter((tag) => tag && tag !== '<none>:<none>');
  return {
    id: image.Id,
    manifests: (image.Manifests || []).map((manifest) => manifest.ID).filter(Boolean),
    references: tags.length ? tags : [image.Id],
  };
}

function published(cause, images) {
  const outcome = {
    removed: images.filter((image) => image.outcome === Reaped.REMOVED).length,
    kept: images.filter((image) => ![Reaped.REMOVED, Reaped.DEFERRED].includes(image.outcome)).length,
    deferred: images.filter((image) => image.outcome === Reaped.DEFERRED).length,
    images,
  };
  fluxEventBus.publish('images:reaped', { cause, ...outcome });
  return outcome;
}

/**
 * Removes the given images that nothing wants.
 * @param {string} cause Why they are offered, as images:reaped reports it.
 * @param {Array<{id: string, manifests: string[], references: string[]}>} images Each
 *   image as its id, the manifests it holds and the references to remove it by.
 * @param {object} [options]
 * @param {function(string): void} [options.report] Told what happens to each image.
 * @returns {Promise<{removed: number, kept: number, deferred: number, images: Array<{id: string, outcome: string}>}>}
 */
async function reclaim(cause, images, { report = () => {} } = {}) {
  if (!images.length) return published(cause, []);
  const own = ownImage();
  let inUse;
  try {
    inUse = await imagesInUse();
  } catch (error) {
    log.warn(`imageReaper - nothing removed: the containers could not be listed (${error.message})`);
    return published(cause, images.map((image) => ({ id: image.id, outcome: Reaped.DEFERRED })));
  }
  const outcomes = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const image of images) {
    let outcome = Reaped.REMOVED;
    if (own.ids.has(image.id) || image.references.some((reference) => own.references.has(reference))) {
      outcome = Reaped.OWN;
    } else if (inUse.has(image.id) || image.manifests.some((manifest) => inUse.has(manifest))) {
      outcome = Reaped.IN_USE;
      report(`Image ${image.references[0]} is used by a container; left`);
    } else {
      // eslint-disable-next-line no-restricted-syntax
      for (const reference of image.references) {
        // the check and the removal in one synchronous step (header)
        const removal = somethingBuilding() ? null : dockerService.appDockerImageRemove(reference);
        if (!removal) {
          outcome = Reaped.DEFERRED;
          report(`Image ${image.references[0]} left for a later pass: an app is being built`);
          break;
        }
        // eslint-disable-next-line no-await-in-loop
        outcome = await removal.then(() => Reaped.REMOVED, (error) => {
          if (error.statusCode === 404) return Reaped.REMOVED;
          if (error.statusCode === 409) {
            report(`Image ${reference} is still in use; left`);
            return Reaped.REFUSED;
          }
          log.error(`imageReaper - ${reference} could not be removed: ${error.message}`);
          return Reaped.FAILED;
        });
        if (outcome !== Reaped.REMOVED) break;
      }
      if (outcome === Reaped.REMOVED) report(`Image ${image.references[0]} removed`);
    }
    outcomes.push({ id: image.id, outcome });
  }
  return published(cause, outcomes);
}

/**
 * Removes the images an app's containers ran, by their ids, if nothing wants them.
 * An id no longer on the node is already gone.
 * @param {Array<(string|null)>} ids The containers' ImageIDs, read before the containers
 *   went; an empty entry, for an image that could not be read, is skipped.
 * @param {object} options
 * @param {string} options.cause Why they are offered, as images:reaped reports it.
 * @param {function(string): void} [options.report]
 * @returns {Promise<{removed: number, kept: number, deferred: number, images: Array<{id: string, outcome: string}>}>}
 */
async function reclaimImages(ids, { cause, report } = {}) {
  const offered = new Set((ids || []).filter(Boolean));
  if (!offered.size) return { removed: 0, kept: 0, deferred: 0, images: [] };
  let listed;
  try {
    listed = await dockerService.dockerListImages({ manifests: true });
  } catch (error) {
    log.warn(`imageReaper - nothing removed: the images could not be listed (${error.message})`);
    return published(cause, [...offered].map((id) => ({ id, outcome: Reaped.DEFERRED })));
  }
  const images = (listed || []).filter((image) => offered.has(image.Id)).map(describe);
  return reclaim(cause, images, { report });
}

/**
 * Removes every image on this node that nothing wants.
 * @returns {Promise<{removed: number, kept: number, deferred: number, images: Array<{id: string, outcome: string}>}>}
 */
async function pruneUnusedImages() {
  let listed;
  try {
    listed = await dockerService.dockerListImages({ manifests: true });
  } catch (error) {
    log.warn(`imageReaper - nothing removed: the images could not be listed (${error.message})`);
    return { removed: 0, kept: 0, deferred: 0, images: [] };
  }
  const outcome = await reclaim('pass', (listed || []).map(describe));
  if (outcome.removed || outcome.deferred) {
    log.info(`imageReaper - removed ${outcome.removed} image(s), kept ${outcome.kept}, left ${outcome.deferred} for a later pass`);
  }
  return outcome;
}

module.exports = {
  Reaped,
  holdImages,
  reclaimImages,
  pruneUnusedImages,
};
