// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const { appsFolder } = require('../../ZelBack/src/services/utils/appConstants');
const { OWNED_FOLDER_SETTINGS } = require('../../ZelBack/src/services/appMonitoring/syncthingMonitorHelpers');
const volumeService = require('../../ZelBack/src/services/utils/volumeService');
const syncthingFolderWrites = require('../../ZelBack/src/services/appMonitoring/syncthingFolderWrites');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');

// syncthing's folder config, one stub per test: a test sets what syncthing holds on it.
const configFolders = () => (syncthingService.getConfigFolders.restore
  ? syncthingService.getConfigFolders
  : sinon.stub(syncthingService, 'getConfigFolders'));

// The local database's record of devices taken out of folders, kept in memory.
let records;
let asked;
const recordCollection = {
  updateOne: async (filter, update) => { records.set(filter._id, { _id: filter._id, ...update.$set }); },
  find: (filter) => ({ toArray: async () => [...records.values()].filter((doc) => filter._id.$in.includes(doc._id)) }),
  deleteMany: async (filter) => {
    [...records.values()]
      .filter((doc) => (filter._id ? filter._id.$in.includes(doc._id) : doc.folder === filter.folder))
      .forEach((doc) => records.delete(doc._id));
  },
};

// Every app directory here has its volume mounted, syncthing holds no folder, and
// no device has been taken out of a folder, unless a test says otherwise.
const mountEveryVolume = () => {
  sinon.stub(volumeService, 'isPathMounted').resolves(true);
  sinon.stub(appsRuntimeState, 'isRestoreUnfinished').resolves(false);
  configFolders().resolves([]);
  records = new Map();
  asked = [];
  sinon.stub(dbHelper, 'databaseConnection').returns({
    db: (name) => ({
      collection: (collectionName) => {
        asked.push(`${name}.${collectionName}`);
        return recordCollection;
      },
    }),
  });
};

describe('refetchDeviceIndex', () => {
  const devices = [{ deviceID: 'ME' }, { deviceID: 'PRIMARY' }];
  const folder = { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, devices };

  beforeEach(mountEveryVolume);

  afterEach(() => {
    sinon.restore();
  });

  it('takes the device out of the folder and puts it back, in that order', async () => {
    configFolders().resolves([folder]);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    expect(await syncthingFolderWrites.refetchDeviceIndex('fluxprobe_app', 'PRIMARY')).to.equal(true);

    expect(adjust.args).to.deep.equal([
      ['patch', { devices: [{ deviceID: 'ME' }] }, 'fluxprobe_app'],
      ['patch', { devices }, 'fluxprobe_app'],
    ]);
  });

  it('holds the folder across both writes', async () => {
    configFolders().resolves([folder]);
    const order = [];
    let finishFirst;
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').callsFake(async (_method, fields) => {
      order.push(fields.paused === undefined ? fields.devices.length : 'other');
      if (order.length === 1) await new Promise((resolve) => { finishFirst = resolve; });
      return { status: 'success' };
    });

    const refetch = syncthingFolderWrites.refetchDeviceIndex('fluxprobe_app', 'PRIMARY');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    const other = syncthingFolderWrites.patchFolder('fluxprobe_app', { paused: true });
    await new Promise(setImmediate);
    finishFirst();
    await Promise.all([refetch, other]);

    expect(order).to.deep.equal([1, 2, 'other']);
    sinon.assert.calledThrice(adjust);
  });

  it('writes nothing for a folder syncthing does not hold', async () => {
    configFolders().resolves([]);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');

    expect(await syncthingFolderWrites.refetchDeviceIndex('fluxprobe_app', 'PRIMARY')).to.equal(false);
    sinon.assert.notCalled(adjust);
  });

  it('writes nothing for a device the folder is not shared with', async () => {
    configFolders().resolves([folder]);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');

    expect(await syncthingFolderWrites.refetchDeviceIndex('fluxprobe_app', 'NOBODY')).to.equal(false);
    sinon.assert.notCalled(adjust);
  });

  it('does not put the device back when taking it out failed', async () => {
    configFolders().resolves([folder]);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'error' });

    expect(await syncthingFolderWrites.refetchDeviceIndex('fluxprobe_app', 'PRIMARY')).to.equal(false);
    sinon.assert.calledOnce(adjust);
  });

  it('answers false when putting the device back failed', async () => {
    configFolders().resolves([folder]);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');
    adjust.onFirstCall().resolves({ status: 'success' });
    adjust.onSecondCall().resolves({ status: 'error' });

    expect(await syncthingFolderWrites.refetchDeviceIndex('fluxprobe_app', 'PRIMARY')).to.equal(false);
  });
});

describe('changeSyncthingFolderType', () => {
  beforeEach(mountEveryVolume);

  afterEach(() => {
    sinon.restore();
  });

  it('writes the type together with every setting FluxOS owns on the folder', async () => {
    configFolders().resolves([
      { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'receiveonly' },
    ]);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    const changed = await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive');

    expect(changed).to.equal(true);
    sinon.assert.calledOnceWithExactly(adjust, 'patch', { type: 'sendreceive', ...OWNED_FOLDER_SETTINGS }, 'fluxprobe_app');
    expect(adjust.firstCall.args[1].maxConflicts, 'a type change that omits maxConflicts hands the folder syncthing\'s default').to.equal(0);
  });

  it('writes nothing when the folder already has the type', async () => {
    configFolders().resolves([
      { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive' },
    ]);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');

    const changed = await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive');

    expect(changed).to.equal(true);
    sinon.assert.notCalled(adjust);
  });

  describe('unpausing in the same write', () => {
    it('writes the type and paused:false together', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive', paused: true },
      ]);
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      const changed = await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { unpause: true });

      expect(changed).to.equal(true);
      sinon.assert.calledOnceWithExactly(adjust, 'patch', { type: 'receiveonly', ...OWNED_FOLDER_SETTINGS, paused: false }, 'fluxprobe_app');
    });

    it('unpauses a paused folder that already has the type', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'receiveonly', paused: true },
      ]);
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      expect(await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { unpause: true })).to.equal(true);

      sinon.assert.calledOnceWithExactly(adjust, 'patch', { type: 'receiveonly', ...OWNED_FOLDER_SETTINGS, paused: false }, 'fluxprobe_app');
    });

    it('writes nothing for an unpaused folder that already has the type', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'receiveonly', paused: false },
      ]);
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');

      expect(await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { unpause: true })).to.equal(true);

      sinon.assert.notCalled(adjust);
    });

    it('leaves the pause alone without the option', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive', paused: true },
      ]);
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly');

      sinon.assert.calledOnceWithExactly(adjust, 'patch', { type: 'receiveonly', ...OWNED_FOLDER_SETTINGS }, 'fluxprobe_app');
    });
  });

  describe('a write syncthing did not answer', () => {
    const unanswered = { status: 'error', data: { code: 'ECONNABORTED', httpStatus: null } };
    const folderOfType = (type) => [{ id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type }];

    beforeEach(() => {
      sinon.stub(serviceHelper, 'delay').callsFake(() => new Promise((resolve) => { setTimeout(resolve, 5); }));
    });

    it('succeeds when the type shows in the config within the wait', async () => {
      const read = configFolders();
      read.onFirstCall().resolves(folderOfType('receiveonly'));
      read.resolves(folderOfType('sendreceive'));
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves(unanswered);

      const changed = await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive', { settleMs: 1000 });

      expect(changed).to.equal(true);
    });

    it('fails when the type never shows within the wait', async () => {
      configFolders().resolves(folderOfType('receiveonly'));
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves(unanswered);

      const changed = await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive', { settleMs: 50 });

      expect(changed).to.equal(false);
    });

    it('fails at once without a wait', async () => {
      const read = configFolders().resolves(folderOfType('receiveonly'));
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves(unanswered);

      const changed = await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive');

      expect(changed).to.equal(false);
      sinon.assert.calledOnce(read);
    });

    it('a write syncthing refused fails at once, even with a wait', async () => {
      const read = configFolders().resolves(folderOfType('receiveonly'));
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'error', data: { httpStatus: 400 } });

      const changed = await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive', { settleMs: 1000 });

      expect(changed).to.equal(false);
      sinon.assert.calledOnce(read);
    });
  });
});

/** A syncthing write that answers only when `answer` is called. */
function heldWrite() {
  const held = {};
  held.promise = new Promise((resolve) => { held.answer = () => resolve({ status: 'success' }); });
  return held;
}

const tick = () => new Promise((resolve) => { setImmediate(resolve); });

describe('syncthing folder writes', () => {
  beforeEach(mountEveryVolume);

  let savedWritable;

  beforeEach(() => {
    savedWritable = globalState.promotedFolderIds;
    globalState.promotedFolderIds = new Set();
  });

  afterEach(() => {
    globalState.promotedFolderIds = savedWritable;
    sinon.restore();
  });

  describe('one write at a time per folder', () => {
    // The scans that cover a type change fail, as against a syncthing that cannot be asked.
    beforeEach(() => {
      sinon.stub(syncthingService, 'scanFolder').rejects(new Error('syncthing is not asked in a unit test'));
    });

    it('sends a second write to a folder only once the first has ended', async () => {
      const first = heldWrite();
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');
      adjust.onFirstCall().returns(first.promise);
      adjust.resolves({ status: 'success' });

      const writes = [
        syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] }),
        syncthingFolderWrites.patchFolder('fluxprobe_app', { paused: true }),
      ];
      await tick();
      sinon.assert.calledOnce(adjust);

      first.answer();
      await Promise.all(writes);
      expect(adjust.getCalls().map((c) => c.args[1])).to.deep.equal([{ devices: [] }, { paused: true }]);
    });

    it('does not hold a write to one folder behind a write to another', async () => {
      const first = heldWrite();
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');
      adjust.onFirstCall().returns(first.promise);
      adjust.resolves({ status: 'success' });

      const writes = [
        syncthingFolderWrites.patchFolder('fluxprobe_app', { paused: true }),
        syncthingFolderWrites.patchFolder('fluxother_app', { paused: true }),
      ];
      await tick();

      sinon.assert.calledTwice(adjust);
      first.answer();
      await Promise.all(writes);
    });

    it('holds a write of several folders behind a write to any one of them', async () => {
      const first = heldWrite();
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');
      adjust.onFirstCall().returns(first.promise);
      adjust.resolves({ status: 'success' });

      const writes = [
        syncthingFolderWrites.patchFolder('fluxother_app', { paused: true }),
        syncthingFolderWrites.putFolders([
          { id: 'fluxprobe_app', type: 'receiveonly' },
          { id: 'fluxother_app', type: 'sendreceive' },
        ]),
      ];
      await tick();
      sinon.assert.calledOnce(adjust);

      first.answer();
      await Promise.all(writes);
      sinon.assert.calledTwice(adjust);
    });

    describe('a device list read before the folder\'s generation changed', () => {
      it('is written when the generation has not changed since it was read', async () => {
        const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
        const readAt = syncthingFolderWrites.generationMark('fluxgenkept_app');

        const response = await syncthingFolderWrites.patchFolder('fluxgenkept_app', { devices: [{ deviceID: 'B' }] }, { readAt });

        expect(response.status).to.equal('success');
        expect(adjust.args).to.deep.equal([['patch', { devices: [{ deviceID: 'B' }] }, 'fluxgenkept_app']]);
      });

      it('is refused, and nothing written, once the generation changed', async () => {
        const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
        const readAt = syncthingFolderWrites.generationMark('fluxgenstale_app');
        syncthingFolderWrites.generationChanged(['fluxgenstale_app']);

        const response = await syncthingFolderWrites.patchFolder('fluxgenstale_app', { devices: [{ deviceID: 'A' }, { deviceID: 'B' }] }, { readAt });

        expect(response.status).to.equal('error');
        expect(response.data.message).to.include('fluxgenstale_app');
        sinon.assert.notCalled(adjust);
      });

      it('is refused when the generation changes while it waits behind the folder\'s write before it', async () => {
        const first = heldWrite();
        const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');
        adjust.onFirstCall().returns(first.promise);
        adjust.resolves({ status: 'success' });
        const readAt = syncthingFolderWrites.generationMark('fluxgenqueued_app');

        const before = syncthingFolderWrites.patchFolder('fluxgenqueued_app', { paused: true });
        const stale = syncthingFolderWrites.patchFolder('fluxgenqueued_app', { devices: [{ deviceID: 'A' }] }, { readAt });
        await tick();
        syncthingFolderWrites.generationChanged(['fluxgenqueued_app']);
        first.answer();

        await before;
        expect((await stale).status).to.equal('error');
        expect(adjust.args.map((args) => args[1])).to.deep.equal([{ paused: true }]);
      });

      it('leaves a write that carries no device list to be written', async () => {
        const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
        const readAt = syncthingFolderWrites.generationMark('fluxgennodevices_app');
        syncthingFolderWrites.generationChanged(['fluxgennodevices_app']);

        const response = await syncthingFolderWrites.patchFolder('fluxgennodevices_app', { paused: true }, { readAt });

        expect(response.status).to.equal('success');
        sinon.assert.calledOnce(adjust);
      });

      it('leaves a write that was read at no generation to be written', async () => {
        const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
        syncthingFolderWrites.generationChanged(['fluxgenunread_app']);

        const response = await syncthingFolderWrites.patchFolder('fluxgenunread_app', { devices: [{ deviceID: 'B' }] });

        expect(response.status).to.equal('success');
        sinon.assert.calledOnce(adjust);
      });

      it('refuses a whole-folder write, writing none of its folders, when one folder\'s devices were read before', async () => {
        const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
        const readAt = new Map([
          ['fluxgenputstale_app', syncthingFolderWrites.generationMark('fluxgenputstale_app')],
          ['fluxgenputkept_app', syncthingFolderWrites.generationMark('fluxgenputkept_app')],
        ]);
        syncthingFolderWrites.generationChanged(['fluxgenputstale_app']);

        const response = await syncthingFolderWrites.putFolders([
          { id: 'fluxgenputstale_app', type: 'receiveonly', devices: [{ deviceID: 'A' }] },
          { id: 'fluxgenputkept_app', type: 'receiveonly', devices: [{ deviceID: 'B' }] },
        ], { readAt });

        expect(response.status).to.equal('error');
        expect(response.data.message).to.include('fluxgenputstale_app');
        expect(response.data.message).to.not.include('fluxgenputkept_app');
        sinon.assert.notCalled(adjust);
      });

      it('writes a whole-folder write whose folders\' generations have not changed', async () => {
        const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
        const readAt = new Map([['fluxgenputfresh_app', syncthingFolderWrites.generationMark('fluxgenputfresh_app')]]);

        const response = await syncthingFolderWrites.putFolders([
          { id: 'fluxgenputfresh_app', type: 'receiveonly', devices: [{ deviceID: 'B' }] },
        ], { readAt });

        expect(response.status).to.equal('success');
        sinon.assert.calledOnce(adjust);
      });
    });

    it('holds the next write to a folder while a type change waits to show', async () => {
      sinon.stub(serviceHelper, 'delay').callsFake(() => new Promise((resolve) => { setTimeout(resolve, 5); }));
      let applied = false;
      configFolders().callsFake(async () => [
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: applied ? 'sendreceive' : 'receiveonly' },
      ]);
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');
      adjust.onFirstCall().resolves({ status: 'error', data: { code: 'ECONNABORTED', httpStatus: null } });
      adjust.resolves({ status: 'success' });

      const change = syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive', { settleMs: 1000 });
      const next = syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] });
      await new Promise((resolve) => { setTimeout(resolve, 30); });
      sinon.assert.calledOnce(adjust);

      applied = true;
      expect(await change).to.equal(true);
      await next;
      sinon.assert.calledTwice(adjust);
      // the cover the change began runs on this test's stubs, not the next test's
      await syncthingFolderWrites.whenCovered('fluxprobe_app');
    });

    it('asks whether to abandon a type change once the folder is its turn, and writes nothing if so', async () => {
      const first = heldWrite();
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'receiveonly' },
      ]);
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');
      adjust.onFirstCall().returns(first.promise);
      adjust.resolves({ status: 'success' });
      let abandon = false;

      const earlier = syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] });
      const change = syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive', { abandonIf: () => abandon });
      await tick();
      abandon = true;
      first.answer();

      expect(await change).to.equal(false);
      await earlier;
      sinon.assert.calledOnce(adjust);
    });
  });

  describe('scanning before a type change', () => {
    it('scans before the write that changes the type', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive' },
      ]);
      const scan = sinon.stub(syncthingService, 'scanFolder').resolves();
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { scanFirst: true });

      sinon.assert.callOrder(scan, adjust);
    });

    it('makes a folder whose volume is not mounted receive, unscanned', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive' },
      ]);
      sinon.stub(syncthingService, 'scanFolder').rejects(Object.assign(new Error('not mounted'), { code: 'VOLUME_NOT_MOUNTED' }));
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      expect(await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { scanFirst: true })).to.equal(true);

      expect(adjust.firstCall.args[1].type).to.equal('receiveonly');
    });

    it('leaves the type unchanged when the scan does not finish', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive' },
      ]);
      sinon.stub(syncthingService, 'scanFolder').rejects(new Error('timeout of 600000ms exceeded'));
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      expect(await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { scanFirst: true })).to.equal(false);

      sinon.assert.notCalled(adjust);
    });

    it('lets the scan run as long as a scan of a large folder takes, not the client\'s default', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive' },
      ]);
      const scan = sinon.stub(syncthingService, 'scanFolder').resolves();
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { scanFirst: true });

      sinon.assert.calledOnceWithExactly(scan, 'fluxprobe_app', { timeoutMs: 600000 });
    });

    it('does not hold the folder\'s other writes while it scans', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive' },
      ]);
      let scanned;
      sinon.stub(syncthingService, 'scanFolder').returns(new Promise((resolve) => { scanned = resolve; }));
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      const change = syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { scanFirst: true });
      await tick();
      expect(scanned, 'fixture: the scan is in progress').to.be.a('function');
      await syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] });

      sinon.assert.calledOnceWithExactly(adjust, 'patch', { devices: [] }, 'fluxprobe_app');
      scanned();
      expect(await change).to.equal(true);
    });

    it('does not scan a folder that already has the type', async () => {
      configFolders().resolves([
        { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'receiveonly' },
      ]);
      const scan = sinon.stub(syncthingService, 'scanFolder').resolves();

      await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { scanFirst: true });

      sinon.assert.notCalled(scan);
    });
  });

  describe('covering a folder restart', () => {
    const folderOf = (type) => [{ id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type }];

    it('covers a folder it turns sending with two scans, the second once the first has answered, and returns without waiting for them', async () => {
      configFolders().resolves(folderOf('receiveonly'));
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      const first = heldWrite();
      const scan = sinon.stub(syncthingService, 'scanFolder');
      scan.onFirstCall().returns(first.promise);
      scan.resolves({ status: 'success' });
      const count = sinon.spy(fluxEventBus, 'count');

      expect(await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive')).to.equal(true);
      sinon.assert.calledOnce(scan);

      first.answer();
      await syncthingFolderWrites.whenCovered('fluxprobe_app');
      expect(scan.getCalls().map((c) => c.args[0])).to.deep.equal(['fluxprobe_app', 'fluxprobe_app']);
      sinon.assert.calledWith(count, 'syncthing:restartCover', 'fluxprobe_app', 'covered');
    });

    it('scans nothing for a folder that receives', async () => {
      configFolders().resolves(folderOf('sendreceive'));
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      const scan = sinon.stub(syncthingService, 'scanFolder').resolves({ status: 'success' });
      globalState.promotedFolderIds.add('fluxprobe_app');

      await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly');
      await syncthingFolderWrites.whenCovered('fluxprobe_app');

      sinon.assert.notCalled(scan);
    });

    it('covers any write to a sending folder, and none that pauses it', async () => {
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      const scan = sinon.stub(syncthingService, 'scanFolder').resolves({ status: 'success' });
      globalState.promotedFolderIds.add('fluxprobe_app');

      await syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] });
      await syncthingFolderWrites.whenCovered('fluxprobe_app');
      sinon.assert.calledTwice(scan);

      scan.resetHistory();
      await syncthingFolderWrites.patchFolder('fluxprobe_app', { paused: true });
      await syncthingFolderWrites.whenCovered('fluxprobe_app');
      sinon.assert.notCalled(scan);
    });

    it('covers each sending folder of a whole-folder write, and no receiving one', async () => {
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      const scan = sinon.stub(syncthingService, 'scanFolder').resolves({ status: 'success' });

      await syncthingFolderWrites.putFolders([
        { id: 'fluxsends_app', type: 'sendreceive' },
        { id: 'fluxreceives_app', type: 'receiveonly' },
      ]);
      await Promise.all(['fluxsends_app', 'fluxreceives_app'].map((id) => syncthingFolderWrites.whenCovered(id)));

      expect(scan.getCalls().map((c) => c.args[0])).to.deep.equal(['fluxsends_app', 'fluxsends_app']);
    });

    // A file written before the second scan starts is found by it, and one written
    // after is the watcher's, whatever the app does meanwhile - so nothing waits.
    it('returns from a write, and lets the next write to the folder in, while its scans still run', async () => {
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      const held = heldWrite();
      const scan = sinon.stub(syncthingService, 'scanFolder');
      scan.onFirstCall().returns(held.promise);
      scan.resolves({ status: 'success' });
      globalState.promotedFolderIds.add('fluxprobe_app');

      await syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] });
      sinon.assert.calledOnce(scan);
      await syncthingFolderWrites.patchFolder('fluxprobe_app', { type: 'receiveonly' });

      sinon.assert.calledTwice(adjust);
      expect(adjust.secondCall.args[1]).to.deep.equal({ type: 'receiveonly' });
      held.answer();
      await syncthingFolderWrites.whenCovered('fluxprobe_app');
    });

    it('runs one cover on a folder at a time, and covers restarts during it with one more', async () => {
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      const held = heldWrite();
      const scan = sinon.stub(syncthingService, 'scanFolder');
      scan.onFirstCall().returns(held.promise);
      scan.resolves({ status: 'success' });
      globalState.promotedFolderIds.add('fluxprobe_app');

      await syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] });
      await syncthingFolderWrites.patchFolder('fluxprobe_app', { label: 'one' });
      await syncthingFolderWrites.patchFolder('fluxprobe_app', { label: 'two' });
      sinon.assert.calledOnce(scan);

      held.answer();
      await syncthingFolderWrites.whenCovered('fluxprobe_app');
      expect(scan.callCount, 'two covers of two scans each').to.equal(4);
    });

    it('stands the write when a scan does not finish, and makes no second scan', async () => {
      configFolders().resolves(folderOf('receiveonly'));
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      const scan = sinon.stub(syncthingService, 'scanFolder').rejects(new Error('timeout of 600000ms exceeded'));
      const count = sinon.spy(fluxEventBus, 'count');

      expect(await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive')).to.equal(true);
      await syncthingFolderWrites.whenCovered('fluxprobe_app');

      sinon.assert.calledOnce(scan);
      sinon.assert.calledWith(count, 'syncthing:restartCover', 'fluxprobe_app', 'unfinished');
      sinon.assert.neverCalledWith(count, 'syncthing:restartCover', 'fluxprobe_app', 'covered');
    });

    it('ends a cover whose volume has gone, counting the scan it did not ask for', async () => {
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      const scan = sinon.stub(syncthingService, 'scanFolder');
      scan.onFirstCall().resolves({ status: 'success' });
      scan.rejects(Object.assign(new Error('fluxprobe_app was not scanned: its volume is not mounted'), { code: 'VOLUME_NOT_MOUNTED' }));
      const count = sinon.spy(fluxEventBus, 'count');
      globalState.promotedFolderIds.add('fluxprobe_app');

      await syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] });
      await syncthingFolderWrites.whenCovered('fluxprobe_app');

      sinon.assert.calledTwice(scan);
      sinon.assert.calledWith(count, 'syncthing:restartCover', 'fluxprobe_app', 'volumeNotMounted');
      sinon.assert.neverCalledWith(count, 'syncthing:restartCover', 'fluxprobe_app', 'unfinished');
    });

    it('covers a type change syncthing did not answer that applied later', async () => {
      const folders = configFolders();
      folders.onFirstCall().resolves(folderOf('receiveonly'));
      folders.resolves(folderOf('sendreceive'));
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'error', data: { httpStatus: null } });
      const scan = sinon.stub(syncthingService, 'scanFolder').resolves({ status: 'success' });

      expect(await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'sendreceive', { settleMs: 5000 })).to.equal(true);
      await syncthingFolderWrites.whenCovered('fluxprobe_app');

      sinon.assert.calledTwice(scan);
    });
  });

  describe('writing whole folders', () => {
    it('refuses a folder without a type, which syncthing would write as its default', async () => {
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      let refusal;
      try {
        await syncthingFolderWrites.putFolders([{ id: 'fluxprobe_app', type: 'receiveonly' }, { id: 'fluxother_app' }]);
      } catch (error) {
        refusal = error;
      }

      expect(refusal?.message).to.contain('fluxother_app');
      sinon.assert.notCalled(adjust);
    });
  });

  describe('the types it records', () => {
    // The scans that cover a type change fail, as against a syncthing that cannot be asked.
    beforeEach(() => {
      sinon.stub(syncthingService, 'scanFolder').rejects(new Error('syncthing is not asked in a unit test'));
    });

    it('publishes a folder turning writable once, and tells peers it is writable', async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

      await syncthingFolderWrites.putFolders([{ id: 'fluxprobe_app', type: 'sendreceive' }]);
      await syncthingFolderWrites.patchFolder('fluxprobe_app', { type: 'sendreceive' });

      expect(publish.getCalls().filter((c) => c.args[0] === 'syncthing:folderWritable').map((c) => c.args[1]))
        .to.deep.equal([{ folder: 'fluxprobe_app' }]);
      expect(globalState.promotedFolderIds.has('fluxprobe_app')).to.equal(true);
    });

    // A folder that sends has been seeded, and peers read that from the folder; a
    // seed mark kept past it would answer for a decision already carried out.
    it('drops this node\'s seed mark for a folder once it is writable, and keeps the others', async () => {
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      globalState.seedMarks.set('fluxprobe_app', { stage: 'decided', bytes: 0, newestModified: 0 });
      globalState.seedMarks.set('fluxother_app', { stage: 'intent', bytes: 0, newestModified: 0 });
      try {
        await syncthingFolderWrites.patchFolder('fluxprobe_app', { type: 'sendreceive' });

        expect(globalState.seedMarks.has('fluxprobe_app')).to.equal(false);
        expect(globalState.seedMarks.has('fluxother_app')).to.equal(true);
      } finally {
        globalState.seedMarks.clear();
      }
    });

    it('publishes a folder a monitor pass found writable before its writer recorded it, once', async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      globalState.promotedFolderIds = new Set(['fluxother_app']);

      syncthingFolderWrites.publishWritable(new Set(['fluxother_app', 'fluxprobe_app']));
      await syncthingFolderWrites.patchFolder('fluxprobe_app', { type: 'sendreceive' });

      expect(publish.getCalls().filter((c) => c.args[0] === 'syncthing:folderWritable').map((c) => c.args[1]))
        .to.deep.equal([{ folder: 'fluxprobe_app' }]);
    });

    it('publishes nothing for the folders the first pass after a start finds writable', () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      globalState.promotedFolderIds = null;

      syncthingFolderWrites.publishWritable(new Set(['fluxprobe_app']));

      sinon.assert.neverCalledWith(publish, 'syncthing:folderWritable');
      expect(globalState.promotedFolderIds.has('fluxprobe_app')).to.equal(true);
    });

    it('stops telling peers a folder is writable once it receives', async () => {
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      globalState.promotedFolderIds.add('fluxprobe_app');

      await syncthingFolderWrites.patchFolder('fluxprobe_app', { type: 'receiveonly' });

      expect(globalState.promotedFolderIds.has('fluxprobe_app')).to.equal(false);
    });

    it('records nothing for a write that sends no type, or that syncthing refused', async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders');
      adjust.onFirstCall().resolves({ status: 'success' });
      adjust.onSecondCall().resolves({ status: 'error', data: { httpStatus: 500 } });
      const mark = syncthingFolderWrites.mark();

      await syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] });
      await syncthingFolderWrites.patchFolder('fluxprobe_app', { type: 'sendreceive' });

      expect(syncthingFolderWrites.typesRecordedSince(mark)).to.deep.equal([]);
      sinon.assert.neverCalledWith(publish, 'syncthing:folderWritable');
    });

    it('answers the types written since a mark, and only those', async () => {
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      await syncthingFolderWrites.patchFolder('fluxprobe_app', { type: 'receiveonly' });
      const mark = syncthingFolderWrites.mark();

      await syncthingFolderWrites.patchFolder('fluxother_app', { type: 'sendreceive' });

      expect(syncthingFolderWrites.typesRecordedSince(mark)).to.deep.equal([['fluxother_app', 'sendreceive']]);
    });
  });
});

// A folder sends what its directory holds; with no volume mounted there that is
// nothing of the app's, and every file reads as deleted.
describe('a folder whose volume is not mounted', () => {
  beforeEach(mountEveryVolume);

  const folder = 'fluxapp_app';
  const path = `${appsFolder}${folder}`;
  let adjust;

  beforeEach(() => {
    volumeService.isPathMounted.withArgs(path).resolves(false);
    configFolders().resolves([{ id: folder, path, type: 'receiveonly' }]);
    adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('is not made to send', async () => {
    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(false);
    sinon.assert.notCalled(adjust);
  });

  it('is not kept sending when it already sends', async () => {
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive' }]);

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(false);
  });

  it('is still made to receive', async () => {
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive' }]);

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'receiveonly')).to.equal(true);
    sinon.assert.calledWithMatch(adjust, 'patch', { type: 'receiveonly' }, folder);
  });

  it('refuses a patch that would make it send', async () => {
    const response = await syncthingFolderWrites.patchFolder(folder, { type: 'sendreceive' });

    expect(response.status).to.equal('error');
    sinon.assert.notCalled(adjust);
  });

  it('refuses a whole-folder write that would make it send, writing nothing', async () => {
    let error = null;
    await syncthingFolderWrites.putFolders([{ id: folder, path, type: 'sendreceive' }]).catch((err) => { error = err; });

    expect(error?.message).to.include(folder);
    sinon.assert.notCalled(adjust);
  });

  it('is made to send once its volume is mounted', async () => {
    volumeService.isPathMounted.withArgs(path).resolves(true);

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(true);
    sinon.assert.calledWithMatch(adjust, 'patch', { type: 'sendreceive' }, folder);
  });
});

describe('a folder whose component an unfinished restore holds', () => {
  beforeEach(mountEveryVolume);

  const folder = 'fluxapp_app';
  const path = `${appsFolder}${folder}`;
  let adjust;

  beforeEach(() => {
    appsRuntimeState.isRestoreUnfinished.withArgs(folder).resolves(true);
    configFolders().resolves([{ id: folder, path, type: 'receiveonly' }]);
    adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('is not made to send', async () => {
    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(false);
    sinon.assert.notCalled(adjust);
  });

  it('is not kept sending when it already sends', async () => {
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive' }]);

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(false);
  });

  it('is still made to receive', async () => {
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive' }]);

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'receiveonly')).to.equal(true);
    sinon.assert.calledWithMatch(adjust, 'patch', { type: 'receiveonly' }, folder);
  });

  it('refuses a patch that would make it send', async () => {
    const response = await syncthingFolderWrites.patchFolder(folder, { type: 'sendreceive' });

    expect(response.status).to.equal('error');
    sinon.assert.notCalled(adjust);
  });

  it('refuses a whole-folder write that would make it send, writing nothing', async () => {
    let error = null;
    await syncthingFolderWrites.putFolders([{ id: folder, path, type: 'sendreceive' }]).catch((err) => { error = err; });

    expect(error?.message).to.include(folder);
    sinon.assert.notCalled(adjust);
  });

  it('is held when the record cannot be read', async () => {
    appsRuntimeState.isRestoreUnfinished.withArgs(folder).rejects(new Error('database unavailable'));

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(false);
    expect(await syncthingFolderWrites.restoreHolds(folder)).to.equal(true);
    sinon.assert.notCalled(adjust);
  });

  it('is not unpaused while it is set to send, and is while it is set to receive', async () => {
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive', paused: true }]);
    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');
    sinon.assert.notCalled(adjust);

    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: true }]);
    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');
    sinon.assert.calledOnceWithExactly(adjust, 'patch', { paused: false }, folder);
  });

  it('is not unpaused when the record cannot be read, nor when its config cannot be', async () => {
    appsRuntimeState.isRestoreUnfinished.withArgs(folder).rejects(new Error('database unavailable'));
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive', paused: true }]);
    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');

    appsRuntimeState.isRestoreUnfinished.withArgs(folder).resolves(true);
    syncthingService.getConfigFolders.rejects(new Error('syncthing unavailable'));
    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');
    sinon.assert.notCalled(adjust);
  });

  it('reads as unknown, not as clear, when the record cannot be read', async () => {
    appsRuntimeState.isRestoreUnfinished.withArgs(folder).rejects(new Error('database unavailable'));

    expect(await syncthingFolderWrites.restoreRecord(folder)).to.equal(null);
  });

  it('is made to send once the record is cleared', async () => {
    appsRuntimeState.isRestoreUnfinished.withArgs(folder).resolves(false);

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(true);
    sinon.assert.calledWithMatch(adjust, 'patch', { type: 'sendreceive' }, folder);
  });
});

describe('folderConfig', () => {
  beforeEach(mountEveryVolume);

  afterEach(() => {
    sinon.restore();
  });

  it('answers the folder syncthing holds at the app folder path', async () => {
    const folder = { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive', paused: true };
    configFolders().resolves([
      { id: 'fluxother_app', path: `${appsFolder}fluxother_app`, type: 'receiveonly' }, folder,
    ]);

    expect(await syncthingFolderWrites.folderConfig('fluxprobe_app')).to.deep.equal(folder);
  });

  it('answers null for a folder syncthing does not hold', async () => {
    configFolders().resolves([]);

    expect(await syncthingFolderWrites.folderConfig('fluxprobe_app')).to.equal(null);
  });

  it('answers null when syncthing cannot be read', async () => {
    configFolders().rejects(new Error('syncthing did not answer'));

    expect(await syncthingFolderWrites.folderConfig('fluxprobe_app')).to.equal(null);
  });
});

describe('a planned shutdown', () => {
  beforeEach(mountEveryVolume);

  let shuttingDown;

  beforeEach(() => {
    shuttingDown = sinon.stub(globalState, 'shutdownInProgress').get(() => true);
  });

  afterEach(() => {
    sinon.restore();
  });

  it('refuses a write that unpauses a folder, and sends nothing', async () => {
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    const response = await syncthingFolderWrites.patchFolder('fluxprobe_app', { paused: false });

    expect(response.status).to.equal('error');
    sinon.assert.notCalled(adjust);
  });

  it('refuses a type change that would unpause', async () => {
    configFolders().resolves([
      { id: 'fluxprobe_app', path: `${appsFolder}fluxprobe_app`, type: 'sendreceive', paused: true },
    ]);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    expect(await syncthingFolderWrites.changeSyncthingFolderType('fluxprobe_app', 'receiveonly', { unpause: true })).to.equal(false);
    sinon.assert.notCalled(adjust);
  });

  it('refuses a whole-folder write, which carries paused:false', async () => {
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    const response = await syncthingFolderWrites.putFolders([{ id: 'fluxprobe_app', type: 'receiveonly', paused: false }]);

    expect(response.status).to.equal('error');
    sinon.assert.notCalled(adjust);
  });

  it('still makes a write that pauses, or leaves the pause alone', async () => {
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.patchFolder('fluxprobe_app', { paused: true });
    await syncthingFolderWrites.patchFolder('fluxprobe_app', { devices: [] });

    sinon.assert.calledTwice(adjust);
  });

  it('unpauses as before when the node is not shutting down', async () => {
    shuttingDown.get(() => false);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.patchFolder('fluxprobe_app', { paused: false });
    await syncthingFolderWrites.putFolders([{ id: 'fluxprobe_app', type: 'receiveonly', paused: false }]);

    sinon.assert.calledTwice(adjust);
  });
});

describe('pauseAllFolders', () => {
  beforeEach(mountEveryVolume);

  afterEach(() => {
    sinon.restore();
  });

  it('pauses every folder syncthing holds, and names those it could not', async () => {
    configFolders().resolves([{ id: 'fluxa_one' }, { id: 'fluxb_two' }, { id: 'fluxc_three' }]);
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
    adjust.withArgs('patch', { paused: true }, 'fluxb_two').resolves({ status: 'error', data: { message: 'refused' } });
    adjust.withArgs('patch', { paused: true }, 'fluxc_three').rejects(new Error('no answer'));

    const result = await syncthingFolderWrites.pauseAllFolders();

    expect(result).to.deep.equal({ paused: ['fluxa_one'], failed: ['fluxb_two', 'fluxc_three'] });
    expect(adjust.getCalls().map((call) => call.args)).to.have.deep.members([
      ['patch', { paused: true }, 'fluxa_one'],
      ['patch', { paused: true }, 'fluxb_two'],
      ['patch', { paused: true }, 'fluxc_three'],
    ]);
  });
});

describe('a device added back to a folder', () => {
  const folderId = 'fluxprobe_app';
  const held = (devices) => [{ id: folderId, path: `${appsFolder}${folderId}`, devices: devices.map((deviceID) => ({ deviceID })) }];
  let pause;
  let resume;
  let publish;
  const takenOut = (device, folder = folderId) => records.set(`${folder}|${device}`, { _id: `${folder}|${device}`, folder, device });

  beforeEach(() => {
    mountEveryVolume();
    pause = sinon.stub(syncthingService, 'systemPause').resolves({});
    resume = sinon.stub(syncthingService, 'systemResume').resolves({});
    publish = sinon.stub(fluxEventBus, 'publish');
  });

  afterEach(() => {
    sinon.restore();
  });

  it('pauses and then resumes the device on a release that keeps a dropped device\'s sequence', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    const response = await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    expect(response.status).to.equal('success');
    sinon.assert.calledOnceWithExactly(pause, 'PEER');
    sinon.assert.calledOnceWithExactly(resume, 'PEER');
    sinon.assert.callOrder(pause, resume);
    sinon.assert.calledWith(publish, 'syncthing:deviceReconnected', { device: 'PEER', folders: [folderId] });
  });

  it('reconnects a device a whole-folder write adds back', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.putFolders([{ id: folderId, type: 'receiveonly', devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] }]);

    sinon.assert.calledOnceWithExactly(pause, 'PEER');
    sinon.assert.calledOnceWithExactly(resume, 'PEER');
  });

  it('reconnects nothing on a release that hears a returning device\'s whole index', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(true);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    sinon.assert.notCalled(pause);
    sinon.assert.notCalled(resume);
  });

  it('reconnects nothing when the write adds no device', async () => {
    configFolders().resolves(held(['ME', 'PEER']));
    const version = sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }] });

    sinon.assert.notCalled(version);
    sinon.assert.notCalled(pause);
  });

  it('reconnects nothing for a folder the write creates', async () => {
    configFolders().resolves([]);
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.putFolders([{ id: folderId, type: 'receiveonly', devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] }]);

    sinon.assert.notCalled(pause);
  });

  it('reconnects nothing when the write did not land', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'error', data: { message: 'refused' } });

    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    sinon.assert.notCalled(pause);
  });

  it('resumes the device when its pause failed, and the write stands', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
    pause.rejects(new Error('no answer'));

    const response = await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    expect(response.status).to.equal('success');
    sinon.assert.calledOnceWithExactly(resume, 'PEER');
    sinon.assert.neverCalledWith(publish, 'syncthing:deviceReconnected', sinon.match.any);
  });

  it('leaves the write standing when syncthing\'s version cannot be read', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').rejects(new Error('no answer'));
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    const response = await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    expect(response.status).to.equal('success');
    sinon.assert.notCalled(pause);
  });

  it('keeps the record of a device whose write did not land', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'error', data: { message: 'refused' } });

    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    expect([...records.keys()]).to.deep.equal([`${folderId}|PEER`]);
  });

  it('reconnects nothing for a device added to the folder for the first time', async () => {
    configFolders().resolves(held(['ME']));
    const version = sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    const response = await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    expect(response.status).to.equal('success');
    sinon.assert.notCalled(version);
    sinon.assert.notCalled(pause);
    sinon.assert.notCalled(resume);
  });

  it('records a device a write takes out of the folder, in the local database, before the write', async () => {
    configFolders().resolves(held(['ME', 'PEER']));
    sinon.stub(syncthingService, 'adjustConfigFolders').callsFake(async () => {
      expect([...records.keys()]).to.deep.equal([`${folderId}|PEER`]);
      return { status: 'success' };
    });

    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }] });

    expect([...records.values()].map(({ folder, device }) => `${folder} ${device}`)).to.deep.equal([`${folderId} PEER`]);
    expect(new Set(asked)).to.deep.equal(new Set([`${config.database.local.database}.syncthingdroppeddevices`]));
  });

  it('records a device a whole-folder write takes out of the folder', async () => {
    configFolders().resolves(held(['ME', 'PEER']));
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.putFolders([{ id: folderId, type: 'receiveonly', devices: [{ deviceID: 'ME' }] }]);

    expect([...records.keys()]).to.deep.equal([`${folderId}|PEER`]);
  });

  it('reconnects a device taken out of the folder by one write and added back by a later one, once', async () => {
    const folders = configFolders();
    folders.resolves(held(['ME', 'PEER']));
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }] });
    sinon.assert.notCalled(pause);

    folders.resolves(held(['ME']));
    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });
    sinon.assert.calledOnceWithExactly(pause, 'PEER');
    sinon.assert.calledOnceWithExactly(resume, 'PEER');
    expect(records.size).to.equal(0);

    // the same device taken out of a folder it was never recorded for, and added again
    folders.resolves(held(['ME']));
    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });
    sinon.assert.calledOnce(pause);
  });

  it('reconnects a device whose own config was deleted after it left the folder, when it is added back', async () => {
    const folders = configFolders();
    folders.resolves(held(['ME', 'PEER']));
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    // the monitor deletes a device only once no folder lists it: the folder write comes first
    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }] });
    // the device is deleted and later configured again outside this module; the folder holds ME alone throughout
    folders.resolves(held(['ME']));
    await syncthingFolderWrites.putFolders([{ id: folderId, type: 'receiveonly', devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] }]);

    sinon.assert.calledOnceWithExactly(pause, 'PEER');
    sinon.assert.calledOnceWithExactly(resume, 'PEER');
  });

  it('reconnects only the devices taken out, of those one write adds', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }, { deviceID: 'NEWCOMER' }] });

    sinon.assert.calledOnceWithExactly(pause, 'PEER');
    sinon.assert.calledWith(publish, 'syncthing:deviceReconnected', { device: 'PEER', folders: [folderId] });
  });

  it('ends a device\'s record when it is added back on a release that needs no reconnect', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(true);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    sinon.assert.notCalled(pause);
    expect(records.size).to.equal(0);
  });

  it('ends a device\'s record when its reconnect fails', async () => {
    configFolders().resolves(held(['ME']));
    takenOut('PEER');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
    pause.rejects(new Error('no answer'));
    resume.rejects(new Error('no answer'));

    const response = await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    expect(response.status).to.equal('success');
    expect(records.size).to.equal(0);
  });

  it('reconnects every device a write adds back when the record cannot be read', async () => {
    configFolders().resolves(held(['ME']));
    sinon.stub(recordCollection, 'find').returns({ toArray: async () => { throw new Error('no answer'); } });
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    const response = await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }, { deviceID: 'PEER' }] });

    expect(response.status).to.equal('success');
    sinon.assert.calledOnceWithExactly(pause, 'PEER');
  });

  it('makes the write when the removal cannot be recorded', async () => {
    configFolders().resolves(held(['ME', 'PEER']));
    sinon.stub(recordCollection, 'updateOne').rejects(new Error('no answer'));
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    const response = await syncthingFolderWrites.patchFolder(folderId, { devices: [{ deviceID: 'ME' }] });

    expect(response.status).to.equal('success');
    sinon.assert.calledOnceWithExactly(adjust, 'patch', { devices: [{ deviceID: 'ME' }] }, folderId);
  });

  it('ends every record of a folder it deletes, and only that folder\'s', async () => {
    takenOut('PEER');
    takenOut('OTHER');
    takenOut('PEER', 'fluxother_app');
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    await syncthingFolderWrites.deleteFolder(folderId);

    expect([...records.keys()]).to.deep.equal(['fluxother_app|PEER']);
  });

  it('keeps a folder\'s records when syncthing refuses its deletion', async () => {
    takenOut('PEER');
    sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'error', data: { message: 'refused' } });

    await syncthingFolderWrites.deleteFolder(folderId);

    expect(records.size).to.equal(1);
  });
});
