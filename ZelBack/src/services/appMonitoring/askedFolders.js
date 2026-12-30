// The folders this node asks the other holders about, by name, in the question it puts
// to each of them once a monitor pass (peerFolderLiveness). A holder answers for a named
// folder from its own syncthing and its own volume, at the ask
// (appQueryService.promotedFolderHoldings), so a folder is named only while something
// here decides on that answer: each caller names it for a reason of its own and takes
// that reason back when it no longer decides on it.
//
// A folder is named with the time this node last began asking about it for a reason:
// each reason is a finding of this node's about its own copy, and a holder that looks
// at its volume for the asker goes by that time, since a look made before the finding
// says nothing of what the finding's cause did to that holder.

// folder id -> { since: number, reasons: Set<string> }
const asked = new Map();

/**
 * Names a folder in what this node asks the other holders, for one reason. A reason
 * the folder is already asked about for changes nothing.
 * @param {string} folderId
 * @param {string} reason What decides on the answer.
 */
function ask(folderId, reason) {
  const entry = asked.get(folderId) ?? { since: 0, reasons: new Set() };
  if (entry.reasons.has(reason)) return;
  entry.reasons.add(reason);
  entry.since = Date.now();
  asked.set(folderId, entry);
}

/**
 * Takes one reason for asking about a folder back. A folder no reason is left for is
 * no longer named.
 * @param {string} folderId
 * @param {string} reason
 */
function stopAsking(folderId, reason) {
  const entry = asked.get(folderId);
  if (!entry) return;
  entry.reasons.delete(reason);
  if (!entry.reasons.size) asked.delete(folderId);
}

/**
 * Drops every folder the predicate does not keep: one no longer installed is not
 * asked about.
 * @param {function(string): boolean} keep
 */
function keepOnly(keep) {
  // eslint-disable-next-line no-restricted-syntax
  for (const folderId of asked.keys()) {
    if (!keep(folderId)) asked.delete(folderId);
  }
}

/**
 * @returns {Object<string, number>} The folders this node asks the other holders about,
 *   each with the time it last began asking for a reason.
 */
function named() {
  return Object.fromEntries([...asked].map(([folderId, { since }]) => [folderId, since]));
}

module.exports = {
  ask,
  stopAsking,
  keepOnly,
  named,
};
