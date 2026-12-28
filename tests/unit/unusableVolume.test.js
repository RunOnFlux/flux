const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { resetGlobalState } = require('./fixtures/globalState');
const { isVolumeLost, isVolumeDamaged } = require('../../ZelBack/src/services/utils/volumeService');

describe('unusableVolume tests', () => {
  const HERE = '198.51.100.10:16127';
  const ELSEWHERE = '198.51.100.20:16127';
  let stubs;
  let unusableVolume;
  let globalState;
  let answers;
  let syncedPeer;
  const FOLDER = 'fluxdb_App';
  const answer = (overrides) => ({
    reachable: true, ready: true, folders: [], holding: {}, notLookedAt: [], heldOut: [], volumeGone: [], published: {}, ...overrides,
  });
  const component = (overrides) => ({
    identifier: 'db_App', appName: 'App', synced: true, reason: 'volume_damaged', ...overrides,
  });

  beforeEach(() => {
    globalState = resetGlobalState();
    globalState.appDatabaseSynced.open('test');
    answers = { [ELSEWHERE]: answer({ folders: [FOLDER], published: { [FOLDER]: 7 } }) };
    syncedPeer = { deviceID: 'PEER', globalBytes: 7 };
    stubs = {
      log: { warn: sinon.stub() },
      fluxNetworkHelper: { getLocalSocketAddress: sinon.stub().resolves(HERE) },
      registryManager: { appLocation: sinon.stub().resolves([{ ip: HERE }, { ip: ELSEWHERE }]) },
      fluxEventBus: { publish: sinon.stub() },
      localRemovalQueue: { queueRemovals: sinon.stub() },
    };
    unusableVolume = proxyquire('../../ZelBack/src/services/appLifecycle/unusableVolume', {
      '../../lib/log': stubs.log,
      '../dockerService': { getAppIdentifier: (id) => `flux${id}` },
      '../fluxNetworkHelper': stubs.fluxNetworkHelper,
      '../appMonitoring/syncthingFolderStateMachine': { findSyncedPeer: async (folder) => (folder === FOLDER ? syncedPeer : null) },
      '../appMonitoring/peerFolderLiveness': { createPeerFolderLiveness: () => ({ read: async (ip) => answers[ip] }) },
      '../appDatabase/registryManager': stubs.registryManager,
      '../utils/fluxEventBus': stubs.fluxEventBus,
      '../utils/volumeService': { isVolumeLost, isVolumeDamaged },
      '../utils/globalState': globalState,
      './localRemovalQueue': stubs.localRemovalQueue,
    });
  });

  afterEach(() => { sinon.restore(); resetGlobalState(); });

  ['volume_file_missing', 'volume_incomplete_install: bad superblock', 'volume_image_unrecognised', 'host_filesystem_absent', 'host_filesystem_readonly'].forEach((reason) => {
    it(`gives up an app whose volume is lost, synced or not: ${reason}`, async () => {
      expect(await unusableVolume.decide(component({ reason }))).to.equal('giveUp');
      expect(await unusableVolume.decide(component({ reason, synced: false }))).to.equal('giveUp');
      sinon.assert.notCalled(stubs.registryManager.appLocation);
    });
  });

  ['loop_unavailable', 'mount_host_refused: busy', 'mount_table_unreadable', 'record_unreadable', 'mount_point_unavailable: denied', 'volume_owed', 'volume_removed_by_fluxos', 'volume_reshaping', 'volume_checking'].forEach((reason) => {
    it(`decides nothing for the node's own trouble or FluxOS's own work: ${reason}`, async () => {
      expect(await unusableVolume.decide(component({ reason }))).to.equal('none');
      expect(await unusableVolume.decide(component({ reason, synced: false }))).to.equal('none');
    });
  });

  ['volume_damaged', 'mount_failed: wrong fs type', 'volume_check_failed', 'volume_check_unfinished'].forEach((reason) => {
    it(`repairs damaged data no other node holds, and gives up a copy another node holds whole: ${reason}`, async () => {
      expect(await unusableVolume.decide(component({ reason, synced: false }))).to.equal('repair');
      expect(await unusableVolume.decide(component({ reason }))).to.equal('giveUp');
      syncedPeer = null;
      stubs.registryManager.appLocation.resolves([{ ip: HERE }]);
      expect(await unusableVolume.decide(component({ reason }))).to.equal('repair');
    });
  });

  describe('a damaged synced volume, by what the other holders answer', () => {
    const THIRD = '198.51.100.30:16127';

    beforeEach(() => { syncedPeer = null; });

    it('is repaired when every other copy is empty or gone, as it may be the only one with data', async () => {
      const FOURTH = '198.51.100.40:16127';
      stubs.registryManager.appLocation.resolves([HERE, ELSEWHERE, THIRD, FOURTH].map((ip) => ({ ip })));
      answers[ELSEWHERE] = answer({ holding: { [FOLDER]: { bytes: 0 } } });
      answers[THIRD] = answer({ volumeGone: [FOLDER] });
      answers[FOURTH] = answer({ folders: [FOLDER], published: { [FOLDER]: 0 } });
      expect(await unusableVolume.decide(component())).to.equal('repair');
    });

    [
      ['sends a copy that is not whole', { folders: ['fluxdb_App'], published: { fluxdb_App: 7 } }],
      ['sends a copy and has not said what it holds', { folders: ['fluxdb_App'] }],
      ['holds bytes it has yet to send', { holding: { fluxdb_App: { bytes: 7 } } }],
      ['does not answer', { ready: false, reachable: false, volumeGone: ['fluxdb_App'] }],
      ['has not measured its copy', { notLookedAt: ['fluxdb_App'] }],
      ['cannot mount its own volume', { heldOut: ['fluxdb_App'] }],
      ['says nothing of this folder', {}],
      ['could not read its copy', { holding: { fluxdb_App: { bytes: null } } }],
    ].forEach(([what, said]) => {
      it(`is left as it is when a holder ${what}, unless another holds a whole copy`, async () => {
        stubs.registryManager.appLocation.resolves([{ ip: ELSEWHERE }, { ip: THIRD }]);
        answers[ELSEWHERE] = answer(said);
        answers[THIRD] = answer({ holding: { [FOLDER]: { bytes: 0 } } });
        expect(await unusableVolume.decide(component())).to.equal('none');
        syncedPeer = { deviceID: 'PEER', globalBytes: 7 };
        expect(await unusableVolume.decide(component())).to.equal('giveUp');
      });
    });

    it('is left as it is while where the app is held cannot be read', async () => {
      stubs.registryManager.appLocation.resolves([{ ip: HERE }]);
      answers[HERE] = answer({ holding: { [FOLDER]: { bytes: 0 } } });
      globalState.appDatabaseSynced.close('test');
      expect(await unusableVolume.decide(component()), 'the app database is not current').to.equal('none');
      globalState.appDatabaseSynced.open('test');
      stubs.fluxNetworkHelper.getLocalSocketAddress.resolves(null);
      expect(await unusableVolume.decide(component()), 'this node does not know its address').to.equal('none');
      stubs.fluxNetworkHelper.getLocalSocketAddress.resolves(HERE);
      stubs.registryManager.appLocation.rejects(new Error('database'));
      expect(await unusableVolume.decide(component()), 'the locations cannot be read').to.equal('none');
    });
  });

  it('gives an app up through the removal queue, which tells the network', () => {
    unusableVolume.giveUp('db_App', 'App', 'volume_file_missing');
    sinon.assert.calledOnceWithExactly(stubs.localRemovalQueue.queueRemovals, ['App']);
    sinon.assert.calledOnceWithExactly(stubs.fluxEventBus.publish, 'app:volumeUnusable', { identifier: 'db_App', appName: 'App', reason: 'volume_file_missing' });
  });
});
