const chai = require('chai');
const sinon = require('sinon');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const neighbourMesh = require('../../ZelBack/src/services/appNeighbours/neighbourMesh');
const groupSchedule = require('../../ZelBack/src/services/appNeighbours/groupSchedule');
const dockerService = require('../../ZelBack/src/services/dockerService');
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
    it('is in force wherever app instructions are accepted, which take no other turns', () => {
      // The node's own config, not the unit suite's.
      // eslint-disable-next-line global-require
      const { appNeighboursFrom, sessionGrantsFrom } = require('../../ZelBack/config/default');
      expect(serviceHelper.semverAtLeast(sessionGrantsFrom, appNeighboursFrom), `instructions from ${sessionGrantsFrom}, their turns from ${appNeighboursFrom}`).to.equal(true);
    });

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
        quorum: false,
        specHash: 'specHash1',
        timing: {
          turnMs: 2 * 30000 + 60000, lateMs: 2 * 20000, quietMs: 60000, shrinkWindowMs: 3600000,
        },
      });
    });

    it('makes a slot, and the late-start point, as much longer as its containers may take to stop', async () => {
      spec = specOf({ description: 'stopTimeout:40' });
      const { timing } = await appTurns.scheduleOf(APP);
      expect(timing.turnMs).to.equal(2 * (30000 + 30000) + 60000);
      expect(timing.lateMs).to.equal(2 * (20000 + 30000));
      expect(timing.quietMs).to.equal(60000);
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
    it('holds a holder of a three-instance app that keeps a quorum while another listed holder is stuck down, and not one that does not', async () => {
      spec = specOf({ instances: 3, description: 'quorum:true', compose: [component('a')] });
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
      spec = specOf({ instances: 3, description: 'a web app', compose: [component('a')] });
      expect((await appTurns.decide(APP, 'short', 'hash1', start + 1000)).go).to.equal(true);
    });
  });

  describe('decide, as its list makes the groups', () => {
    const turnMs = 90000;
    const groupOf = (collateral) => groupSchedule.groupsOf(APP, listed, 3).get(collateral);
    const startOf = (collateral) => (3 * 100000 + groupOf(collateral)) * turnMs;

    beforeEach(() => {
      spec = specOf({ instances: 3, description: 'quorum:true', compose: [component('a')] });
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

  describe('backUp', () => {
    let state;
    let publish;
    let held;
    const ups = () => publish.args.filter(([, entry]) => entry.state === 'up');

    beforeEach(() => {
      spec = specOf({ description: 'a quorum app, waitHealthy:true', compose: [component('db'), component('web')] });
      state = {
        db_turnsapp: { Running: true, Health: { Status: 'starting' } },
        web_turnsapp: { Running: true },
      };
      held = true;
      sinon.stub(dockerService, 'dockerContainerInspect').callsFake(async (name) => {
        if (!state[name]) throw new Error('no such container');
        return { State: state[name] };
      });
      sinon.stub(neighbourMesh, 'holds').callsFake(async () => held);
      publish = sinon.stub(neighbourMesh, 'publish').resolves(2);
    });

    it('says it is up at once, whatever Docker shows, for an app whose description does not ask to wait for health', async () => {
      spec = specOf({ description: 'an app', compose: [component('db'), component('web')] });
      delete state.web_turnsapp;
      await appTurns.backUp(APP);
      expect(ups()).to.have.length(1);
      sinon.assert.notCalled(dockerService.dockerContainerInspect);
    });

    it('keeps a quorum only for quorum:true in the description', () => {
      expect(appTurns.keepsQuorum({ description: 'pg; quorum = TRUE' })).to.equal(true);
      expect(appTurns.keepsQuorum({ description: 'quorum:false' })).to.equal(false);
      expect(appTurns.keepsQuorum({ description: 'quorum' })).to.equal(false);
      expect(appTurns.keepsQuorum({})).to.equal(false);
    });

    it('waits for health only for waitHealthy:true in the description', () => {
      expect(appTurns.waitsHealthy({ description: 'waitHealthy:true' })).to.equal(true);
      expect(appTurns.waitsHealthy({ description: 'db cluster; waitHealthy = true; networkWith:[x]' })).to.equal(true);
      expect(appTurns.waitsHealthy({ description: 'WaitHealthy:True' })).to.equal(true);
      expect(appTurns.waitsHealthy({ description: 'waitHealthy:false' })).to.equal(false);
      expect(appTurns.waitsHealthy({ description: 'waitHealthy' })).to.equal(false);
      expect(appTurns.waitsHealthy({ description: 'nowaitHealthy:true' })).to.equal(false);
      expect(appTurns.waitsHealthy({ description: 'waitHealthy:trueish' })).to.equal(false);
      expect(appTurns.waitsHealthy({})).to.equal(false);
    });

    it('says it is up at once when every component runs and every health check passes', async () => {
      state.db_turnsapp.Health.Status = 'healthy';
      await appTurns.backUp(APP);
      expect(ups()).to.deep.equal([[APP, { state: 'up', op: null, operation: null }]]);
    });

    it('says it is up once Docker reports the component with a health check healthy', async () => {
      await appTurns.backUp(APP);
      expect(ups()).to.have.length(0);
      appTurns.componentChanged('fluxdb_turnsapp');
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(ups()).to.have.length(0);
      state.db_turnsapp.Health.Status = 'healthy';
      appTurns.componentChanged('fluxdb_turnsapp');
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(ups()).to.have.length(1);
      appTurns.componentChanged('fluxdb_turnsapp');
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(ups(), 'one up for one return').to.have.length(1);
    });

    it('stays down while a component is not running', async () => {
      state.db_turnsapp.Health.Status = 'healthy';
      delete state.web_turnsapp;
      await appTurns.backUp(APP);
      expect(ups()).to.have.length(0);
      state.web_turnsapp = { Running: true };
      appTurns.componentChanged('fluxweb_turnsapp');
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(ups()).to.have.length(1);
    });

    it('looks at a pending up for a container of its app only, and at every one on a reconnect', async () => {
      await appTurns.backUp(APP);
      state.db_turnsapp.Health.Status = 'healthy';
      appTurns.componentChanged('fluxdb_otherapp');
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(ups()).to.have.length(0);
      appTurns.componentChanged(null);
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(ups()).to.have.length(1);
    });

    it('drops a pending up when it goes down again', async () => {
      await appTurns.backUp(APP);
      await appTurns.goingDown(APP, 'short', 'hash2');
      state.db_turnsapp.Health.Status = 'healthy';
      appTurns.componentChanged('fluxdb_turnsapp');
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(ups()).to.have.length(0);
    });

    it('drops a pending up once it no longer holds the app', async () => {
      await appTurns.backUp(APP);
      held = false;
      state.db_turnsapp.Health.Status = 'healthy';
      appTurns.componentChanged('fluxdb_turnsapp');
      await new Promise((resolve) => { setImmediate(resolve); });
      held = true;
      appTurns.componentChanged('fluxdb_turnsapp');
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(ups()).to.have.length(0);
    });
  });
});
