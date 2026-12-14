const SEEN = Object.freeze({ CUT: 'cut', CLEAN: 'clean', NOTHING: 'nothing' });

/**
 * What one re-add of a held mapping did to a node's connections. A router that cuts
 * them says nothing to either end: the inbound ones, which use the mapping, fall
 * silent together, while the outbound ones, which use none, are heard as before.
 *
 * A connection is judged when it was heard `leastHeard` times in the `listenMs` before
 * the add and is still open; an inbound one also only when heard in the last `recentMs`
 * of them, as one quiet for longer may have lost its other end already. What was on its
 * way at the cut can arrive until `settleMs` after the router's answer.
 *
 * @param {Array<{inbound: boolean, address: string, closed: boolean, times: number[]}>} connections
 *   times: when each was heard, monotonic ms, oldest first
 * @param {{sinceMs: number, sentMs: number, answeredMs: number}} at listening since; the
 *   add sent; the router's answer
 * @param {{listenMs: number, settleMs: number, recentMs: number, leastHeard: number, leastInbound: number, leastAddresses: number, leastOutbound: number}} limits
 * @returns {{seen: string, why: string|null, inbound: number, inboundSilent: number, outbound: number, outboundSilent: number}}
 *   seen is one of SEEN; why is the reason for NOTHING
 */
function judge(connections, { sinceMs, sentMs, answeredMs }, limits) {
  const counts = {
    inbound: 0, inboundSilent: 0, outbound: 0, outboundSilent: 0,
  };
  const nothing = (why) => ({ seen: SEEN.NOTHING, why, ...counts });
  if (sinceMs + limits.listenMs > sentMs) return nothing('not listening for long enough');

  const addresses = new Set();
  connections.forEach(({
    inbound, address, closed, times,
  }) => {
    const before = times.filter((time) => time >= sentMs - limits.listenMs && time < sentMs);
    if (closed || before.length < limits.leastHeard) return;
    if (inbound && before.at(-1) < sentMs - limits.recentMs) return;
    const silent = !times.some((time) => time > answeredMs + limits.settleMs);
    const way = inbound ? 'inbound' : 'outbound';
    counts[way] += 1;
    if (silent) counts[`${way}Silent`] += 1;
    if (inbound) addresses.add(address);
  });

  const {
    inbound, inboundSilent, outbound, outboundSilent,
  } = counts;
  if (inbound < limits.leastInbound || addresses.size < limits.leastAddresses) return nothing('too few inbound connections');
  if (outbound < limits.leastOutbound) return nothing('too few outbound connections');
  if (inboundSilent * 5 <= inbound) return { seen: SEEN.CLEAN, why: null, ...counts };
  if (inboundSilent * 5 < inbound * 4) return nothing('only some inbound connections fell silent');
  if (outboundSilent * 2 > outbound) return nothing('the outbound connections fell silent too');
  return { seen: SEEN.CUT, why: null, ...counts };
}

module.exports = { SEEN, judge };
