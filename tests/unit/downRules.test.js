const chai = require('chai');
const downRules = require('../../ZelBack/src/services/appNeighbours/downRules');
const neighbourRing = require('../../ZelBack/src/services/appNeighbours/neighbourRing');
const groupSchedule = require('../../ZelBack/src/services/appNeighbours/groupSchedule');

const { expect } = chai;

const APP = 'rulesapp';
const TIMING = {
  turnMs: 90000, lateMs: 20000, quietMs: 60000, shrinkWindowMs: 3600000,
};
const GROUPS = 4;
// Turn 4000 is group 0's: open for its first 30 s, its late-start point 20 s in.
const TURN = 4000;
const START = TURN * TIMING.turnMs;
const OPEN = START + 1000;
const LATE = START + TIMING.lateMs - 1000;
// A time `offset` ms into a group's latest turn starting at or before `at`.
const inTurnOf = (group, offset = 1000, at = START) => groupSchedule.latestTurnOf(at, group, GROUPS, TIMING.turnMs) + offset;
const collateral = (i) => `${'12'.repeat(32)}:${i}`;
const OWN = collateral(0);

const entry = (i, fields) => ({
  holder: collateral(i), group: 0, state: 'up', op: null, operation: null, since: START - 1000000, ...fields,
});
const ask = (fields) => ({
  appName: APP,
  own: OWN,
  group: 0,
  groupSize: 1,
  groups: GROUPS,
  op: 'short',
  operation: 'hash1',
  entries: [entry(0, {})],
  listed: new Set(),
  specHash: 'hash1',
  now: OPEN,
  timing: TIMING,
  budget: 1,
  stopAt: 2,
  cap: 99,
  ...fields,
});

describe('downRules tests', () => {
  describe('windowEnd', () => {
    it('ends a short operation\'s window at the late-start point of the turn after the one it went down in', () => {
      const end = downRules.windowEnd({ op: 'short', since: START + 5000 }, TIMING);
      expect(end).to.equal(START + TIMING.turnMs + TIMING.lateMs);
    });

    it('ends an in-place shrink\'s window its window length after its first announcement', () => {
      expect(downRules.windowEnd({ op: 'shrink', since: START + 5000 }, TIMING)).to.equal(START + 5000 + TIMING.shrinkWindowMs);
    });
  });

  describe('mayGoDown, a short operation', () => {
    it('goes in its group\'s turn with nobody down', () => {
      expect(downRules.mayGoDown(ask({}))).to.deep.equal({ go: true, why: 'clear' });
    });

    it('waits outside its group\'s turn', () => {
      expect(downRules.mayGoDown(ask({ group: 1 })).go).to.equal(false);
    });

    it('waits in the quiet part', () => {
      expect(downRules.mayGoDown(ask({ now: START + TIMING.turnMs - 1 })).go).to.equal(false);
    });

    it('waits once the budget of other groups\' holders down is spent', () => {
      const entries = [entry(0, {}), entry(1, {
        group: 3, state: 'down', op: 'short', operation: 'hash1', since: inTurnOf(3, TIMING.turnMs - 10000),
      })];
      expect(downRules.mayGoDown(ask({ entries }))).to.deep.equal({ go: false, why: 'the budget is spent' });
      expect(downRules.mayGoDown(ask({ entries, budget: 2 })).go).to.equal(true);
    });

    it('goes beside holders of its own group that are down', () => {
      const entries = [entry(0, {}), entry(1, {
        state: 'down', op: 'short', operation: 'hash1', since: START + 10,
      })];
      expect(downRules.mayGoDown(ask({ entries })).go).to.equal(true);
    });

    it('does not count a holder down past its window against the budget', () => {
      const entries = [entry(0, {}), entry(1, {
        group: 3, state: 'down', op: 'short', operation: 'other', since: inTurnOf(3, 0, START - TIMING.turnMs - 1),
      })];
      expect(downRules.mayGoDown(ask({ entries })).go).to.equal(true);
    });

    it('waits while a holder of any group is down shrinking inside its window', () => {
      const entries = [entry(0, {}), entry(1, {
        group: 2, state: 'down', op: 'shrink', operation: 'hash1', since: inTurnOf(2, TIMING.lateMs, START - 2000000),
      })];
      expect(downRules.mayGoDown(ask({ entries, budget: 5 }))).to.deep.equal({ go: false, why: 'a holder is down shrinking' });
    });

    it('stops once stopAt holders are stuck on the same operation', () => {
      const stuck = (i) => entry(i, {
        group: 3, state: 'down', op: 'short', operation: 'hash1', since: inTurnOf(3, 1000, START - 10 * TIMING.turnMs),
      });
      expect(downRules.mayGoDown(ask({ entries: [entry(0, {}), stuck(1)] })).go).to.equal(true);
      expect(downRules.mayGoDown(ask({ entries: [entry(0, {}), stuck(1), stuck(2)] })))
        .to.deep.equal({ go: false, why: 'holders are stuck on this operation' });
    });

    it('does not stop for holders stuck on another operation', () => {
      const stuck = (i) => entry(i, {
        group: 3, state: 'down', op: 'short', operation: 'hashBad', since: inTurnOf(3, 1000, START - 10 * TIMING.turnMs),
      });
      expect(downRules.mayGoDown(ask({ entries: [entry(0, {}), stuck(1), stuck(2)] })).go).to.equal(true);
    });

    it('yields its group\'s turn to a holder of the group that announced a shrink before the turn began', () => {
      const entries = [entry(0, {}), entry(1, { state: 'announced', op: 'shrink', since: START - 1 })];
      expect(downRules.mayGoDown(ask({ entries }))).to.deep.equal({ go: false, why: 'the group yields its turn to an announced shrinker' });
    });

    it('does not yield to a shrink announced after the turn began', () => {
      const entries = [entry(0, {}), entry(1, { state: 'announced', op: 'shrink', since: START + 1 })];
      expect(downRules.mayGoDown(ask({ entries })).go).to.equal(true);
    });

    it('does not yield to a shrinker stuck down past its window', () => {
      const entries = [entry(0, {}), entry(1, {
        state: 'down', op: 'shrink', operation: 'hash1', since: START - TIMING.shrinkWindowMs - 1,
      })];
      expect(downRules.mayGoDown(ask({ entries })).go).to.equal(true);
    });
  });

  describe('mayGoDown, an in-place shrink', () => {
    const shrinkers = [0, 1, 2].map((i) => entry(i, { state: 'announced', op: 'shrink', since: START - 1 }));
    const first = [0, 1, 2].map(collateral)
      .sort((a, b) => neighbourRing.placeOf(APP, a).localeCompare(neighbourRing.placeOf(APP, b)))[0];
    const shrinkAsk = (fields) => ask({
      own: first, op: 'shrink', entries: shrinkers, now: LATE + 2000, ...fields,
    });

    it('goes from the late-start point when it is the group\'s first announced shrinker and nobody is down', () => {
      expect(downRules.mayGoDown(shrinkAsk({}))).to.deep.equal({ go: true, why: 'clear' });
    });

    it('waits before the late-start point', () => {
      expect(downRules.mayGoDown(shrinkAsk({ now: OPEN })).why).to.equal('before the late-start point');
    });

    it('waits for the group\'s first announced shrinker', () => {
      const other = [0, 1, 2].map(collateral).find((c) => c !== first);
      expect(downRules.mayGoDown(shrinkAsk({ own: other })).why).to.equal('another announced shrinker of the group goes first');
    });

    it('waits while any holder, of any group, is down', () => {
      const entries = [...shrinkers, entry(5, {
        group: 2, state: 'down', op: 'shrink', operation: 'hash1', since: inTurnOf(2, TIMING.lateMs + 1000),
      })];
      expect(downRules.mayGoDown(shrinkAsk({ entries, budget: 5 })).why).to.equal('another holder is down');
    });

    it('is not held by a holder that lies down shrinking past its window', () => {
      const entries = [...shrinkers, entry(5, {
        group: 2, state: 'down', op: 'shrink', operation: 'hash1', since: START - TIMING.shrinkWindowMs - 1,
      })];
      expect(downRules.mayGoDown(shrinkAsk({ entries })).go).to.equal(true);
    });
  });

  describe('windowOpened', () => {
    const down = (fields) => entry(1, {
      group: 3, state: 'down', op: 'short', operation: 'hash1', since: inTurnOf(3), ...fields,
    });
    const opened = (e, entries = [e]) => downRules.windowOpened(APP, e, entries, GROUPS, TIMING, 'hash1');

    it('opens for a down first seen in its group\'s turn', () => {
      expect(opened(down({}))).to.equal(true);
    });

    it('does not open for a down first seen in another group\'s turn', () => {
      expect(opened(down({ since: inTurnOf(2) }))).to.equal(false);
    });

    it('does not open in a turn the group yields to another holder\'s announced shrink', () => {
      const e = down({});
      const shrinker = entry(2, {
        group: 3, state: 'announced', op: 'shrink', operation: 'hash1', since: inTurnOf(3, -1),
      });
      expect(opened(e, [e, shrinker])).to.equal(false);
    });

    it('opens for the group\'s first announced shrinker going down beside the others', () => {
      const holders = [1, 2, 3].map(collateral)
        .sort((a, b) => neighbourRing.placeOf(APP, a).localeCompare(neighbourRing.placeOf(APP, b)));
      const shrinking = {
        holder: holders[0], group: 3, state: 'down', op: 'shrink', operation: 'hash1', since: inTurnOf(3, TIMING.lateMs + 1000),
      };
      const others = holders.slice(1).map((holder) => ({
        holder, group: 3, state: 'announced', op: 'shrink', operation: 'hash1', since: inTurnOf(3, -1),
      }));
      expect(opened(shrinking, [shrinking, ...others])).to.equal(true);
      expect(opened({ ...shrinking, holder: holders[1] }, [{ ...shrinking, holder: holders[1] }, others[1], { ...others[0], holder: holders[0] }])).to.equal(false);
    });

    it('does not open a shrink for an operation other than the update in force', () => {
      expect(opened(down({ op: 'shrink', operation: 'other', since: inTurnOf(3, TIMING.lateMs + 1000) }))).to.equal(false);
    });
  });

  describe('mayGoDown, a holder that announces again', () => {
    it('is not counted when it comes down again for a new operation outside its group\'s turn', () => {
      const liar = entry(1, {
        group: 3, state: 'down', op: 'short', operation: 'invented', since: inTurnOf(0, 500),
      });
      expect(downRules.mayGoDown(ask({ entries: [entry(0, {}), liar] })).go).to.equal(true);
    });
  });

  describe('capOf', () => {
    it('is a minority of the instances, at least one', () => {
      expect([1, 2, 3, 4, 5, 6, 7, 100].map(downRules.capOf)).to.deep.equal([1, 1, 1, 1, 2, 2, 3, 49]);
    });
  });

  describe('mayGoDown, the cap', () => {
    const stuck = entry(1, {
      group: 3, state: 'down', op: 'short', operation: 'other', since: inTurnOf(3, 1000, START - 10 * TIMING.turnMs),
    });

    it('counts a listed holder of another group down past its window', () => {
      expect(downRules.mayGoDown(ask({ entries: [entry(0, {}), stuck], listed: new Set([collateral(1)]), cap: 1 })))
        .to.deep.equal({ go: false, why: 'the cap on holders down is reached' });
      expect(downRules.mayGoDown(ask({ entries: [entry(0, {}), stuck], listed: new Set([collateral(1)]), cap: 2 })).go).to.equal(true);
    });

    it('does not count an unlisted holder down past its window', () => {
      expect(downRules.mayGoDown(ask({ entries: [entry(0, {}), stuck], cap: 1 })).go).to.equal(true);
    });

    it('counts this holder\'s whole group as going with it', () => {
      expect(downRules.mayGoDown(ask({ groupSize: 2, cap: 1 })).why).to.equal('the cap on holders down is reached');
      expect(downRules.mayGoDown(ask({ groupSize: 2, cap: 2 })).go).to.equal(true);
    });

    it('counts holders of other groups inside their window', () => {
      const entries = [entry(0, {}), entry(1, {
        group: 3, state: 'down', op: 'short', operation: 'hash1', since: inTurnOf(3, TIMING.turnMs - 10000),
      })];
      expect(downRules.mayGoDown(ask({
        entries, budget: 5, groupSize: 2, cap: 2,
      })).why).to.equal('the cap on holders down is reached');
    });

    it('holds an in-place shrink too', () => {
      const shrinker = entry(0, { state: 'announced', op: 'shrink', since: START - 1 });
      expect(downRules.mayGoDown(ask({
        op: 'shrink', now: LATE + 2000, entries: [shrinker, stuck], listed: new Set([collateral(1)]), cap: 1,
      })).why).to.equal('the cap on holders down is reached');
    });
  });
});
