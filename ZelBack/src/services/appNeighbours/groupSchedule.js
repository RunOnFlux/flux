// When each holder of an app may go down: its holders split into groups, and the groups take turns
// on one clock for every operation that takes an app down (an update's switch, a redeploy, a
// reinstall).
//
// The groups are consecutive runs of the app's holders in ring order (neighbourRing), as even as
// they can be: the holder at index i of n is in group floor(i x count / n), so group sizes differ
// by at most one. A holder missing from the list takes the group its place on the ring falls in.
// The count comes from the app's registered instances: groups of `sharePercent` of them, at least
// one holder each, and one holder each when a component syncs its data between holders. Turn t
// runs from t x turnMs and belongs to group t mod count. Holders that list the same holders place
// every holder in the same group.
//
// A turn has an open part, where holders of its group decide, a late-start point, by which the
// longest short operation of the turn before has had time to end, and a quiet part at its end, in
// which what holders did reaches every other holder before the next turn opens.
//
// Free of config so the harness computes groups and turns with this same rule.

const neighbourRing = require('./neighbourRing');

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
 * A holder's group: its place among the listed holders in ring order, cut into `count` runs.
 * @param {string} appName
 * @param {string[]} ring The listed holders in ring order (neighbourRing.ringOf).
 * @param {string} collateral Any holder, listed or not.
 * @param {number} count The group count.
 * @returns {number}
 */
function groupAt(appName, ring, collateral, count) {
  if (!ring.length) return 0;
  const listedAt = ring.indexOf(collateral);
  const place = neighbourRing.placeOf(appName, collateral);
  const index = listedAt >= 0 ? listedAt : ring.filter((other) => neighbourRing.placeOf(appName, other) < place).length;
  return Math.min(count - 1, Math.floor((index * count) / ring.length));
}

/**
 * Every listed holder's group.
 * @param {string} appName
 * @param {string[]} collaterals The listed holders.
 * @param {number} count The group count.
 * @returns {Map<string, number>} Collateral to group.
 */
function groupsOf(appName, collaterals, count) {
  const ring = neighbourRing.ringOf(appName, collaterals);
  return new Map(ring.map((collateral) => [collateral, groupAt(appName, ring, collateral, count)]));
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
  groupAt,
  groupsOf,
  turnMs,
  turnAt,
  latestTurnOf,
};
