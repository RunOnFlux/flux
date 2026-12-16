// Whether this holder of an app may go down now, read from its table of the app's holders.
//
// An operation is short (an update's switch, a redeploy, a reinstall: down for a stop and start,
// everything slow prepared while the app runs) or an in-place shrink (down while the volume is
// rewritten). Within its group's turn, in the turn's open part:
//
// - A short operation goes if fewer than `budget` holders of other groups are down, none of them
//   shrinking, and fewer than `stopAt` holders are stuck on the same operation. A holder of its
//   own group that announced a shrink before the turn began takes the turn instead.
// - An in-place shrink, announced before the turn began, goes from the late-start point, only for
//   the lowest-placed announced shrinker of the group, and only if no holder is down.
//
// A holder's "down" counts only inside its window, which starts at the turn holding the first time
// this node saw it down for that operation: until the next turn's late-start point for a short
// operation, for `shrinkWindowMs` from its first announcement for an in-place shrink. A holder
// down past its window is stuck: it no longer counts against the budget, and counts toward the
// stop. Announcing again does not move a window, so a holder that lies cannot hold the app.
//
// Free of config so the harness reads decisions with this same rule.

const groupSchedule = require('./groupSchedule');
const neighbourRing = require('./neighbourRing');

/**
 * @typedef {object} HolderEntry
 * @property {string} holder The holder's collateral.
 * @property {number} group
 * @property {('up'|'announced'|'down')} state 'announced': up, with an in-place shrink announced.
 * @property {('short'|'shrink'|null)} op
 * @property {(string|null)} operation What it is down for: an update's hash, an instruction's key.
 * @property {number} since When this node first saw it in this state for this operation, ms.
 */

/**
 * @typedef {object} Timing
 * @property {number} turnMs
 * @property {number} lateMs How far into a turn its late-start point is.
 * @property {number} quietMs
 * @property {number} shrinkWindowMs
 */

/**
 * When a down holder's window ends.
 * @param {HolderEntry} entry
 * @param {Timing} timing
 * @returns {number} Epoch ms.
 */
function windowEnd(entry, { turnMs, lateMs, shrinkWindowMs }) {
  if (entry.op === 'shrink') return entry.since + shrinkWindowMs;
  const turnStart = Math.floor(entry.since / turnMs) * turnMs;
  return turnStart + turnMs + lateMs;
}

/**
 * The holders other than this one that the table shows down, split by window.
 * @param {HolderEntry[]} entries
 * @param {string} own
 * @param {number} now
 * @param {Timing} timing
 * @returns {{counted: HolderEntry[], stuck: HolderEntry[]}}
 */
function downHolders(entries, own, now, timing) {
  const counted = [];
  const stuck = [];
  entries.forEach((entry) => {
    if (entry.holder === own || entry.state !== 'down') return;
    if (now < windowEnd(entry, timing)) counted.push(entry);
    else stuck.push(entry);
  });
  return { counted, stuck };
}

/**
 * The group's announced shrinkers as of a turn's start: announced before it, and up, or down
 * shrinking inside the window.
 * @param {HolderEntry[]} entries
 * @param {number} group
 * @param {number} turnStart
 * @param {number} now
 * @param {Timing} timing
 * @returns {HolderEntry[]}
 */
function shrinkersOf(entries, group, turnStart, now, timing) {
  return entries.filter((entry) => entry.group === group && entry.since < turnStart && (
    entry.state === 'announced'
    || (entry.state === 'down' && entry.op === 'shrink' && now < windowEnd(entry, timing))));
}

/**
 * Whether this holder may go down now for an operation.
 * @param {object} ask
 * @param {string} ask.appName
 * @param {string} ask.own This holder's collateral.
 * @param {number} ask.group This holder's group.
 * @param {number} ask.groups The app's group count.
 * @param {('short'|'shrink')} ask.op
 * @param {string} ask.operation
 * @param {HolderEntry[]} ask.entries The table, this holder's own entry included.
 * @param {number} ask.now Epoch ms.
 * @param {Timing} ask.timing
 * @param {number} ask.budget
 * @param {number} ask.stopAt
 * @returns {{go: boolean, why: string}}
 */
function mayGoDown({
  appName, own, group, groups, op, operation, entries, now, timing, budget, stopAt,
}) {
  const turn = groupSchedule.turnAt(now, groups, timing);
  if (turn.group !== group) return { go: false, why: 'not its group\'s turn' };
  if (turn.part !== 'open') return { go: false, why: 'the turn is quiet' };
  const { counted, stuck } = downHolders(entries, own, now, timing);
  const shrinkers = shrinkersOf(entries, group, turn.startsAt, now, timing);

  if (op === 'shrink') {
    if (!turn.late) return { go: false, why: 'before the late-start point' };
    const placed = shrinkers.map((entry) => entry.holder)
      .sort((a, b) => neighbourRing.placeOf(appName, a).localeCompare(neighbourRing.placeOf(appName, b)));
    if (placed[0] !== own) return { go: false, why: 'another announced shrinker of the group goes first' };
    if (counted.length) return { go: false, why: 'another holder is down' };
    return { go: true, why: 'clear' };
  }

  if (shrinkers.some((entry) => entry.holder !== own)) return { go: false, why: 'the group yields its turn to an announced shrinker' };
  if (counted.some((entry) => entry.op === 'shrink')) return { go: false, why: 'a holder is down shrinking' };
  if (counted.filter((entry) => entry.group !== group).length >= budget) return { go: false, why: 'the budget is spent' };
  if (stuck.filter((entry) => entry.operation === operation).length >= stopAt) return { go: false, why: 'holders are stuck on this operation' };
  return { go: true, why: 'clear' };
}

module.exports = {
  windowEnd,
  downHolders,
  shrinkersOf,
  mayGoDown,
};
