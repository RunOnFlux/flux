// An app's holders on a ring, and each holder's app neighbours on it.
//
// A holder's place on the ring is sha256(app name | its collateral): every node computes the same
// ring from the same location list, and no holder can choose its place. A holder's neighbours are
// the nearest `perSide` holders on each side of it. A neighbour that did not answer is passed over
// for the next holder along the ring in the same direction.
//
// Free of config so the harness computes neighbours with this same rule.

const crypto = require('crypto');

/**
 * A holder's place on an app's ring.
 * @param {string} appName
 * @param {string} collateral The holder's collateral, `txhash:index`.
 * @returns {string} 64 lowercase hex characters.
 */
function placeOf(appName, collateral) {
  return crypto.createHash('sha256').update(`${appName}|${collateral}`).digest('hex');
}

/**
 * An app's holders in ring order, each once.
 * @param {string} appName
 * @param {string[]} collaterals
 * @returns {string[]}
 */
function ringOf(appName, collaterals) {
  const places = new Map([...new Set(collaterals)].map((collateral) => [collateral, placeOf(appName, collateral)]));
  return [...places.keys()].sort((a, b) => places.get(a).localeCompare(places.get(b)) || a.localeCompare(b));
}

/**
 * A holder's neighbours on an app's ring: the nearest `perSide` holders on each side that are not
 * passed over, each once. The holder itself takes its place on the ring whether the list has it or
 * not. With fewer than 2 x perSide others, every other holder not passed over.
 * @param {string} appName
 * @param {string[]} collaterals The app's holders, as this node's location list has them.
 * @param {string} own This holder's collateral.
 * @param {number} perSide
 * @param {Set<string>} [passedOver] Holders that did not answer.
 * @returns {string[]}
 */
function neighboursOf(appName, collaterals, own, perSide, passedOver = new Set()) {
  const ring = ringOf(appName, [...collaterals, own]);
  const at = ring.indexOf(own);
  const others = ring.length - 1;
  const chosen = new Set();
  [1, -1].forEach((direction) => {
    let taken = 0;
    for (let step = 1; step <= others && taken < perSide; step += 1) {
      const candidate = ring[(at + direction * step + ring.length) % ring.length];
      if (!passedOver.has(candidate)) {
        if (!chosen.has(candidate)) taken += 1;
        chosen.add(candidate);
      }
    }
  });
  return [...chosen];
}

module.exports = {
  placeOf,
  ringOf,
  neighboursOf,
};
