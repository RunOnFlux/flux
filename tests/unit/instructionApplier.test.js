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
const globalState = require('../../ZelBack/src/services/utils/globalState');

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
  let stoppedHere;

  beforeEach(() => {
    stoppedHere = new Set();
    record = {
      name: 'MyApp', registration: REGISTRATION, owner: OWNER, app: {}, components: {},
    };
    locks = {};
    sinon.stub(appInstructions, 'registeredApp').resolves({ name: 'MyApp', owner: OWNER, registration: REGISTRATION });
    sinon.stub(appInstructionStore, 'instructionRecord').callsFake(async () => record);
    sinon.stub(appController, 'operatorTargetIds').resolves({ ids: ['web_MyApp', 'db_MyApp'], appName: 'MyApp', electedIds: [] });
    sinon.stub(appsRuntimeState, 'getState').callsFake(async (id) => (locks[id] === undefined ? null : { operatorChangedAt: locks[id], operatorStopped: stoppedHere.has(id) }));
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
        ['web_MyApp', true, { at: 2000, force: true, acceptsData: true }],
        ['db_MyApp', true, { at: 2000, force: true, acceptsData: true }],
      ]);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'runState', 2000);
    });

    it('follows a component\'s own run state when it is newer than the whole app\'s', async () => {
      record.app.runState = slot('stopped', 2000);
      record.components.web = { runState: slot('running', 3000, { component: 'web' }) };
      await instructionApplier.applyRunState('MyApp');
      expect(changed()).to.deep.equal([
        ['web_MyApp', false, { at: 3000, force: false, acceptsData: true }],
        ['db_MyApp', true, { at: 2000, force: false, acceptsData: true }],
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

    it('lets a component run whose newest instruction is a restart, leaving the restart owed', async () => {
      record.app.runState = slot('stopped', 2000);
      record.app.restart = slot('restart', 3000);
      await instructionApplier.applyRunState('MyApp');
      expect(changed()[0], 'a restart accepted the data as it is').to.deep.equal(['web_MyApp', false, { at: 3000, force: false, acceptsData: false }]);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });

    it('keeps a component stopped by a stop newer than a restart', async () => {
      record.app.restart = slot('restart', 2000);
      record.app.runState = slot('stopped', 3000);
      await instructionApplier.applyRunState('MyApp');
      expect(changed()[0]).to.deep.equal(['web_MyApp', true, { at: 3000, force: false, acceptsData: true }]);
    });

    it('changes an app of one component by the whole app\'s instructions alone', async () => {
      appController.operatorTargetIds.resolves({ ids: ['MyApp'], appName: 'MyApp', electedIds: [] });
      record.app.runState = slot('stopped', 2000);
      record.components.web = { runState: slot('running', 3000, { component: 'web' }) };
      await instructionApplier.applyRunState('MyApp');
      expect(changed()).to.deep.equal([['MyApp', true, { at: 2000, force: false, acceptsData: true }]]);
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

  // This node's copy of the app: when it was taken, what has been settled for it, and redeploys
  // that tell the applier of what they replaced, as the real ones do (serviceManager's wiring).
  function onThisNode({ placedAt = 1000 } = {}) {
    const node = { done: { app: {}, components: {} }, placedAt, renews: () => true };
    sinon.stub(appPlacements, 'placementsOf').callsFake(async () => new Map(node.placedAt === null ? [] : [['MyApp', new Date(node.placedAt)]]));
    sinon.stub(appliedInstructions, 'appliedFor').callsFake(async () => structuredClone(node.done));
    appliedInstructions.markApplied.callsFake(async (name, registration, component, kind, date) => {
      const part = component === null ? node.done.app : (node.done.components[component] ??= {});
      part[kind] = Math.max(part[kind] ?? 0, date);
    });
    sinon.stub(appController, 'restartUnlessStopped').resolves({});
    const renewing = (component, kind) => async () => {
      if (!node.renews(component, kind)) return;
      if (component === null && kind === 'reinstall') {
        node.placedAt = Date.now();
        await instructionApplier.settleHeld('MyApp');
      } else {
        await instructionApplier.settle('MyApp', { component, kind });
      }
    };
    sinon.stub(advancedWorkflows, 'softRedeploy').callsFake(() => renewing(null, 'redeploy')().then(() => true));
    sinon.stub(advancedWorkflows, 'hardRedeploy').callsFake(() => renewing(null, 'reinstall')().then(() => true));
    sinon.stub(advancedWorkflows, 'softRedeployComponent').callsFake((name, component) => renewing(component, 'redeploy')().then(() => true));
    sinon.stub(advancedWorkflows, 'hardRedeployComponent').callsFake((name, component) => renewing(component, 'reinstall')().then(() => true));
    sinon.stub(appUninstaller, 'removeHere').callsFake(async () => { node.placedAt = null; return RemovalOutcome.REMOVED; });
    globalState.syncStream('appinstructions').open('test');
    sinon.stub(appTurns, 'inForce').returns(true);
    node.takesTurns = sinon.stub(appTurns, 'takesTurns').resolves(true);
    node.decide = sinon.stub(appTurns, 'decide').resolves({ go: true, why: 'clear', askAt: 900000 });
    node.goingDown = sinon.stub(appTurns, 'goingDown').resolves(true);
    node.backUp = sinon.stub(appTurns, 'backUp').resolves(1);
    // Everything done to the app, in order.
    node.operations = () => [
      ...appController.restartUnlessStopped.getCalls().map((call) => [call, `bounce ${call.args[0]}`]),
      ...advancedWorkflows.softRedeploy.getCalls().map((call) => [call, 'redeploy app']),
      ...advancedWorkflows.hardRedeploy.getCalls().map((call) => [call, 'reinstall app']),
      ...advancedWorkflows.softRedeployComponent.getCalls().map((call) => [call, `redeploy ${call.args[1]}`]),
      ...advancedWorkflows.hardRedeployComponent.getCalls().map((call) => [call, `reinstall ${call.args[1]}`]),
      ...appUninstaller.removeHere.getCalls().map((call) => [call, 'remove app']),
    ].sort(([a], [b]) => a.callId - b.callId).map(([, what]) => what);
    return node;
  }

  describe('applyOneOffs', () => {
    let node;

    beforeEach(() => {
      node = onThisNode();
    });

    const component = (name, change, date) => ({ [change]: slot(change, date, { component: name }) });

    it('restarts each component once for a restart of the app and a bounce of one of its components', async () => {
      record.app.restart = slot('restart', 2000);
      record.components.web = component('web', 'bounce', 3000);
      expect(await instructionApplier.applyOneOffs('myapp')).to.deep.equal({ applied: 2, retryAt: null });
      expect(node.operations()).to.deep.equal(['bounce MyApp']);
      expect(node.done).to.deep.equal({ app: { restart: 2000 }, components: { web: { bounce: 3000 } } });
      await instructionApplier.applyOneOffs('MyApp');
      expect(node.operations(), 'carried out again').to.have.length(1);
    });

    it('restarts one component alone when only it is asked', async () => {
      record.components.db = component('db', 'bounce', 2000);
      await instructionApplier.applyOneOffs('MyApp');
      expect(node.operations()).to.deep.equal(['bounce db_MyApp']);
    });

    [
      ['a reinstall, whichever was signed first', { app: { reinstall: 2000, redeploy: 3000, restart: 4000, bounce: 5000 } }, ['reinstall app']],
      ['a reinstall signed after the rest', { app: { redeploy: 2000, bounce: 3000, reinstall: 4000 } }, ['reinstall app']],
      ['a redeploy with a later bounce', { app: { redeploy: 2000, bounce: 3000 } }, ['redeploy app']],
      ['a remove signed before a redeploy and a component\'s reinstall', { app: { remove: 2000, redeploy: 3000 }, web: { reinstall: 4000 } }, ['remove app']],
      ['each component\'s own, in one turn', { app: { redeploy: 3000 }, web: { reinstall: 2000 } }, ['reinstall web', 'redeploy db']],
      ['the reinstall of every component as the app\'s', { web: { reinstall: 2000 }, db: { reinstall: 3000 } }, ['reinstall app']],
      ['one component replaced and the other restarted', { app: { bounce: 3000 }, web: { redeploy: 2000 } }, ['redeploy web', 'bounce db_MyApp']],
    ].forEach(([title, owed, expected]) => {
      it(`settles everything with ${title}`, async () => {
        Object.entries(owed).forEach(([part, kinds]) => {
          const named = part === 'app' ? undefined : part;
          const slots = Object.fromEntries(Object.entries(kinds).map(([kind, date]) => [kind, slot(kind, date, { component: named })]));
          if (named) record.components[named] = slots;
          else record.app = slots;
        });
        expect((await instructionApplier.applyOneOffs('MyApp')).retryAt).to.equal(null);
        expect(node.operations()).to.deep.equal(expected);
        expect(node.goingDown.callCount, 'told it was down more than once').to.be.at.most(1);
        await instructionApplier.applyOneOffs('MyApp');
        expect(node.operations(), 'something was still owed').to.deep.equal(expected);
      });
    });

    it('records as settled, without carrying out, a one-off given before this node took the app, or for a component it does not have', async () => {
      record.app.bounce = slot('bounce', 900);
      record.components.cache = component('cache', 'restart', 2000);
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0, retryAt: null });
      expect(node.operations()).to.deep.equal([]);
      expect(node.done).to.deep.equal({ app: { bounce: 900 }, components: { cache: { restart: 2000 } } });
    });

    it('does nothing for an app this node has no record of taking', async () => {
      node.placedAt = null;
      record.app.bounce = slot('bounce', 2000);
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0, retryAt: null });
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });

    it('passes on a refusal while another operation holds the app, and records nothing', async () => {
      record.app.bounce = slot('bounce', 2000);
      appController.restartUnlessStopped.rejects(new OperationRefusedError('MyApp', 'redeploy'));
      const thrown = await instructionApplier.applyOneOffs('MyApp').then(() => null, (error) => error);
      expect(thrown).to.be.instanceOf(OperationRefusedError);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });

    describe('while its turn has not come', () => {
      beforeEach(() => {
        node.decide.resolves({ go: false, why: 'the budget is spent', askAt: 900000 });
      });

      it('records nothing of a redeploy, and looks again at its group\'s next turn', async () => {
        record.app.redeploy = slot('redeploy', 2000);
        expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0, retryAt: 900000 });
        expect(node.operations()).to.deep.equal([]);
        sinon.assert.notCalled(node.goingDown);
        sinon.assert.notCalled(appliedInstructions.markApplied);
      });

      it('restarts and bounces at once, whatever waits', async () => {
        record.app.reinstall = slot('reinstall', 2000);
        record.components.web = component('web', 'bounce', 3000);
        expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 1, retryAt: 900000 });
        expect(node.operations()).to.deep.equal(['bounce web_MyApp']);
        expect(node.done).to.deep.equal({ app: {}, components: { web: { bounce: 3000 } } });
      });

      it('removes at once', async () => {
        record.app.redeploy = slot('redeploy', 3000);
        record.app.remove = slot('remove', 2000);
        expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 2, retryAt: null });
        expect(node.operations()).to.deep.equal(['remove app']);
      });

      it('waits when no neighbour took its down entry', async () => {
        node.decide.resolves({ go: true, why: 'clear', askAt: 900000 });
        node.goingDown.resolves(false);
        record.app.redeploy = slot('redeploy', 2000);
        expect((await instructionApplier.applyOneOffs('MyApp')).applied).to.equal(0);
        expect(node.operations()).to.deep.equal([]);
        sinon.assert.notCalled(node.backUp);
      });
    });

    it('goes down in its group\'s turn as the strongest it owes, and says it is up after', async () => {
      record.app.redeploy = slot('redeploy', 3000);
      record.components.web = component('web', 'reinstall', 2000);
      await instructionApplier.applyOneOffs('MyApp');
      expect(node.decide.args).to.deep.equal([['MyApp', 'short', 'reinstall:2000']]);
      expect(node.goingDown.args).to.deep.equal([['MyApp', 'short', 'reinstall:2000']]);
      sinon.assert.callOrder(node.goingDown, advancedWorkflows.hardRedeployComponent, advancedWorkflows.softRedeployComponent, node.backUp);
      sinon.assert.calledOnce(node.backUp);
    });

    it('takes no turn for an app that takes none, and tells nobody', async () => {
      node.takesTurns.resolves(false);
      record.app.reinstall = slot('reinstall', 2000);
      await instructionApplier.applyOneOffs('MyApp');
      expect(node.operations()).to.deep.equal(['reinstall app']);
      sinon.assert.notCalled(node.decide);
      sinon.assert.notCalled(node.backUp);
    });

    describe('an operation that replaced nothing', () => {
      it('leaves what it was for owed, and is tried again after longer each time', async () => {
        sinon.useFakeTimers({ now: 1796126400000, toFake: ['Date'] });
        node.renews = () => false;
        record.app.redeploy = slot('redeploy', 2000);
        const waits = [];
        for (let i = 0; i < 8; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          const { applied, retryAt } = await instructionApplier.applyOneOffs('MyApp');
          expect(applied).to.equal(0);
          waits.push((retryAt - Date.now()) / 30000);
        }
        expect(waits).to.deep.equal([1, 2, 4, 8, 16, 32, 64, 64]);
        sinon.assert.notCalled(appliedInstructions.markApplied);
        sinon.assert.callCount(node.backUp, 8);

        node.renews = () => true;
        expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 1, retryAt: null });
        node.renews = () => false;
        record.app.redeploy = slot('redeploy', 9000);
        expect((await instructionApplier.applyOneOffs('MyApp')).retryAt - Date.now(), 'the waits start over once one is settled').to.equal(30000);
      });

      it('does not hold back the other components, nor replace them again', async () => {
        record.app.redeploy = slot('redeploy', 3000);
        record.components.web = component('web', 'reinstall', 2000);
        const settling = advancedWorkflows.hardRedeployComponent;
        settling.onFirstCall().rejects(new Error('its image could not be pulled'));
        const first = await instructionApplier.applyOneOffs('MyApp');
        expect(first.retryAt).to.be.a('number');
        expect(node.operations()).to.deep.equal(['reinstall web', 'redeploy db']);
        expect(node.done.app, 'the redeploy of the app counted as done with web left').to.deep.equal({});
        await instructionApplier.applyOneOffs('MyApp');
        expect(node.operations()).to.deep.equal(['reinstall web', 'redeploy db', 'reinstall web']);
        expect((await instructionApplier.applyOneOffs('MyApp')).retryAt).to.equal(null);
      });

      it('records a removal another operation holds back, which runs once the app is free, and not one that failed', async () => {
        record.app.remove = slot('remove', 2000);
        appUninstaller.removeHere.callsFake(async () => RemovalOutcome.FAILED);
        expect((await instructionApplier.applyOneOffs('MyApp')).retryAt).to.be.a('number');
        sinon.assert.notCalled(appliedInstructions.markApplied);
        appUninstaller.removeHere.callsFake(async () => RemovalOutcome.PENDING);
        expect((await instructionApplier.applyOneOffs('MyApp')).applied).to.equal(1);
        expect(node.done.app).to.deep.equal({ remove: 2000 });
      });
    });
  });

  describe('settle', () => {
    let node;

    beforeEach(() => {
      node = onThisNode();
      record.app = { redeploy: slot('redeploy', 2000), reinstall: slot('reinstall', 3000) };
    });

    it('settles, for a redeploy nobody instructed, what asks no more of what it replaced', async () => {
      expect(await instructionApplier.settle('MyApp', { component: 'web', kind: 'redeploy' })).to.equal(1);
      expect(node.done).to.deep.equal({ app: {}, components: { web: { redeploy: 2000 } } });
      expect(await instructionApplier.settle('MyApp', { component: null, kind: 'redeploy' })).to.equal(1);
      expect(node.done.app, 'a redeploy settled a reinstall').to.deep.equal({ redeploy: 2000 });
    });

    it('settles nothing twice', async () => {
      await instructionApplier.settle('MyApp', { component: null, kind: 'reinstall' });
      expect(await instructionApplier.settle('MyApp', { component: null, kind: 'reinstall' })).to.equal(0);
    });

    it('settles everything held for an app this node is taking, one dated ahead of its clock included', async () => {
      const ahead = Date.now() + 4 * 60 * 1000;
      record.app.remove = slot('remove', ahead);
      node.placedAt = Date.now();
      await instructionApplier.settleHeld('MyApp');
      expect(node.done.app).to.deep.equal({ redeploy: 2000, reinstall: 3000, remove: ahead });
      await instructionApplier.applyOneOffs('MyApp');
      expect(node.operations(), 'the copy was taken away again').to.deep.equal([]);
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
    let node;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: 1796126400000, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      node = onThisNode();
    });

    it('brings the run state, then the one-offs, to the instructions', async () => {
      record.app.runState = slot('stopped', 2000);
      record.app.bounce = slot('bounce', 2100);
      await instructionApplier.applyInstructions('MyApp');
      sinon.assert.callOrder(appController.setAppOperatorStopped, appController.restartUnlessStopped);
    });

    it('replaces nothing until it holds every instruction, restarting at once meanwhile, and then goes once', async () => {
      globalState.syncStream('appinstructions').close('test');
      record.app.redeploy = slot('redeploy', 2000);
      record.app.bounce = slot('bounce', 3000);
      await instructionApplier.applyInstructions('MyApp');
      await instructionApplier.applyInstructions('MyApp');
      expect(node.operations()).to.deep.equal(['bounce MyApp']);
      sinon.assert.notCalled(node.decide);
      record.app.reinstall = slot('reinstall', 1500);
      globalState.syncStream('appinstructions').open('test');
      await clock.tickAsync(0);
      expect(node.operations()).to.deep.equal(['bounce MyApp', 'reinstall app']);
    });

    it('restarts nothing it replaces: a restart signed after a redeploy is settled by it', async () => {
      record.app.redeploy = slot('redeploy', 2000);
      record.app.restart = slot('restart', 3000);
      await instructionApplier.applyInstructions('MyApp');
      expect(changed().map(([id, stopped]) => [id, stopped])).to.deep.equal([['web_MyApp', false], ['db_MyApp', false]]);
      expect(node.operations()).to.deep.equal(['redeploy app']);
      expect(node.done.app).to.deep.equal({ redeploy: 2000, restart: 3000 });
    });

    it('starts a stopped component once for a restart, its start being the restart, and restarts the one that ran', async () => {
      locks = { web_MyApp: 1500, db_MyApp: 1500 };
      stoppedHere.add('web_MyApp');
      record.app.restart = slot('restart', 3000);
      record.components.web = { bounce: slot('bounce', 2000, { component: 'web' }) };
      await instructionApplier.applyInstructions('MyApp');
      expect(changed().map(([id, stopped]) => [id, stopped])).to.deep.equal([['web_MyApp', false], ['db_MyApp', false]]);
      expect(node.operations()).to.deep.equal(['bounce db_MyApp']);
      expect(node.done.components).to.deep.equal({ web: { restart: 3000, bounce: 2000 }, db: { restart: 3000 } });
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
      node.renews = () => false;
      const { softRedeploy } = advancedWorkflows;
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
