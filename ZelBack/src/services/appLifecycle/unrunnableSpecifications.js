// The registered specifications this node cannot run, by app name: the
// specification's hash, why, and the image found unrunnable with the digest its
// tag named then. The update pass records one whose image has no build for this
// node's architecture, and forgets it when it finds every image of that
// specification runnable here; the give-up pass reads it while that
// specification is still the registered one, and hands the app back as UNSUITED
// while the tag still names that digest. Held in memory: after a restart the
// next update pass finds the same again.

const recorded = new Map();

/**
 * Records that this node cannot run an app at a specification.
 * @param {string} appName
 * @param {string} hash The specification's hash.
 * @param {string} reason Why.
 * @param {{component: string, repotag: string, digest: string|null}|null} image The
 *   image found unrunnable: the component (the app's name for a specification
 *   without components), its tag, and the digest the tag named.
 * @returns {void}
 */
function record(appName, hash, reason, image = null) {
  recorded.set(appName, { hash, reason, image });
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
 * The image an app was found unrunnable for at a specification, or null when
 * that is not recorded.
 * @param {string} appName
 * @param {string} hash The specification's hash.
 * @returns {{component: string, repotag: string, digest: string|null}|null}
 */
function imageFor(appName, hash) {
  const entry = recorded.get(appName);
  return entry?.hash === hash ? entry.image : null;
}

/**
 * Forgets a finding made about a build its tag no longer names. A finding
 * recorded since, about another digest, is kept.
 * @param {string} appName
 * @param {string} hash The specification's hash.
 * @param {string} digest The digest the finding was about.
 * @returns {void}
 */
function forgetDigest(appName, hash, digest) {
  const entry = recorded.get(appName);
  if (entry?.hash === hash && entry.image?.digest === digest) recorded.delete(appName);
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
  imageFor,
  forgetDigest,
  keepOnly,
  clear,
};
