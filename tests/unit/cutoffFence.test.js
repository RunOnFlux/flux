process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const proxyquire = require('proxyquire').noCallThru();

const PeerComponent = Object.freeze({ RUNNING: 'running', NOT_RUNNING: 'notRunning', UNKNOWN: 'unknown' });

describe('cutoffFence tests', () => {
  let fence;
  let calls;
  let stubs;
  let listeners;
  let peers;

  const members = [{ identifier: 'world_game', appId: 'fluxworld_game' }];

  function build({ runningHere = ['world_game'] } = {}) {
    calls = [];
    listeners = {};
    stubs = {
      folderWrites: {
        patchFolder: sinon.stub().callsFake(async (appId, fields) => { calls.push(['patch', appId, fields]); return { status: 'success' }; }),
        changeSyncthingFolderType: sinon.stub().callsFake(async (appId, type, opts) => { calls.push(['type', appId, type, opts]); return true; }),
        folderConfig: sinon.stub().resolves({ paused: true, type: 'sendreceive' }),
      },
      runtime: {
        setFenced: sinon.stub().callsFake(async (name) => { calls.push(['setFenced', name]); }),
        clearFenced: sinon.stub().callsFake(async (name) => { calls.push(['clearFenced', name]); }),
        fencedOf: sinon.stub().resolves(null),
      },
      reconciler: {
        setControllerDesired: sinon.stub().callsFake((identifier, state) => { calls.push(['desired', identifier, state]); }),
        dockerActual: sinon.stub().callsFake(async (identifier) => ({ running: runningHere.includes(identifier) })),
      },
      role: { isPrimary: sinon.stub().returns(false) },
      bus: {
        publish: sinon.stub(), count: sinon.stub(), checkpoint: sinon.stub().resolves(), Checkpoint: { FENCE_BEFORE_APPLY: 'fence:beforeApply' },
      },
      exclusion: { resetFolders: sinon.stub().callsFake(async (name) => { calls.push(['reset', name]); return true; }) },
    };
    fence = proxyquire('../../ZelBack/src/services/appLifecycle/cutoffFence', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../utils/fluxEventBus': stubs.bus,
      '../appManagement/appsRuntimeState': stubs.runtime,
      '../appMonitoring/appReconciler': stubs.reconciler,
      '../appMonitoring/syncthingFolderWrites': stubs.folderWrites,
      '../appMonitoring/peerComponent': { PeerComponent },
      './primaryRole': stubs.role,
      './folderGeneration': stubs.exclusion,
    });
    peers = { count: 40, above: true };
    fence.start({
      onPeerEvent: (event, cb) => { listeners[event] = cb; },
      offPeerEvent: (event) => { delete listeners[event]; },
      isAboveThreshold: () => peers.above,
      peerCount: () => peers.count,
    });
    fence.noteMembers('game', members);
  }

  afterEach(() => {
    fence.stop();
    sinon.restore();
  });

  const published = (event) => stubs.bus.publish.getCalls().filter((c) => c.args[0] === event).map((c) => c.args[1]);
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });

  describe('on the peer set collapsing', () => {
    it('pauses the folder, records the fence and stops the component, in that order', async () => {
      build();

      listeners.peersBelowThreshold(3, { deliberate: false });
      await settle();

      expect(calls).to.deep.equal([
        ['patch', 'fluxworld_game', { paused: true }],
        ['setFenced', 'game'],
        ['desired', 'world_game', 'stopped'],
      ]);
      expect(published('fence:applied')).to.deep.equal([{
        appName: 'game', identifiers: ['world_game'], unpaused: [], marked: true,
      }]);
    });

    it('fences a component this node is primary of whose container is not up', async () => {
      build({ runningHere: [] });
      stubs.role.isPrimary.returns(true);

      listeners.peersBelowThreshold(3, { deliberate: false });
      await settle();

      expect(stubs.runtime.setFenced.calledOnceWith('game')).to.equal(true);
    });

    it('fences nothing on a collapse this node made itself', async () => {
      build();

      listeners.peersBelowThreshold(0, { deliberate: true });
      await settle();

      expect(calls).to.deep.equal([]);
    });

    it('fences no app none of whose g: components runs here', async () => {
      build({ runningHere: [] });

      listeners.peersBelowThreshold(3, { deliberate: false });
      await settle();

      expect(calls).to.deep.equal([]);
    });

    it('still records the fence and stops the component when the folder does not pause', async () => {
      build();
      stubs.folderWrites.patchFolder.resolves({ status: 'error', data: { message: 'syncthing down' } });

      await fence.fenceRunning();

      expect(stubs.runtime.setFenced.calledOnce).to.equal(true);
      expect(stubs.reconciler.setControllerDesired.calledOnceWith('world_game', 'stopped')).to.equal(true);
      expect(published('fence:applied')[0].unpaused).to.deep.equal(['fluxworld_game']);
    });

    it('still stops the component when the fence cannot be recorded', async () => {
      build();
      stubs.runtime.setFenced.rejects(new Error('db down'));

      await fence.fenceRunning();

      expect(stubs.reconciler.setControllerDesired.calledOnceWith('world_game', 'stopped')).to.equal(true);
      expect(published('fence:applied')[0].marked).to.equal(false);
    });

    it('fences an app whose run state cannot be read', async () => {
      build();
      stubs.reconciler.dockerActual.rejects(new Error('docker gone'));

      expect(await fence.fenceRunning()).to.deep.equal(['game']);
    });

    it('forgets an app no longer installed', async () => {
      build();
      fence.forgetOthers(new Set(['other']));

      expect(await fence.fenceRunning()).to.deep.equal([]);
    });
  });

  describe('the election\'s gate', () => {
    const othersHold = (answer) => sinon.stub().resolves(answer);

    it('lets an unfenced app be elected while the peer set holds', async () => {
      build();

      expect(await fence.gate('game', members, othersHold(PeerComponent.UNKNOWN))).to.equal(fence.Gate.ELECT);
    });

    it('holds an unfenced app while the peer set is collapsed', async () => {
      build();
      peers.count = config.fluxapps.appSyncDegradedThreshold - 1;

      expect(await fence.gate('game', members, othersHold(PeerComponent.NOT_RUNNING))).to.equal(fence.Gate.HOLD);
    });

    it('elects an unfenced app at the collapse threshold', async () => {
      build();
      peers.count = config.fluxapps.appSyncDegradedThreshold;

      expect(await fence.gate('game', members, othersHold(PeerComponent.NOT_RUNNING))).to.equal(fence.Gate.ELECT);
    });

    it('holds every app before the peer set is watched', async () => {
      build();
      fence.stop();

      expect(await fence.gate('game', members, othersHold(PeerComponent.NOT_RUNNING))).to.equal(fence.Gate.HOLD);
    });

    it('holds an app whose fence cannot be read', async () => {
      build();
      stubs.runtime.fencedOf.rejects(new Error('db down'));

      expect(await fence.gate('game', members, othersHold(PeerComponent.NOT_RUNNING))).to.equal(fence.Gate.HOLD);
    });

    it('holds a fenced app, asking no one, until the peer set is back above its threshold', async () => {
      build();
      stubs.runtime.fencedOf.resolves({ since: new Date() });
      peers.above = false;
      const asked = othersHold(PeerComponent.NOT_RUNNING);

      expect(await fence.gate('game', members, asked)).to.equal(fence.Gate.HOLD);
      expect(asked.called).to.equal(false);
      expect(calls).to.deep.equal([]);
    });

    it('pauses a fenced app\'s folder again when a write found it unpaused while the peer set is down', async () => {
      build();
      stubs.runtime.fencedOf.resolves({ since: new Date() });
      stubs.folderWrites.folderConfig.resolves({ paused: false, type: 'sendreceive' });
      peers.above = false;

      expect(await fence.gate('game', members, othersHold(PeerComponent.NOT_RUNNING))).to.equal(fence.Gate.HOLD);
      expect(calls).to.deep.equal([['patch', 'fluxworld_game', { paused: true }]]);
    });

    it('pauses a fenced app\'s folder again while no holder can be asked', async () => {
      build();
      stubs.runtime.fencedOf.resolves({ since: new Date() });
      stubs.folderWrites.folderConfig.resolves({ paused: false, type: 'sendreceive' });

      expect(await fence.gate('game', members, othersHold(PeerComponent.UNKNOWN))).to.equal(fence.Gate.HOLD);
      expect(calls).to.deep.equal([['patch', 'fluxworld_game', { paused: true }]]);
    });

    it('leaves a paused fenced folder as it is', async () => {
      build();
      stubs.runtime.fencedOf.resolves({ since: new Date() });
      peers.above = false;

      await fence.gate('game', members, othersHold(PeerComponent.NOT_RUNNING));

      expect(calls).to.deep.equal([]);
    });

    it('pauses nothing once the release has dropped its folders', async () => {
      build();
      stubs.runtime.fencedOf.onFirstCall().resolves({ since: new Date() }).onSecondCall().resolves(null);
      stubs.folderWrites.folderConfig.resolves({ paused: false, type: 'receiveonly' });

      await fence.gate('game', members, othersHold(PeerComponent.RUNNING));

      expect(calls.filter((c) => c[0] === 'patch')).to.deep.equal([]);
    });


    it('keeps the fence while no holder can be asked', async () => {
      build();
      stubs.runtime.fencedOf.resolves({ since: new Date() });

      expect(await fence.gate('game', members, othersHold(PeerComponent.UNKNOWN))).to.equal(fence.Gate.HOLD);
      expect(calls).to.deep.equal([]);
    });

    it('drops its folders, sync records and all, to take the running holder\'s data when another holder runs the app', async () => {
      build();
      stubs.runtime.fencedOf.onFirstCall().resolves({ since: new Date() }).onSecondCall().resolves(null);

      expect(await fence.gate('game', members, othersHold(PeerComponent.RUNNING))).to.equal(fence.Gate.HOLD);
      expect(calls).to.deep.equal([
        ['clearFenced', 'game'],
        ['reset', 'game'],
      ]);
      expect(stubs.folderWrites.changeSyncthingFolderType.called, 'the folder only made to receive').to.equal(false);
      expect(published('fence:released')).to.deep.equal([{ appName: 'game', outcome: 'discarded' }]);
    });

    it('stays fenced when its folders cannot be dropped', async () => {
      build();
      stubs.runtime.fencedOf.resolves({ since: new Date() });
      stubs.exclusion.resetFolders.resolves(false);

      expect(await fence.gate('game', members, othersHold(PeerComponent.RUNNING))).to.equal(fence.Gate.HOLD);
      expect(calls.filter((c) => c[0] === 'setFenced')).to.deep.equal([['setFenced', 'game']]);
    });

    it('unpauses as it was, keeping what it wrote, and is elected when no other holder runs the app', async () => {
      build();
      stubs.runtime.fencedOf.resolves({ since: new Date() });

      expect(await fence.gate('game', members, othersHold(PeerComponent.NOT_RUNNING))).to.equal(fence.Gate.ELECT);
      expect(calls).to.deep.equal([
        ['patch', 'fluxworld_game', { paused: false }],
        ['clearFenced', 'game'],
      ]);
      expect(published('fence:released')).to.deep.equal([{ appName: 'game', outcome: 'kept' }]);
    });

    it('keeps the fence when the folder does not unpause', async () => {
      build();
      stubs.runtime.fencedOf.resolves({ since: new Date() });
      stubs.folderWrites.patchFolder.resolves({ status: 'error' });

      expect(await fence.gate('game', members, othersHold(PeerComponent.NOT_RUNNING))).to.equal(fence.Gate.HOLD);
      expect(stubs.runtime.clearFenced.called).to.equal(false);
    });

    it('keeps the fence when asking the holders fails', async () => {
      build();
      stubs.runtime.fencedOf.resolves({ since: new Date() });

      expect(await fence.gate('game', members, sinon.stub().rejects(new Error('no address')))).to.equal(fence.Gate.HOLD);
      expect(stubs.runtime.clearFenced.called).to.equal(false);
    });
  });
});
