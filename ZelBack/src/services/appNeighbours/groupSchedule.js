// When each holder of an app may go down: its holders split into groups, and the groups take turns
// on one clock for every operation that takes an app down (an update's switch, a redeploy, a
// reinstall).
//
// A holder's group is sha256(app name | its collateral) mod the group count. The count comes from
// the app's registered instances: groups of `sharePercent` of them, at least one holder each, and
// one holder each when a component syncs its data between holders. Turn t runs from t x turnMs and
// belongs to group t mod count. Every input is chain data or the clock, which every node reads the
// same.
//
// A turn has an open part, where holders of its group decide, a late-start point, by which the
// longest short operation of the turn before has had time to end, and a quiet part at its end, in
// which what holders did reaches every other holder before the next turn opens.
//
// Free of config so the harness computes groups and turns with this same rule.

const crypto = require('crypto');

/**
 * How many holders make a group.
 * @param {number} instances The app's registered instances.
 * @param {{sharePercent: number, synced: boolean}} rule
 * @returns {number}
 */
function groupSize(instances, { sharePercent, synced }) {
  if (synced) return 1;
  return Math.max(1, Math.floor((instances * sharePercent) / 100));
}

/**
 * How many groups an app's holders form.
 * @param {number} instances The app's registered instances.
 * @param {{sharePercent: number, synced: boolean}} rule
 * @returns {number}
 */
function groupCount(instances, rule) {
  const holders = Math.max(1, instances);
  return Math.ceil(holders / groupSize(holders, rule));
}

/**
 * A holder's group.
 * @param {string} appName
 * @param {string} collateral The holder's collateral, `txhash:index`.
 * @param {number} count The app's group count.
 * @returns {number} 0 .. count - 1
 */
function groupOf(appName, collateral, count) {
  const digest = crypto.createHash('sha256').update(`${appName}|${collateral}`).digest('hex');
  return Number(BigInt(`0x${digest}`) % BigInt(count));
}

/**
 * How long a turn is: a slot for each of the app's components, which holds the longest short
 * operation, then the quiet part.
 * @param {number} components The app's components.
 * @param {{slotMsPerComponent: number, quietMs: number}} timing
 * @returns {number} ms
 */
function turnMs(components, { slotMsPerComponent, quietMs }) {
  return Math.max(1, components) * slotMsPerComponent + quietMs;
}

/**
 * The turn a time falls in.
 * @param {number} atMs Epoch ms.
 * @param {number} count The app's group count.
 * @param {{turnMs: number, lateMs: number, quietMs: number}} turn Its length, how far into it the
 *   late-start point is, and how long its quiet part is.
 * @returns {{turn: number, group: number, startsAt: number, lateAt: number, quietAt: number,
 *   endsAt: number, part: ('open'|'quiet'), late: boolean}}
 */
function turnAt(atMs, count, { turnMs: length, lateMs, quietMs }) {
  const turn = Math.floor(atMs / length);
  const startsAt = turn * length;
  const quietAt = startsAt + length - quietMs;
  const lateAt = startsAt + lateMs;
  return {
    turn,
    group: turn % count,
    startsAt,
    lateAt,
    quietAt,
    endsAt: startsAt + length,
    part: atMs < quietAt ? 'open' : 'quiet',
    late: atMs >= lateAt,
  };
}

/**
 * The start of a group's latest turn at or before a time.
 * @param {number} atMs Epoch ms.
 * @param {number} group
 * @param {number} count The app's group count.
 * @param {number} length A turn's length, ms.
 * @returns {number} Epoch ms.
 */
function latestTurnOf(atMs, group, count, length) {
  const now = Math.floor(atMs / length);
  const back = (((now - group) % count) + count) % count;
  return (now - back) * length;
}

module.exports = {
  groupSize,
  groupCount,
  groupOf,
  turnMs,
  turnAt,
  latestTurnOf,
};
