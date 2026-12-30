const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { resetGlobalState } = require('./fixtures/globalState');
const { isVolumeLost, isVolumeDamaged } = require('../../ZelBack/src/services/utils/volumeService');

describe('unusableVolume tests', () => {
  const HERE = '198.51.100.10:16127';
  const ELSEWHERE = '198.51.100.20:16127';
  const THIRD = '198.51.100.30:16127';
  const FOLDER = 'fluxdb_App';
  const REASON = 'volumeDamaged';
  let stubs;
  let unusableVolume;
  let globalState;
  let answers;
  let askedFrom;
  // What a holder answers of its own copy of the folder this node names (appQueryService.askedFolderAnswer).
  const own = (overrides) => ({
    running: true, diskHoldsItsData: true, needsNothing: true, listsData: true, ...overrides,
  });
  const answer = (said, overrides) => ({
    reachable: true, ready: true, folders: [], holding: {}, notLookedAt: [], heldOut: [], volumeGone: [], published: {}, asked: said ? { [FOLDER]: { own: said } } : {}, ...overrides,
  });
  const component = (overrides) => ({
    identifier: 'db_App', appName: 'App', synced: true, reason: 'volume_damaged', ...overrides,
  });
  const holders = (...ips) => stubs.registryManager.appLocation.resolves([HERE, ...ips].map((ip) => ({ ip })));

  beforeEach(() => {
    globalState = resetGlobalState();
    globalState.appDatabaseSynced.open('test');
    answers = { [ELSEWHERE]: answer(own()) };
    askedFrom = [];
    stubs = {
      log: { warn: sinon.stub() },
      fluxNetworkHelper: { getLocalSocketAddress: sinon.stub().resolves(HERE) },
      registryManager: { appLocation: sinon.stub().resolves([{ ip: HERE }, { ip: ELSEWHERE }]) },
      fluxEventBus: { publish: sinon.stub() },
      localRemovalQueue: { queueRemovals: sinon.stub() },
      askedFolders: { ask: sinon.stub(), stopAsking: sinon.stub() },
    };
    unusableVolume = proxyquire('../../ZelBack/src/services/appLifecycle/unusableVolume', {
      '../../lib/log': stubs.log,
      '../dockerService': { getAppIdentifier: (id) => `flux${id}` },
      '../fluxNetworkHelper': stubs.fluxNetworkHelper,
      '../appMonitoring/askedFolders': stubs.askedFolders,
      '../appMonitoring/peerFolderLiveness': {
        createPeerFolderLiveness: (localSocketAddr) => {
          askedFrom.push(localSocketAddr);
          return { read: async (ip) => answers[ip] };
        },
      },
      '../appDatabase/registryManager': stubs.registryManager,
      '../utils/fluxEventBus': stubs.fluxEventBus,
      '../utils/volumeService': { isVolumeLost, isVolumeDamaged },
      '../utils/globalState': globalState,
      './localRemovalQueue': stubs.localRemovalQueue,
    });
  });

  afterEach(() => { sinon.restore(); resetGlobalState(); });

  ['volume_file_missing', 'volume_incomplete_install: bad superblock', 'volume_image_unrecognised', 'host_filesystem_absent', 'host_filesystem_readonly'].forEach((reason) => {
    it(`gives up an app whose volume is lost, synced or not, and asks no holder: ${reason}`, async () => {
      expect(await unusableVolume.decide(component({ reason }))).to.equal('giveUp');
      expect(await unusableVolume.decide(component({ reason, synced: false }))).to.equal('giveUp');
      sinon.assert.notCalled(stubs.registryManager.appLocation);
      sinon.assert.notCalled(stubs.askedFolders.ask);
      sinon.assert.calledTwice(stubs.askedFolders.stopAsking);
      sinon.assert.alwaysCalledWithExactly(stubs.askedFolders.stopAsking, FOLDER, REASON);
    });
  });

  ['loop_unavailable', 'mount_host_refused: busy', 'mount_table_unreadable', 'record_unreadable', 'mount_point_unavailable: denied', 'volume_owed', 'volume_removed_by_fluxos', 'volume_reshaping', 'volume_checking'].forEach((reason) => {
    it(`decides nothing for the node's own trouble or FluxOS's own work, and names no folder: ${reason}`, async () => {
      expect(await unusableVolume.decide(component({ reason }))).to.equal('none');
      expect(await unusableVolume.decide(component({ reason, synced: false }))).to.equal('none');
      sinon.assert.notCalled(stubs.askedFolders.ask);
      sinon.assert.calledTwice(stubs.askedFolders.stopAsking);
    });
  });

  ['volume_damaged', 'mount_failed: wrong fs type', 'volume_check_failed', 'volume_check_unfinished'].forEach((reason) => {
    it(`repairs damaged data that does not sync, asking no holder: ${reason}`, async () => {
      expect(await unusableVolume.decide(component({ reason, synced: false }))).to.equal('repair');
      sinon.assert.notCalled(stubs.registryManager.appLocation);
      sinon.assert.notCalled(stubs.askedFolders.ask);
      sinon.assert.calledOnceWithExactly(stubs.askedFolders.stopAsking, FOLDER, REASON);
    });

    it(`decides damaged synced data by its other holders: ${reason}`, async () => {
      expect(await unusableVolume.decide(component({ reason }))).to.equal('giveUp');
      holders();
      expect(await unusableVolume.decide(component({ reason }))).to.equal('repair');
    });
  });

  describe('a damaged synced volume, by what each other holder says of its own copy', () => {
    it('names its folder to the other holders, and asks them as this node', async () => {
      await unusableVolume.decide(component());
      sinon.assert.calledOnceWithExactly(stubs.askedFolders.ask, FOLDER, REASON);
      sinon.assert.notCalled(stubs.askedFolders.stopAsking);
      expect(askedFrom).to.deep.equal([HERE]);
    });

    it('is given up for a holder whose volume holds its data, and whose copy needs nothing and lists data', async () => {
      expect(await unusableVolume.decide(component())).to.equal('giveUp');
    });

    it('is given up for one such holder, whatever another says', async () => {
      holders(ELSEWHERE, THIRD);
      answers[THIRD] = answer(null);
      expect(await unusableVolume.decide(component())).to.equal('giveUp');
    });

    [
      ['whose node has not looked at its volume yet', { diskHoldsItsData: null }],
      ['whose volume does not hold its data', { diskHoldsItsData: false }],
      ['whose copy needs a file', { needsNothing: false }],
      ['whose syncthing does not say what it needs', { needsNothing: null }],
      ['whose index cannot be read for data', { listsData: null }],
      ['whose folder is paused', {
        running: false, diskHoldsItsData: null, needsNothing: null, listsData: null,
      }],
    ].forEach(([what, said]) => {
      it(`is left as it is beside a holder ${what}`, async () => {
        answers[ELSEWHERE] = answer(own(said));
        expect(await unusableVolume.decide(component())).to.equal('none');
      });
    });

    [
      ['does not answer', () => ({
        reachable: false, ready: false, folders: [], holding: {}, notLookedAt: [], heldOut: [], volumeGone: [],
      })],
      ['answers nothing of the folder, as a release that does not know the question', () => answer(null)],
      ['answers for another folder', () => answer(null, { asked: { fluxweb_App: { own: own({ listsData: false }) } } })],
      ['has lost the volume of another folder', () => answer(null, { volumeGone: ['fluxweb_App'] })],
    ].forEach(([what, said]) => {
      it(`is left as it is beside a holder that ${what}, though every other holds none`, async () => {
        holders(ELSEWHERE, THIRD);
        answers[ELSEWHERE] = said();
        answers[THIRD] = answer(own({ listsData: false, diskHoldsItsData: false }));
        expect(await unusableVolume.decide(component())).to.equal('none');
      });
    });

    it('is repaired when every other holder lists none of the data or has lost its volume, as it may be the only one with data', async () => {
      const FOURTH = '198.51.100.40:16127';
      holders(ELSEWHERE, THIRD, FOURTH);
      answers[ELSEWHERE] = answer(own({ listsData: false, diskHoldsItsData: false }));
      answers[THIRD] = answer(null, { volumeGone: [FOLDER] });
      // a copy that is joining: nothing listed, and nothing looked for on its volume
      answers[FOURTH] = answer(own({ listsData: false, diskHoldsItsData: null, needsNothing: false }));
      expect(await unusableVolume.decide(component())).to.equal('repair');
    });

    // A folder made again over a volume that holds the data lists nothing until its first scan has ended.
    [
      ['whose node has not looked at the folder yet', { notLookedAt: [FOLDER] }],
      ['whose node has made no pass over its folders yet', { ready: false }],
      ['that cannot mount its volume', { heldOut: [FOLDER] }],
    ].forEach(([what, told]) => {
      it(`is left as it is beside a holder ${what}, though its index lists none of the data`, async () => {
        answers[ELSEWHERE] = answer(own({ listsData: false, diskHoldsItsData: null }), told);
        expect(await unusableVolume.decide(component())).to.equal('none');
      });
    });

    it('is left as it is beside a holder that lists data and is not shown to hold all of it, though the others hold none', async () => {
      holders(ELSEWHERE, THIRD);
      answers[ELSEWHERE] = answer(own({ needsNothing: false }));
      answers[THIRD] = answer(own({ listsData: false, diskHoldsItsData: false }));
      expect(await unusableVolume.decide(component())).to.equal('none');
    });

    it('is repaired when no other node holds the app', async () => {
      holders();
      expect(await unusableVolume.decide(component())).to.equal('repair');
    });

    it('is left as it is while where the app is held cannot be read', async () => {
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

  it('no longer names the folder of a component whose volume is mounted again', () => {
    unusableVolume.mounted('db_App');
    sinon.assert.calledOnceWithExactly(stubs.askedFolders.stopAsking, FOLDER, REASON);
  });

  it('gives an app up through the removal queue, which tells the network', () => {
    unusableVolume.giveUp('db_App', 'App', 'volume_file_missing');
    sinon.assert.calledOnceWithExactly(stubs.localRemovalQueue.queueRemovals, ['App']);
    sinon.assert.calledOnceWithExactly(stubs.fluxEventBus.publish, 'app:volumeUnusable', { identifier: 'db_App', appName: 'App', reason: 'volume_file_missing' });
  });
});
