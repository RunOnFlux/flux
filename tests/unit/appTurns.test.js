const chai = require('chai');
const sinon = require('sinon');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const neighbourMesh = require('../../ZelBack/src/services/appNeighbours/neighbourMesh');
const groupSchedule = require('../../ZelBack/src/services/appNeighbours/groupSchedule');
const appTurns = require('../../ZelBack/src/services/appNeighbours/appTurns');

const { expect } = chai;

const APP = 'turnsapp';
const colOf = (i) => `${'9a'.repeat(32)}:${i}`;
const OWN = colOf(0);

const component = (name, containerData = '/data') => ({ name, containerData });
const specOf = (fields) => ({
  name: APP, version: 8, instances: 30, compose: [component('a'), component('b')], ...fields,
});

describe('appTurns tests', () => {
  let spec;
  let entries;
  let listed;

  beforeEach(() => {
    spec = specOf({});
    entries = [];
    listed = Array.from({ length: 30 }, (unused, i) => colOf(i));
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
    sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async () => (spec ? { name: APP, hash: 'specHash1' } : null));
    sinon.stub(appQueryService, 'decryptEnterpriseApps').callsFake(async () => ({ readable: spec ? [spec] : [] }));
    sinon.stub(neighbourMesh, 'ownHolder').resolves({ ip: '10.0.0.1:16127', collateral: OWN });
    sinon.stub(neighbourMesh, 'entriesOf').callsFake(() => entries);
    sinon.stub(neighbourMesh, 'holdersOf').callsFake(async () => listed.map((collateral, i) => ({ collateral, ip: `10.0.1.${i}:16127` })));
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('inForce', () => {
    it('is in force once the network\'s minimum version reaches appNeighboursFrom', () => {
      const atLeast = sinon.stub(serviceHelper, 'semverAtLeast').returns(false);
      expect(appTurns.inForce()).to.equal(false);
      atLeast.returns(true);
      expect(appTurns.inForce()).to.equal(true);
      expect(atLeast.args[0]).to.deep.equal([config.minimumFluxOSAllowedVersion, config.appNeighboursFrom]);
    });
  });

  describe('scheduleOf', () => {
    it('makes groups of a tenth of the instances and a turn of a slot per component and the quiet part', async () => {
      expect(await appTurns.scheduleOf(APP)).to.deep.equal({
        groups: 10,
        instances: 30,
        specHash: 'specHash1',
        timing: {
          turnMs: 2 * 30000 + 60000, lateMs: 2 * 20000, quietMs: 60000, shrinkWindowMs: 3600000,
        },
      });
    });

    it('makes each holder a group when a component syncs its data', async () => {
      spec = specOf({ compose: [component('a'), component('b', 'g:/data')] });
      expect((await appTurns.scheduleOf(APP)).groups).to.equal(30);
    });

    it('counts one component for a specification before compose', async () => {
      spec = {
        name: APP, version: 3, instances: 3, containerData: '/data',
      };
      expect((await appTurns.scheduleOf(APP)).timing.turnMs).to.equal(30000 + 60000);
    });

    it('has none for an app with no specification this node can read', async () => {
      spec = null;
      expect(await appTurns.scheduleOf(APP)).to.equal(null);
    });
  });

  describe('takesTurns', () => {
    beforeEach(() => {
      listed = [OWN, colOf(1)];
    });

    it('takes turns for an app with another holder and no primary/standby component', async () => {
      expect(await appTurns.takesTurns(APP)).to.equal(true);
    });

    it('takes none for an app with a primary/standby component', async () => {
      spec = specOf({ compose: [component('a'), component('b', 'g:/data')] });
      expect(await appTurns.takesTurns(APP)).to.equal(false);
    });

    it('takes none on the app\'s only holder', async () => {
      listed = [OWN];
      expect(await appTurns.takesTurns(APP)).to.equal(false);
    });
  });

  describe('decide', () => {
    const turnMs = 120000;
    const groupOf = (collateral) => groupSchedule.groupsOf(APP, listed, 10).get(collateral);
    const groupOfOwn = () => groupOf(OWN);
    const startOfOwnTurn = () => (10 * 100000 + groupOfOwn()) * turnMs;

    it('lets this holder go in its group\'s open part with nobody down', async () => {
      const decision = await appTurns.decide(APP, 'short', 'hash1', startOfOwnTurn() + 1000);
      expect(decision).to.deep.equal({ go: true, why: 'clear', askAt: startOfOwnTurn() + 40000 });
    });

    it('asks a short operation refused before its turn\'s late-start point again at it, and at its next turn after', async () => {
      const other = listed.find((c) => groupOf(c) === (groupOfOwn() + 9) % 10);
      entries = [{
        holder: other, state: 'down', op: 'short', operation: 'hash1', since: startOfOwnTurn() - 1000, signedAt: 1,
      }];
      const early = await appTurns.decide(APP, 'short', 'hash1', startOfOwnTurn() + 1000);
      expect(early).to.include({ go: false, askAt: startOfOwnTurn() + 40000 });
      const late = await appTurns.decide(APP, 'short', 'hash1', startOfOwnTurn() + 40000);
      expect(late).to.include({ go: true });
      entries[0].since = startOfOwnTurn() + 39000;
      expect(await appTurns.decide(APP, 'short', 'hash1', startOfOwnTurn() + 45000)).to.include({ go: true, askAt: startOfOwnTurn() + 10 * turnMs });
    });

    it('places every holder in the table in its own group', async () => {
      const other = listed.find((c) => groupOf(c) === (groupOfOwn() + 9) % 10);
      entries = [{
        holder: other, state: 'down', op: 'short', operation: 'hash1', since: startOfOwnTurn() - 1000, signedAt: 1,
      }];
      expect((await appTurns.decide(APP, 'short', 'hash1', startOfOwnTurn() + 1000)).why).to.equal('the budget is spent');
    });

    it('asks a shrink again at its own turn\'s late-start point before it, and at the next turn\'s after', async () => {
      const early = await appTurns.decide(APP, 'shrink', 'hash1', startOfOwnTurn() + 1000);
      expect(early.askAt).to.equal(startOfOwnTurn() + 40000);
      const after = await appTurns.decide(APP, 'shrink', 'hash1', startOfOwnTurn() + 50000);
      expect(after.askAt).to.equal(startOfOwnTurn() + 10 * turnMs + 40000);
    });

    it('does not go while this node or the app\'s schedule is unknown', async () => {
      neighbourMesh.ownHolder.resolves(null);
      expect(await appTurns.decide(APP, 'short', 'hash1', startOfOwnTurn() + 1000)).to.include({ go: false, askAt: null });
    });
  });

  describe('decide, the cap', () => {
    it('holds a holder of a three-instance app while another listed holder is stuck down', async () => {
      spec = specOf({ instances: 3, compose: [component('a')] });
      listed = [0, 1, 2].map(colOf);
      const turnMs = 90000;
      const groupOf = (collateral) => groupSchedule.groupsOf(APP, listed, 3).get(collateral);
      const start = (3 * 100000 + groupOf(OWN)) * turnMs;
      const other = listed.find((c) => c !== OWN);
      const otherTurn = groupSchedule.latestTurnOf(start - 10 * turnMs, groupOf(other), 3, turnMs);
      entries = [{
        holder: other, state: 'down', op: 'short', operation: 'hash0', since: otherTurn + 1000, signedAt: 1,
      }];
      expect((await appTurns.decide(APP, 'short', 'hash1', start + 1000)).why).to.equal('the cap on holders down is reached');
    });
  });

  describe('decide, as its list makes the groups', () => {
    const turnMs = 90000;
    const groupOf = (collateral) => groupSchedule.groupsOf(APP, listed, 3).get(collateral);
    const startOf = (collateral) => (3 * 100000 + groupOf(collateral)) * turnMs;

    beforeEach(() => {
      spec = specOf({ instances: 3, compose: [component('a')] });
    });

    it('counts its whole group against the cap', async () => {
      listed = [0, 1, 2, 3, 4, 5].map(colOf);
      expect((await appTurns.decide(APP, 'short', 'hash1', startOf(OWN) + 1000)).why).to.equal('the cap on holders down is reached');
    });

    it('counts a holder down shrinking for the update in force as shrinking, and for another as past its window', async () => {
      listed = [0, 1, 2].map(colOf);
      const other = listed.find((c) => groupOf(c) === (groupOf(OWN) + 2) % 3);
      const shrinking = (operation) => [{
        holder: other, state: 'down', op: 'shrink', operation, since: startOf(OWN) - turnMs + 30000, signedAt: 1,
      }];
      entries = shrinking('specHash1');
      expect((await appTurns.decide(APP, 'short', 'hash1', startOf(OWN) + 1000)).why).to.equal('a holder is down shrinking');
      entries = shrinking('another');
      expect((await appTurns.decide(APP, 'short', 'hash1', startOf(OWN) + 1000)).why).to.equal('the cap on holders down is reached');
    });
  });

  describe('goingDown', () => {
    it('goes once a neighbour took its down entry', async () => {
      const publish = sinon.stub(neighbourMesh, 'publish').resolves(2);
      expect(await appTurns.goingDown(APP, 'short', 'hash1')).to.equal(true);
      expect(publish.args).to.deep.equal([[APP, { state: 'down', op: 'short', operation: 'hash1' }]]);
    });

    it('stays up, and says so, when no neighbour took it', async () => {
      const publish = sinon.stub(neighbourMesh, 'publish').resolves(0);
      expect(await appTurns.goingDown(APP, 'short', 'hash1')).to.equal(false);
      expect(publish.args[1]).to.deep.equal([APP, { state: 'up', op: null, operation: null }]);
    });
  });
});
