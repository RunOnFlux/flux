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

  beforeEach(() => {
    spec = specOf({});
    entries = [];
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
    sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async () => (spec ? { name: APP } : null));
    sinon.stub(appQueryService, 'decryptEnterpriseApps').callsFake(async () => ({ readable: spec ? [spec] : [] }));
    sinon.stub(neighbourMesh, 'ownHolder').resolves({ ip: '10.0.0.1:16127', collateral: OWN });
    sinon.stub(neighbourMesh, 'entriesOf').callsFake(() => entries);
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
      sinon.stub(neighbourMesh, 'holdersOf').resolves([{ collateral: OWN, ip: '10.0.0.1:16127' }, { collateral: colOf(1), ip: '10.0.0.2:16127' }]);
    });

    it('takes turns for an app with another holder and no primary/standby component', async () => {
      expect(await appTurns.takesTurns(APP)).to.equal(true);
    });

    it('takes none for an app with a primary/standby component', async () => {
      spec = specOf({ compose: [component('a'), component('b', 'g:/data')] });
      expect(await appTurns.takesTurns(APP)).to.equal(false);
    });

    it('takes none on the app\'s only holder', async () => {
      neighbourMesh.holdersOf.resolves([{ collateral: OWN, ip: '10.0.0.1:16127' }]);
      expect(await appTurns.takesTurns(APP)).to.equal(false);
    });
  });

  describe('decide', () => {
    const turnMs = 120000;
    const groupOfOwn = () => groupSchedule.groupOf(APP, OWN, 10);
    const startOfOwnTurn = () => (10 * 100000 + groupOfOwn()) * turnMs;

    it('lets this holder go in its group\'s open part with nobody down', async () => {
      const decision = await appTurns.decide(APP, 'short', 'hash1', startOfOwnTurn() + 1000);
      expect(decision).to.deep.equal({ go: true, why: 'clear', askAt: startOfOwnTurn() + 10 * turnMs });
    });

    it('places every holder in the table in its own group', async () => {
      const other = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(colOf).find((c) => groupSchedule.groupOf(APP, c, 10) !== groupOfOwn());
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
