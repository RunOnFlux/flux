const chai = require('chai');
const sinon = require('sinon');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const volumeService = require('../../ZelBack/src/services/utils/volumeService');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const volumeExecutor = require('../../ZelBack/src/services/appSystem/volumeExecutor');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const syncthingFolderWrites = require('../../ZelBack/src/services/appMonitoring/syncthingFolderWrites');
const shrinkCopies = require('../../ZelBack/src/services/appLifecycle/shrinkCopies');
const volumeResizes = require('../../ZelBack/src/services/appLifecycle/volumeResizes');

const { expect } = chai;

const ID = 'data_myapp';
const APP_ID = `flux${ID}`;

describe('volumeResizes', () => {
  let height;
  let owed;
  let installed;
  let shrinks;
  let release;
  let published;
  let bootAppsDecided;

  const failures = () => published.withArgs('volume:resizeFailed').args.map(([, data]) => data);
  const resized = () => published.withArgs('volume:resized').args.map(([, data]) => data);
  const block = (at) => {
    height = at;
    return volumeResizes.onBlock(height);
  };

  beforeEach(() => {
    volumeResizes.clearForTests();
    height = 1000;
    owed = {};
    installed = {
      myapp: { version: 8, name: 'myapp', compose: [{ name: 'data', hdd: 5, containerData: '/data' }, { name: 'reader', hdd: 1, containerData: '/own|0:/shared' }] },
    };
    shrinks = false;
    ({ bootAppsDecided } = globalState);
    globalState.bootAppsDecided = true;
    sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').callsFake(() => ({ data: { synced: true, height } }));
    sinon.stub(appsRuntimeState, 'setResizeOwed').callsFake(async (id, hdd) => { owed[id.replace(/^flux/, '')] = hdd; });
    sinon.stub(appsRuntimeState, 'getResizeOwed').callsFake(async (id) => owed[id.replace(/^flux/, '')] ?? null);
    sinon.stub(appsRuntimeState, 'resizesOwed').callsFake(async () => Object.entries(owed)
      .filter(([, hdd]) => hdd).map(([identifier, resizeOwed]) => ({ identifier, resizeOwed })));
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
    sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async (db, collection, { name }) => installed[name] ?? null);
    sinon.stub(appQueryService, 'decryptEnterpriseApps').callsFake(async (rows) => ({ readable: rows, unreadable: [] }));
    sinon.stub(volumeService, 'wouldShrink').callsFake(async () => shrinks);
    sinon.stub(volumeService, 'checkResize').resolves({ fits: true, refusal: null });
    sinon.stub(volumeService, 'resizeVolume').resolves('grown');
    release = sinon.stub();
    sinon.stub(volumeExecutor, 'reserveVolume').returns(release);
    published = sinon.spy(fluxEventBus, 'publish');
  });

  afterEach(() => {
    globalState.bootAppsDecided = bootAppsDecided;
    operationRegistry.clear();
    sinon.restore();
  });

  it('owes nothing once a volume has its size', async () => {
    await volumeResizes.owe([{ appId: APP_ID, hdd: 5 }]);
    expect(owed[ID]).to.equal(5);

    await volumeResizes.settle(APP_ID, 5);

    expect(owed[ID]).to.equal(null);
    expect(resized()).to.deep.equal([{ identifier: ID, hdd: 5 }]);
  });

  describe('a volume that did not grow', () => {
    beforeEach(async () => {
      volumeService.resizeVolume.rejects(new Error('the filesystem of fluxdata_myapp could not be grown'));
      await volumeResizes.owe([{ appId: APP_ID, hdd: 5 }]);
      await volumeResizes.settle(APP_ID, 5);
    });

    it('is tried again after 1, 2, 4 ... blocks, at most 64', async () => {
      for (let i = 0; i < 8; i += 1) {
        const { retryAt } = failures()[i];
        // eslint-disable-next-line no-await-in-loop
        await block(retryAt - 1);
        expect(failures(), 'tried before its block').to.have.lengthOf(i + 1);
        // eslint-disable-next-line no-await-in-loop
        await block(retryAt);
      }

      expect(failures().map((failed) => failed.retryAt - failed.height)).to.deep.equal([1, 2, 4, 8, 16, 32, 64, 64, 64]);
      expect(owed[ID], 'the size stays owed').to.equal(5);
    });

    it('is owed nothing once it grows', async () => {
      volumeService.resizeVolume.resolves('grown');

      await block(1001);
      await block(1002);

      expect(owed[ID]).to.equal(null);
      sinon.assert.calledTwice(volumeService.resizeVolume);
    });

    it('is tried at the first block after a restart', async () => {
      volumeResizes.clearForTests();
      volumeService.resizeVolume.resolves('grown');

      await block(1000);

      expect(owed[ID]).to.equal(null);
    });

    it('is tried at the next block, not counted as a failure, while another operation holds its app', async () => {
      const token = operationRegistry.acquire('myapp', 'backup', 'test');
      await block(1001);
      expect(failures()).to.have.lengthOf(1);
      expect(published.withArgs('volume:resizeDeferred').args.map(([, data]) => data), 'the deferral and the block it waits for')
        .to.deep.equal([{ identifier: ID, hdd: 5, height: 1001, retryAt: 1002, reason: published.withArgs('volume:resizeDeferred').firstCall.args[1].reason }]);
      operationRegistry.release('myapp', token);

      await block(1002);

      expect(failures()).to.have.lengthOf(2);
      expect(failures()[1].retryAt - failures()[1].height).to.equal(2);
    });

    it('is tried no more when the disk it needs is gone, until its next block', async () => {
      volumeService.checkResize.resolves({ fits: false, refusal: 'the disk has 1.0 GB free' });

      await block(1001);

      sinon.assert.calledOnce(volumeService.resizeVolume);
      expect(failures()[1].reason).to.equal('the disk has 1.0 GB free');
    });

    it('is owed nothing when the installed app gives it another size', async () => {
      installed.myapp.compose[0].hdd = 2;

      await block(1001);

      expect(owed[ID]).to.equal(null);
      sinon.assert.calledOnce(volumeService.resizeVolume);
    });

    it('is owed nothing when its app is gone', async () => {
      installed = {};

      await block(1001);

      expect(owed[ID]).to.equal(null);
    });

    it('waits for boot to decide the apps', async () => {
      globalState.bootAppsDecided = false;

      await block(1001);

      sinon.assert.calledOnce(volumeService.resizeVolume);
    });
  });

  describe('a volume an update shrinks', () => {
    let method;
    let folders;

    beforeEach(() => {
      owed[ID] = 3;
      method = 'copy';
      folders = [{ id: APP_ID, paused: false }];
      sinon.stub(shrinkCopies, 'methodFor').callsFake(() => method);
      sinon.stub(shrinkCopies, 'swap').resolves(true);
      sinon.stub(syncthingService, 'getConfigFolders').callsFake(async () => folders);
      sinon.stub(syncthingFolderWrites, 'patchFolder').resolves({ status: 'success' });
    });

    it('is its copy put in place, its folder paused across the last pass and the swap', async () => {
      await volumeResizes.shrink(APP_ID, 3);

      sinon.assert.calledTwice(syncthingFolderWrites.patchFolder);
      expect(syncthingFolderWrites.patchFolder.firstCall.args).to.deep.equal([APP_ID, { paused: true }]);
      expect(syncthingFolderWrites.patchFolder.secondCall.args).to.deep.equal([APP_ID, { paused: false }]);
      sinon.assert.callOrder(syncthingFolderWrites.patchFolder.withArgs(APP_ID, { paused: true }), shrinkCopies.swap, syncthingFolderWrites.patchFolder.withArgs(APP_ID, { paused: false }));
      sinon.assert.notCalled(volumeService.resizeVolume);
      expect(owed[ID]).to.equal(null);
      expect(resized()).to.deep.include({ identifier: ID, hdd: 3 });
    });

    it('is resumed even when the swap fails, and stays owed', async () => {
      shrinkCopies.swap.resolves(false);

      await volumeResizes.shrink(APP_ID, 3);

      expect(syncthingFolderWrites.patchFolder.lastCall.args).to.deep.equal([APP_ID, { paused: false }]);
      expect(owed[ID]).to.equal(3);
    });

    it('leaves a folder that was already paused as it was', async () => {
      folders = [{ id: APP_ID, paused: true }];

      await volumeResizes.shrink(APP_ID, 3);

      sinon.assert.notCalled(syncthingFolderWrites.patchFolder);
      sinon.assert.calledOnce(shrinkCopies.swap);
    });

    it('needs no pause for a volume syncthing does not hold', async () => {
      folders = [];

      await volumeResizes.shrink(APP_ID, 3);

      sinon.assert.notCalled(syncthingFolderWrites.patchFolder);
      sinon.assert.calledOnce(shrinkCopies.swap);
    });

    it('is not swapped while syncthing cannot be asked or refuses the pause, and stays owed', async () => {
      syncthingService.getConfigFolders.rejects(new Error('connection refused'));
      await volumeResizes.shrink(APP_ID, 3);

      syncthingService.getConfigFolders.callsFake(async () => folders);
      syncthingFolderWrites.patchFolder.resolves({ status: 'error', data: { message: 'busy' } });
      await volumeResizes.shrink(APP_ID, 3);

      sinon.assert.notCalled(shrinkCopies.swap);
      expect(owed[ID]).to.equal(3);
    });

    it('is shrunk in place when the update could not copy it', async () => {
      method = 'inPlace';

      await volumeResizes.shrink(APP_ID, 3);

      sinon.assert.calledOnceWithExactly(volumeService.resizeVolume, APP_ID, 3, null);
      sinon.assert.notCalled(shrinkCopies.swap);
      expect(owed[ID]).to.equal(null);
    });

    it('is stopped by a removal of the app, which is no failure, and starts no other', async () => {
      method = 'inPlace';
      const removal = new AbortController();
      volumeService.resizeVolume.callsFake(async (appId, hdd, signal) => {
        removal.abort(new Error('the app is being removed'));
        throw signal.reason;
      });

      await volumeResizes.shrink(APP_ID, 3, removal.signal);
      await volumeResizes.settle(APP_ID, 3, removal.signal);

      sinon.assert.calledOnce(volumeService.resizeVolume);
      expect(failures()).to.deep.equal([]);
      expect(owed[ID]).to.equal(3);
    });

    it('keeps its size, owed, when it can be neither', async () => {
      method = 'keep';

      await volumeResizes.shrink(APP_ID, 3);

      sinon.assert.notCalled(volumeService.resizeVolume);
      sinon.assert.notCalled(shrinkCopies.swap);
      expect(owed[ID]).to.equal(3);
    });
  });

  describe('a volume owed a shrink', () => {
    let method;

    beforeEach(() => {
      // the size the installed specification gives it
      owed[ID] = 5;
      shrinks = true;
      method = 'copy';
      sinon.stub(shrinkCopies, 'methodFor').callsFake(() => method);
      sinon.stub(shrinkCopies, 'swap').resolves(true);
      sinon.stub(syncthingService, 'getConfigFolders').resolves([]);
      sinon.stub(syncthingFolderWrites, 'patchFolder').resolves({ status: 'success' });
    });

    it('is left as it is while its app runs', async () => {
      for (let at = 1000; at < 1200; at += 1) {
        // eslint-disable-next-line no-await-in-loop
        await block(at);
      }

      sinon.assert.notCalled(volumeService.resizeVolume);
      sinon.assert.notCalled(shrinkCopies.swap);
      expect(owed[ID]).to.equal(5);
    });

    it('has its ready copy put in place while every container that mounts it is down, held against file operations', async () => {
      await volumeResizes.settleWhileDown(installed.myapp);

      sinon.assert.calledOnceWithExactly(shrinkCopies.swap, APP_ID);
      sinon.assert.callOrder(volumeExecutor.reserveVolume, shrinkCopies.swap, release);
      expect(owed[ID]).to.equal(null);
    });

    it('is never shrunk in place while its containers are down for something else', async () => {
      method = 'inPlace';

      await volumeResizes.settleWhileDown(installed.myapp);

      sinon.assert.notCalled(volumeService.resizeVolume);
      sinon.assert.notCalled(shrinkCopies.swap);
      expect(owed[ID]).to.equal(5);
    });

    it('is left while a component that mounts it is up', async () => {
      await volumeResizes.settleWhileDown(installed.myapp, ['data']);
      sinon.assert.notCalled(shrinkCopies.swap);

      await volumeResizes.settleWhileDown(installed.myapp, ['data', 'reader']);
      sinon.assert.calledOnce(shrinkCopies.swap);
    });

    it('is left while a file operation uses it', async () => {
      volumeExecutor.reserveVolume.returns(null);

      await volumeResizes.settleWhileDown(installed.myapp);

      sinon.assert.notCalled(shrinkCopies.swap);
      expect(owed[ID]).to.equal(5);
    });

    it('stops nothing that its app is down for when it cannot be looked at', async () => {
      appsRuntimeState.getResizeOwed.rejects(new Error('connection timed out'));

      await volumeResizes.settleWhileDown(installed.myapp);

      sinon.assert.notCalled(shrinkCopies.swap);
    });

    it('is the app\'s own for an app of the old format', async () => {
      owed = { oldapp: 3 };

      await volumeResizes.settleWhileDown({ version: 3, name: 'oldapp', hdd: 3, containerData: '/data' });

      sinon.assert.calledOnceWithExactly(shrinkCopies.swap, 'fluxoldapp');
    });
  });
});
