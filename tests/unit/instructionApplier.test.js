const crypto = require('node:crypto');
const { expect } = require('chai');
const sinon = require('sinon');
const { APP_INSTRUCTION_LINE, buildLine } = require('@runonflux/flux-spec');
const appController = require('../../ZelBack/src/services/appManagement/appController');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const appInstructionStore = require('../../ZelBack/src/services/appInstructions/appInstructionStore');
const appliedInstructions = require('../../ZelBack/src/services/appInstructions/appliedInstructions');
const appInstructions = require('../../ZelBack/src/services/appInstructions/appInstructions');
const appPlacements = require('../../ZelBack/src/services/appManagement/appPlacements');
const advancedWorkflows = require('../../ZelBack/src/services/appLifecycle/advancedWorkflows');
const appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
const { RemovalOutcome } = require('../../ZelBack/src/services/utils/removalOutcome');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const { OperationRefusedError } = require('../../ZelBack/src/services/utils/operationRegistry');
const instructionApplier = require('../../ZelBack/src/services/appInstructions/instructionApplier');
const appTurns = require('../../ZelBack/src/services/appNeighbours/appTurns');

const REGISTRATION = 'a'.repeat(64);
const OWNER = '0x2cfd8a12c3c2f71cf05ebdee6a8e57f99f4e6393';

const slot = (change, date, { component, force } = {}) => {
  const line = buildLine(APP_INSTRUCTION_LINE, {
    network: 'mainnet', fluxid: OWNER, app: 'myapp', registration: REGISTRATION, component, change, force, date,
  });
  return { date, line, sig: `sig ${date}` };
};

describe('instructionApplier', () => {
  let record;
  let locks;

  beforeEach(() => {
    record = {
      name: 'MyApp', registration: REGISTRATION, owner: OWNER, app: {}, components: {},
    };
    locks = {};
    sinon.stub(appInstructions, 'registeredApp').resolves({ name: 'MyApp', owner: OWNER, registration: REGISTRATION });
    sinon.stub(appInstructionStore, 'instructionRecord').callsFake(async () => record);
    sinon.stub(appController, 'operatorTargetIds').resolves({ ids: ['web_MyApp', 'db_MyApp'], appName: 'MyApp', electedIds: [] });
    sinon.stub(appsRuntimeState, 'getState').callsFake(async (id) => (locks[id] === undefined ? null : { operatorChangedAt: locks[id] }));
    sinon.stub(appController, 'setAppOperatorStopped').resolves({});
    sinon.stub(appliedInstructions, 'markApplied').resolves();
  });

  afterEach(() => {
    sinon.restore();
  });

  const changed = () => appController.setAppOperatorStopped.getCalls().map((call) => [call.args[0], call.args[1], call.args[2]]);

  describe('applyRunState', () => {
    it('stops every component on a whole-app stop newer than its lock, dated with the instruction, and records it', async () => {
      record.app.runState = slot('stopped', 2000, { force: true });
      locks = { 'web_MyApp': 1000 };
      expect(await instructionApplier.applyRunState('myapp')).to.deep.equal({ applied: 2 });
      expect(changed()).to.deep.equal([
        ['web_MyApp', true, { at: 2000, force: true, alsoRestart: false }],
        ['db_MyApp', true, { at: 2000, force: true, alsoRestart: false }],
      ]);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'runState', 2000);
    });

    it('follows a component\'s own run state when it is newer than the whole app\'s', async () => {
      record.app.runState = slot('stopped', 2000);
      record.components.web = { runState: slot('running', 3000, { component: 'web' }) };
      await instructionApplier.applyRunState('MyApp');
      expect(changed()).to.deep.equal([
        ['web_MyApp', false, { at: 3000, force: false, alsoRestart: false }],
        ['db_MyApp', true, { at: 2000, force: false, alsoRestart: false }],
      ]);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, 'web', 'runState', 3000);
    });

    it('leaves a component changed on this node after the instruction, and one already at it', async () => {
      record.app.runState = slot('stopped', 2000);
      locks = { 'web_MyApp': 2500, 'db_MyApp': 2000 };
      expect(await instructionApplier.applyRunState('MyApp')).to.deep.equal({ applied: 0 });
      sinon.assert.notCalled(appController.setAppOperatorStopped);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });

    it('starts and restarts a component whose newest instruction is a restart, and records the restart', async () => {
      record.app.runState = slot('stopped', 2000);
      record.app.restart = slot('restart', 3000);
      await instructionApplier.applyRunState('MyApp');
      expect(changed()[0]).to.deep.equal(['web_MyApp', false, { at: 3000, force: false, alsoRestart: true }]);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'restart', 3000);
    });

    it('keeps a component stopped by a stop newer than a restart', async () => {
      record.app.restart = slot('restart', 2000);
      record.app.runState = slot('stopped', 3000);
      await instructionApplier.applyRunState('MyApp');
      expect(changed()[0]).to.deep.equal(['web_MyApp', true, { at: 3000, force: false, alsoRestart: false }]);
    });

    it('changes an app of one component by the whole app\'s instructions alone', async () => {
      appController.operatorTargetIds.resolves({ ids: ['MyApp'], appName: 'MyApp', electedIds: [] });
      record.app.runState = slot('stopped', 2000);
      record.components.web = { runState: slot('running', 3000, { component: 'web' }) };
      await instructionApplier.applyRunState('MyApp');
      expect(changed()).to.deep.equal([['MyApp', true, { at: 2000, force: false, alsoRestart: false }]]);
    });

    it('does nothing for an app not installed here, one with no instructions, or a record of another registration', async () => {
      appController.operatorTargetIds.rejects(new Error('Application MyApp is not installed on this node'));
      record.app.runState = slot('stopped', 2000);
      expect(await instructionApplier.applyRunState('MyApp')).to.deep.equal({ applied: 0 });
      appController.operatorTargetIds.resolves({ ids: ['web_MyApp'], appName: 'MyApp', electedIds: [] });
      record = null;
      expect(await instructionApplier.applyRunState('MyApp')).to.deep.equal({ applied: 0 });
      record = {
        name: 'MyApp', registration: 'b'.repeat(64), app: { runState: slot('stopped', 2000) }, components: {},
      };
      expect(await instructionApplier.applyRunState('MyApp')).to.deep.equal({ applied: 0 });
      sinon.assert.notCalled(appController.setAppOperatorStopped);
    });

    it('passes on a refusal while another operation holds the app, and records nothing', async () => {
      record.app.runState = slot('stopped', 2000);
      appController.setAppOperatorStopped.rejects(new OperationRefusedError('MyApp is being redeployed'));
      let thrown;
      try {
        await instructionApplier.applyRunState('MyApp');
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(OperationRefusedError);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });
  });

  describe('applyOneOffs', () => {
    let done;

    beforeEach(() => {
      done = { app: {}, components: {} };
      sinon.stub(appPlacements, 'placementsOf').resolves(new Map([['MyApp', new Date(1000)]]));
      sinon.stub(appliedInstructions, 'appliedFor').callsFake(async () => done);
      sinon.stub(appController, 'restartUnlessStopped').resolves({});
    });

    const bounced = () => appController.restartUnlessStopped.getCalls().map((call) => call.args[0]);

    it('bounces what runs, once, for a restart or bounce not yet carried out, and records each', async () => {
      record.app.restart = slot('restart', 2000);
      record.components.web = { bounce: slot('bounce', 3000, { component: 'web' }) };
      expect(await instructionApplier.applyOneOffs('myapp')).to.deep.equal({ applied: 2, retryAt: null });
      expect(bounced()).to.deep.equal(['MyApp', 'web_MyApp']);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'restart', 2000);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, 'web', 'bounce', 3000);
    });

    it('restarts and bounces at once, without waiting for the nodes before it', async () => {
      const now = Date.now();
      appPlacements.placementsOf.resolves(new Map([['MyApp', new Date(now - 60000)]]));
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('10.0.0.2:16127');
      sinon.stub(registryManager, 'appLocation').resolves([{ ip: '10.0.0.1:16127' }, { ip: '10.0.0.2:16127' }]);
      record.app.restart = slot('restart', now - 1000);
      record.app.bounce = slot('bounce', now - 500);
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 2, retryAt: null });
    });

    it('does not carry out again what it has carried out', async () => {
      record.app.restart = slot('restart', 2000);
      record.app.bounce = slot('bounce', 3000);
      done.app = { restart: 2000, bounce: 3500 };
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0, retryAt: null });
      sinon.assert.notCalled(appController.restartUnlessStopped);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });

    it('records as done, without carrying out, a one-off given before this node took the app, or for a component it does not have', async () => {
      record.app.bounce = slot('bounce', 900);
      record.components.cache = { restart: slot('restart', 2000, { component: 'cache' }) };
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0, retryAt: null });
      sinon.assert.notCalled(appController.restartUnlessStopped);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'bounce', 900);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, 'cache', 'restart', 2000);
    });

    it('does nothing for an app this node has no record of taking', async () => {
      appPlacements.placementsOf.resolves(new Map());
      record.app.bounce = slot('bounce', 2000);
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0, retryAt: null });
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });

    it('passes on a refusal while another operation holds the app, and records nothing', async () => {
      record.app.bounce = slot('bounce', 2000);
      appController.restartUnlessStopped.rejects(new OperationRefusedError('MyApp', 'redeploy'));
      let thrown;
      try {
        await instructionApplier.applyOneOffs('MyApp');
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(OperationRefusedError);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });
  });

  describe('turnOf', () => {
    const DEADLINE = 10 * 60 * 1000;
    const DATE = 1796126400000;
    let rows;

    beforeEach(() => {
      rows = [];
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('10.0.0.2:16127');
      sinon.stub(registryManager, 'appLocation').callsFake(async () => rows);
      sinon.useFakeTimers({ now: DATE + 1000, toFake: ['Date'] });
    });

    const at = (ip, instructionsApplied) => ({ ip, name: 'MyApp', ...(instructionsApplied === undefined ? {} : { instructionsApplied }) });

    it('goes at once for the first node in address order', async () => {
      rows = [at('10.0.0.2:16127'), at('10.0.0.3:16127')];
      expect(await instructionApplier.turnOf({ name: 'MyApp' }, DATE)).to.deep.equal({ go: true });
    });

    it('waits for the node before it to report the instruction done, until its deadline', async () => {
      rows = [at('10.0.0.1:16127', DATE - 5000), at('10.0.0.2:16127')];
      expect(await instructionApplier.turnOf({ name: 'MyApp' }, DATE)).to.deep.equal({ go: false, until: DATE + DEADLINE });
      rows = [at('10.0.0.1:16127', DATE), at('10.0.0.2:16127')];
      expect(await instructionApplier.turnOf({ name: 'MyApp' }, DATE)).to.deep.equal({ go: true });
    });

    it('goes once its deadline has passed, whatever the nodes before it report', async () => {
      rows = [at('10.0.0.1:16127'), at('10.0.0.2:16127')];
      sinon.clock.setSystemTime(DATE + DEADLINE);
      expect(await instructionApplier.turnOf({ name: 'MyApp' }, DATE)).to.deep.equal({ go: true });
    });

    it('takes the last place when it is not yet among the nodes holding the app', async () => {
      rows = [at('10.0.0.3:16127', DATE), at('10.0.0.9:16127')];
      expect(await instructionApplier.turnOf({ name: 'MyApp' }, DATE)).to.deep.equal({ go: false, until: DATE + 2 * DEADLINE });
    });
  });

  describe('applyOneOffs, a redeploy or reinstall', () => {
    beforeEach(() => {
      sinon.stub(appPlacements, 'placementsOf').resolves(new Map([['MyApp', new Date(1000)]]));
      sinon.stub(appliedInstructions, 'appliedFor').resolves({ app: {}, components: {} });
      ['softRedeploy', 'hardRedeploy', 'softRedeployComponent', 'hardRedeployComponent']
        .forEach((fn) => sinon.stub(advancedWorkflows, fn).resolves(true));
    });

    it('redeploys or reinstalls the whole app or a component in its turn, and records each', async () => {
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('10.0.0.1:16127');
      sinon.stub(registryManager, 'appLocation').resolves([]);
      record.app.redeploy = slot('redeploy', 2000);
      record.components.web = { reinstall: slot('reinstall', 3000, { component: 'web' }) };
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 2, retryAt: null });
      sinon.assert.calledOnceWithExactly(advancedWorkflows.softRedeploy, 'MyApp', null);
      sinon.assert.calledOnceWithExactly(advancedWorkflows.hardRedeployComponent, 'MyApp', 'web', null);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'redeploy', 2000);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, 'web', 'reinstall', 3000);
    });

    it('reinstalls the whole app as a hard redeploy', async () => {
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('10.0.0.1:16127');
      sinon.stub(registryManager, 'appLocation').resolves([]);
      record.app.reinstall = slot('reinstall', 2000);
      await instructionApplier.applyOneOffs('MyApp');
      sinon.assert.calledOnceWithExactly(advancedWorkflows.hardRedeploy, 'MyApp', null);
      sinon.assert.notCalled(advancedWorkflows.softRedeploy);
    });

    it('waits, recording nothing, while its turn has not come, and says when to look again', async () => {
      const now = Date.now();
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('10.0.0.2:16127');
      sinon.stub(registryManager, 'appLocation').resolves([{ ip: '10.0.0.1:16127' }, { ip: '10.0.0.2:16127' }]);
      record.app.redeploy = slot('redeploy', now);
      const result = await instructionApplier.applyOneOffs('MyApp');
      expect(result.applied).to.equal(0);
      expect(result.retryAt).to.be.within(now + 14000, now + 16000);
      sinon.assert.notCalled(advancedWorkflows.softRedeploy);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });

    it('records nothing for a redeploy another operation refused, and looks again later', async () => {
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('10.0.0.1:16127');
      sinon.stub(registryManager, 'appLocation').resolves([]);
      advancedWorkflows.softRedeploy.resolves(false);
      record.app.redeploy = slot('redeploy', 2000);
      const before = Date.now();
      const result = await instructionApplier.applyOneOffs('MyApp');
      expect(result.applied).to.equal(0);
      expect(result.retryAt).to.be.within(before + 29000, Date.now() + 31000);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });
  });

  describe('applyOneOffs, a redeploy or reinstall once app neighbours are in force', () => {
    let decide;
    let goingDown;
    let backUp;
    let takesTurns;

    beforeEach(() => {
      sinon.stub(appPlacements, 'placementsOf').resolves(new Map([['MyApp', new Date(1000)]]));
      sinon.stub(appliedInstructions, 'appliedFor').resolves({ app: {}, components: {} });
      ['softRedeploy', 'hardRedeploy', 'softRedeployComponent', 'hardRedeployComponent']
        .forEach((fn) => sinon.stub(advancedWorkflows, fn).resolves(true));
      sinon.stub(appTurns, 'inForce').returns(true);
      takesTurns = sinon.stub(appTurns, 'takesTurns').resolves(true);
      decide = sinon.stub(appTurns, 'decide').resolves({ go: true, why: 'clear', askAt: 900000 });
      goingDown = sinon.stub(appTurns, 'goingDown').resolves(true);
      backUp = sinon.stub(appTurns, 'backUp').resolves(1);
      sinon.stub(registryManager, 'appLocation').rejects(new Error('report turns are not read'));
    });

    it('redeploys in its group\'s turn once a neighbour took its down entry, and says it is up after', async () => {
      record.app.redeploy = slot('redeploy', 2000);
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 1, retryAt: null });
      expect(decide.args[0]).to.deep.equal(['MyApp', 'short', 'redeploy:2000']);
      expect(goingDown.args[0]).to.deep.equal(['MyApp', 'short', 'redeploy:2000']);
      sinon.assert.calledOnce(advancedWorkflows.softRedeploy);
      sinon.assert.calledOnce(backUp);
      sinon.assert.callOrder(goingDown, advancedWorkflows.softRedeploy, backUp);
    });

    it('waits for its group\'s next turn, recording nothing, while its table does not let it go', async () => {
      decide.resolves({ go: false, why: 'the budget is spent', askAt: 900000 });
      record.app.redeploy = slot('redeploy', 2000);
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0, retryAt: 900000 });
      sinon.assert.notCalled(advancedWorkflows.softRedeploy);
      sinon.assert.notCalled(goingDown);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });

    it('waits when no neighbour took its down entry', async () => {
      goingDown.resolves(false);
      record.app.redeploy = slot('redeploy', 2000);
      expect((await instructionApplier.applyOneOffs('MyApp')).applied).to.equal(0);
      sinon.assert.notCalled(advancedWorkflows.softRedeploy);
      sinon.assert.notCalled(backUp);
    });

    it('takes no turn for an app that takes none, and tells nobody', async () => {
      takesTurns.resolves(false);
      record.app.reinstall = slot('reinstall', 2000);
      expect((await instructionApplier.applyOneOffs('MyApp')).applied).to.equal(1);
      sinon.assert.notCalled(decide);
      sinon.assert.notCalled(backUp);
    });
  });

  describe('applyOneOffs, a remove', () => {
    // Dates near now, so a turn's deadline has not passed.
    const NOW = Date.now();
    const PLACED = NOW - 60000;
    const AFTER = NOW - 1000;
    const BEFORE = NOW - 120000;

    beforeEach(() => {
      sinon.stub(appPlacements, 'placementsOf').resolves(new Map([['MyApp', new Date(PLACED)]]));
      sinon.stub(appliedInstructions, 'appliedFor').resolves({ app: {}, components: {} });
      sinon.stub(appUninstaller, 'removeHere').resolves(RemovalOutcome.REMOVED);
      // Second in address order, with the node before it not reporting: a remove that
      // took turns would wait here.
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('10.0.0.2:16127');
      sinon.stub(registryManager, 'appLocation').resolves([{ ip: '10.0.0.1:16127' }, { ip: '10.0.0.2:16127' }]);
    });

    it('removes the app from this node and tells the network, at once, when it took the app before the remove', async () => {
      record.app.remove = slot('remove', AFTER);
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 1, retryAt: null });
      sinon.assert.calledOnceWithExactly(appUninstaller.removeHere, 'MyApp');
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'remove', AFTER);
    });

    it('leaves a copy it took after the remove', async () => {
      record.app.remove = slot('remove', BEFORE);
      expect((await instructionApplier.applyOneOffs('MyApp')).applied).to.equal(0);
      sinon.assert.notCalled(appUninstaller.removeHere);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'remove', BEFORE);
    });

    it('records a removal another operation holds back, which runs once the app is free', async () => {
      appUninstaller.removeHere.resolves(RemovalOutcome.PENDING);
      record.app.remove = slot('remove', AFTER);
      expect((await instructionApplier.applyOneOffs('MyApp')).applied).to.equal(1);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'remove', AFTER);
    });

    it('records nothing for a removal that failed part way, and looks again', async () => {
      appUninstaller.removeHere.resolves(RemovalOutcome.FAILED);
      record.app.remove = slot('remove', AFTER);
      expect((await instructionApplier.applyOneOffs('MyApp')).retryAt).to.be.a('number');
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });
  });

  describe('holdIfInstructedStopped', () => {
    beforeEach(() => {
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
    });

    it('takes an instructed stop newer than the lock before anything starts the component, and says to keep it stopped', async () => {
      record.app.runState = slot('stopped', 2000, { force: true });
      expect(await instructionApplier.holdIfInstructedStopped('myapp', 'web_MyApp')).to.equal(true);
      sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, 'web_MyApp', true, { at: 2000, force: true });
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'runState', 2000);
    });

    it('keeps stopped a component whose instructed stop it already holds, writing nothing', async () => {
      record.app.runState = slot('stopped', 2000);
      locks = { 'web_MyApp': 2000 };
      expect(await instructionApplier.holdIfInstructedStopped('MyApp', 'web_MyApp')).to.equal(true);
      sinon.assert.notCalled(appsRuntimeState.setOperatorStopped);
    });

    it('lets a component start when a change made on this node is newer, or when it is instructed to run', async () => {
      record.app.runState = slot('stopped', 2000);
      locks = { 'web_MyApp': 2500 };
      expect(await instructionApplier.holdIfInstructedStopped('MyApp', 'web_MyApp')).to.equal(false);
      record.app.runState = slot('running', 3000);
      expect(await instructionApplier.holdIfInstructedStopped('MyApp', 'web_MyApp')).to.equal(false);
      sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, 'web_MyApp', false, { at: 3000, force: false });
    });

    it('lets a component start when the app has no instructions', async () => {
      record = null;
      expect(await instructionApplier.holdIfInstructedStopped('MyApp', 'web_MyApp')).to.equal(false);
      sinon.assert.notCalled(appsRuntimeState.setOperatorStopped);
    });
  });

  describe('applyInstructions and applyInstructionsSoon', () => {
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: 1796126400000, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      sinon.stub(appPlacements, 'placementsOf').resolves(new Map([['MyApp', new Date(1000)]]));
      sinon.stub(appliedInstructions, 'appliedFor').resolves({ app: {}, components: {} });
      sinon.stub(appController, 'restartUnlessStopped').resolves({});
    });

    it('brings the run state, then the one-offs, to the instructions', async () => {
      record.app.runState = slot('stopped', 2000);
      record.app.bounce = slot('bounce', 2100);
      await instructionApplier.applyInstructions('MyApp');
      sinon.assert.callOrder(appController.setAppOperatorStopped, appController.restartUnlessStopped);
    });

    it('runs again after another operation refused it', async () => {
      record.app.runState = slot('stopped', 2000);
      appController.setAppOperatorStopped.onFirstCall().rejects(new OperationRefusedError('MyApp', 'redeploy'));
      await instructionApplier.applyInstructions('MyApp');
      sinon.assert.calledOnce(appController.setAppOperatorStopped);
      await clock.tickAsync(30 * 1000);
      expect(appController.setAppOperatorStopped.getCalls().map((call) => call.args[0])).to.deep.equal(['web_MyApp', 'web_MyApp', 'db_MyApp']);
    });

    it('runs again when a one-off asked to be looked at later', async () => {
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('10.0.0.1:16127');
      sinon.stub(registryManager, 'appLocation').resolves([]);
      const softRedeploy = sinon.stub(advancedWorkflows, 'softRedeploy').resolves(false);
      record.app.redeploy = slot('redeploy', 2000);
      await instructionApplier.applyInstructions('MyApp');
      sinon.assert.calledOnce(softRedeploy);
      await clock.tickAsync(30 * 1000);
      sinon.assert.calledTwice(softRedeploy);
    });

    describe('the announcement after a pass', () => {
      let announce;

      beforeEach(() => {
        announce = sinon.stub().resolves();
        instructionApplier.setOnApplied(announce);
        sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('10.0.0.1:16127');
      });

      afterEach(() => {
        instructionApplier.setOnApplied(null);
      });

      it('announces once, within the spread, after passes that changed something, however many', async () => {
        record.app.runState = slot('stopped', 2000);
        await instructionApplier.applyInstructions('MyApp');
        await instructionApplier.applyInstructions('MyApp');
        appsRuntimeState.getState.resolves(null);
        await instructionApplier.applyInstructions('MyApp');
        sinon.assert.notCalled(announce);
        await clock.tickAsync(30 * 1000);
        sinon.assert.calledOnce(announce);
      });

      it('announces at the earliest of the spreads asked for', async () => {
        const spread = (name) => crypto.createHash('sha256').update(`10.0.0.1:16127|${name.toLowerCase()}`).digest().readUInt32BE(0) % (30 * 1000);
        const [early, late] = ['MyApp', 'MyAppTwo', 'MyAppThree'].sort((a, b) => spread(a) - spread(b)).filter((_, i, all) => i === 0 || i === all.length - 1);
        record.app.runState = slot('stopped', 2000);
        await instructionApplier.applyInstructions(early);
        appsRuntimeState.getState.resolves(null);
        await instructionApplier.applyInstructions(late);
        await clock.tickAsync(spread(early) - 1);
        sinon.assert.notCalled(announce);
        await clock.tickAsync(1);
        sinon.assert.calledOnce(announce);
      });

      it('announces nothing after a pass that changed nothing', async () => {
        await instructionApplier.applyInstructions('MyApp');
        await clock.tickAsync(30 * 1000);
        sinon.assert.notCalled(announce);
      });
    });

    it('runs once for several asks before it is due, at the earliest asked', async () => {
      record.app.runState = slot('stopped', 2000);
      instructionApplier.applyInstructionsSoon('MyApp', 5000);
      instructionApplier.applyInstructionsSoon('myapp', 1000);
      instructionApplier.applyInstructionsSoon('MyApp', 3000);
      await clock.tickAsync(999);
      sinon.assert.notCalled(appController.setAppOperatorStopped);
      await clock.tickAsync(1);
      expect(appController.setAppOperatorStopped.getCalls().map((call) => call.args[0]), 'not run at the earliest asked').to.deep.equal(['web_MyApp', 'db_MyApp']);
      await clock.tickAsync(10000);
      sinon.assert.calledTwice(appController.setAppOperatorStopped);
    });
  });
});
