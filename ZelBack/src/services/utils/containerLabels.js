/**
 * The docker labels FluxOS writes on the containers it creates, and the one
 * place they are read.
 *
 * Every key under `runonflux.` and `flux.` is FluxOS's. Docker copies an image's
 * own labels onto a container created from it, and a label given at create
 * wins only over the same key: an image can carry any label, and nothing can
 * remove one it carries. So a container is created with every key FluxOS uses
 * set, and with every other reserved key the image carries set to an empty
 * value (forCreate). A reserved label on a container FluxOS created is then
 * FluxOS's own, and an empty one reads as absent.
 */

const RESERVED_PREFIXES = Object.freeze(['runonflux.', 'flux.']);

const KEY = Object.freeze({
  ROLE: 'runonflux.role',
  APP: 'runonflux.app',
  COMPONENT: 'runonflux.component',
  OWNER: 'runonflux.owner',
  TESTRUN: 'runonflux.testrun',
  BURST_ELIGIBLE: 'flux.burst.eligible',
  BURST_CORES: 'flux.burst.cores',
});

const ROLE = Object.freeze({
  APP: 'app',
  FILEOP: 'fileop',
  TESTRUN: 'testrun',
});

/**
 * @param {string} key
 * @returns {boolean} Whether the key is in FluxOS's namespace.
 */
function isReserved(key) {
  return RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Every key FluxOS uses, empty, with the given values over them.
 * @param {Object<string, string>} values
 * @returns {Object<string, string>}
 */
function complete(values) {
  const labels = Object.fromEntries(Object.values(KEY).map((key) => [key, '']));
  Object.entries(values).forEach(([key, value]) => {
    if (value !== null && value !== undefined) labels[key] = String(value);
  });
  return labels;
}

/**
 * An application container's labels.
 * @param {object} identity
 * @param {string} identity.app
 * @param {string} identity.component - the component, or the app for an app of one container
 * @param {string|null} identity.owner
 * @param {number|null} identity.burstCores - the cores CPU burst is applied for; null when the app has none
 * @returns {Object<string, string>}
 */
function appLabels({
  app, component, owner, burstCores,
}) {
  return complete({
    [KEY.ROLE]: ROLE.APP,
    [KEY.APP]: app,
    [KEY.COMPONENT]: component,
    [KEY.OWNER]: owner,
    [KEY.BURST_ELIGIBLE]: burstCores ? 'true' : 'false',
    [KEY.BURST_CORES]: burstCores,
  });
}

/**
 * A file-operation container's labels.
 * @param {string} identifier - the component the operation works on, component_app
 * @returns {Object<string, string>}
 */
function fileOperationLabels(identifier) {
  return complete({ [KEY.ROLE]: ROLE.FILEOP, [KEY.APP]: identifier });
}

/**
 * The labels of a test run's containers and its network.
 * @param {string} runId
 * @returns {Object<string, string>}
 */
function testRunLabels(runId) {
  return complete({ [KEY.ROLE]: ROLE.TESTRUN, [KEY.TESTRUN]: runId });
}

/**
 * The labels a container is created with: FluxOS's own, and an empty value for
 * every other reserved key the image carries.
 * @param {Object<string, string>} own - from appLabels, fileOperationLabels or testRunLabels, with any unreserved labels beside
 * @param {Object<string, string>|null} imageLabels - the image's config labels
 * @returns {{labels: Object<string, string>, overridden: string[]}} overridden:
 *   the reserved keys the image carries, each of which the container holds as
 *   FluxOS wrote it.
 */
function forCreate(own, imageLabels) {
  const missing = Object.values(KEY).filter((key) => typeof own[key] !== 'string');
  if (missing.length) throw new Error(`Container labels are missing ${missing.join(', ')}`);
  const overridden = Object.keys(imageLabels || {}).filter(isReserved).sort();
  const labels = { ...Object.fromEntries(overridden.map((key) => [key, ''])), ...own };
  return { labels, overridden };
}

/**
 * A container's or network's labels: a listing carries them as `Labels`, an
 * inspect and docker's stored config as `Config.Labels`.
 * @param {object} object
 * @returns {Object<string, string>}
 */
function labelsOf(object) {
  return (object && (object.Labels || (object.Config && object.Config.Labels))) || {};
}

/**
 * @param {object} object
 * @param {string} key
 * @returns {string|null} The label's value; null when it is absent or empty.
 */
function read(object, key) {
  const value = labelsOf(object)[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

/** @returns {string|null} The role FluxOS created the container or network for. */
function roleOf(object) {
  return read(object, KEY.ROLE);
}

/** @returns {string|null} The app the container belongs to. */
function appOf(object) {
  return read(object, KEY.APP);
}

/** @returns {string|null} The test run the container or network belongs to. */
function testRunOf(object) {
  return read(object, KEY.TESTRUN);
}

/** @returns {number|null} The cores CPU burst is applied for; null when the container has none. */
function burstCoresOf(object) {
  if (read(object, KEY.BURST_ELIGIBLE) !== 'true') return null;
  const cores = parseFloat(read(object, KEY.BURST_CORES));
  return cores > 0 ? cores : null;
}

module.exports = {
  KEY,
  ROLE,
  isReserved,
  appLabels,
  fileOperationLabels,
  testRunLabels,
  forCreate,
  roleOf,
  appOf,
  testRunOf,
  burstCoresOf,
};
