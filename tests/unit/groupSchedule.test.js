const chai = require('chai');
const crypto = require('crypto');
const groupSchedule = require('../../ZelBack/src/services/appNeighbours/groupSchedule');

const { expect } = chai;

const SHARE = { sharePercent: 10, synced: false };
const SYNCED = { sharePercent: 10, synced: true };

describe('groupSchedule tests', () => {
  describe('groupSize and groupCount', () => {
    it('makes groups of a tenth of the instances', () => {
      expect(groupSchedule.groupSize(100, SHARE)).to.equal(10);
      expect(groupSchedule.groupCount(100, SHARE)).to.equal(10);
    });

    it('makes groups of at least one holder', () => {
      expect(groupSchedule.groupSize(3, SHARE)).to.equal(1);
      expect(groupSchedule.groupCount(3, SHARE)).to.equal(3);
    });

    it('rounds the group count up', () => {
      expect(groupSchedule.groupSize(25, SHARE)).to.equal(2);
      expect(groupSchedule.groupCount(25, SHARE)).to.equal(13);
    });

    it('makes one holder a group when a component syncs its data', () => {
      expect(groupSchedule.groupSize(100, SYNCED)).to.equal(1);
      expect(groupSchedule.groupCount(100, SYNCED)).to.equal(100);
    });

    it('gives an app of one instance one group', () => {
      expect(groupSchedule.groupCount(1, SHARE)).to.equal(1);
    });
  });

  describe('groupOf', () => {
    it('is sha256 of the app name and the collateral, mod the count', () => {
      const collateral = `${'cd'.repeat(32)}:1`;
      const digest = crypto.createHash('sha256').update(`app|${collateral}`).digest('hex');
      expect(groupSchedule.groupOf('app', collateral, 7)).to.equal(Number(BigInt(`0x${digest}`) % 7n));
    });

    it('spreads holders over every group', () => {
      const groups = new Set(Array.from({ length: 200 }, (unused, i) => groupSchedule.groupOf('app', `${'ef'.repeat(32)}:${i}`, 10)));
      expect([...groups].sort((a, b) => a - b)).to.deep.equal([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });
  });

  describe('turnMs', () => {
    it('is a slot per component and the quiet part', () => {
      expect(groupSchedule.turnMs(3, { slotMsPerComponent: 30000, quietMs: 60000 })).to.equal(150000);
    });

    it('gives an app with no components counted one slot', () => {
      expect(groupSchedule.turnMs(0, { slotMsPerComponent: 30000, quietMs: 60000 })).to.equal(90000);
    });
  });

  describe('turnAt', () => {
    const TURN = { turnMs: 90000, lateMs: 30000, quietMs: 60000 };

    it('names the turn, its group and its parts', () => {
      const at = 90000 * 1000 + 10000;
      expect(groupSchedule.turnAt(at, 7, TURN)).to.deep.equal({
        turn: 1000,
        group: 1000 % 7,
        startsAt: 90000 * 1000,
        lateAt: 90000 * 1000 + 30000,
        quietAt: 90000 * 1000 + 30000,
        endsAt: 90000 * 1001,
        part: 'open',
        late: false,
      });
    });

    it('is late from the late-start point and quiet from the quiet part', () => {
      const start = 90000 * 1000;
      expect(groupSchedule.turnAt(start + 29999, 7, TURN)).to.include({ part: 'open', late: false });
      expect(groupSchedule.turnAt(start + 30000, 7, TURN)).to.include({ part: 'quiet', late: true });
      expect(groupSchedule.turnAt(start + 89999, 7, TURN)).to.include({ turn: 1000, part: 'quiet' });
      expect(groupSchedule.turnAt(start + 90000, 7, TURN)).to.include({ turn: 1001, part: 'open', late: false });
    });
  });

  describe('latestTurnOf', () => {
    it('is the start of the group\'s turn at or before the time', () => {
      const length = 90000;
      const at = length * 1000 + 5;
      const current = 1000 % 7;
      expect(groupSchedule.latestTurnOf(at, current, 7, length)).to.equal(length * 1000);
      expect(groupSchedule.latestTurnOf(at, (current + 6) % 7, 7, length)).to.equal(length * 999);
      expect(groupSchedule.latestTurnOf(at, (current + 1) % 7, 7, length)).to.equal(length * 994);
    });
  });
});
