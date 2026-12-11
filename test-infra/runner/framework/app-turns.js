// The handback turns of one app's holders, reached by moving the harness clock: for
// a suite whose app is held by some of the fleet, where the residential helpers'
// turns (every fleet node a holder) are not the app's.
import { advanceHarnessClock, harnessNow } from './harness-clock.js';
import { driveUntil, stopTicker } from './daemon-control.js';
import { RESIDENTIAL_PACING, TURN_BLOCKS } from './residential-fleet.js';
import { turnHoldersOf, nextOwnedTurn, turnOf } from './handback-turns.js';

/**
 * Moves the suite's clock to the start of the next turn `owner` owns among the
 * app's holders, from the next whole second on.
 * @param {object} env
 * @param {number[]} holders The app's holders, 0-based.
 * @param {number[]} owners The holders whose turn is wanted, 0-based.
 * @param {object} [opts]
 * @param {number} [opts.turnMs] The fleet's handbackTurnMs.
 * @returns {Promise<{turn: number, startMs: number}>}
 */
export async function toTurnOwnedBy(env, holders, owners, { turnMs = RESIDENTIAL_PACING.handbackTurnMs } = {}) {
  // From the turn after the current one: a turn already under way may end, and
  // the next one begin, before the caller acts in it.
  const next = nextOwnedTurn({
    holders: turnHoldersOf(holders.map((i) => i + 1), env),
    owners: turnHoldersOf(owners.map((i) => i + 1), env),
    turnMs,
    fromMs: (turnOf(harnessNow(), turnMs) + 1) * turnMs,
  });
  await advanceHarnessClock(Math.max(1, Math.ceil((next.startMs - harnessNow()) / 1000) + 1), { nodes: env.clients });
  return next;
}

/**
 * Drives the chain through the next `turns` turns `owner` owns among the app's
 * holders, moving the clock to each, until `condition` holds. The ticker is
 * stopped: the give-up pass runs on a block the node processed as the tip.
 * @param {object} env
 * @param {number[]} holders The app's holders, 0-based.
 * @param {number} owner 0-based.
 * @param {Function} condition Async predicate.
 * @param {object} [opts]
 * @param {number} [opts.turns]
 * @param {number} [opts.turnMs]
 * @param {string} [opts.label]
 * @returns {Promise<void>}
 */
export async function driveTurnsOwnedBy(env, holders, owner, condition, { turns = 1, turnMs, label } = {}) {
  await stopTicker();
  for (let turn = 1; ; turn += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (await condition()) return;
    // eslint-disable-next-line no-await-in-loop
    await toTurnOwnedBy(env, holders, [owner], { turnMs });
    try {
      // eslint-disable-next-line no-await-in-loop
      await driveUntil(env.clients[owner], condition, { blocks: TURN_BLOCKS, label: `${label} (owned turn ${turn} of ${turns})` });
      return;
    } catch (error) {
      if (turn >= turns) throw error;
    }
  }
}
