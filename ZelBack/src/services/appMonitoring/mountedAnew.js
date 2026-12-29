// The components whose volume was mounted while syncthing may already have had its folder.
//
// Syncthing puts a folder in error when it finds the volume away, and looks again only at its
// rescan interval. The marker it misses comes back with the volume, so nothing else tells that
// the folder can go on. A component stays here until the syncthing monitor has read its folder
// out of error, or had syncthing scan it.

const noted = new Set();

/**
 * @param {string} componentId Docker app identifier, which is the syncthing folder id.
 */
function note(componentId) {
  noted.add(componentId);
}

/**
 * @param {string} componentId
 */
function settle(componentId) {
  noted.delete(componentId);
}

/**
 * @returns {string[]}
 */
function ids() {
  return [...noted];
}

module.exports = { note, settle, ids };
