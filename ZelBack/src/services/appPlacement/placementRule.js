// How an app's copies hold its region, read from its registered specification:
// what the spawner fills and what a leaving copy counts must agree, so both ask
// here.
//
// An app's copies are counted in its region when it has a geolocation and its old
// copies leave only once copies in the region stay: an app with synced data, or a
// keep or loose app (geolocationMode). Otherwise every copy counts.
//
// An enterprise app's components are read from its decrypted specification, so
// this answers on Arcane alone for one; elsewhere it rejects. A specification is
// read once per hash.

const { checkAndDecryptAppSpecs } = require('../utils/enterpriseHelper');
const geolocationMode = require('./geolocationMode');
const appEvacuationSafety = require('../appLifecycle/appEvacuationSafety');

const CACHE_LIMIT = 1000;
const byHash = new Map();

/**
 * @typedef {object} PlacementRule
 * @property {string} mode A GeolocationMode.
 * @property {boolean} synced The app has a g:, r: or s: component.
 * @property {Array<string>} geolocation The app's geolocation entries.
 * @property {boolean} restricted The app has a geolocation.
 * @property {boolean} regionCounting Its copies are counted in its region.
 * @property {object} readable The specification, decrypted where it is an
 *   enterprise one.
 */

/**
 * The placement rule of a specification.
 * @param {object} spec A registered app specification.
 * @returns {Promise<PlacementRule>}
 */
async function placementRuleOf(spec) {
  if (spec.hash && byHash.has(spec.hash)) return byHash.get(spec.hash);
  const readable = await checkAndDecryptAppSpecs(spec);
  const mode = geolocationMode.geolocationModeOf(readable);
  const synced = appEvacuationSafety.syncedComponents(readable).length > 0;
  const geolocation = Array.isArray(readable.geolocation) ? readable.geolocation : [];
  const restricted = geolocation.length > 0;
  const rule = {
    mode,
    synced,
    geolocation,
    restricted,
    regionCounting: restricted && (synced || geolocationMode.keepsCount(mode)),
    readable,
  };
  if (spec.hash) {
    if (byHash.size >= CACHE_LIMIT) byHash.clear();
    byHash.set(spec.hash, rule);
  }
  return rule;
}

/**
 * The placement rule already read for a specification's hash, or null.
 * @param {string} hash
 * @returns {PlacementRule|null}
 */
function knownRule(hash) {
  return byHash.get(hash) ?? null;
}

/**
 * Forgets every rule read.
 * @returns {void}
 */
function forgetRules() {
  byHash.clear();
}

module.exports = {
  placementRuleOf,
  knownRule,
  forgetRules,
};
