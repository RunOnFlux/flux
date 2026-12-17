const { expect } = require('chai');
const { SEEN, judge } = require('../../ZelBack/src/services/utils/cutJudgement');

const SENT = 100000;
const ANSWERED = SENT + 50;
const AT = { sinceMs: SENT - 40000, sentMs: SENT, answeredMs: ANSWERED };
const LIMITS = {
  listenMs: 30000, settleMs: 3000, recentMs: 10000, leastHeard: 3, leastInbound: 4, leastAddresses: 3, leastOutbound: 4,
};

/** Connections heard every 4 s, the first `silent` of them not after the add. */
function connections(inbound, count, silent) {
  return Array.from({ length: count }, (_, n) => {
    const times = [];
    for (let at = SENT - 40000; at < SENT + 30000; at += 4000) if (at < SENT || n >= silent) times.push(at);
    return {
      inbound, address: `203.0.113.${n}`, closed: false, times,
    };
  });
}

const judged = ([inbound, inboundSilent], [outbound, outboundSilent]) => judge(
  [...connections(true, inbound, inboundSilent), ...connections(false, outbound, outboundSilent)],
  AT,
  LIMITS,
);

describe('cutJudgement tests', () => {
  [
    ['every inbound silent, no outbound', [18, 18], [34, 0], SEEN.CUT],
    ['all but one inbound silent', [21, 20], [60, 0], SEEN.CUT],
    ['four in five inbound silent', [10, 8], [10, 0], SEEN.CUT],
    ['fewer than four in five', [10, 7], [10, 0], SEEN.NOTHING],
    ['more than one in five', [10, 3], [10, 0], SEEN.NOTHING],
    ['one in five', [10, 2], [10, 0], SEEN.CLEAN],
    ['no inbound silent', [13, 0], [33, 1], SEEN.CLEAN],
    ['every connection silent', [10, 10], [10, 10], SEEN.NOTHING],
    ['half the outbound silent too', [10, 10], [10, 5], SEEN.CUT],
    ['more than half the outbound silent too', [10, 10], [10, 6], SEEN.NOTHING],
    ['the fewest judged, all silent', [4, 4], [4, 0], SEEN.CUT],
    ['the fewest judged, none silent', [4, 0], [4, 0], SEEN.CLEAN],
    ['too few inbound', [3, 3], [4, 0], SEEN.NOTHING],
    ['too few outbound', [4, 4], [3, 0], SEEN.NOTHING],
    ['nothing connected', [0, 0], [0, 0], SEEN.NOTHING],
  ].forEach(([what, inbound, outbound, seen]) => {
    it(`${seen}: ${what}`, () => {
      expect(judged(inbound, outbound).seen).to.equal(seen);
    });
  });

  it('says nothing from inbound peers at two addresses, however many', () => {
    const inbound = connections(true, 10, 10).map((c, n) => ({ ...c, address: `203.0.113.${n % 2}` }));
    expect(judge([...inbound, ...connections(false, 10, 0)], AT, LIMITS).seen).to.equal(SEEN.NOTHING);
  });

  it('leaves out a connection that closed', () => {
    const inbound = connections(true, 10, 10).map((c, n) => ({ ...c, closed: n < 7 }));
    const result = judge([...inbound, ...connections(false, 10, 0)], AT, LIMITS);
    expect(result).to.include({ seen: SEEN.NOTHING, inbound: 3 });
  });

  it('leaves out an inbound connection already quiet before the add', () => {
    const quiet = connections(true, 10, 10).map((c) => ({ ...c, times: [SENT - 30000, SENT - 25000, SENT - 10001] }));
    const result = judge([...quiet, ...connections(true, 10, 0), ...connections(false, 10, 0)], AT, LIMITS);
    expect(result).to.include({ seen: SEEN.CLEAN, inbound: 10 });
  });

  it('does not take what was on its way at the cut for a connection that lived', () => {
    const inbound = connections(true, 10, 10).map((c) => ({ ...c, times: [...c.times, ANSWERED + LIMITS.settleMs] }));
    expect(judge([...inbound, ...connections(false, 10, 0)], AT, LIMITS).seen).to.equal(SEEN.CUT);
  });

  it('says nothing when it had not listened for long enough', () => {
    const all = [...connections(true, 10, 10), ...connections(false, 10, 0)];
    expect(judge(all, { ...AT, sinceMs: SENT - LIMITS.listenMs + 1 }, LIMITS).seen).to.equal(SEEN.NOTHING);
    expect(judge(all, { ...AT, sinceMs: SENT - LIMITS.listenMs }, LIMITS).seen).to.equal(SEEN.CUT);
  });
});
