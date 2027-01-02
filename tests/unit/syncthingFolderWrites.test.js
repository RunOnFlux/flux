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
const sharedVolumes = require('../../ZelBack/src/services/appLifecycle/sharedVolumes');
const dockerService = require('../../ZelBack/src/services/dockerService');
const volumeContents = require('../../ZelBack/src/services/appMonitoring/volumeContents');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const fileMounts = require('../../ZelBack/src/services/appSystem/fileMounts');

// syncthing's folder config, one stub per test: a test sets what syncthing holds on it.
const configFolders = () => (syncthingService.getConfigFolders.restore
  ? syncthingService.getConfigFolders
  : sinon.stub(syncthingService, 'getConfigFolders'));

// The local database's record of devices taken out of folders, kept in memory.
let records;
let asked;
const recordCollection = {
  updateOne: async (filter, update) => { records.set(filter._id, { _id: filter._id, ...update.$set }); },
  find: (filter) => ({
    toArray: async () => [...records.values()]
      .filter((doc) => filter._id.$in.includes(doc._id)),
  }),
  deleteMany: async (filter) => {
    [...records.values()]
      .filter((doc) => (filter._id ? filter._id.$in.includes(doc._id) : doc.folder === filter.folder))
      .forEach((doc) => records.delete(doc._id));
  },
};

// Every app directory here has its volume mounted, every component's container runs,
// syncthing holds no folder, and no device has been taken out of a folder, unless a
// test says otherwise.
// The reconciler is asked to look at a folder's own component when the folder turns
// writable: no test here runs a reconcile.
beforeEach(() => {
  if (!sharedVolumes.recheck.restore) sinon.stub(sharedVolumes, 'recheck');
  if (!appsRuntimeState.clearComingBack.restore) sinon.stub(appsRuntimeState, 'clearComingBack').resolves();
  if (!appsRuntimeState.cameBackFromSending.restore) sinon.stub(appsRuntimeState, 'cameBackFromSending').resolves(false);
});

const mountEveryVolume = () => {
  sinon.stub(volumeService, 'isPathMounted').resolves(true);
  sinon.stub(appsRuntimeState, 'dataHold').resolves(null);
  sinon.stub(appsRuntimeState, 'recordComingBack').resolves();
  sinon.stub(dockerService, 'dockerContainerInspect').resolves({ State: { Running: true } });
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

    it('has the containers that mount a folder\'s volume looked at when the folder turns writable, by its writer or by a pass, once', async () => {
      const recheck = sinon.stub(sharedVolumes, 'recheckContainersSharing').resolves();
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      globalState.promotedFolderIds = new Set(['fluxother_app']);

      await syncthingFolderWrites.patchFolder('fluxprobe_app', { type: 'sendreceive' });
      syncthingFolderWrites.publishWritable(new Set(['fluxother_app', 'fluxprobe_app', 'fluxthird_app']));
      await syncthingFolderWrites.patchFolder('fluxthird_app', { type: 'sendreceive' });

      expect(recheck.args).to.deep.equal([['fluxprobe_app'], ['fluxthird_app']]);
      // the set holds the folder before anything is looked at
      expect(globalState.promotedFolderIds.has('fluxthird_app')).to.equal(true);
    });

    it('has nothing looked at for the folders the first pass after a start finds writable', () => {
      const recheck = sinon.stub(sharedVolumes, 'recheckContainersSharing').resolves();
      globalState.promotedFolderIds = null;

      syncthingFolderWrites.publishWritable(new Set(['fluxprobe_app']));

      sinon.assert.notCalled(recheck);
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

[['an unfinished restore holds', 'restoreUnfinished', 'a restore of its data did not finish'],
  ['whose volume lost its data holds it', 'volumeLostItsData', 'its volume holds none of its data']].forEach(([which, reason, told]) => {
  describe(`a folder whose component ${which}`, () => {
    beforeEach(mountEveryVolume);

    const folder = 'fluxapp_app';
    const path = `${appsFolder}${folder}`;
    let adjust;

    beforeEach(() => {
      appsRuntimeState.dataHold.withArgs(folder).resolves({ reason, at: 1, scanned: false });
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

    it('refuses a patch that would make it send, and says why', async () => {
      const response = await syncthingFolderWrites.patchFolder(folder, { type: 'sendreceive' });

      expect(response.status).to.equal('error');
      expect(response.data.message).to.equal(`${told}: the folder does not send`);
      expect(await syncthingFolderWrites.dataHoldReason(folder)).to.equal(reason);
      sinon.assert.notCalled(adjust);
    });

    it('refuses a whole-folder write that would make it send, writing nothing', async () => {
      let error = null;
      await syncthingFolderWrites.putFolders([{ id: folder, path, type: 'sendreceive' }]).catch((err) => { error = err; });

      expect(error?.message).to.include(folder);
      sinon.assert.notCalled(adjust);
    });

    it('is held when the record cannot be read', async () => {
      appsRuntimeState.dataHold.withArgs(folder).rejects(new Error('database unavailable'));

      expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(false);
      expect(await syncthingFolderWrites.dataMayBeHeld(folder)).to.equal(true);
      sinon.assert.notCalled(adjust);
    });

    it(`is not unpaused while it is set to send, and is while it is set to receive${reason === 'volumeLostItsData' ? ', without its own index' : ''}`, async () => {
      syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive', paused: true }]);
      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');
      sinon.assert.notCalled(adjust);

      syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: true }]);
      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');
      if (reason === 'volumeLostItsData') {
        expect(adjust.args).to.deep.equal([
          ['delete', undefined, folder],
          ['put', [{ id: folder, path, type: 'receiveonly', paused: false }]],
        ]);
      } else {
        sinon.assert.calledOnceWithExactly(adjust, 'patch', { paused: false }, folder);
      }
    });

    it('is not unpaused when the record cannot be read, nor when its config cannot be', async () => {
      appsRuntimeState.dataHold.withArgs(folder).rejects(new Error('database unavailable'));
      syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive', paused: true }]);
      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');

      appsRuntimeState.dataHold.withArgs(folder).resolves({ reason, at: 1, scanned: false });
      syncthingService.getConfigFolders.rejects(new Error('syncthing unavailable'));
      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');
      sinon.assert.notCalled(adjust);
    });

    it('reads as unknown, not as clear, when the record cannot be read', async () => {
      appsRuntimeState.dataHold.withArgs(folder).rejects(new Error('database unavailable'));

      expect(await syncthingFolderWrites.dataHoldReason(folder)).to.equal(null);
    });

    it('is made to send once the record is cleared', async () => {
      appsRuntimeState.dataHold.withArgs(folder).resolves(null);

      expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(true);
      sinon.assert.calledWithMatch(adjust, 'patch', { type: 'sendreceive' }, folder);
    });
  });
});

describe('a folder found paused', () => {
  beforeEach(mountEveryVolume);

  const folder = 'fluxjudged_app';
  const path = `${appsFolder}${folder}`;
  const NOT_FOUND = Object.assign(new Error('no such container'), { statusCode: 404 });
  let adjust;
  let holdsData;
  let record;
  let counted;

  // syncthing holds the folder paused, and this process did not pause it
  const foundPaused = (type) => syncthingService.getConfigFolders.resolves([{ id: folder, path, type, paused: true }]);
  const stopped = () => dockerService.dockerContainerInspect.withArgs(folder).resolves({ State: { Running: false } });
  // as the record does once the finding is written: held, its index still to be read
  const storesTheHold = () => record.callsFake(async (id) => {
    appsRuntimeState.dataHold.withArgs(id).resolves({
      reason: 'volumeLostItsData', at: 1, scanned: false, indexUnread: true,
    });
    return true;
  });
  const verdicts = () => counted.getCalls().filter((call) => call.args[0] === 'syncthing:pausedFolder').map((call) => call.args[2]);
  // the write that brings a folder of the given type up to have its own index read, on a
  // node whose device is ME: the marker name keeps the type it had
  // and says how the folder leaves it: `anew` where the daemon that brought it up does not
  // hear a device's whole list again
  const aloneFrom = (type, anew = false) => ({
    paused: false, type: 'receiveonly', devices: [{ deviceID: 'ME' }], markerName: `.stfolder/own-index-read/${anew ? 'anew/' : ''}${type}`,
  });
  const ALONE = aloneFrom('receiveonly');
  const ALONE_ANEW = aloneFrom('receiveonly', true);
  // a halted folder's status, as syncthing gives it: nothing of its own but what is given
  const halted = (figures = {}) => ({
    state: 'error', localFileBytes: 0, localFiles: 0, receiveOnlyChangedFiles: 0, receiveOnlyChangedDirectories: 0, receiveOnlyChangedSymlinks: 0, receiveOnlyChangedDeletes: 0, ...figures,
  });
  let ownStatus;
  let indexRead;
  let release;

  beforeEach(async () => {
    adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
    holdsData = sinon.stub(volumeContents, 'volumeHoldsData').resolves(true);
    record = sinon.stub(appsRuntimeState, 'recordVolumeLostItsData').resolves(true);
    // a folder brought up alone answers as halted, its own index listing a file with bytes
    sinon.stub(syncthingService, 'getDeviceId').resolves('ME');
    ownStatus = sinon.stub(syncthingService, 'getDbStatusInFileBytes').resolves(halted({ localFileBytes: 30, localFiles: 1 }));
    indexRead = sinon.stub(appsRuntimeState, 'recordOwnIndexRead').resolves();
    release = sinon.stub(appsRuntimeState, 'releaseDataHold').resolves('volumeLostItsData');
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(true);
    // an unpause accepted here ends what an earlier test's pause left of the folder
    configFolders().resolves([{ id: folder, path, type: 'receiveonly', paused: false }]);
    await syncthingFolderWrites.patchFolder(folder, { paused: false });
    adjust.resetHistory();
    counted = sinon.stub(fluxEventBus, 'count');
    foundPaused('receiveonly');
  });

  afterEach(() => {
    sinon.restore();
  });

  it('is unpaused as the write says while its container runs, its volume not looked at', async () => {
    foundPaused('sendreceive');
    holdsData.resolves(false);

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

    sinon.assert.calledOnceWithExactly(adjust, 'patch', { paused: false }, folder);
    sinon.assert.notCalled(holdsData);
    sinon.assert.notCalled(record);
    expect(verdicts()).to.deep.equal(['asWritten']);
  });

  it('is unpaused as the write says when its container is stopped and its volume holds data', async () => {
    foundPaused('sendreceive');
    stopped();

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

    sinon.assert.calledOnceWithExactly(holdsData, path);
    sinon.assert.notCalled(record);
    sinon.assert.calledOnceWithExactly(adjust, 'patch', { paused: false }, folder);
  });

  it('takes a component whose container the lookup does not find for one that is stopped', async () => {
    dockerService.dockerContainerInspect.withArgs(folder).rejects(Object.assign(new Error(`Container ${folder} not found`), { code: 'CONTAINER_NOT_FOUND' }));
    holdsData.resolves(false);
    storesTheHold();

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

    sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
  });

  it('takes a component with no container for one that is stopped', async () => {
    dockerService.dockerContainerInspect.withArgs(folder).rejects(NOT_FOUND);
    holdsData.resolves(false);
    storesTheHold();

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

    sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
    expect(verdicts()).to.deep.equal(['asReceiver']);
  });

  it('whose volume holds no data, its container stopped, has its data held before it is unpaused, and comes back where it receives without the index that lists data', async () => {
    stopped();
    holdsData.resolves(false);
    storesTheHold();

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

    sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
    sinon.assert.callOrder(record, adjust);
    expect(adjust.args).to.deep.equal([
      ['patch', ALONE, folder],
      ['delete', undefined, folder],
      ['put', [{
        id: folder, path, type: 'receiveonly', paused: false, markerName: '.stfolder',
      }]],
    ]);
  });

  it('whose data is held for a lost volume and which is not paused keeps its index when a write unpauses it again', async () => {
    appsRuntimeState.dataHold.withArgs(folder).resolves({ reason: 'volumeLostItsData', at: 1, scanned: false });
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: false }]);

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

    expect(adjust.args).to.deep.equal([['patch', { paused: false }, folder]]);
  });

  it('whose volume holds no data is not unpaused where it sends, and its data is held all the same', async () => {
    foundPaused('sendreceive');
    stopped();
    holdsData.resolves(false);
    storesTheHold();

    const response = await syncthingFolderWrites.patchFolder(folder, { paused: false });

    expect(response.status).to.equal('error');
    expect(response.data.message).to.include('its volume holds none of its data');
    sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
    sinon.assert.notCalled(adjust);
  });

  it('whose volume holds no data is set to receive and comes back without its own index in one write, with what the write sets', async () => {
    foundPaused('sendreceive');
    stopped();
    holdsData.resolves(false);
    storesTheHold();

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'receiveonly', { unpause: true })).to.equal(true);

    sinon.assert.callOrder(record, adjust);
    expect(adjust.args).to.deep.equal([
      ['patch', aloneFrom('sendreceive'), folder],
      ['delete', undefined, folder],
      ['put', [{
        id: folder, path, ...OWNED_FOLDER_SETTINGS, type: 'receiveonly', paused: false, markerName: '.stfolder',
      }]],
    ]);
  });

  it('stays paused while the hold on its data could not be stored', async () => {
    stopped();
    holdsData.resolves(false);
    record.resolves(false);

    const response = await syncthingFolderWrites.patchFolder(folder, { paused: false });

    expect(response.status).to.equal('error');
    expect(response.data.message).to.include('stays paused');
    sinon.assert.notCalled(adjust);
    expect(verdicts()).to.deep.equal(['wait']);
  });

  it('stays paused while docker does not say whether its container runs', async () => {
    dockerService.dockerContainerInspect.withArgs(folder).rejects(new Error('socket hang up'));

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');

    sinon.assert.notCalled(holdsData);
    sinon.assert.notCalled(record);
    sinon.assert.notCalled(adjust);
  });

  it('stays paused while whether its data is held cannot be read', async () => {
    appsRuntimeState.dataHold.withArgs(folder).rejects(new Error('database unavailable'));

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');

    sinon.assert.notCalled(dockerService.dockerContainerInspect);
    sinon.assert.notCalled(adjust);
  });

  it('whose data is already held is unpaused where it receives and not where it sends, with nothing looked at', async () => {
    appsRuntimeState.dataHold.withArgs(folder).resolves({ reason: 'restoreUnfinished', at: 1, scanned: false });

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');
    foundPaused('sendreceive');
    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');

    sinon.assert.notCalled(dockerService.dockerContainerInspect);
    sinon.assert.notCalled(holdsData);
    sinon.assert.notCalled(record);
    sinon.assert.calledOnce(adjust);
    expect(verdicts()).to.deep.equal(['asReceiver', 'asReceiver']);
  });

  it('stays paused while its volume is not mounted, which is not looked into', async () => {
    stopped();
    volumeService.isPathMounted.withArgs(path).resolves(false);

    const response = await syncthingFolderWrites.patchFolder(folder, { paused: false });

    expect(response.status).to.equal('error');
    expect(response.data.message).to.include('stays paused');
    sinon.assert.notCalled(holdsData);
    sinon.assert.notCalled(record);
    sinon.assert.notCalled(adjust);
    expect(verdicts()).to.deep.equal(['wait']);
  });

  it('is unpaused as the write says when its volume cannot be read', async () => {
    stopped();
    holdsData.resolves(null);

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

    sinon.assert.notCalled(record);
  });

  it('is judged when syncthing does not say whether it is paused', async () => {
    syncthingService.getConfigFolders.rejects(new Error('no answer'));
    stopped();
    holdsData.resolves(false);
    record.resolves(false);

    expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');

    sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
    sinon.assert.notCalled(adjust);
  });

  it('is not judged by a write that leaves its pause alone, nor is a folder that is not paused', async () => {
    stopped();
    holdsData.resolves(false);

    await syncthingFolderWrites.patchFolder(folder, { devices: [] });
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: false }]);
    await syncthingFolderWrites.patchFolder(folder, { paused: false });

    sinon.assert.notCalled(holdsData);
    sinon.assert.notCalled(record);
    expect(verdicts()).to.deep.equal([]);
  });

  describe('whose data is held by the hold that hands the copy over', () => {
    beforeEach(() => {
      appsRuntimeState.dataHold.withArgs(folder).resolves({ reason: 'handingOver', at: 1, scanned: false });
      foundPaused('sendreceive');
      stopped();
    });

    it('is looked at as one that is not held, and unpaused as a sender when its volume holds data', async () => {
      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

      sinon.assert.calledOnceWithExactly(holdsData, path);
      sinon.assert.notCalled(record);
      sinon.assert.calledOnceWithExactly(adjust, 'patch', { paused: false }, folder);
      expect(verdicts()).to.deep.equal(['asWritten']);
    });

    it('has its data held for a lost volume, and is not unpaused as a sender, when its volume holds none', async () => {
      holdsData.resolves(false);
      storesTheHold();

      const response = await syncthingFolderWrites.patchFolder(folder, { paused: false });

      sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
      expect(response.status).to.equal('error');
      expect(response.data.message).to.include('its volume holds none of its data');
      sinon.assert.notCalled(adjust);
      expect(verdicts()).to.deep.equal(['asReceiver']);
    });
  });

  describe('that this process paused', () => {
    // syncthing holds the folder unpaused until the pause written here lands
    beforeEach(async () => {
      syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive', paused: false }]);
      await syncthingFolderWrites.patchFolder(folder, { paused: true });
      adjust.resetHistory();
      foundPaused('sendreceive');
      stopped();
      holdsData.resolves(false);
      storesTheHold();
    });

    it('is unpaused as the write says whatever its volume holds, with nothing looked at', async () => {
      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

      sinon.assert.notCalled(dockerService.dockerContainerInspect);
      sinon.assert.notCalled(holdsData);
      sinon.assert.notCalled(record);
      sinon.assert.calledOnceWithExactly(adjust, 'patch', { paused: false }, folder);
      expect(verdicts()).to.deep.equal(['asWritten']);
    });

    it('is still unpaused only where it receives once its data is held', async () => {
      appsRuntimeState.dataHold.withArgs(folder).resolves({ reason: 'restoreUnfinished', at: 1, scanned: false });

      expect(await syncthingFolderWrites.judgePausedVolume(folder)).to.equal(syncthingFolderWrites.Unpause.AS_RECEIVER);
      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');
      sinon.assert.notCalled(adjust);
    });

    it('is not judged while what holds its data is held from memory alone, and is once that is stored', async () => {
      appsRuntimeState.dataHold.withArgs(folder).resolves({ reason: 'volumeLostItsData', at: 1, scanned: false });
      const stored = sinon.stub(appsRuntimeState, 'holdIsStored').withArgs(folder).returns(false);

      expect(await syncthingFolderWrites.judgePausedVolume(folder)).to.equal(syncthingFolderWrites.Unpause.WAIT);
      expect(await syncthingFolderWrites.judgePausedVolume(folder, { at: '/mnt/look/fluxjudged_app' })).to.equal(syncthingFolderWrites.Unpause.WAIT);

      stored.returns(true);
      expect(await syncthingFolderWrites.judgePausedVolume(folder)).to.equal(syncthingFolderWrites.Unpause.AS_RECEIVER);
    });

    it('is judged again when found paused after an unpause written here', async () => {
      await syncthingFolderWrites.patchFolder(folder, { paused: false });
      adjust.resetHistory();

      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');
      sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
      sinon.assert.notCalled(adjust);
    });

    it('is judged again when found paused after a whole-folder write that unpaused it', async () => {
      syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'sendreceive', paused: false }]);
      await syncthingFolderWrites.putFolders([{ id: folder, path, type: 'sendreceive', paused: false }]);
      adjust.resetHistory();
      foundPaused('sendreceive');

      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');
      sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
    });

    it('is judged again when found paused after an unpause syncthing did not answer and applied', async () => {
      sinon.stub(serviceHelper, 'delay').resolves();
      adjust.resolves({ status: 'error', data: { code: 'ECONNABORTED', httpStatus: null } });
      syncthingService.getConfigFolders.callsFake(async () => (adjust.called
        ? [{ id: folder, path, type: 'receiveonly', paused: false }]
        : [{ id: folder, path, type: 'sendreceive', paused: true }]));
      expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'receiveonly', { unpause: true, settleMs: 1000 })).to.equal(true);
      adjust.resetHistory();
      adjust.resolves({ status: 'success' });
      foundPaused('receiveonly');

      await syncthingFolderWrites.patchFolder(folder, { paused: false });

      sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
    });

    it('is judged again when found paused after the folder was deleted', async () => {
      await syncthingFolderWrites.deleteFolder(folder);
      adjust.resetHistory();

      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');
      sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
    });

    it('is judged on its volume all the same when the volume is looked at before it is mounted in place', async () => {
      const at = '/mnt/look/fluxjudged_app';

      expect(await syncthingFolderWrites.judgePausedVolume(folder, { at })).to.equal(syncthingFolderWrites.Unpause.AS_RECEIVER);

      sinon.assert.calledOnceWithExactly(holdsData, at);
      sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
    });
  });

  describe('held for a volume with no file while its index could not be read', () => {
    const devices = [{ deviceID: 'ME' }, { deviceID: 'OTHER' }];
    const held = (indexUnread) => appsRuntimeState.dataHold.withArgs(folder).resolves({
      reason: 'volumeLostItsData', at: 1, scanned: false, indexUnread,
    });
    // as syncthing holds the folder: paused, or brought up alone by a FluxOS that stopped there
    const holds = (fields) => syncthingService.getConfigFolders.resolves([{
      id: folder, path, type: 'receiveonly', devices, ...fields,
    }]);
    const alone = (fields = {}) => holds({
      devices: ALONE.devices, markerName: ALONE.markerName, paused: false, ...fields,
    });
    const outcomes = () => counted.getCalls().filter((call) => call.args[0] === 'syncthing:ownIndexRead').map((call) => call.args[2]);
    const DROPPED = [
      ['delete', undefined, folder],
      ['put', [{
        id: folder, path, type: 'receiveonly', paused: false, devices, markerName: '.stfolder',
      }]],
    ];
    const BACK = ['patch', {
      paused: false, devices, markerName: '.stfolder', type: 'receiveonly',
    }, folder];

    beforeEach(() => {
      held(true);
      holds({ paused: true });
      stopped();
      holdsData.resolves(false);
    });

    afterEach(() => {
      globalState.promotedFolderIds = null;
    });

    it('is brought up shared with no other device, under a marker name that is not there, before its own index is read', async () => {
      await syncthingFolderWrites.patchFolder(folder, { paused: false });

      expect(adjust.firstCall.args).to.deep.equal(['patch', ALONE, folder]);
      sinon.assert.callOrder(adjust, ownStatus);
    });

    it('whose own index lists data comes back without that index, with the devices it had, its hold standing as one whose index is read', async () => {
      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

      expect(adjust.args).to.deep.equal([['patch', ALONE, folder], ...DROPPED]);
      sinon.assert.calledOnceWithExactly(indexRead, folder);
      sinon.assert.callOrder(indexRead, adjust.withArgs('delete'));
      sinon.assert.notCalled(release);
      expect(outcomes()).to.deep.equal(['listsData']);
    });

    it('whose own index lists nothing is released as it stands, and given back its devices, its marker name and the type it had', async () => {
      ownStatus.resolves(halted());
      const nothingListed = () => counted.getCalls().filter((call) => call.args[0] === 'syncthing:volumeLostItsData').map((call) => call.args.slice(1));

      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

      expect(adjust.args).to.deep.equal([['patch', ALONE, folder], BACK]);
      sinon.assert.calledOnceWithExactly(release, folder);
      sinon.assert.callOrder(release, adjust.withArgs('patch', BACK[1]));
      sinon.assert.notCalled(indexRead);
      sinon.assert.calledWithExactly(appsRuntimeState.clearComingBack, folder);
      sinon.assert.calledWithExactly(sharedVolumes.recheck, folder);
      expect(outcomes()).to.deep.equal(['listsNothing']);
      expect(nothingListed()).to.deep.equal([[folder, 'nothingListed']]);
    });

    describe('whose own index lists nothing, on a syncthing that does not hear a device\'s whole list again', () => {
      let refetches;
      let publish;
      const ANEW = (type) => [
        ['delete', undefined, folder],
        ['put', [{
          id: folder, path, type, paused: false, devices, markerName: '.stfolder',
        }]],
      ];

      beforeEach(() => {
        ownStatus.resolves(halted());
        // syncthing holds the folder alone once the write that brings it up has landed
        adjust.withArgs('patch', sinon.match({ devices: ALONE.devices }), folder).callsFake(async (method, fields) => {
          alone({ markerName: fields.markerName });
          return { status: 'success' };
        });
        refetches = syncthingService.refetchesDroppedDevices.resolves(false);
        publish = sinon.stub(fluxEventBus, 'publish');
      });

      it('is removed and put back as it was when syncthing\'s folders cannot be read once it is alone', async () => {
        adjust.withArgs('patch', ALONE_ANEW, folder).callsFake(async () => {
          syncthingService.getConfigFolders.rejects(new Error('syncthing did not answer'));
          return { status: 'success' };
        });

        expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

        expect(adjust.args).to.deep.equal([['patch', ALONE_ANEW, folder], ...ANEW('receiveonly')]);
      });

      it('keeps no record of the devices it was brought up without', async () => {
        adjust.withArgs('patch', ALONE_ANEW, folder).callsFake(async () => {
          expect(records.size, 'devices recorded as taken out').to.equal(0);
          alone({ markerName: ALONE_ANEW.markerName });
          return { status: 'success' };
        });

        await syncthingFolderWrites.patchFolder(folder, { paused: false });

        sinon.assert.calledWith(adjust, 'patch', ALONE_ANEW, folder);
      });

      it('is removed and put back as it was on a syncthing that does not hear a device\'s whole list again', async () => {
        expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

        expect(adjust.args).to.deep.equal([['patch', ALONE_ANEW, folder], ...ANEW('receiveonly')]);
        sinon.assert.calledOnceWithExactly(release, folder);
        sinon.assert.callOrder(release, adjust.withArgs('delete'));
        sinon.assert.notCalled(indexRead);
        expect(outcomes()).to.deep.equal(['listsNothing']);
        sinon.assert.calledWith(publish, 'syncthing:folderPutAnew', { folder });
        sinon.assert.neverCalledWith(publish, 'syncthing:ownIndexDropped', sinon.match.any);
        sinon.assert.neverCalledWith(publish, 'syncthing:deviceReconnected', sinon.match.any);
        expect(records.size, 'devices still recorded as taken out').to.equal(0);
      });

      [['receiveonly', false], ['sendreceive', true]].forEach(([type, sent]) => {
        it(`is put back paused with the type it had (${type}), and not recorded as sending, where the read found it paused and nothing unpauses it`, async () => {
          appsRuntimeState.cameBackFromSending.withArgs(folder).resolves(sent);
          globalState.promotedFolderIds = new Set();

          expect((await syncthingFolderWrites.comeBackOnOwnIndex(folder)).status).to.equal('success');

          expect(adjust.args[2]).to.deep.equal(['put', [{
            id: folder, path, type, paused: true, devices, markerName: '.stfolder',
          }]]);
          expect(globalState.promotedFolderIds.has(folder)).to.equal(false);
        });
      });

      it('is given its devices back in one write on a syncthing that hears a device\'s whole list again', async () => {
        refetches.resolves(true);

        expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

        expect(adjust.args).to.deep.equal([['patch', ALONE, folder], BACK]);
        sinon.assert.neverCalledWith(publish, 'syncthing:folderPutAnew', sinon.match.any);
        expect(records.size, 'devices still recorded as taken out').to.equal(0);
      });

      it('is left paused and held while syncthing\'s release cannot be read', async () => {
        refetches.rejects(new Error('no answer'));

        const response = await syncthingFolderWrites.patchFolder(folder, { paused: false });

        expect(response.status).to.equal('error');
        sinon.assert.notCalled(adjust);
        sinon.assert.notCalled(release);
      });

      it('is removed and put back all the same when its syncthing hears a device\'s whole list again by then', async () => {
        adjust.withArgs('patch', ALONE_ANEW, folder).callsFake(async () => {
          alone({ markerName: ALONE_ANEW.markerName });
          refetches.resolves(true);
          return { status: 'success' };
        });

        expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

        expect(adjust.args).to.deep.equal([['patch', ALONE_ANEW, folder], ...ANEW('receiveonly')]);
      });

      it('has no memory of the folder left where the put is refused after the removal', async () => {
        adjust.withArgs('put').resolves({ status: 'error', data: { message: 'refused' } });
        globalState.promotedFolderIds = new Set([folder]);

        const response = await syncthingFolderWrites.patchFolder(folder, { paused: false });

        expect(response.status).to.equal('error');
        expect(globalState.promotedFolderIds.has(folder)).to.equal(false);
        expect(globalState.receivingFolderIds.has(folder)).to.equal(false);
      });
    });

    ['receiveOnlyChangedFiles', 'receiveOnlyChangedDirectories', 'receiveOnlyChangedSymlinks', 'receiveOnlyChangedDeletes'].forEach((figure) => {
      it(`whose own index holds no byte and counts a change of its own (${figure}) lists data`, async () => {
        ownStatus.resolves(halted({ [figure]: 2 }));

        await syncthingFolderWrites.patchFolder(folder, { paused: false });

        sinon.assert.notCalled(release);
        expect(outcomes()).to.deep.equal(['listsData']);
      });
    });

    describe('whose own index lists empty files only', () => {
      let names;
      let empty;

      beforeEach(() => {
        ownStatus.resolves(halted({ localFiles: 2 }));
        names = sinon.stub(appQueryService, 'fileMountNames').withArgs(folder).resolves(['settings.conf']);
        empty = sinon.stub(fileMounts, 'emptyFilesIndexed').resolves({ local: 2, global: 2 });
      });

      it('lists nothing when every one is a file mount\'s own', async () => {
        await syncthingFolderWrites.patchFolder(folder, { paused: false });

        sinon.assert.calledOnceWithExactly(empty, folder, ['settings.conf']);
        expect(outcomes()).to.deep.equal(['listsNothing']);
      });

      it('lists data when one is the owner\'s', async () => {
        empty.resolves({ local: 1, global: 1 });

        await syncthingFolderWrites.patchFolder(folder, { paused: false });

        expect(outcomes()).to.deep.equal(['listsData']);
      });

      it('is not read while the file mounts of its app are not known', async () => {
        names.withArgs(folder).resolves(null);

        expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');

        expect(outcomes()).to.deep.equal(['unread']);
      });
    });

    it('that does not answer as a halted folder stays alone and held, nothing dropped and nothing released', async () => {
      sinon.stub(serviceHelper, 'delay').resolves();
      ownStatus.resolves({ ...halted({ localFileBytes: 30, localFiles: 1 }), state: 'idle' });

      const response = await syncthingFolderWrites.patchFolder(folder, { paused: false });

      expect(response.status).to.equal('error');
      expect(response.data.message).to.include('could not be read');
      expect(adjust.args).to.deep.equal([['patch', ALONE, folder]]);
      sinon.assert.notCalled(release);
      sinon.assert.notCalled(indexRead);
      expect(outcomes()).to.deep.equal(['unread']);
    });

    it('whose status lacks a figure is not read', async () => {
      ownStatus.resolves({ ...halted(), receiveOnlyChangedSymlinks: undefined });

      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('error');

      expect(outcomes()).to.deep.equal(['unread']);
    });

    it('stays alone and held when its hold cannot be released', async () => {
      ownStatus.resolves(halted());
      release.rejects(new Error('database down'));
      let error = null;

      await syncthingFolderWrites.patchFolder(folder, { paused: false }).catch((err) => { error = err; });

      expect(error?.message).to.equal('database down');
      expect(adjust.args).to.deep.equal([['patch', ALONE, folder]]);
    });

    it('keeps its index when that it was read cannot be recorded', async () => {
      indexRead.rejects(new Error('database down'));
      let error = null;

      await syncthingFolderWrites.patchFolder(folder, { paused: false }).catch((err) => { error = err; });

      expect(error?.message).to.equal('database down');
      expect(adjust.args).to.deep.equal([['patch', ALONE, folder]]);
    });

    it('is not brought up over a volume that is not mounted in place', async () => {
      holds({ paused: false, markerName: ALONE.markerName, devices: ALONE.devices });
      volumeService.isPathMounted.withArgs(path).resolves(false);

      const response = await syncthingFolderWrites.finishOwnIndexRead(folder);

      expect(response.status).to.equal('error');
      sinon.assert.notCalled(adjust);
      sinon.assert.notCalled(ownStatus);
    });

    describe('and left alone by a FluxOS that stopped before it was brought back', () => {
      it('has its own index read where it stands, and comes back without it when it lists data', async () => {
        alone();

        expect((await syncthingFolderWrites.finishOwnIndexRead(folder)).status).to.equal('success');

        expect(adjust.args).to.deep.equal([
          ['delete', undefined, folder],
          ['put', [{
            id: folder, path, type: 'receiveonly', paused: false, devices: ALONE.devices, markerName: '.stfolder',
          }]],
        ]);
        sinon.assert.calledOnceWithExactly(indexRead, folder);
      });

      ['receiveonly', 'sendreceive'].forEach((type) => {
        it(`is released and set back to the type its marker name keeps (${type}), unpaused, when it lists nothing`, async () => {
          alone({ markerName: aloneFrom(type).markerName });
          ownStatus.resolves(halted());
          globalState.promotedFolderIds = new Set();

          expect((await syncthingFolderWrites.finishOwnIndexRead(folder)).status).to.equal('success');

          expect(adjust.args).to.deep.equal([['patch', { markerName: '.stfolder', type, paused: false }, folder]]);
          sinon.assert.calledOnceWithExactly(release, folder);
          expect(globalState.promotedFolderIds.has(folder), 'among the folders this node sends').to.equal(type === 'sendreceive');
        });
      });

      it('is brought up alone again when it was paused meanwhile, by the write that unpauses it', async () => {
        alone({ paused: true });

        expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

        expect(adjust.firstCall.args).to.deep.equal(['patch', ALONE, folder]);
        expect(adjust.args.slice(1).map(([method]) => method)).to.deep.equal(['delete', 'put']);
        sinon.assert.notCalled(record);
      });

      it('brought up again keeps the marker name it was first given, whatever its type now', async () => {
        alone({ paused: true, markerName: aloneFrom('sendreceive').markerName });
        ownStatus.resolves(halted());

        expect((await syncthingFolderWrites.comeBackOnOwnIndex(folder)).status).to.equal('success');

        expect(adjust.args).to.deep.equal([
          ['patch', aloneFrom('sendreceive'), folder],
          ['patch', { type: 'sendreceive', paused: false, markerName: '.stfolder' }, folder],
        ]);
      });

      it('has its index dropped, which was owed, where its hold has the index as read', async () => {
        alone();
        held(false);

        expect((await syncthingFolderWrites.finishOwnIndexRead(folder)).status).to.equal('success');

        sinon.assert.notCalled(ownStatus);
        expect(adjust.args).to.deep.equal([
          ['delete', undefined, folder],
          ['put', [{
            id: folder, path, type: 'receiveonly', paused: false, devices: ALONE.devices, markerName: '.stfolder',
          }]],
        ]);
      });

      it('is given its marker name back where nothing holds its data', async () => {
        alone();
        appsRuntimeState.dataHold.withArgs(folder).resolves(null);

        expect((await syncthingFolderWrites.finishOwnIndexRead(folder)).status).to.equal('success');

        sinon.assert.notCalled(ownStatus);
        expect(adjust.args).to.deep.equal([['patch', { markerName: '.stfolder' }, folder]]);
      });

      it('is given back the type its marker name keeps as well, where nothing holds its data and it sent', async () => {
        alone({ markerName: aloneFrom('sendreceive').markerName });
        appsRuntimeState.dataHold.withArgs(folder).resolves(null);
        globalState.promotedFolderIds = new Set();

        expect((await syncthingFolderWrites.finishOwnIndexRead(folder)).status).to.equal('success');

        sinon.assert.notCalled(ownStatus);
        expect(adjust.args).to.deep.equal([['patch', { markerName: '.stfolder', type: 'sendreceive' }, folder]]);
        expect(globalState.promotedFolderIds.has(folder), 'among the folders this node sends').to.equal(true);
      });

      it('is given its marker name back alone where it sent and its volume is not mounted in place', async () => {
        alone({ markerName: aloneFrom('sendreceive').markerName });
        appsRuntimeState.dataHold.withArgs(folder).resolves(null);
        volumeService.isPathMounted.withArgs(path).resolves(false);

        await syncthingFolderWrites.finishOwnIndexRead(folder);

        expect(adjust.args).to.deep.equal([['patch', { markerName: '.stfolder' }, folder]]);
      });

      describe('under a marker name a syncthing that does not hear a device\'s whole list again gave it', () => {
        const anew = (fields) => [
          ['delete', undefined, folder],
          ['put', [{
            id: folder, path, type: 'receiveonly', paused: false, devices: ALONE.devices, markerName: '.stfolder', ...fields,
          }]],
        ];
        let publish;

        beforeEach(() => {
          appsRuntimeState.dataHold.withArgs(folder).resolves(null);
          publish = sinon.stub(fluxEventBus, 'publish');
        });

        it('is removed and put under its marker name where nothing holds its data, with no other device named', async () => {
          alone({ markerName: ALONE_ANEW.markerName });

          expect((await syncthingFolderWrites.finishOwnIndexRead(folder)).status).to.equal('success');

          expect(adjust.args).to.deep.equal(anew());
          sinon.assert.calledWith(publish, 'syncthing:folderPutAnew', { folder });
        });

        it('is removed and put with the type its marker name keeps, where it sent', async () => {
          alone({ markerName: aloneFrom('sendreceive', true).markerName });

          expect((await syncthingFolderWrites.finishOwnIndexRead(folder)).status).to.equal('success');

          expect(adjust.args).to.deep.equal(anew({ type: 'sendreceive' }));
        });

        it('is removed and put with the devices the write names', async () => {
          alone({ markerName: ALONE_ANEW.markerName });

          expect((await syncthingFolderWrites.patchFolder(folder, { paused: false, devices })).status).to.equal('success');

          expect(adjust.args).to.deep.equal(anew({ devices }));
        });

        it('is removed before a whole-folder write that puts it paused', async () => {
          alone({ paused: true, markerName: ALONE_ANEW.markerName });
          const whole = [{
            id: folder, path, type: 'receiveonly', paused: true, devices,
          }];

          expect((await syncthingFolderWrites.putFolders(whole)).status).to.equal('success');

          expect(adjust.args).to.deep.equal([['delete', undefined, folder], ['put', whole]]);
          sinon.assert.calledWith(publish, 'syncthing:folderPutAnew', { folder });
        });

        it('is removed and put whatever release its syncthing runs by then', async () => {
          alone({ markerName: ALONE_ANEW.markerName });

          await syncthingFolderWrites.finishOwnIndexRead(folder);

          expect(adjust.args).to.deep.equal(anew());
          sinon.assert.notCalled(syncthingService.refetchesDroppedDevices);
        });

        it('found paused stays under its marker name by a write that does not unpause it', async () => {
          alone({ paused: true, markerName: ALONE_ANEW.markerName });

          await syncthingFolderWrites.finishOwnIndexRead(folder);

          expect(adjust.args).to.deep.equal([['patch', {}, folder]]);
        });
      });

      it('is not put by a whole-folder write while syncthing\'s folders cannot be read', async () => {
        syncthingService.getConfigFolders.rejects(new Error('syncthing did not answer'));
        appsRuntimeState.dataHold.withArgs(folder).resolves(null);

        const response = await syncthingFolderWrites.putFolders([{
          id: folder, path, type: 'receiveonly', paused: true, devices,
        }]);

        expect(response.status).to.equal('error');
        sinon.assert.notCalled(adjust);
      });

      it('is left as it is while its hold cannot be read', async () => {
        alone();
        appsRuntimeState.dataHold.withArgs(folder).rejects(new Error('database down'));

        expect((await syncthingFolderWrites.finishOwnIndexRead(folder)).status).to.equal('error');

        sinon.assert.notCalled(adjust);
      });

      it('goes on from where it stands in a whole-folder write that leaves it unpaused', async () => {
        alone();
        ownStatus.resolves(halted());
        const whole = [{
          id: folder, path, type: 'receiveonly', paused: false, devices,
        }];

        expect((await syncthingFolderWrites.putFolders(whole)).status).to.equal('success');

        expect(adjust.args).to.deep.equal([BACK, ['put', whole]]);
        sinon.assert.calledOnceWithExactly(release, folder);
      });
    });

    it('answers nothing, and writes nothing, for a folder that is not under the marker name of an index read', async () => {
      holds({ paused: false });

      expect(await syncthingFolderWrites.finishOwnIndexRead(folder)).to.equal(null);

      sinon.assert.notCalled(adjust);
    });

    describe('read for the monitor before it decides the folder', () => {
      it('found paused and set to send, whose index lists nothing, is released and left paused as it was typed, and is then unpaused as the write says', async () => {
        holds({ paused: true, type: 'sendreceive' });
        ownStatus.resolves(halted());

        globalState.promotedFolderIds = new Set();

        expect((await syncthingFolderWrites.comeBackOnOwnIndex(folder)).status).to.equal('success');

        expect(adjust.args).to.deep.equal([
          ['patch', aloneFrom('sendreceive'), folder],
          ['patch', {
            type: 'sendreceive', paused: true, devices, markerName: '.stfolder',
          }, folder],
        ]);
        sinon.assert.calledOnceWithExactly(release, folder);
        expect(globalState.promotedFolderIds.has(folder), 'a paused folder among those this node sends').to.equal(false);

        // nothing holds it now, and this process paused it with its index read
        appsRuntimeState.dataHold.withArgs(folder).resolves(null);
        adjust.resetHistory();
        holdsData.resetHistory();
        expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

        expect(adjust.args).to.deep.equal([['patch', { paused: false }, folder]]);
        sinon.assert.notCalled(holdsData);
        sinon.assert.notCalled(record);
      });

      it('set to receive only because its volume was away, whose index lists nothing, is set back to send', async () => {
        holds({ paused: true, type: 'receiveonly' });
        ownStatus.resolves(halted());
        appsRuntimeState.cameBackFromSending.withArgs(folder).resolves(true);

        const answer = await syncthingFolderWrites.comeBackOnOwnIndex(folder);

        expect(answer).to.include({ status: 'success', ownIndex: syncthingFolderWrites.OwnIndex.NOTHING });
        expect(adjust.args[0], 'brought up under the name that keeps the type it sent with').to.deep.equal(['patch', aloneFrom('sendreceive'), folder]);
        expect(adjust.args[1]).to.deep.equal(['patch', {
          type: 'sendreceive', paused: true, devices, markerName: '.stfolder',
        }, folder]);
        sinon.assert.callOrder(appsRuntimeState.cameBackFromSending, release, appsRuntimeState.clearComingBack);
      });

      it('that received before stays a receiver', async () => {
        holds({ paused: true, type: 'receiveonly' });
        ownStatus.resolves(halted());

        await syncthingFolderWrites.comeBackOnOwnIndex(folder);

        expect(adjust.args[0]).to.deep.equal(['patch', aloneFrom('receiveonly'), folder]);
        expect(adjust.args[1][1]).to.include({ type: 'receiveonly', paused: true });
      });

      it('is left paused and held while whether it sent before its volume went away cannot be read', async () => {
        holds({ paused: true, type: 'receiveonly' });
        appsRuntimeState.cameBackFromSending.withArgs(folder).rejects(new Error('database down'));

        const answer = await syncthingFolderWrites.comeBackOnOwnIndex(folder);

        expect(answer.status).to.equal('error');
        sinon.assert.notCalled(adjust);
        sinon.assert.notCalled(release);
      });

      it('whose index lists data comes back without it, unpaused and receiving', async () => {
        holds({ paused: true, type: 'sendreceive' });

        const answer = await syncthingFolderWrites.comeBackOnOwnIndex(folder);

        expect(answer).to.include({ status: 'success', ownIndex: syncthingFolderWrites.OwnIndex.DATA });

        expect(adjust.args.map(([method]) => method)).to.deep.equal(['patch', 'delete', 'put']);
        expect(adjust.args[2][1][0]).to.include({ type: 'receiveonly', paused: false, markerName: '.stfolder' });
      });

      it('answers nothing, and writes nothing, where the hold has its index as read, or nothing is held', async () => {
        held(false);
        expect(await syncthingFolderWrites.comeBackOnOwnIndex(folder)).to.equal(null);
        appsRuntimeState.dataHold.withArgs(folder).resolves(null);
        expect(await syncthingFolderWrites.comeBackOnOwnIndex(folder)).to.equal(null);

        sinon.assert.notCalled(adjust);
      });

      it('refuses while the hold, or the folder, cannot be read', async () => {
        syncthingService.getConfigFolders.rejects(new Error('no answer'));
        expect((await syncthingFolderWrites.comeBackOnOwnIndex(folder)).status).to.equal('error');
        appsRuntimeState.dataHold.withArgs(folder).rejects(new Error('database down'));
        expect((await syncthingFolderWrites.comeBackOnOwnIndex(folder)).status).to.equal('error');

        sinon.assert.notCalled(adjust);
      });
    });

    it('says which folders are under the marker name of an index read', () => {
      expect(syncthingFolderWrites.awaitsOwnIndexRead({ id: folder, markerName: aloneFrom('sendreceive').markerName })).to.equal(true);
      expect(syncthingFolderWrites.awaitsOwnIndexRead({ id: folder, markerName: ALONE.markerName })).to.equal(true);
      expect(syncthingFolderWrites.awaitsOwnIndexRead({ id: folder, markerName: '.stfolder' })).to.equal(false);
      expect(syncthingFolderWrites.awaitsOwnIndexRead({ id: folder })).to.equal(false);
      expect(syncthingFolderWrites.awaitsOwnIndexRead(null)).to.equal(false);
    });
  });

  describe('asked of a volume before it is mounted in place', () => {
    const at = '/mnt/look/fluxjudged_app';

    it('looks at the volume where it is mounted', async () => {
      stopped();
      holdsData.withArgs(at).resolves(false);
      storesTheHold();

      expect(await syncthingFolderWrites.judgePausedVolume(folder, { at })).to.equal(syncthingFolderWrites.Unpause.AS_RECEIVER);

      sinon.assert.calledWithExactly(volumeService.isPathMounted, at);
      sinon.assert.calledOnceWithExactly(holdsData, at);
    });

    it('answers as the write says for a volume that holds data there', async () => {
      stopped();
      holdsData.withArgs(path).resolves(false);
      holdsData.withArgs(at).resolves(true);

      expect(await syncthingFolderWrites.judgePausedVolume(folder, { at })).to.equal(syncthingFolderWrites.Unpause.AS_WRITTEN);
      sinon.assert.notCalled(record);
    });
  });

  describe('in a whole-folder write', () => {
    const whole = (type) => [{ id: folder, path, type, paused: false }];

    it('is written as the write says when its volume holds data', async () => {
      foundPaused('sendreceive');
      stopped();

      expect((await syncthingFolderWrites.putFolders(whole('sendreceive'))).status).to.equal('success');
      sinon.assert.calledOnce(adjust);
    });

    it('whose volume holds no data has its data held and is written where the write has it receive', async () => {
      foundPaused('sendreceive');
      stopped();
      holdsData.resolves(false);
      storesTheHold();

      expect((await syncthingFolderWrites.putFolders(whole('receiveonly'))).status).to.equal('success');

      sinon.assert.callOrder(record, adjust);
    });

    it('whose volume holds no data and whose index lists data is removed before the write puts it back, so it comes back without that index', async () => {
      foundPaused('sendreceive');
      stopped();
      holdsData.resolves(false);
      storesTheHold();
      const dropped = [];
      sinon.stub(fluxEventBus, 'publish').callsFake((name, data) => { if (name === 'syncthing:ownIndexDropped') dropped.push(data.folder); });

      expect((await syncthingFolderWrites.putFolders(whole('receiveonly'))).status).to.equal('success');

      expect(adjust.args).to.deep.equal([
        ['patch', aloneFrom('sendreceive'), folder],
        ['delete', undefined, folder],
        ['put', [{
          id: folder, path, type: 'receiveonly', paused: false, markerName: '.stfolder',
        }]],
        ['put', whole('receiveonly')],
      ]);
      expect(dropped).to.deep.equal([folder]);
    });

    it('whose volume holds no data and whose index lists nothing has its hold released, and is written as the write has it', async () => {
      foundPaused('receiveonly');
      stopped();
      holdsData.resolves(false);
      storesTheHold();
      ownStatus.resolves(halted());
      const devices = [{ deviceID: 'ME' }, { deviceID: 'OTHER' }];

      expect((await syncthingFolderWrites.putFolders([{ ...whole('receiveonly')[0], devices }])).status).to.equal('success');

      sinon.assert.calledOnceWithExactly(release, folder);
      sinon.assert.notCalled(indexRead);
      expect(adjust.args).to.deep.equal([
        ['patch', ALONE, folder],
        ['patch', {
          devices, markerName: '.stfolder', type: 'receiveonly', paused: true,
        }, folder],
        ['put', [{ ...whole('receiveonly')[0], devices }]],
      ]);
    });

    it('whose data is held for a lost volume and which is not paused keeps its index in the write', async () => {
      appsRuntimeState.dataHold.withArgs(folder).resolves({ reason: 'volumeLostItsData', at: 1, scanned: false });
      syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: false }]);

      expect((await syncthingFolderWrites.putFolders(whole('receiveonly'))).status).to.equal('success');

      expect(adjust.args).to.deep.equal([['put', whole('receiveonly')]]);
    });

    it('whose removal syncthing refuses is not written', async () => {
      foundPaused('receiveonly');
      stopped();
      holdsData.resolves(false);
      storesTheHold();
      adjust.withArgs('delete').resolves({ status: 'error', data: { message: 'refused' } });

      expect((await syncthingFolderWrites.putFolders(whole('receiveonly'))).status).to.equal('error');

      expect(adjust.args).to.deep.equal([['patch', ALONE, folder], ['delete', undefined, folder]]);
    });

    it('whose volume holds no data fails the write that would have it send, writing nothing', async () => {
      foundPaused('sendreceive');
      stopped();
      holdsData.resolves(false);
      storesTheHold();
      let error = null;

      await syncthingFolderWrites.putFolders(whole('sendreceive')).catch((err) => { error = err; });

      expect(error?.message).to.include('would send what may not be sent').and.to.include(folder);
      sinon.assert.calledOnceWithExactly(record, folder, { indexUnread: true });
      sinon.assert.notCalled(adjust);
    });

    it('that is not judged fails the write, writing nothing', async () => {
      dockerService.dockerContainerInspect.withArgs(folder).rejects(new Error('socket hang up'));
      let error = null;

      await syncthingFolderWrites.putFolders(whole('receiveonly')).catch((err) => { error = err; });

      expect(error?.message).to.include('not yet judged').and.to.include(folder);
      sinon.assert.notCalled(adjust);
    });

    it('is judged when syncthing does not say which folders are paused', async () => {
      syncthingService.getConfigFolders.rejects(new Error('no answer'));
      dockerService.dockerContainerInspect.withArgs(folder).rejects(new Error('socket hang up'));
      let error = null;

      await syncthingFolderWrites.putFolders(whole('receiveonly')).catch((err) => { error = err; });

      expect(error?.message).to.include('not yet judged');
    });

    it('is not judged when syncthing does not hold the folder, or holds it unpaused', async () => {
      stopped();
      holdsData.resolves(false);
      syncthingService.getConfigFolders.resolves([]);
      await syncthingFolderWrites.putFolders(whole('receiveonly'));
      syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: false }]);
      await syncthingFolderWrites.putFolders(whole('receiveonly'));

      sinon.assert.notCalled(holdsData);
      sinon.assert.notCalled(record);
      sinon.assert.calledTwice(adjust);
    });
  });
});

describe('a folder whose volume has gone away', () => {
  beforeEach(mountEveryVolume);
  afterEach(() => {
    sinon.restore();
    globalState.receiveOnlySyncthingAppsCache.clear();
  });

  const folder = 'fluxaway_app';
  const path = `${appsFolder}${folder}`;
  let adjust;

  beforeEach(() => {
    adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
    configFolders().resolves([{ id: folder, path, type: 'sendreceive', paused: false }]);
  });

  it('is set to receive and paused in one write', async () => {
    expect((await syncthingFolderWrites.pauseForVolumeAway(folder)).status).to.equal('success');

    expect(adjust.args).to.deep.equal([['patch', { type: 'receiveonly', paused: true }, folder]]);
  });

  it('has its coming back stored with the component\'s state, as a copy that sent until then', async () => {
    await syncthingFolderWrites.pauseForVolumeAway(folder);

    sinon.assert.calledOnceWithExactly(appsRuntimeState.recordComingBack, folder, { fromSending: true });
  });

  it('that received already is stored as a copy that did not send', async () => {
    configFolders().resolves([{ id: folder, path, type: 'receiveonly', paused: false }]);

    await syncthingFolderWrites.pauseForVolumeAway(folder);

    sinon.assert.calledOnceWithExactly(appsRuntimeState.recordComingBack, folder, { fromSending: false });
  });

  it('is paused and recorded all the same when its coming back cannot be stored', async () => {
    appsRuntimeState.recordComingBack.rejects(new Error('connection pool closed'));

    expect((await syncthingFolderWrites.pauseForVolumeAway(folder)).status).to.equal('success');
    expect(globalState.receiveOnlySyncthingAppsCache.get(folder)).to.deep.equal({ numberOfExecutions: 0, heldWhileSending: true });
  });

  it('stores nothing of a pause syncthing refused', async () => {
    adjust.resolves({ status: 'error', data: { message: 'refused' } });

    await syncthingFolderWrites.pauseForVolumeAway(folder);

    sinon.assert.notCalled(appsRuntimeState.recordComingBack);
  });

  it('is no longer stored as coming back once its folder is written to send', async () => {
    await syncthingFolderWrites.pauseForVolumeAway(folder);
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: false }]);
    sinon.assert.notCalled(appsRuntimeState.clearComingBack);

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(true);

    sinon.assert.calledOnceWithExactly(appsRuntimeState.clearComingBack, folder);
  });

  it('is among the folders that receive until it is written to send, and its own component is then looked at again', async () => {
    await syncthingFolderWrites.pauseForVolumeAway(folder);
    expect(globalState.receivingFolderIds.has(folder)).to.equal(true);
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: false }]);
    sharedVolumes.recheck.resetHistory();

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(true);

    expect(globalState.receivingFolderIds.has(folder)).to.equal(false);
    sinon.assert.calledWith(sharedVolumes.recheck, folder);
  });

  it('is no longer among the folders that receive once syncthing has had it removed', async () => {
    await syncthingFolderWrites.pauseForVolumeAway(folder);
    syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: true }]);

    expect((await syncthingFolderWrites.dropOwnIndex(folder)).status).to.equal('success');
    // put back a receiver by the drop: recorded again by that write
    expect(globalState.receivingFolderIds.has(folder)).to.equal(true);

    adjust.withArgs('put').resolves({ status: 'error', data: { message: 'refused' } });
    await syncthingFolderWrites.dropOwnIndex(folder);
    expect(globalState.receivingFolderIds.has(folder), 'removed, and not put back').to.equal(false);
  });

  // An r: component runs while its folder sends, so what a copy paused while it was sending has
  // changed is its app's. The record the pause writes says which it was.
  describe('its record as coming back', () => {
    const recorded = async ({ type, record }) => {
      syncthingService.getConfigFolders.resolves([{ id: folder, path, type, paused: false }]);
      if (record) globalState.receiveOnlySyncthingAppsCache.set(folder, record);
      await syncthingFolderWrites.pauseForVolumeAway(folder);
      return globalState.receiveOnlySyncthingAppsCache.get(folder);
    };

    it('starts from the beginning, whatever it had reached, and says a folder that was sending was', async () => {
      expect(await recorded({ type: 'sendreceive', record: { numberOfExecutions: 9, nudgeCount: 2 } })).to.deep.equal({ numberOfExecutions: 0, heldWhileSending: true });
    });

    it('says a folder that was receiving was not', async () => {
      expect(await recorded({ type: 'receiveonly', record: { restarted: false, numberOfExecutions: 3 } })).to.deep.equal({ numberOfExecutions: 0, heldWhileSending: false });
    });

    it('keeps what it said of a folder paused again while it still receives', async () => {
      expect(await recorded({ type: 'receiveonly', record: { numberOfExecutions: 2, heldWhileSending: true } })).to.deep.equal({ numberOfExecutions: 0, heldWhileSending: true });
    });

    it('takes a copy that was promoted, and is found receiving, as one that was sending', async () => {
      expect(await recorded({ type: 'receiveonly', record: { restarted: true } })).to.deep.equal({ numberOfExecutions: 0, heldWhileSending: true });
    });

    it('says a folder whose type cannot be read was not sending, unless its record says so', async () => {
      syncthingService.getConfigFolders.rejects(new Error('socket hang up'));
      await syncthingFolderWrites.pauseForVolumeAway(folder);
      expect(globalState.receiveOnlySyncthingAppsCache.get(folder)).to.deep.equal({ numberOfExecutions: 0, heldWhileSending: false });
    });
  });

  it('is no longer among the folders this node tells its peers it sends', async () => {
    globalState.promotedFolderIds = new Set([folder]);

    await syncthingFolderWrites.pauseForVolumeAway(folder);

    expect([...globalState.promotedFolderIds]).to.deep.equal([]);
    globalState.promotedFolderIds = null;
  });

  it('is paused all the same when syncthing\'s folders cannot be read', async () => {
    syncthingService.getConfigFolders.rejects(new Error('socket hang up'));

    expect((await syncthingFolderWrites.pauseForVolumeAway(folder)).status).to.equal('success');
    sinon.assert.calledOnce(adjust);
  });

  it('keeps the record it had when syncthing refuses the write', async () => {
    globalState.receiveOnlySyncthingAppsCache.set(folder, { numberOfExecutions: 9, restarted: true });
    adjust.resolves({ status: 'error', data: { code: 'ERR_BAD_REQUEST' } });

    expect((await syncthingFolderWrites.pauseForVolumeAway(folder)).status).to.equal('error');
    expect(globalState.receiveOnlySyncthingAppsCache.get(folder)).to.deep.equal({ numberOfExecutions: 9, restarted: true });
  });

  describe('once paused', () => {
    beforeEach(async () => {
      await syncthingFolderWrites.pauseForVolumeAway(folder);
      adjust.resetHistory();
      syncthingService.getConfigFolders.resolves([{ id: folder, path, type: 'receiveonly', paused: true }]);
      dockerService.dockerContainerInspect.withArgs(folder).resolves({ State: { Running: false } });
    });

    it('stays paused while its volume is not mounted', async () => {
      volumeService.isPathMounted.withArgs(path).resolves(false);

      const response = await syncthingFolderWrites.patchFolder(folder, { paused: false });

      expect(response.status).to.equal('error');
      expect(response.data.message).to.include('stays paused');
      sinon.assert.notCalled(adjust);
    });

    it('is not taken for a pause of this process\'s own: its volume is looked at before it is unpaused', async () => {
      const holdsData = sinon.stub(volumeContents, 'volumeHoldsData').resolves(true);

      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

      sinon.assert.calledOnceWithExactly(holdsData, path);
      expect(adjust.args).to.deep.equal([['patch', { paused: false }, folder]]);
    });

    it('whose volume is back without its data is held, and comes back without the index that lists it', async () => {
      sinon.stub(volumeContents, 'volumeHoldsData').resolves(false);
      const record = sinon.stub(appsRuntimeState, 'recordVolumeLostItsData').callsFake(async (id) => {
        appsRuntimeState.dataHold.withArgs(id).resolves({
          reason: 'volumeLostItsData', at: 1, scanned: false, indexUnread: true,
        });
        return true;
      });
      sinon.stub(syncthingService, 'getDeviceId').resolves('ME');
      sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(true);
      sinon.stub(syncthingService, 'getDbStatusInFileBytes').resolves({
        state: 'error', localFileBytes: 30, localFiles: 1, receiveOnlyChangedFiles: 0, receiveOnlyChangedDirectories: 0, receiveOnlyChangedSymlinks: 0, receiveOnlyChangedDeletes: 0,
      });
      sinon.stub(appsRuntimeState, 'recordOwnIndexRead').resolves();

      expect((await syncthingFolderWrites.patchFolder(folder, { paused: false })).status).to.equal('success');

      sinon.assert.callOrder(record, adjust);
      expect(adjust.args.map(([method]) => method)).to.deep.equal(['patch', 'delete', 'put']);
      expect(adjust.args[2][1]).to.deep.equal([{
        id: folder, path, type: 'receiveonly', paused: false, markerName: '.stfolder',
      }]);
    });
  });
});

describe('dropping a folder\'s own index', () => {
  beforeEach(mountEveryVolume);
  afterEach(() => sinon.restore());

  const folder = 'fluxlost_app';
  const path = `${appsFolder}${folder}`;
  const held = { id: folder, path, type: 'sendreceive', paused: false, devices: [{ deviceID: 'PEER' }], rescanIntervalS: 900 };
  let adjust;
  let published;

  beforeEach(() => {
    adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
    configFolders().resolves([held]);
    published = [];
    sinon.stub(fluxEventBus, 'publish').callsFake((name, data) => published.push([name, data]));
  });

  it('removes the folder and puts it back a receiver that is not paused, with the config it had', async () => {
    expect((await syncthingFolderWrites.dropOwnIndex(folder)).status).to.equal('success');

    expect(adjust.args).to.deep.equal([
      ['delete', undefined, folder],
      ['put', [{ ...held, type: 'receiveonly', paused: false }]],
    ]);
    expect(published).to.deep.include(['syncthing:ownIndexDropped', { folder }]);
  });

  it('puts a paused folder back not paused', async () => {
    syncthingService.getConfigFolders.resolves([{ ...held, type: 'receiveonly', paused: true }]);

    await syncthingFolderWrites.dropOwnIndex(folder);

    expect(adjust.secondCall.args[1][0]).to.include({ type: 'receiveonly', paused: false });
  });

  it('takes the folder out of those this node tells its peers it sends', async () => {
    globalState.promotedFolderIds = new Set([folder]);

    await syncthingFolderWrites.dropOwnIndex(folder);

    expect([...globalState.promotedFolderIds]).to.deep.equal([]);
    globalState.promotedFolderIds = null;
  });

  it('is refused over a volume that is not mounted, and writes nothing', async () => {
    volumeService.isPathMounted.withArgs(path).resolves(false);

    const response = await syncthingFolderWrites.dropOwnIndex(folder);

    expect(response.status).to.equal('error');
    expect(response.data.message).to.include('its index is kept');
    sinon.assert.notCalled(adjust);
  });

  it('is refused during a planned shutdown, and writes nothing', async () => {
    sinon.stub(globalState, 'shutdownInProgress').get(() => true);

    expect((await syncthingFolderWrites.dropOwnIndex(folder)).status).to.equal('error');
    sinon.assert.notCalled(adjust);
  });

  it('is refused when the folder cannot be read from syncthing, and writes nothing', async () => {
    syncthingService.getConfigFolders.rejects(new Error('socket hang up'));

    expect((await syncthingFolderWrites.dropOwnIndex(folder)).status).to.equal('error');
    sinon.assert.notCalled(adjust);
  });

  it('puts nothing back when syncthing refuses the removal', async () => {
    adjust.withArgs('delete').resolves({ status: 'error', data: { message: 'refused' } });

    expect((await syncthingFolderWrites.dropOwnIndex(folder)).status).to.equal('error');
    expect(adjust.args).to.deep.equal([['delete', undefined, folder]]);
    expect(published).to.deep.equal([]);
  });

  it('answers the failure, and says nothing was dropped, when the folder is not put back', async () => {
    adjust.withArgs('put').resolves({ status: 'error', data: { message: 'refused' } });

    expect((await syncthingFolderWrites.dropOwnIndex(folder)).status).to.equal('error');
    expect(published).to.deep.equal([]);
  });

  it('waits for a write already queued for the folder', async () => {
    const order = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const first = syncthingFolderWrites.exclusive([folder], async () => {
      await gate;
      order.push('first');
    });
    const drop = syncthingFolderWrites.dropOwnIndex(folder).then(() => order.push('drop'));
    await new Promise((resolve) => { setImmediate(resolve); });
    sinon.assert.notCalled(adjust);
    release();
    await Promise.all([first, drop]);

    expect(order).to.deep.equal(['first', 'drop']);
  });

  // What is owed outlives a test, so each case has a folder of its own.
  describe('and what is owed of it', () => {
    const lost = (name) => {
      const id = `fluxowed${name}_app`;
      const config = { ...held, id, path: `${appsFolder}${id}` };
      syncthingService.getConfigFolders.resolves([config]);
      return config;
    };

    it('is owed while the drop is refused, and no longer once a later one lands', async () => {
      const { id, path: volume } = lost('refused');
      volumeService.isPathMounted.withArgs(volume).resolves(false);

      await syncthingFolderWrites.dropOwnIndex(id);
      expect(syncthingFolderWrites.owesIndexDrop(id), 'after the refusal').to.equal(true);

      volumeService.isPathMounted.withArgs(volume).resolves(true);
      await syncthingFolderWrites.dropOwnIndex(id);
      expect(syncthingFolderWrites.owesIndexDrop(id), 'after the drop').to.equal(false);
    });

    it('is owed while syncthing refuses the removal', async () => {
      const { id } = lost('notremoved');
      adjust.withArgs('delete').resolves({ status: 'error', data: { message: 'refused' } });

      await syncthingFolderWrites.dropOwnIndex(id);

      expect(syncthingFolderWrites.owesIndexDrop(id)).to.equal(true);
    });

    it('is not owed once syncthing removed the folder, put back or not', async () => {
      const { id } = lost('notputback');
      adjust.withArgs('put').resolves({ status: 'error', data: { message: 'refused' } });

      expect((await syncthingFolderWrites.dropOwnIndex(id)).status).to.equal('error');

      expect(syncthingFolderWrites.owesIndexDrop(id)).to.equal(false);
    });

    it('is owed to a caller that says so, until the folder is removed', async () => {
      const { id } = lost('said');
      expect(syncthingFolderWrites.owesIndexDrop(id), 'before').to.equal(false);

      syncthingFolderWrites.oweIndexDrop(id);
      expect(syncthingFolderWrites.owesIndexDrop(id), 'once said').to.equal(true);

      await syncthingFolderWrites.deleteFolder(id);
      expect(syncthingFolderWrites.owesIndexDrop(id), 'once removed').to.equal(false);
    });

    it('is not owed once the write that unpauses the held folder has dropped it', async () => {
      const config = lost('unpaused');
      syncthingService.getConfigFolders.resolves([{ ...config, type: 'receiveonly', paused: true }]);
      appsRuntimeState.dataHold.withArgs(config.id).resolves({ reason: 'volumeLostItsData', at: 1, scanned: false });
      syncthingFolderWrites.oweIndexDrop(config.id);

      expect((await syncthingFolderWrites.patchFolder(config.id, { paused: false })).status).to.equal('success');

      expect(adjust.args.map(([method]) => method)).to.deep.equal(['delete', 'put']);
      expect(syncthingFolderWrites.owesIndexDrop(config.id)).to.equal(false);
    });

    it('is not owed once a whole-folder write that unpauses the held folder has dropped it', async () => {
      const config = lost('written');
      syncthingService.getConfigFolders.resolves([{ ...config, type: 'receiveonly', paused: true }]);
      appsRuntimeState.dataHold.withArgs(config.id).resolves({ reason: 'volumeLostItsData', at: 1, scanned: false });
      syncthingFolderWrites.oweIndexDrop(config.id);

      const written = { ...config, type: 'receiveonly', paused: false };
      expect((await syncthingFolderWrites.putFolders([written])).status).to.equal('success');

      expect(adjust.args.map(([method]) => method)).to.deep.equal(['delete', 'put']);
      expect(syncthingFolderWrites.owesIndexDrop(config.id)).to.equal(false);
    });
  });
});

describe('a folder whose component is being handed over', () => {
  beforeEach(mountEveryVolume);

  const folder = 'fluxapp_app';
  const path = `${appsFolder}${folder}`;
  let adjust;

  beforeEach(() => {
    appsRuntimeState.dataHold.withArgs(folder).resolves({ reason: 'handingOver', at: 1, scanned: false });
    configFolders().resolves([{ id: folder, path, type: 'receiveonly' }]);
    adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('is made to send by a type change, a patch and a whole-folder write', async () => {
    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(true);
    expect((await syncthingFolderWrites.patchFolder(folder, { type: 'sendreceive' })).status).to.equal('success');
    expect((await syncthingFolderWrites.putFolders([{ id: folder, path, type: 'sendreceive' }])).status).to.equal('success');

    sinon.assert.calledThrice(adjust);
  });

  it('is still not made to send while its volume is not mounted', async () => {
    volumeService.isPathMounted.withArgs(path).resolves(false);

    expect(await syncthingFolderWrites.changeSyncthingFolderType(folder, 'sendreceive')).to.equal(false);
    sinon.assert.notCalled(adjust);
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

  it('adds the device and reconnects it while the record of devices taken out cannot be read', async () => {
    configFolders().resolves(held(['ME']));
    sinon.stub(recordCollection, 'find').returns({ toArray: async () => { throw new Error('no answer'); } });
    sinon.stub(syncthingService, 'refetchesDroppedDevices').resolves(false);
    const devices = [{ deviceID: 'ME' }, { deviceID: 'PEER' }];
    const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });

    const response = await syncthingFolderWrites.patchFolder(folderId, { devices });

    expect(response.status).to.equal('success');
    expect(adjust.args).to.deep.equal([['patch', { devices }, folderId]]);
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
