// The registered specifications this node cannot run, by app name: the
// specification's hash and why. The update pass records one whose image has no
// build for this node's architecture, and forgets it when it finds every image
// of that specification runnable here; the give-up pass reads it while that
// specification is still the registered one, and hands the app back as UNSUITED.
// Held in memory: after a restart the next update pass finds the same again.

const recorded = new Map();

/**
 * Records that this node cannot run an app at a specification.
 * @param {string} appName
 * @param {string} hash The specification's hash.
 * @param {string} reason Why.
 * @returns {void}
 */
function record(appName, hash, reason) {
  recorded.set(appName, { hash, reason });
}

/**
 * Why this node cannot run an app at a specification, or null when it has not
 * found that it cannot.
 * @param {string} appName
 * @param {string} hash The specification's hash.
 * @returns {string|null}
 */
function reasonFor(appName, hash) {
  const entry = recorded.get(appName);
  return entry?.hash === hash ? entry.reason : null;
}

/**
 * Forgets that this node cannot run an app at a specification.
 * @param {string} appName
 * @param {string} hash The specification's hash.
 * @returns {void}
 */
function forget(appName, hash) {
  if (recorded.get(appName)?.hash === hash) recorded.delete(appName);
}

/**
 * Forgets every app but the given ones.
 * @param {Set<string>} appNames The apps this node holds.
 * @returns {void}
 */
function keepOnly(appNames) {
  // eslint-disable-next-line no-restricted-syntax
  for (const appName of recorded.keys()) {
    if (!appNames.has(appName)) recorded.delete(appName);
  }
}

function clear() {
  recorded.clear();
}

module.exports = {
  record,
  forget,
  reasonFor,
  keepOnly,
  clear,
};
