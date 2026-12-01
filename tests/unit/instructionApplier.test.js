const { expect } = require('chai');
const sinon = require('sinon');
const { APP_INSTRUCTION_LINE, buildLine } = require('@runonflux/flux-spec');
const appController = require('../../ZelBack/src/services/appManagement/appController');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const appInstructionStore = require('../../ZelBack/src/services/appInstructions/appInstructionStore');
const appliedInstructions = require('../../ZelBack/src/services/appInstructions/appliedInstructions');
const appInstructions = require('../../ZelBack/src/services/appInstructions/appInstructions');
const appPlacements = require('../../ZelBack/src/services/appManagement/appPlacements');
const { OperationRefusedError } = require('../../ZelBack/src/services/utils/operationRegistry');
const instructionApplier = require('../../ZelBack/src/services/appInstructions/instructionApplier');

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
      expect(await instructionApplier.applyOneOffs('myapp')).to.deep.equal({ applied: 2 });
      expect(bounced()).to.deep.equal(['MyApp', 'web_MyApp']);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'restart', 2000);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, 'web', 'bounce', 3000);
    });

    it('does not carry out again what it has carried out', async () => {
      record.app.restart = slot('restart', 2000);
      record.app.bounce = slot('bounce', 3000);
      done.app = { restart: 2000, bounce: 3500 };
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0 });
      sinon.assert.notCalled(appController.restartUnlessStopped);
      sinon.assert.notCalled(appliedInstructions.markApplied);
    });

    it('records as done, without carrying out, a one-off given before this node took the app, or for a component it does not have', async () => {
      record.app.bounce = slot('bounce', 900);
      record.components.cache = { restart: slot('restart', 2000, { component: 'cache' }) };
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0 });
      sinon.assert.notCalled(appController.restartUnlessStopped);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, null, 'bounce', 900);
      sinon.assert.calledWithExactly(appliedInstructions.markApplied, 'MyApp', REGISTRATION, 'cache', 'restart', 2000);
    });

    it('does nothing for an app this node has no record of taking', async () => {
      appPlacements.placementsOf.resolves(new Map());
      record.app.bounce = slot('bounce', 2000);
      expect(await instructionApplier.applyOneOffs('MyApp')).to.deep.equal({ applied: 0 });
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
});
