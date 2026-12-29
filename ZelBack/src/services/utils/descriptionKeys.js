// The keys an app's owner sets in a description: `quorum:true`, `waitHealthy:true`,
// `stopTimeout:60`. `=` stands for `:`, there may be spaces around it, and the case of a key
// does not matter.

const config = require('config');

// Docker's own time between SIGTERM and SIGKILL.
const DOCKER_STOP_SECONDS = 10;

/**
 * Whether an app's description carries `<key>:true`.
 * @param {object} spec
 * @param {string} key
 * @returns {boolean}
 */
function asksFor(spec, key) {
  return typeof spec?.description === 'string' && new RegExp(`\\b${key}\\s*[:=]\\s*true\\b`, 'i').test(spec.description);
}

/**
 * The seconds a description gives a container to end in: `stopTimeout:<seconds>`, at most
 * `config.fluxapps.maxStopTimeoutSeconds`.
 * @param {{description?: string}|null|undefined} described An app's specification, or a component's.
 * @returns {number|null} Null when it names no whole number of seconds from 1 up.
 */
function stopTimeoutIn(described) {
  if (typeof described?.description !== 'string') return null;
  const [, named] = described.description.match(/\bstopTimeout\s*[:=]\s*(\d+)s?(?!\w|\.\d)/i) ?? [];
  const seconds = Number(named ?? 0);
  return seconds >= 1 ? Math.min(seconds, config.fluxapps.maxStopTimeoutSeconds) : null;
}

/**
 * The seconds a container has between SIGTERM and SIGKILL when the app is stopped: its
 * component's own, or else the app's.
 * @param {object|null|undefined} appSpec The app's specification.
 * @param {object} [component] One of its components; none for an app before components.
 * @returns {number|null} Null for Docker's own.
 */
function stopTimeoutOf(appSpec, component) {
  return stopTimeoutIn(component) ?? stopTimeoutIn(appSpec);
}

/**
 * stopTimeoutOf for each of an app's containers, in the order of its components.
 * @param {object} appSpec
 * @returns {Array<number|null>}
 */
function stopTimeoutsOf(appSpec) {
  const components = appSpec.version <= 3 ? [undefined] : appSpec.compose ?? [];
  return components.map((component) => stopTimeoutOf(appSpec, component));
}

/**
 * How much longer than with Docker's own time an app's containers may take to stop, one after
 * another.
 * @param {object} appSpec
 * @returns {number} ms
 */
function extraStopMs(appSpec) {
  return stopTimeoutsOf(appSpec)
    .reduce((total, seconds) => total + Math.max(0, (seconds ?? DOCKER_STOP_SECONDS) - DOCKER_STOP_SECONDS) * 1000, 0);
}

module.exports = {
  DOCKER_STOP_SECONDS,
  asksFor,
  stopTimeoutIn,
  stopTimeoutOf,
  stopTimeoutsOf,
  extraStopMs,
};
