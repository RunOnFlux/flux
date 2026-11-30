// Whose turn it is to hand an app back, by the product's own rule, so a suite
// knows when a leaving holder will act rather than guessing a timeout.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeKey } from './keys.js';

const require = createRequire(import.meta.url);
const { turnOf, ownsTurn } = require('../../../ZelBack/src/services/utils/handbackTurns.js');

export { turnOf, ownsTurn };

const deterministicList = JSON.parse(readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'deterministic-list.json'),
  'utf-8',
));

/**
 * What the product judges each fleet node's turns by: its collateral and its
 * signing key. Without an env, each node signs with its own key.
 * @param {number[]} nodes 1-based fleet nodes.
 * @param {object} [env] The suite's env, for a fleet whose nodes share keys or
 *   collaterals.
 * @returns {Array<{collateral: string, key: string}>}
 */
export function turnHoldersOf(nodes, env) {
  return nodes.map((node) => {
    if (env) return env.turnHolderOf(node);
    const listed = deterministicList[node - 1];
    return { collateral: `${listed.txhash}:${Number(listed.outidx)}`, key: nodeKey(node).pubkey };
  });
}

/**
 * The collateral the product names a turn's owner by, or null when no holder
 * owns the turn: what the giveUp:turn event carries as `owner`.
 * @param {Array<{collateral: string, key: string}>} holders
 * @param {number} turn
 * @returns {string|null}
 */
export function turnOwnerOf(holders, turn) {
  return holders.find((holder) => ownsTurn(holders, holder, turn))?.collateral ?? null;
}

/**
 * The first turn from `fromMs` on that one of `owners` owns, among `holders`.
 * @param {object} opts
 * @param {Array<{collateral: string, key: string}>} opts.holders The app's holders.
 * @param {Array<{collateral: string, key: string}>} opts.owners Holders whose turn is waited for.
 * @param {number} opts.turnMs
 * @param {number} opts.fromMs Block time to search from.
 * @returns {{turn: number, owner: {collateral: string, key: string}, startMs: number}}
 */
export function nextOwnedTurn({
  holders, owners, turnMs, fromMs,
}) {
  for (let turn = turnOf(fromMs, turnMs); ; turn += 1) {
    const owner = owners.find((each) => ownsTurn(holders, each, turn));
    if (owner) return { turn, owner, startMs: turn * turnMs };
  }
}

/**
 * How long until one of `owners` can have handed the app back: to the end of
 * the first turn from `fromMs` on that one of them owns. A holder acts on the
 * second pass of its turn, which falls inside that turn.
 * @param {object} opts See nextOwnedTurn.
 * @returns {number} Milliseconds from now.
 */
export function untilOwnedTurnEndsMs(opts) {
  const { startMs } = nextOwnedTurn(opts);
  return Math.max(0, startMs + opts.turnMs - Date.now());
}
