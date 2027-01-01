// The looks this node takes at a folder's volume for another holder that asks whether
// the volume holds the data its index lists.
//
// A look reads every directory it enters and ends at the first files it meets, so over
// a volume that lost its files and kept its directories it can take longer than a
// holder waits for an answer. It is therefore started by the ask and answered by a
// later one: an asker is told the result of a look that began after it first asked, and
// nothing until there is one. The asker asks because of something it found of its own
// copy, and says since when it asks (askedFolders): a look that began after its first
// ask of that time began after its finding, so what took the asker's data has been
// looked for here too. A new time of asking starts again from nothing.
//
// One look runs per folder at a time, whoever asks. A look that finds the volume
// without its data makes the folder's mount check owed, and the monitor's next pass
// decides what that means.
const log = require('../../lib/log');
const mountCheckOwed = require('./mountCheckOwed');
const fluxEventBus = require('../utils/fluxEventBus');

// Every ask and every look's start are numbered from one sequence.
let sequence = 0;

// folder id -> { running: boolean, last: {startedAt: number, holds: boolean|null}|null,
//   askers: Map<asker, {since: string, firstAsk: number}> }
const folders = new Map();

function entryOf(folderId) {
  if (!folders.has(folderId)) folders.set(folderId, { running: false, last: null, askers: new Map() });
  return folders.get(folderId);
}

async function run(folderId, entry, look) {
  const startedAt = sequence;
  let holds = null;
  try {
    holds = await look();
  } catch (error) {
    log.warn(`volumeLooks - ${folderId}: the look at its volume failed: ${error.message}`);
  }
  // a folder forgotten meanwhile keeps nothing of the look
  if (folders.get(folderId) !== entry) return;
  entry.running = false;
  entry.last = { startedAt, holds: holds === true || holds === false ? holds : null };
  fluxEventBus.count('syncthing:volumeLook', folderId, String(entry.last.holds));
  if (holds === false) {
    log.error(`volumeLooks - ${folderId}: asked by another holder, its volume was found without the data its index lists; its mount check is owed`);
    mountCheckOwed.owe([folderId]);
  }
}

/**
 * What an asker is told of a folder's volume, and the start of a look when none is
 * running.
 * @param {string} folderId
 * @param {string} asker The asking holder's socket address.
 * @param {string} since Since when the asker asks about the folder, as it says.
 * @param {function(): Promise<boolean|null>} look Whether the volume holds the data
 *   its index lists; null when that cannot be established.
 * @returns {boolean|null} The result of the latest finished look that began at or
 *   after this asker's first ask of that time; null when there is none, or it
 *   established nothing.
 */
function askedBy(folderId, asker, since, look) {
  const entry = entryOf(folderId);
  sequence += 1;
  const known = entry.askers.get(asker);
  const earlier = known?.since === since ? known.firstAsk : undefined;
  if (earlier === undefined) entry.askers.set(asker, { since, firstAsk: sequence });
  const told = earlier !== undefined && entry.last && entry.last.startedAt >= earlier ? entry.last.holds : null;
  if (!entry.running) {
    entry.running = true;
    run(folderId, entry, look);
  }
  return told;
}

/**
 * Drops every folder the predicate does not keep: one no longer installed is not
 * looked at for anybody.
 * @param {function(string): boolean} keep
 */
function keepOnly(keep) {
  // eslint-disable-next-line no-restricted-syntax
  for (const folderId of folders.keys()) {
    if (!keep(folderId)) folders.delete(folderId);
  }
}

module.exports = {
  askedBy,
  keepOnly,
};
