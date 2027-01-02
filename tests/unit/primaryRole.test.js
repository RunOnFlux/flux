// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const peerComponent = require('../../ZelBack/src/services/appMonitoring/peerComponent');
const { RunRequest } = require('../../ZelBack/src/services/appMonitoring/appReconciler');

const { PeerComponent } = peerComponent;

const APP = 'n8n_n8napp';
const FOLDER = 'fluxn8n_n8napp';

/**
 * The role owner with everything it reaches outside itself replaced. The order of
 * the calls it makes is what these tests are about, so every collaborator writes
 * to one shared log.
 */
function loadRole({
  primary = false, changeType, folder = null, operatorStopped = false, superseded = false, heldFor = false,
  inSlot = async () => {}, afterRun = () => {}, holdStored = true, dropAnswers = { status: 'success' },
} = {}) {
  const calls = [];
  const note = (name) => (...args) => { calls.push([name, ...args]); };
  const reconciler = {
    committed: primary ? [APP] : [],
    committedIdentifiers: sinon.spy(() => reconciler.committed),
    // Writes the desire to run only when the caller's `unless` and the operator
    // allow it, as the reconciler decides it in its per-key slot. `inSlot` runs
    // once the slot is held, `afterRun` once the desire is written.
    RunRequest,
    setRunningUnlessOperatorStopped: sinon.spy(async (id, _reason, { unless = () => false } = {}) => {
      note('setRunningUnlessOperatorStopped')(id, { operatorStopped });
      await inSlot();
      if (unless()) return RunRequest.STOOD_DOWN;
      if (operatorStopped) return RunRequest.OPERATOR_STOPPED;
      if (heldFor) return heldFor;
      if (superseded) return RunRequest.SUPERSEDED;
      reconciler.committed = [id];
      afterRun();
      return RunRequest.WRITTEN;
    }),
    setControllerDesiredAndWait: sinon.spy(async (id, state) => {
      note('setControllerDesiredAndWait')(id, state);
      if (state === 'stopped') reconciler.committed = [];
      return true;
    }),
    dockerActual: sinon.stub().resolves({ reachable: true, exists: true, running: false }),
    // Records a verdict where none is held; what it answers is the reconciler's.
    adoptControllerDesired: sinon.stub().resolves(true),
    hasControllerOpinion: sinon.stub().returns(false),
    enqueue: sinon.spy((id) => { note('enqueue')(id); }),
  };
  const runtimeState = {
    recordVolumeLostItsData: sinon.spy(async (id) => { note('hold')(id); return holdStored; }),
  };
  // Records each type change with the options that shape it; `changeType` decides
  // what the write answers.
  const folderWrites = {
    changeSyncthingFolderType: sinon.spy((id, type, options = {}) => {
      if (options.abandonIf?.()) return Promise.resolve(false);
      const { scanFirst, unpause } = options;
      calls.push(['folder', id, type, ...(scanFirst ? ['scanFirst'] : []), ...(unpause ? ['unpause'] : [])]);
      return changeType ? changeType(id, type) : Promise.resolve(true);
    }),
    patchFolder: sinon.spy(async (id, fields) => { note('patch')(id, fields); return { status: 'success' }; }),
    pauseForVolumeAway: sinon.spy(async (id) => { note('pauseForVolumeAway')(id); return { status: 'success' }; }),
    dropOwnIndex: sinon.spy(async (id) => {
      note('dropOwnIndex')(id);
      if (dropAnswers instanceof Error) throw dropAnswers;
      return typeof dropAnswers === 'function' ? dropAnswers() : dropAnswers;
    }),
    oweIndexDrop: sinon.spy((id) => { note('oweIndexDrop')(id); }),
    owesIndexDrop: sinon.stub().returns(false),
    folderConfig: sinon.stub().resolves(folder),
    dataHoldReason: sinon.stub().resolves(heldFor),
    FOLDER_TYPE_SETTLE_MS: 60000,
  };
  const bus = {
    publish: sinon.stub(),
    count: sinon.stub(),
    checkpoint: sinon.spy(async (name, key) => { note('checkpoint')(name, key); }),
    Checkpoint: { MASTERSLAVE_BEFORE_START: 'masterSlave:beforeStart', MASTERSLAVE_BEFORE_RUN: 'masterSlave:beforeRun' },
  };
  const changes = proxyquire('../../ZelBack/src/services/appLifecycle/primaryRoleChanges', {});
  const role = proxyquire('../../ZelBack/src/services/appLifecycle/primaryRole', {
    '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
    '../utils/fluxEventBus': bus,
    '../appMonitoring/appReconciler': reconciler,
    '../appMonitoring/syncthingFolderWrites': folderWrites,
    '../appManagement/appsRuntimeState': runtimeState,
    './primaryRoleChanges': changes,
    '../appMonitoring/peerComponent': peerComponent,
  });
  const roleEvents = () => bus.publish.getCalls().filter((c) => c.args[0] === 'primaryRole:changed').map((c) => c.args[1]);
  return {
    role, changes, calls, reconciler, folderWrites, bus, roleEvents, runtimeState,
  };
}

/** A type write that answers only when the returned function is called. */
function heldSend() {
  const held = {};
  held.changeType = (id, type) => (type === 'sendreceive'
    ? new Promise((resolve) => { held.answer = resolve; })
    : Promise.resolve(true));
  return held;
}

describe('primaryRole', () => {
  describe('becoming the primary', () => {
    it('makes the folder send before it asks the reconciler to run the component', async () => {
      const t = loadRole();

      expect(t.role.promote(APP, FOLDER)).to.equal(true);
      await t.role.whenSettled(APP);

      expect(t.calls).to.deep.equal([
        ['checkpoint', 'masterSlave:beforeStart', APP],
        ['folder', FOLDER, 'sendreceive'],
        ['checkpoint', 'masterSlave:beforeRun', APP],
        ['setRunningUnlessOperatorStopped', APP, { operatorStopped: false }],
      ]);
      expect(t.roleEvents()).to.deep.equal([
        { identifier: APP, from: 'standby', to: 'promoting' },
        { identifier: APP, from: 'promoting', to: 'primary' },
      ]);
      sinon.assert.calledWith(t.bus.publish, 'masterSlave:started', { identifier: APP });
      sinon.assert.calledWith(t.bus.count, 'masterSlave:decision', APP, 'started');
    });

    // The election pass that began the promotion has ended by now. An operation that
    // takes the app down acts once the desire to run is recorded, so what it clears
    // is not written again behind it.
    it('holds off a redeploy of its app until it has ended', async () => {
      const held = heldSend();
      const t = loadRole({ changeType: held.changeType });
      t.role.promote(APP, FOLDER);
      while (!held.answer) await new Promise(setImmediate); // eslint-disable-line no-await-in-loop

      const redeploy = operationRegistry.submit('n8napp', 'redeploy', async () => { t.calls.push(['redeploy']); });
      await new Promise(setImmediate);
      expect(t.calls.map(([name]) => name), 'redeployed beside the promotion').to.not.include('redeploy');
      held.answer(true);
      await redeploy;

      expect(t.calls.map(([name]) => name).slice(-2)).to.deep.equal(['setRunningUnlessOperatorStopped', 'redeploy']);
      operationRegistry.clear();
    });

    it('holds off no operation on another app', async () => {
      const held = heldSend();
      const t = loadRole({ changeType: held.changeType });
      t.role.promote(APP, FOLDER);
      while (!held.answer) await new Promise(setImmediate); // eslint-disable-line no-await-in-loop

      expect(await operationRegistry.submit('otherapp', 'redeploy', async () => 'ran')).to.equal('ran');

      held.answer(true);
      await t.role.whenSettled(APP);
      operationRegistry.clear();
    });

    // A stop given while the folder turned lands before the desire to run. The
    // component stays held by the lock with its folder sending, and nothing is
    // asked to run it.
    it('leaves a component its operator stopped mid-promotion stopped, its folder sending', async () => {
      const t = loadRole({ operatorStopped: true });

      expect(t.role.promote(APP, FOLDER)).to.equal(true);
      await t.role.whenSettled(APP);

      expect(t.calls).to.deep.equal([
        ['checkpoint', 'masterSlave:beforeStart', APP],
        ['folder', FOLDER, 'sendreceive'],
        ['checkpoint', 'masterSlave:beforeRun', APP],
        ['setRunningUnlessOperatorStopped', APP, { operatorStopped: true }],
      ]);
      expect(t.roleEvents()).to.deep.equal([
        { identifier: APP, from: 'standby', to: 'promoting' },
        { identifier: APP, from: 'promoting', to: 'standby', reason: 'its operator stopped it' },
      ]);
      expect(t.reconciler.committed).to.deep.equal([]);
      expect(t.changes.promotingIdentifiers()).to.deep.equal([]);
    });

    it('makes the folder receive again when another decision was made while the start waited', async () => {
      const t = loadRole({ superseded: true });

      expect(t.role.promote(APP, FOLDER)).to.equal(true);
      await t.role.whenSettled(APP);

      expect(t.calls).to.deep.equal([
        ['checkpoint', 'masterSlave:beforeStart', APP],
        ['folder', FOLDER, 'sendreceive'],
        ['checkpoint', 'masterSlave:beforeRun', APP],
        ['setRunningUnlessOperatorStopped', APP, { operatorStopped: false }],
        ['folder', FOLDER, 'receiveonly'],
      ]);
      expect(t.roleEvents()).to.deep.equal([
        { identifier: APP, from: 'standby', to: 'promoting' },
        { identifier: APP, from: 'promoting', to: 'standby', reason: 'another decision was made while it waited' },
      ]);
      expect(t.reconciler.committed).to.deep.equal([]);
    });

    it('makes the folder receive again when the operator lock cannot be read', async () => {
      const t = loadRole();
      t.reconciler.setRunningUnlessOperatorStopped = sinon.spy(async () => { throw new Error('lock store unreadable'); });

      expect(t.role.promote(APP, FOLDER)).to.equal(true);
      await t.role.whenSettled(APP);

      expect(t.calls.filter(([name]) => name === 'folder')).to.deep.equal([['folder', FOLDER, 'sendreceive'], ['folder', FOLDER, 'receiveonly']]);
      expect(t.roleEvents().at(-1)).to.deep.equal({
        identifier: APP, from: 'promoting', to: 'standby', reason: 'its operator lock or the hold on its data could not be read',
      });
    });

    [['an unfinished restore holds the component', RunRequest.RESTORE_UNFINISHED, 'a restore of its data did not finish'],
      ['its volume holds none of its data', RunRequest.VOLUME_LOST_ITS_DATA, 'its volume holds none of its data']].forEach(([which, heldFor, reason]) => {
      it(`makes the folder receive again when ${which}`, async () => {
        const t = loadRole({ heldFor });

        expect(t.role.promote(APP, FOLDER)).to.equal(true);
        await t.role.whenSettled(APP);

        expect(t.calls.filter(([name]) => name === 'folder')).to.deep.equal([['folder', FOLDER, 'sendreceive'], ['folder', FOLDER, 'receiveonly']]);
        expect(t.reconciler.committed).to.deep.equal([]);
        expect(t.roleEvents().at(-1)).to.deep.equal({
          identifier: APP, from: 'promoting', to: 'standby', reason,
        });
      });
    });

    it('holds the component while promoting, and not once the change has ended', async () => {
      const held = heldSend();
      const t = loadRole({ changeType: held.changeType });

      t.role.promote(APP, FOLDER);
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(t.changes.promotingIdentifiers()).to.deep.equal([APP]);
      expect(t.role.inTransition(APP)).to.equal('promoting');

      held.answer(true);
      await t.role.whenSettled(APP);
      expect(t.changes.promotingIdentifiers()).to.deep.equal([]);
      expect(t.role.inTransition(APP)).to.equal(null);
    });

    it('begins nothing while a promotion is in progress', async () => {
      const t = loadRole();

      expect(t.role.promote(APP, FOLDER)).to.equal(true);
      expect(t.role.promote(APP, FOLDER), 'a second promotion began while the first was running').to.equal(false);
      await t.role.whenSettled(APP);

      sinon.assert.calledOnce(t.folderWrites.changeSyncthingFolderType);
      sinon.assert.calledOnce(t.bus.count);
    });

    it('begins nothing on an app an install, a redeploy or a removal holds, and begins once it is let go', async () => {
      const t = loadRole();

      ['install', 'redeploy', 'remove'].forEach((type) => {
        const token = operationRegistry.acquire('n8napp', type, 'test');
        expect(t.role.promote(APP, FOLDER), `a promotion began under a ${type}`).to.equal(false);
        operationRegistry.release('n8napp', token);
      });
      expect(t.calls).to.deep.equal([]);
      sinon.assert.notCalled(t.bus.publish);
      expect(t.changes.promotingIdentifiers()).to.deep.equal([]);

      expect(t.role.promote(APP, FOLDER)).to.equal(true);
      await t.role.whenSettled(APP);
    });

    it('begins under a backup of its app', async () => {
      const t = loadRole();
      const token = operationRegistry.acquire('n8napp', 'backup', 'test');
      try {
        expect(t.role.promote(APP, FOLDER)).to.equal(true);
        await t.role.whenSettled(APP);
      } finally {
        operationRegistry.release('n8napp', token);
      }
    });

    it('begins nothing once this node is the primary', async () => {
      const t = loadRole({ primary: true });

      expect(t.role.promote(APP, FOLDER)).to.equal(false);

      expect(t.calls).to.deep.equal([]);
      sinon.assert.notCalled(t.bus.publish);
    });

    it('does not ask for the container when the folder does not send, and ends as a standby', async () => {
      const t = loadRole({ changeType: async () => false });

      t.role.promote(APP, FOLDER);
      await t.role.whenSettled(APP);

      sinon.assert.notCalled(t.reconciler.setRunningUnlessOperatorStopped);
      expect(t.roleEvents().at(-1)).to.deep.equal({
        identifier: APP, from: 'promoting', to: 'standby', reason: 'the folder did not send',
      });
      expect(t.role.inTransition(APP)).to.equal(null);
    });
  });

  describe('standing down', () => {
    // Another node runs it, so both have been writing: what this one had not yet
    // sent is discarded, never sent over the elected copy.
    it('stops the container, then makes the folder receive, unscanned', async () => {
      const t = loadRole({ primary: true });

      expect(t.role.standDown(APP, FOLDER, { running: true })).to.equal(true);
      await t.role.whenSettled(APP);

      expect(t.calls).to.deep.equal([
        ['setControllerDesiredAndWait', APP, 'stopped'],
        ['folder', FOLDER, 'receiveonly'],
      ]);
      expect(t.roleEvents()).to.deep.equal([
        { identifier: APP, from: 'primary', to: 'demoting' },
        { identifier: APP, from: 'demoting', to: 'standby' },
      ]);
    });

    it('ends as a standby whose folder still sends when the folder could not be made to receive', async () => {
      const t = loadRole({ primary: true, changeType: async () => false });

      t.role.standDown(APP, FOLDER, { running: true });
      await t.role.whenSettled(APP);

      expect(t.roleEvents().at(-1)).to.deep.equal({
        identifier: APP, from: 'demoting', to: 'standby', reason: 'the folder still sends: it was not changed',
      });
    });

    [
      ['docker cannot be reached', { reachable: false, exists: false, running: false }],
      ['its state cannot be read', {
        reachable: true, exists: true, running: false, indeterminate: true,
      }],
      ['the container still runs', { reachable: true, exists: true, running: true }],
    ].forEach(([when, actual]) => {
      it(`keeps the folder sending when ${when}`, async () => {
        const t = loadRole({ primary: true });
        t.reconciler.dockerActual.resolves(actual);

        t.role.standDown(APP, FOLDER, { running: true });
        await t.role.whenSettled(APP);

        expect(t.calls).to.deep.equal([['setControllerDesiredAndWait', APP, 'stopped']]);
        expect(t.roleEvents().at(-1)).to.deep.equal({
          identifier: APP, from: 'demoting', to: 'primary', reason: 'the container is not confirmed stopped',
        });
      });
    });

    it('abandons a promotion in progress before it asks for the container', async () => {
      const held = heldSend();
      const t = loadRole({ changeType: held.changeType });

      t.role.promote(APP, FOLDER);
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(t.role.standDown(APP, FOLDER), 'a promotion in progress was not stood down').to.equal(true);
      held.answer(true);
      await t.role.whenSettled(APP);

      sinon.assert.notCalled(t.reconciler.setRunningUnlessOperatorStopped);
      expect(t.calls.filter(([name]) => name === 'folder')).to.deep.equal([
        ['folder', FOLDER, 'sendreceive'],
        ['folder', FOLDER, 'receiveonly'],
      ]);
      expect(t.roleEvents().at(-1)).to.deep.equal({
        identifier: APP, from: 'promoting', to: 'standby', reason: 'stood down before it ran',
      });
    });

    it('publishes the first stand-down a promotion is given, and no repeat', async () => {
      const held = heldSend();
      const t = loadRole({ changeType: held.changeType });

      t.role.promote(APP, FOLDER);
      await new Promise((resolve) => { setImmediate(resolve); });
      t.role.standDown(APP, FOLDER);
      t.role.standDown(APP, FOLDER);
      held.answer(true);
      await t.role.whenSettled(APP);

      const given = t.bus.publish.getCalls().filter((c) => c.args[0] === 'primaryRole:standDownGiven').map((c) => c.args[1]);
      expect(given).to.deep.equal([{ identifier: APP }]);
    });

    it('asks for no container when it is stood down while the start waits for the reconciler', async () => {
      let t;
      t = loadRole({ inSlot: async () => { t.role.standDown(APP, FOLDER); } });

      t.role.promote(APP, FOLDER);
      await t.role.whenSettled(APP);

      sinon.assert.calledOnce(t.reconciler.setRunningUnlessOperatorStopped);
      expect(t.reconciler.committed, 'the container was asked to run').to.deep.equal([]);
      expect(t.calls.filter(([name]) => name === 'folder')).to.deep.equal([
        ['folder', FOLDER, 'sendreceive'],
        ['folder', FOLDER, 'receiveonly'],
      ]);
      expect(t.roleEvents().at(-1)).to.deep.equal({
        identifier: APP, from: 'promoting', to: 'standby', reason: 'stood down before it ran',
      });
    });

    it('stands down the moment the promotion ends when it is stood down once the container was asked to run', async () => {
      let t;
      t = loadRole({ afterRun: () => { expect(t.role.standDown(APP, FOLDER), 'a promotion in progress was not stood down').to.equal(true); } });

      t.role.promote(APP, FOLDER);
      await t.role.whenSettled(APP);
      await new Promise((resolve) => { setImmediate(resolve); });
      await t.role.whenSettled(APP);

      sinon.assert.calledWith(t.reconciler.setControllerDesiredAndWait, APP, 'stopped');
      expect(t.reconciler.committed, 'still the primary').to.deep.equal([]);
      expect(t.calls.filter(([name]) => name === 'folder').at(-1)).to.deep.equal(['folder', FOLDER, 'receiveonly']);
      expect(t.roleEvents().map(({ from, to }) => `${from}->${to}`)).to.deep.equal([
        'standby->promoting', 'promoting->primary', 'primary->demoting', 'demoting->standby',
      ]);
    });

    it('has the folder write of a promotion abandoned once it is stood down', async () => {
      const held = heldSend();
      const t = loadRole({ changeType: held.changeType });

      t.role.promote(APP, FOLDER);
      await new Promise((resolve) => { setImmediate(resolve); });
      const { abandonIf } = t.folderWrites.changeSyncthingFolderType.firstCall.args[2];
      expect(abandonIf(), 'fixture: a promotion not stood down goes ahead').to.equal(false);
      t.role.standDown(APP, FOLDER);

      expect(abandonIf()).to.equal(true);
      held.answer(true);
      await t.role.whenSettled(APP);
    });

    it('has nothing to stand down from on a standby that runs nothing', () => {
      const t = loadRole();

      expect(t.role.standDown(APP, FOLDER, { running: false })).to.equal(false);

      expect(t.calls).to.deep.equal([]);
    });

    it('begins nothing while a stand-down is in progress', async () => {
      const t = loadRole({ primary: true });

      expect(t.role.standDown(APP, FOLDER, { running: true })).to.equal(true);
      expect(t.role.standDown(APP, FOLDER, { running: true })).to.equal(false);
      await t.role.whenSettled(APP);

      sinon.assert.calledOnce(t.reconciler.setControllerDesiredAndWait);
    });
  });

  describe('keeping the folder in line with the role', () => {
    it('keeps the folder of the primary running here sending', async () => {
      const t = loadRole({ primary: true });

      await t.role.holdAsPrimary(APP, FOLDER);

      expect(t.calls).to.deep.equal([['folder', FOLDER, 'sendreceive']]);
    });

    it('keeps the folder of a standby receiving, scanned first', async () => {
      const t = loadRole();

      await t.role.holdAsStandby(APP, FOLDER);

      expect(t.calls).to.deep.equal([['folder', FOLDER, 'receiveonly', 'scanFirst']]);
    });

    it('does not make the folder of the primary receive', async () => {
      const t = loadRole({ primary: true });

      await t.role.holdAsStandby(APP, FOLDER);

      expect(t.calls).to.deep.equal([]);
      sinon.assert.notCalled(t.reconciler.adoptControllerDesired);
    });

    // A FluxOS restart leaves each container where it was with no verdict recorded,
    // and the reconciler acts on the component, a restart included, only once one is.
    it('records running for the primary running here', async () => {
      const t = loadRole({ primary: true });

      await t.role.holdAsPrimary(APP, FOLDER);

      sinon.assert.calledOnceWithExactly(t.reconciler.adoptControllerDesired, APP, 'running', 'masterSlave primary');
      sinon.assert.calledWith(t.bus.count, 'masterSlave:decision', APP, 'adopted');
    });

    it('records stopped for a standby', async () => {
      const t = loadRole();

      await t.role.holdAsStandby(APP, FOLDER);

      sinon.assert.calledOnceWithExactly(t.reconciler.adoptControllerDesired, APP, 'stopped', 'masterSlave standby');
      sinon.assert.calledWith(t.bus.count, 'masterSlave:decision', APP, 'adopted');
    });

    it('counts no adoption the reconciler did not make', async () => {
      const t = loadRole({ primary: true });
      t.reconciler.adoptControllerDesired.resolves(false);

      await t.role.holdAsPrimary(APP, FOLDER);

      sinon.assert.neverCalledWith(t.bus.count, 'masterSlave:decision', APP, 'adopted');
    });

    it('asks no adoption for a component this process holds an opinion on', async () => {
      const t = loadRole({ primary: true });
      t.reconciler.hasControllerOpinion.returns(true);

      await t.role.holdAsPrimary(APP, FOLDER);

      sinon.assert.calledWith(t.reconciler.hasControllerOpinion, APP);
      sinon.assert.notCalled(t.reconciler.adoptControllerDesired);
    });

    // A node is the primary only while its recorded intent is running. One with
    // another recorded - a failed restore's stop, an unsafe mount's - must not
    // have its folder made to send, whatever its container is doing.
    it('writes nothing for a component whose recorded intent is stopped', async () => {
      const t = loadRole({ primary: false });
      t.reconciler.hasControllerOpinion.returns(true);

      await t.role.holdAsPrimary(APP, FOLDER);

      expect(t.calls).to.deep.equal([]);
      sinon.assert.notCalled(t.reconciler.adoptControllerDesired);
    });

    it('writes nothing while a backup or restore holds the app', async () => {
      const t = loadRole({ primary: true });
      operationRegistry.acquire('n8napp', 'restore', 'test');
      try {
        await t.role.holdAsPrimary(APP, FOLDER);
      } finally {
        operationRegistry.clear();
      }

      expect(t.calls).to.deep.equal([]);
    });

    // The adoption records what the container shows, so a folder that cannot be
    // made to send - its volume not mounted - does not withhold it.
    it('asks the adoption for the primary when its folder cannot be made to send', async () => {
      const t = loadRole({ primary: true, changeType: () => Promise.resolve(false) });

      await t.role.holdAsPrimary(APP, FOLDER);

      expect(t.calls.filter(([name]) => name === 'folder'), 'the canary: the folder write was asked').to.deep.equal([['folder', FOLDER, 'sendreceive']]);
      sinon.assert.calledOnceWithExactly(t.reconciler.adoptControllerDesired, APP, 'running', 'masterSlave primary');
    });

    ['holdAsPrimary', 'holdAsStandby'].forEach((hold) => {
      it(`${hold} writes nothing during a change of role`, async () => {
        const held = heldSend();
        const t = loadRole({ changeType: held.changeType });
        t.role.promote(APP, FOLDER);
        await new Promise((resolve) => { setImmediate(resolve); });
        expect(t.role.inTransition(APP), 'fixture: a promotion is in progress').to.equal('promoting');

        await t.role[hold](APP, FOLDER);

        expect(t.calls.filter(([name]) => name === 'folder')).to.deep.equal([['folder', FOLDER, 'sendreceive']]);
        sinon.assert.notCalled(t.reconciler.adoptControllerDesired);
        held.answer(true);
        await t.role.whenSettled(APP);
      });
    });
  });

  describe('a primary returning with its folder paused', () => {
    const PAUSED_SENDING = { id: FOLDER, type: 'sendreceive', paused: true };
    const returned = (t) => t.bus.publish.getCalls().filter((c) => c.args[0] === 'primaryRole:returned').map((c) => c.args[1]);

    afterEach(() => {
      operationRegistry.clear();
    });

    it('discards what it holds when another holder runs the component: receives, unpaused, unscanned, in one write', async () => {
      const t = loadRole({ folder: PAUSED_SENDING });

      await t.role.holdAsStandby(APP, FOLDER, { othersHold: async () => PeerComponent.RUNNING });

      expect(t.calls).to.deep.equal([['folder', FOLDER, 'receiveonly', 'unpause']]);
      expect(returned(t)).to.deep.equal([{ identifier: APP, outcome: 'discarded' }]);
    });

    it('resumes as primary when no other holder runs the component: unpaused, sending, then asked to run', async () => {
      const t = loadRole({ folder: PAUSED_SENDING });

      await t.role.holdAsStandby(APP, FOLDER, { othersHold: async () => PeerComponent.NOT_RUNNING });
      await t.role.whenSettled(APP);

      expect(t.calls[0]).to.deep.equal(['patch', FOLDER, { paused: false }]);
      expect(t.calls.filter((c) => c[0] === 'folder' && c[2] === 'receiveonly'), 'the folder made to receive').to.deep.equal([]);
      expect(t.calls.map((c) => c[0])).to.include('setRunningUnlessOperatorStopped');
      expect(t.role.inTransition(APP)).to.equal(null);
      expect(t.reconciler.committed).to.deep.equal([APP]);
      expect(returned(t)).to.deep.equal([{ identifier: APP, outcome: 'kept' }]);
    });

    [['an unfinished restore holds the component', RunRequest.RESTORE_UNFINISHED, 'restoreUnfinished'],
      ['its volume lost its data', RunRequest.VOLUME_LOST_ITS_DATA, 'volumeLostItsData'],
      ['the hold on its data cannot be read', null, 'holdUnread']].forEach(([which, heldFor, counted]) => {
      it(`stays paused, sending nothing, while ${which}`, async () => {
        const t = loadRole({ folder: PAUSED_SENDING, heldFor });

        await t.role.holdAsStandby(APP, FOLDER, { othersHold: async () => PeerComponent.NOT_RUNNING });

        expect(t.calls.filter((c) => c[0] === 'patch' || c[0] === 'folder' || c[0] === 'setRunningUnlessOperatorStopped')).to.deep.equal([]);
        expect(returned(t)).to.deep.equal([]);
        sinon.assert.calledWith(t.bus.count, 'primaryRole:returned', APP, counted);
      });
    });

    it('stays paused while a holder cannot be ruled out', async () => {
      const t = loadRole({ folder: PAUSED_SENDING });

      await t.role.holdAsStandby(APP, FOLDER, { othersHold: async () => PeerComponent.UNKNOWN });

      expect(t.calls).to.deep.equal([]);
      sinon.assert.calledWith(t.bus.count, 'primaryRole:returned', APP, 'heldPaused');
    });

    it('stays paused when its caller cannot ask the other holders', async () => {
      const t = loadRole({ folder: PAUSED_SENDING });

      await t.role.holdAsStandby(APP, FOLDER);

      expect(t.calls).to.deep.equal([]);
    });

    ['backup', 'restore'].forEach((type) => {
      it(`stays paused while a ${type} holds the app`, async () => {
        const t = loadRole({ folder: PAUSED_SENDING });
        operationRegistry.acquire('n8napp', type, 'test');

        await t.role.holdAsStandby(APP, FOLDER, { othersHold: async () => PeerComponent.RUNNING });

        expect(t.calls).to.deep.equal([]);
      });
    });

    ['install', 'redeploy', 'remove'].forEach((type) => {
      [['another holder runs the component', PeerComponent.RUNNING],
        ['no other holder runs it', PeerComponent.NOT_RUNNING]].forEach(([which, others]) => {
        it(`stays paused while an operation of type ${type} holds the app and ${which}`, async () => {
          const t = loadRole({ folder: PAUSED_SENDING });
          operationRegistry.acquire('n8napp', type, 'test');

          await t.role.holdAsStandby(APP, FOLDER, { othersHold: async () => others });
          await t.role.whenSettled(APP);

          expect(t.calls).to.deep.equal([]);
          expect(returned(t)).to.deep.equal([]);
          sinon.assert.calledWith(t.bus.count, 'primaryRole:returned', APP, 'heldPaused');
        });
      });
    });

    ['install', 'redeploy', 'remove'].forEach((type) => {
      it(`says it is not promoted when an operation of type ${type} takes the app as its folder is unpaused`, async () => {
        const t = loadRole({ folder: PAUSED_SENDING });
        t.folderWrites.patchFolder = sinon.spy(async () => {
          operationRegistry.acquire('n8napp', type, 'test');
          return { status: 'success' };
        });

        await t.role.holdAsStandby(APP, FOLDER, { othersHold: async () => PeerComponent.NOT_RUNNING });
        await t.role.whenSettled(APP);

        sinon.assert.calledOnceWithExactly(t.folderWrites.patchFolder, FOLDER, { paused: false });
        sinon.assert.notCalled(t.reconciler.setRunningUnlessOperatorStopped);
        expect(returned(t)).to.deep.equal([{ identifier: APP, outcome: 'notPromoted' }]);
      });
    });

    it('says it resumes when a promotion of it began as its folder is unpaused', async () => {
      const t = loadRole({ folder: PAUSED_SENDING });
      t.folderWrites.patchFolder = sinon.spy(async () => {
        t.role.promote(APP, FOLDER);
        return { status: 'success' };
      });

      await t.role.holdAsStandby(APP, FOLDER, { othersHold: async () => PeerComponent.NOT_RUNNING });
      await t.role.whenSettled(APP);

      expect(returned(t)).to.deep.equal([{ identifier: APP, outcome: 'kept' }]);
      sinon.assert.calledOnce(t.reconciler.setRunningUnlessOperatorStopped);
    });

    it('writes nothing when this node became the primary while it asked', async () => {
      const t = loadRole({ folder: PAUSED_SENDING });

      const othersHold = async () => { t.reconciler.committed = [APP]; return PeerComponent.RUNNING; };
      await t.role.holdAsStandby(APP, FOLDER, { othersHold });

      expect(t.calls).to.deep.equal([]);
    });

    it('writes nothing when a promotion began while it asked', async () => {
      const t = loadRole({ folder: PAUSED_SENDING });

      const othersHold = async () => { t.role.promote(APP, FOLDER); return PeerComponent.RUNNING; };
      await t.role.holdAsStandby(APP, FOLDER, { othersHold });
      await t.role.whenSettled(APP);

      expect(t.calls.filter(([name]) => name === 'folder')).to.deep.equal([['folder', FOLDER, 'sendreceive']]);
    });

    it('does not make the folder receive when the unpause fails', async () => {
      const t = loadRole({ folder: PAUSED_SENDING });
      t.folderWrites.patchFolder = sinon.stub().resolves({ status: 'error' });

      await t.role.holdAsStandby(APP, FOLDER, { othersHold: async () => PeerComponent.NOT_RUNNING });

      expect(t.calls).to.deep.equal([]);
      expect(returned(t)).to.deep.equal([]);
    });

    it('does not ask the other holders about a folder that is not paused', async () => {
      const t = loadRole({ folder: { ...PAUSED_SENDING, paused: false } });
      const othersHold = sinon.stub().resolves(PeerComponent.RUNNING);

      await t.role.holdAsStandby(APP, FOLDER, { othersHold });

      sinon.assert.notCalled(othersHold);
      expect(t.calls).to.deep.equal([['folder', FOLDER, 'receiveonly', 'scanFirst']]);
    });

    it('does not ask the other holders about a paused folder that already receives', async () => {
      const t = loadRole({ folder: { ...PAUSED_SENDING, type: 'receiveonly' } });
      const othersHold = sinon.stub().resolves(PeerComponent.RUNNING);

      await t.role.holdAsStandby(APP, FOLDER, { othersHold });

      sinon.assert.notCalled(othersHold);
    });
  });

  describe('a safety demotion', () => {
    it('makes the folder receive at once, unscanned', async () => {
      const t = loadRole();

      const response = await t.role.demoteForSafety(FOLDER);

      expect(response.status).to.equal('success');
      expect(t.calls).to.deep.equal([['patch', FOLDER, { type: 'receiveonly' }]]);
    });

    it('abandons a promotion in progress, which then never runs the component', async () => {
      const held = heldSend();
      const t = loadRole({ changeType: held.changeType });
      t.role.promote(APP, FOLDER);
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(t.role.inTransition(APP), 'fixture: a promotion is in progress').to.equal('promoting');

      await t.role.demoteForSafety(FOLDER);
      held.answer(true);
      await t.role.whenSettled(APP);

      sinon.assert.notCalled(t.reconciler.setRunningUnlessOperatorStopped);
      expect(t.roleEvents().at(-1)).to.deep.equal({
        identifier: APP, from: 'promoting', to: 'standby', reason: 'stood down before it ran',
      });
    });
  });

  describe('a folder whose volume has gone away', () => {
    it('is paused as one whose volume is away', async () => {
      const t = loadRole();

      const response = await t.role.pauseForVolumeAway(FOLDER);

      expect(response.status).to.equal('success');
      expect(t.calls).to.deep.equal([['pauseForVolumeAway', FOLDER]]);
    });

    it('abandons a promotion in progress, which then never runs the component', async () => {
      const held = heldSend();
      const t = loadRole({ changeType: held.changeType });
      t.role.promote(APP, FOLDER);
      await new Promise((resolve) => { setImmediate(resolve); });

      await t.role.pauseForVolumeAway(FOLDER);
      held.answer(true);
      await t.role.whenSettled(APP);

      sinon.assert.notCalled(t.reconciler.setRunningUnlessOperatorStopped);
    });
  });

  describe('a folder whose volume was found without its data', () => {
    it('has its data held, the reconciler look, and then its own index dropped, in that order', async () => {
      const t = loadRole();

      expect(await t.role.holdForLostVolume(FOLDER)).to.equal(true);

      expect(t.calls).to.deep.equal([['hold', FOLDER], ['enqueue', FOLDER], ['dropOwnIndex', FOLDER]]);
    });

    it('keeps its index while the hold is not stored, and says the drop is owed', async () => {
      const t = loadRole({ holdStored: false });

      expect(await t.role.holdForLostVolume(FOLDER)).to.equal(false);

      expect(t.calls).to.deep.equal([['hold', FOLDER], ['enqueue', FOLDER], ['oweIndexDrop', FOLDER]]);
    });

    [['syncthing refuses the drop', { status: 'error', data: { message: 'refused' } }],
      ['the drop throws', new Error('socket hang up')]].forEach(([when, dropAnswers]) => {
      it(`answers that the index was not dropped when ${when}`, async () => {
        const t = loadRole({ dropAnswers });

        expect(await t.role.holdForLostVolume(FOLDER)).to.equal(false);
      });
    });

    it('owes the drop for as long as the folder\'s writes say it is owed', () => {
      const t = loadRole();
      t.folderWrites.owesIndexDrop.withArgs(FOLDER).returns(true);

      expect(t.role.owesIndexDrop(FOLDER)).to.equal(true);
      expect(t.role.owesIndexDrop('fluxother_app')).to.equal(false);
    });

    it('abandons a promotion in progress as its index is dropped', async () => {
      const held = heldSend();
      const t = loadRole({ changeType: held.changeType });
      t.role.promote(APP, FOLDER);
      await new Promise((resolve) => { setImmediate(resolve); });

      await t.role.dropOwnIndex(FOLDER);
      held.answer(true);
      await t.role.whenSettled(APP);

      sinon.assert.notCalled(t.reconciler.setRunningUnlessOperatorStopped);
    });
  });
});
