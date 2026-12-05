const apicache = require('apicache');

/**
 * Groups of cached answers drawn from one source, each with a version that every
 * change to that source moves on. A cached answer is filed under the version its
 * request started at (routeGuards.cache), so an answer read before a change is
 * never served after it, however late its response ends.
 */

const versions = new Map();

/**
 * @param {string} group
 * @returns {number} The group's version now.
 */
function version(group) {
  return versions.get(group) ?? 0;
}

/**
 * Records that what the group's answers are drawn from has changed: later requests
 * look under the next version, and the answers kept under earlier ones are let go.
 * @param {string} group
 * @returns {void}
 */
function changed(group) {
  versions.set(group, version(group) + 1);
  apicache.clear(group);
}

module.exports = { changed, version };
