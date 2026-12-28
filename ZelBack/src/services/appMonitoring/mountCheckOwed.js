// The components whose volume the syncthing monitor has given no mount verdict
// since this process started.
//
// What happened to a volume while FluxOS was not running raises nothing FluxOS
// hears, so every component installed at start is owed one check. A component
// stays here until that check ends in an outcome: its mount verified safe, or its
// folder demoted. Until then the monitor leaves its folder as it is and the
// primary election does not elect its app.

const owed = new Set();

/**
 * Records components as owed a mount check.
 * @param {Iterable<string>} componentIds Docker app identifiers, which are the syncthing folder ids.
 */
function owe(componentIds) {
  // eslint-disable-next-line no-restricted-syntax
  for (const componentId of componentIds) owed.add(componentId);
}

/**
 * Records that a component's mount check ended in an outcome.
 * @param {string} componentId
 */
function settle(componentId) {
  owed.delete(componentId);
}

/**
 * Whether a component is owed a mount check.
 * @param {string} componentId
 * @returns {boolean}
 */
function isOwed(componentId) {
  return owed.has(componentId);
}

/**
 * The components owed a mount check.
 * @returns {string[]}
 */
function owedIds() {
  return [...owed];
}

/**
 * Drops every component the predicate does not keep: one no longer installed is
 * owed nothing.
 * @param {function(string): boolean} keep
 */
function keepOnly(keep) {
  // eslint-disable-next-line no-restricted-syntax
  for (const componentId of owed) {
    if (!keep(componentId)) owed.delete(componentId);
  }
}

module.exports = {
  owe,
  settle,
  isOwed,
  owedIds,
  keepOnly,
};
