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
// A holder's "down" counts only inside its window. The window opens when this node first sees the
// holder down for an operation, and only if that is in its group's turn and the group does not
// yield that turn to another holder's announced shrink: the only time an honest holder goes down.
// An in-place shrink comes only from an update, so a shrink's window opens only for the update in
// force.
// It lasts until the next turn's late-start point for a short operation, for `shrinkWindowMs` for
// an in-place shrink. A down seen at any other time, or past its window, is stuck: it no longer
// counts against the budget, and counts toward the stop. Announcing again, for the same or another
// operation, opens a window only in the holder's own turn, so a holder that lies holds the app no
// longer than an honest holder going down in every turn it has.
//
// Whatever the budget lets, no more than `cap` holders are down at once (an app that keeps a quorum;
// any other has no cap): the holders in their
// window and the listed holders past it, of other groups, and this holder's whole group, which
// goes with it unseen.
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
 * The announced shrinker that goes first: the lowest placed on the ring.
 * @param {string} appName
 * @param {HolderEntry[]} shrinkers
 * @returns {string|null}
 */
function firstShrinker(appName, shrinkers) {
  const placed = shrinkers.map((entry) => entry.holder)
    .sort((a, b) => neighbourRing.placeOf(appName, a).localeCompare(neighbourRing.placeOf(appName, b)));
  return placed[0] ?? null;
}

/**
 * Whether a down holder's window opened: this node first saw it down in its group's turn, and the
 * group did not yield that turn to another holder's announced shrink; for a shrink, for the update
 * in force.
 * @param {string} appName
 * @param {HolderEntry} entry
 * @param {HolderEntry[]} entries
 * @param {number} groups
 * @param {Timing} timing
 * @param {string|null} specHash The hash of the app's specification in force.
 * @returns {boolean}
 */
function windowOpened(appName, entry, entries, groups, timing, specHash) {
  if (entry.op === 'shrink' && entry.operation !== specHash) return false;
  const turn = groupSchedule.turnAt(entry.since, groups, timing);
  if (turn.group !== entry.group) return false;
  const shrinkers = shrinkersOf(entries, entry.group, turn.startsAt, entry.since, timing);
  const first = firstShrinker(appName, entry.op === 'shrink' ? [...shrinkers, entry] : shrinkers);
  return first === null || first === entry.holder;
}

/**
 * The holders other than this one that the table shows down, split by window.
 * @param {string} appName
 * @param {HolderEntry[]} entries
 * @param {string} own
 * @param {number} now
 * @param {number} groups
 * @param {Timing} timing
 * @param {string|null} specHash
 * @returns {{counted: HolderEntry[], stuck: HolderEntry[]}}
 */
function downHolders(appName, entries, own, now, groups, timing, specHash) {
  const counted = [];
  const stuck = [];
  entries.forEach((entry) => {
    if (entry.holder === own || entry.state !== 'down') return;
    if (now < windowEnd(entry, timing) && windowOpened(appName, entry, entries, groups, timing, specHash)) counted.push(entry);
    else stuck.push(entry);
  });
  return { counted, stuck };
}

/**
 * The most holders of an app that may be down at once: a minority of its instances, so a
 * majority quorum among them keeps its majority, and never less than one.
 * @param {number} instances
 * @returns {number}
 */
function capOf(instances) {
  return Math.max(1, Math.floor((instances - 1) / 2));
}

/**
 * Whether this holder may go down now for an operation.
 * @param {object} ask
 * @param {string} ask.appName
 * @param {string} ask.own This holder's collateral.
 * @param {number} ask.group This holder's group.
 * @param {number} ask.groupSize How many listed holders, this one included, are in its group.
 * @param {number} ask.groups The app's group count.
 * @param {('short'|'shrink')} ask.op
 * @param {string} ask.operation
 * @param {HolderEntry[]} ask.entries The table, this holder's own entry included.
 * @param {Set<string>} ask.listed The holders this node's location list has.
 * @param {string|null} ask.specHash The hash of the app's specification in force.
 * @param {number} ask.now Epoch ms.
 * @param {Timing} ask.timing
 * @param {number} ask.budget
 * @param {number} ask.stopAt
 * @param {number} ask.cap
 * @returns {{go: boolean, why: string}}
 */
function mayGoDown({
  appName, own, group, groupSize, groups, op, operation, entries, listed, specHash, now, timing, budget, stopAt, cap,
}) {
  const turn = groupSchedule.turnAt(now, groups, timing);
  if (turn.group !== group) return { go: false, why: 'not its group\'s turn' };
  if (turn.part !== 'open') return { go: false, why: 'the turn is quiet' };
  const { counted, stuck } = downHolders(appName, entries, own, now, groups, timing, specHash);
  const shrinkers = shrinkersOf(entries, group, turn.startsAt, now, timing);
  const capSeen = [...counted, ...stuck.filter((entry) => listed.has(entry.holder))].filter((entry) => entry.group !== group);
  const fitsCap = capSeen.length + groupSize <= cap;

  if (op === 'shrink') {
    if (!turn.late) return { go: false, why: 'before the late-start point' };
    if (firstShrinker(appName, shrinkers) !== own) return { go: false, why: 'another announced shrinker of the group goes first' };
    if (counted.length) return { go: false, why: 'another holder is down' };
    if (!fitsCap) return { go: false, why: 'the cap on holders down is reached' };
    return { go: true, why: 'clear' };
  }

  if (shrinkers.some((entry) => entry.holder !== own)) return { go: false, why: 'the group yields its turn to an announced shrinker' };
  if (counted.some((entry) => entry.op === 'shrink')) return { go: false, why: 'a holder is down shrinking' };
  if (counted.filter((entry) => entry.group !== group).length >= budget) return { go: false, why: 'the budget is spent' };
  if (stuck.filter((entry) => entry.operation === operation).length >= stopAt) return { go: false, why: 'holders are stuck on this operation' };
  if (!fitsCap) return { go: false, why: 'the cap on holders down is reached' };
  return { go: true, why: 'clear' };
}

module.exports = {
  windowEnd,
  windowOpened,
  downHolders,
  shrinkersOf,
  capOf,
  mayGoDown,
};
