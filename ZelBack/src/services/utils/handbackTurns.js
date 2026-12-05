// Whose turn it is to hand an app back. Turns are cut from block time. A turn
// belongs first to a signing key, the one with the lowest hash of the turn
// number and the key among the holders' keys, and then to the holder on that
// key with the lowest hash of the turn number and its collateral: inputs every
// node reads the same and no holder can move. Every turn has one owner. A key
// does not name a node - one operator signs for many nodes with one key - and
// the collateral tells the holders on one key apart.
//
// FluxOS releases before this one pick turns by key alone, so a holder on one
// of them never acts in a turn a holder on another key owns.
//
// A turn is the app's, whatever the holder's reason for leaving: holders
// leaving for different reasons take turns with each other, so one turn
// releases at most one holder of an app.
//
// Free of config so the harness computes turns with this same rule.

const crypto = require('crypto');

/**
 * The turn a block time falls in.
 * @param {number} timeMs Block time, epoch ms.
 * @param {number} turnMs Length of a turn.
 * @returns {number}
 */
function turnOf(timeMs, turnMs) {
  return Math.floor(timeMs / turnMs);
}

/**
 * The identity that owns a turn: the lowest hash of the turn and the identity.
 * @param {string[]} ids The holders' identities, each once.
 * @param {number} turn
 * @returns {string|null} Null when there are none.
 */
function turnOwner(ids, turn) {
  let owner = null;
  let lowest = null;
  ids.forEach((id) => {
    const score = crypto.createHash('sha256').update(`${turn}:${id}`).digest('hex');
    if (lowest === null || score < lowest) {
      lowest = score;
      owner = id;
    }
  });
  return owner;
}

/**
 * Whether a holder owns a turn: its signing key owns the turn among the
 * holders' keys, and its collateral among the collaterals of the holders on
 * that key.
 * @param {Array<{collateral: string, key: string}>} holders The app's holders.
 * @param {{collateral: string, key: string}} own The holder asking.
 * @param {number} turn
 * @returns {boolean}
 */
function ownsTurn(holders, own, turn) {
  const key = turnOwner([...new Set(holders.map((holder) => holder.key))], turn);
  if (key !== own.key) return false;
  const onKey = holders.filter((holder) => holder.key === key).map((holder) => holder.collateral);
  return turnOwner(onKey, turn) === own.collateral;
}

/**
 * Whether a holder has owned a whole turn strictly between two turns: one that
 * stood down in `sinceTurn` and has since had a turn of its own to leave in.
 * @param {Array<{collateral: string, key: string}>} holders The app's holders.
 * @param {{collateral: string, key: string}} own The holder asking.
 * @param {number} sinceTurn
 * @param {number} atTurn
 * @returns {boolean}
 */
function ownedTurnSince(holders, own, sinceTurn, atTurn) {
  for (let turn = sinceTurn + 1; turn < atTurn; turn += 1) {
    if (ownsTurn(holders, own, turn)) return true;
  }
  return false;
}

/**
 * May this holder hand this app back on this pass, by the turn rule alone?
 *
 * The pacing half of the decision; it says nothing about safety, which the
 * give-up-an-app pass asks appEvacuationSafety separately.
 * @param {Array<{collateral: string, key: string, expireAt: Date}>} holders The
 *   app's holders by their signed announcements (registryManager.signedHoldersOf).
 * @param {{collateral: string, key: string}} own This node's collateral and
 *   signing key.
 * @param {number} minInstances How many instances this app is meant to have.
 * @param {{timeMs: number, previousTimeMs: number}} pass The give-up pass
 *   asking: its due block's time, and the time of the due block of the pass
 *   before it.
 * @param {number} turnMs Length of a turn.
 * @returns {{ok: boolean, code: string, reason: string}} `code` is the
 *   machine-readable half. BELOW_INSTANCE_COUNT is the name appEvacuationSafety
 *   uses for the same fact.
 */
function mayHandBack(holders, own, minInstances, pass, turnMs) {
  // An app short of its count is one the spawner is part way through
  // replacing.
  if (holders.length < minInstances) {
    return {
      ok: false,
      code: 'BELOW_INSTANCE_COUNT',
      reason: `app is below its instance count (${holders.length}/${minInstances})`,
    };
  }
  // Exactly the count, never above it. Two holders that each fail to count the
  // other compare different sets and can both own a turn; above the count, one
  // missing holder still leaves each at strength, and both would leave. At the
  // count, a holder missing from either view leaves that view short. A spare
  // copy is the surplus trim's to remove.
  if (holders.length > minInstances) {
    return {
      ok: false,
      code: 'ABOVE_INSTANCE_COUNT',
      reason: `app is above its instance count (${holders.length}/${minInstances}); the surplus trim takes the spare copy first`,
    };
  }
  const ownHolding = holders.find((holder) => holder.collateral === own.collateral);
  if (!ownHolding) {
    return { ok: false, code: 'NOT_LISTED', reason: 'no signed announcement of this node holding the app is standing, so it has no turn' };
  }
  // Another holder judging this turn late reads the records standing when it
  // reads them. One that lapses inside the turn can be gone from that holder's
  // count while this node still counts itself, and the two would compare
  // different sets.
  if (new Date(ownHolding.expireAt).getTime() <= pass.timeMs + turnMs) {
    return { ok: false, code: 'ANNOUNCEMENT_LAPSING', reason: 'this node\'s own announcement of the app lapses within a turn' };
  }
  const turn = turnOf(pass.timeMs, turnMs);
  if (!ownsTurn(holders, own, turn)) {
    return { ok: false, code: 'AWAITING_TURN', reason: 'another holder owns this turn' };
  }
  if (turnOf(pass.previousTimeMs, turnMs) !== turn) {
    return { ok: false, code: 'AWAITING_TURN', reason: 'first pass of its turn; it acts on the next' };
  }
  return { ok: true, code: 'READY', reason: 'ready' };
}

module.exports = {
  turnOf, turnOwner, ownsTurn, ownedTurnSince, mayHandBack,
};
