// The app port check (availabilityChecker) takes a node out of service once enough of its
// passes in a row have failed. How long a pass takes is the box's business, so a suite waits
// for passes, not for seconds. The node tallies them on the event bus; a FluxOS restart starts
// the tally again.
import { waitFor } from './wait.js';

const sum = (tally) => (typeof tally === 'number' ? tally : Object.values(tally ?? {}).reduce((n, t) => n + sum(t), 0));

/**
 * How many passes have failed and counted toward the node's DOS.
 * @param {object} client
 * @returns {Promise<number>}
 */
export async function failedPasses(client) {
  return sum((await client.getTestCounters())?.['availability:failureCounted']);
}

/**
 * How many passes have run a port test to its end, whatever it found.
 * @param {object} client
 * @returns {Promise<number>}
 */
export async function testedPasses(client) {
  return sum((await client.getTestCounters())?.['availability:pass']);
}

/**
 * Resolves once the port check has the node out of service for `message`, and fails once
 * `passes` have counted since `from` with the node still in service.
 * @param {object} client
 * @param {string} message the DOS message expected
 * @param {{passes: number, from: number, stuckMs: number, label: string}} opts passes: how many
 *   the threshold takes; from: failedPasses before what makes them fail; stuckMs: the longest
 *   the check may go without one counting
 * @returns {Promise<void>}
 */
export async function outOfServiceAfter(client, message, {
  passes, from, stuckMs, label,
}) {
  let counted = from;
  let out = false;
  while (!out && counted - from < passes) {
    const last = counted;
    // the tally first: the pass that reaches the threshold sets the DOS before the next one counts
    // eslint-disable-next-line no-await-in-loop, no-loop-func
    await waitFor(async () => {
      counted = await failedPasses(client);
      out = (await client.getDOSState()).data?.dosMessage === message;
      return out || counted > last;
    }, { timeout: stuckMs, interval: 500, label: `${label}: a pass counted after ${last - from} of ${passes}` });
  }
  // node health publishes the DOS a moment after the pass that reached the threshold
  const reached = counted - from;
  await waitFor(async () => (await client.getDOSState()).data?.dosMessage === message, {
    timeout: 30000, interval: 500, label: `${label}, after ${reached} failed passes of the ${passes} it takes`,
  });
}
