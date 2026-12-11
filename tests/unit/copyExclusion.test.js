process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const VERIFIED = 'verified';
const SELF = '10.0.0.1:16127';
const OLD = '10.0.0.2:16127';
const OTHER = '10.0.0.3:16127';
const OLD_DEVICE = 'OLDDEVICE';

describe('copyExclusion tests', () => {
  let mod;
  let s;
  let calls;
  const members = [{ identifier: 'world_game', appId: 'fluxworld_game' }];

  function build() {
    calls = [];
    const cache = new Map();
    s = {
      cache,
      folderWrites: {
        deleteFolder: sinon.stub().callsFake(async (id) => { calls.push(['delete', id]); return { status: 'success' }; }),
        folderConfig: sinon.stub().resolves({ devices: [{ deviceID: 'SELFDEVICE' }, { deviceID: OLD_DEVICE }, { deviceID: 'OTHERDEVICE' }] }),
        patchFolder: sinon.stub().callsFake(async (id, fields) => { calls.push(['patch', id, fields]); return { status: 'success' }; }),
      },
      runtime: {
        recordFolderReset: sinon.stub().callsFake(async (name) => { calls.push(['recordReset', name]); }),
        excludeCopy: sinon.stub().callsFake(async (name, peer) => { calls.push(['exclude', name, peer]); }),
        readmitCopy: sinon.stub().callsFake(async (name, peer) => { calls.push(['readmit', name, peer]); }),
        excludedCopiesOf: sinon.stub().resolves([]),
      },
      syncthing: { getConfigDevices: sinon.stub().resolves([{ name: OLD, deviceID: OLD_DEVICE }]) },
      registry: { appLocation: sinon.stub().resolves([{ ip: SELF }, { ip: OLD }, { ip: OTHER }]) },
      identity: {
        AnswerPurpose: { HELD_COMPONENTS: 'held', COPY_EXCLUSION: 'exclusion' },
        IdentityVerdict: { VERIFIED },
        askSigned: sinon.stub().callsFake(async (holder, path, purpose, fields) => {
          const body = typeof fields === 'function' ? await fields('c'.repeat(32)) : fields;
          calls.push(['ask', holder, path, body]);
          return { verdict: VERIFIED, answer: { excluded: body?.peer } };
        }),
        answerSealer: sinon.stub().returns(async (answer) => answer),
      },
      reconciler: { dockerActual: sinon.stub().resolves({ running: false }) },
      role: { isPrimary: sinon.stub().returns(false) },
      bus: { publish: sinon.stub(), count: sinon.stub() },
    };
    mod = proxyquire('../../ZelBack/src/services/appLifecycle/copyExclusion', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../utils/fluxEventBus': s.bus,
      '../utils/globalState': { receiveOnlySyncthingAppsCache: cache },
      '../messageHelper': { createDataMessage: (data) => ({ status: 'success', data }), createErrorMessage: (message) => ({ status: 'error', data: { message } }) },
      '../serviceHelper': { ensureObject: (o) => o },
      '../peerIdentityService': s.identity,
      '../syncthingService': s.syncthing,
      '../appManagement/appsRuntimeState': s.runtime,
      '../appDatabase/registryManager': s.registry,
      '../appMonitoring/appReconciler': s.reconciler,
      '../appMonitoring/syncthingFolderWrites': s.folderWrites,
      '../appMonitoring/peerFolderLiveness': { signedPeerRequest: async (holder, challenge, fields) => ({ challenge, ...fields(2) }) },
      '../utils/privileges': { nodeCallerOf: () => ({ collateral: 'tx:0' }) },
      '../fluxNetworkHelper': { getLocalSocketAddress: async () => SELF },
      './primaryRole': s.role,
    });
    mod.noteMembers('game', members);
  }

  beforeEach(build);
  afterEach(() => sinon.restore());

  describe('resetting its folders', () => {
    it('drops each g: folder, marks it a new receiving copy, and records the reset', async () => {
      expect(await mod.resetFolders('game', members)).to.equal(true);
      expect(calls).to.deep.equal([['delete', 'fluxworld_game'], ['recordReset', 'game']]);
      expect(s.cache.get('fluxworld_game')).to.deep.equal({ restarted: false, numberOfExecutions: 0 });
    });

    it('counts a folder syncthing does not know as dropped', async () => {
      s.folderWrites.deleteFolder.resolves({ status: 'error', data: { httpStatus: 404 } });
      expect(await mod.resetFolders('game', members)).to.equal(true);
    });

    it('records no reset when a folder is not dropped', async () => {
      s.folderWrites.deleteFolder.resolves({ status: 'error', data: { message: 'syncthing down' } });
      expect(await mod.resetFolders('game', members)).to.equal(false);
      expect(s.runtime.recordFolderReset.called).to.equal(false);
    });
  });

  describe('excluding a holder', () => {
    it('records the exclusion and takes its device out of each folder at once', async () => {
      await mod.excludeHere('game', members, OLD);
      expect(calls).to.deep.equal([
        ['exclude', 'game', OLD],
        ['patch', 'fluxworld_game', { devices: [{ deviceID: 'SELFDEVICE' }, { deviceID: 'OTHERDEVICE' }] }],
      ]);
    });

    it('records the exclusion of a holder whose device this node has not configured', async () => {
      s.syncthing.getConfigDevices.resolves([]);
      await mod.excludeHere('game', members, OLD);
      expect(calls).to.deep.equal([['exclude', 'game', OLD]]);
    });

    it('excludes here first, then asks every other holder, and not the excluded one', async () => {
      expect(await mod.excludeEverywhere('game', members, [OLD], SELF)).to.equal(true);
      expect(calls[0]).to.deep.equal(['exclude', 'game', OLD]);
      const asks = calls.filter((c) => c[0] === 'ask');
      expect(asks.map((c) => [c[1], c[2], c[3].folder, c[3].peer])).to.deep.equal([[OTHER, '/apps/copyexclusion', 'fluxworld_game', OLD]]);
    });

    it('does not let the start go ahead when the exclusion cannot be recorded here', async () => {
      s.runtime.excludeCopy.rejects(new Error('db down'));
      expect(await mod.excludeEverywhere('game', members, [OLD], SELF)).to.equal(false);
      expect(calls.filter((c) => c[0] === 'ask')).to.deep.equal([]);
    });

    it('lets the start go ahead when another holder does not confirm', async () => {
      s.identity.askSigned.resolves({ verdict: 'unreachable' });
      expect(await mod.excludeEverywhere('game', members, [OLD], SELF)).to.equal(true);
    });
  });

  describe('letting a holder back in', () => {
    const since = new Date('2026-12-11T17:00:00Z');

    it('lets back a holder that reset its folders after it was excluded', async () => {
      s.runtime.excludedCopiesOf.resolves([{ peer: OLD, since }]);
      s.identity.askSigned.resolves({ verdict: VERIFIED, answer: { reset: { game: '2026-12-11T17:05:00Z' } } });

      await mod.readmitPass('game', members, SELF);

      expect(calls).to.deep.equal([['readmit', 'game', OLD]]);
      expect(s.bus.publish.calledWith('copy:readmitted', { appName: 'game', peer: OLD })).to.equal(true);
    });

    it('tells a holder that answers and has not reset since that it was replaced', async () => {
      s.runtime.excludedCopiesOf.resolves([{ peer: OLD, since }]);
      s.identity.askSigned.onFirstCall().resolves({ verdict: VERIFIED, answer: { reset: { game: '2026-12-11T16:00:00Z' } } });

      await mod.readmitPass('game', members, SELF);

      expect(s.runtime.readmitCopy.called).to.equal(false);
      const told = calls.filter((c) => c[0] === 'ask' && c[2] === '/apps/copyexclusion');
      expect(told.map((c) => [c[1], c[3].peer])).to.deep.equal([[OLD, OLD]]);
    });

    it('leaves a holder that does not answer as it is', async () => {
      s.runtime.excludedCopiesOf.resolves([{ peer: OLD, since }]);
      s.identity.askSigned.resolves({ verdict: 'unreachable' });

      await mod.readmitPass('game', members, SELF);

      expect(calls).to.deep.equal([]);
    });
  });

  describe('the route', () => {
    const res = () => ({ json: sinon.stub().returnsArg(0) });

    it('takes another holder out of its folders, and says so', async () => {
      const answer = await mod.copyExclusion({ body: { folder: 'fluxworld_game', peer: OLD } }, res());
      expect(answer.data).to.deep.equal({ folder: 'fluxworld_game', excluded: OLD });
      expect(calls[0]).to.deep.equal(['exclude', 'game', OLD]);
    });

    it('resets its folders when told it was replaced and it runs none of the app\'s g: components', async () => {
      const answer = await mod.copyExclusion({ body: { folder: 'fluxworld_game', peer: SELF } }, res());
      expect(answer.data).to.deep.equal({ folder: 'fluxworld_game', reset: true });
      expect(calls).to.deep.equal([['delete', 'fluxworld_game'], ['recordReset', 'game']]);
    });

    it('resets nothing while it runs one of them', async () => {
      s.reconciler.dockerActual.resolves({ running: true });
      const answer = await mod.copyExclusion({ body: { folder: 'fluxworld_game', peer: SELF } }, res());
      expect(answer.data).to.deep.equal({ folder: 'fluxworld_game', reset: false });
      expect(calls).to.deep.equal([]);
    });

    it('resets nothing when it cannot tell whether it runs one', async () => {
      s.reconciler.dockerActual.rejects(new Error('docker down'));
      const answer = await mod.copyExclusion({ body: { folder: 'fluxworld_game', peer: SELF } }, res());
      expect(answer.data.reset).to.equal(false);
    });

    it('refuses a folder no g: app here holds', async () => {
      const answer = await mod.copyExclusion({ body: { folder: 'fluxother_x', peer: OLD } }, res());
      expect(answer.status).to.equal('error');
      expect(calls).to.deep.equal([]);
    });

    it('refuses a request without a folder and a peer', async () => {
      expect((await mod.copyExclusion({ body: { folder: 'fluxworld_game' } }, res())).status).to.equal('error');
    });
  });
});
