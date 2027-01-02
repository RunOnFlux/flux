// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const { globalState } = require('./fixtures/globalState');
const { syncthingIgnoreLines } = require('../../ZelBack/src/services/appSystem/volumeReservedNames');
const proxyquire = require('proxyquire').noCallThru();
const { makePeerIdentityDouble } = require('./peerIdentityTestDouble');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');

// Create mocks for dependencies
const syncthingServiceMock = {
  getDbStatus: sinon.stub(),
  scanFolder: sinon.stub().resolves(),
  eachDbLocalChanged: sinon.stub(),
  getDbLocalChanged: sinon.stub(),
  getDbFile: sinon.stub(),
  systemRestart: sinon.stub(),
  getConfig: sinon.stub(),
  getDbCompletion: sinon.stub(),
  // findSyncedPeer asks for this node's own device so it can skip it: every
  // folder's device list begins with the local device, and its copy trivially
  // reports 100% complete.
  getDeviceId: sinon.stub().resolves('LOCAL-DEVICE'),
  getConfigDevices: sinon.stub(),
  getConfigFolders: sinon.stub(),
  dbRevert: sinon.stub(),
  getDeviceStats: sinon.stub(),
  getSystemStatus: sinon.stub(),
  systemPause: sinon.stub(),
  systemResume: sinon.stub(),
  // The release this node's syncthing reports. The counts the stubs above return
  // are corrected for it by syncthingService's own functions, as the real reads are.
  syncthingVersion: 'v2.1.5',
  async getDbStatusInFileBytes(folder) {
    const entry = syncthingService.nonFileEntryBytesForVersion(this.syncthingVersion);
    return syncthingService.statusInFileBytes(await this.getDbStatus(folder), entry);
  },
};

// The device cache the veto reads, owned by this suite and cleared between
// tests so one test's entries decide only its own election.
const globalStateMock = globalState;

const dockerServiceMock = {
  dockerContainerInspect: sinon.stub(),
  appDockerStart: sinon.stub(),
  getAppIdentifier: sinon.stub(),
  getBaseAppName: (id) => id.replace(/^(flux|zel)/, ''),
};

const serviceHelperMock = {
  delay: sinon.stub().resolves(),
  runCommand: sinon.stub().resolves({ error: null, stdout: '', stderr: '' }),
};

const volumeServiceMock = {
  isPathMounted: sinon.stub(),
  ensureAppVolumeMounted: sinon.stub(),
};

const fsMock = {
  promises: {
    stat: sinon.stub(),
    readdir: sinon.stub(),
  },
};

const appTamperingDetectionServiceMock = {
  recordEvent: sinon.stub().resolves(),
};

const appReconcilerMock = {
  setControllerDesired: sinon.stub(),
  enqueue: sinon.stub(),
  hasControllerOpinion: sinon.stub(),
  adoptControllerDesired: sinon.stub(),
  dockerActual: sinon.stub(),
};
// The reconciler's reading of a container, from the inspect a test gives: a 404 is
// a container that is not there, any other failure a docker that cannot say.
const actualFromInspect = async (appId) => {
  try {
    const info = await dockerServiceMock.dockerContainerInspect(appId);
    return { reachable: true, exists: true, running: !!info.State.Running };
  } catch (error) {
    if (error.statusCode === 404) return { reachable: true, exists: false, running: false };
    return { reachable: false, exists: false, running: false };
  }
};
const appQueryServiceMock = { holdsComponent: sinon.stub(), fileMountNames: sinon.stub() };
// the pre-promotion peer probe (/apps/promotedfolders)
const axiosMock = { get: sinon.stub(), post: sinon.stub() };
// This node signs its holdings probe, so WHETHER IT CAN SIGN decides which request the
// peer is asked with. Left to the real signer it is decided by whether the machine
// running the suite happens to hold a derivable node key - the signed path on a node,
// the open one on a laptop - and the suite silently covers a different path on each.
// Pinned here, and `post` is answered by whatever a test told `get`, so every case
// below still drives the outcome through the stub it configures.
const { senderTo, signedRequestTo, version1Signer } = require('./nodeSignerTestDouble');

const nodeSignerMock = { nodeSigner: sinon.stub(), senderTo, signedRequestTo };
// this node's own connectivity - how it tells a dead peer from its own isolation
const fluxCommunicationMock = { peerResponsiveness: sinon.stub() };

// an axios rejection that carries a reply: the peer answered, just not usefully.
// A node that has not been upgraded yet has no /apps/promotedfolders and answers
// 404 - which is what makes this the rollout case rather than a rare one.
const httpStatus = (status) => Object.assign(
  new Error(`Request failed with status code ${status}`),
  { response: { status } },
);

// a syncthingService failure as the internal half reports it: an exception
// carrying the HTTP status its request failed with, null when nothing answered
const syncthingFailure = (message, { code, httpStatus = null } = {}) => Object.assign(
  new Error(message),
  { code, httpStatus },
);

// A peer that findSyncedPeer can SHOW holds the folder: the folder must list a device
// other than this node's, and that device must answer connected, complete and non-empty.
const peerHoldsTheData = () => {
  syncthingServiceMock.getConfig.resolves({
    folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }] }],
  });
  syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'valid' });
  syncthingServiceMock.getDbStatus.resolves({ globalBytes: 4096, globalFiles: 1, inSyncBytes: 0, state: 'idle' });
};

// an entry as syncthing's /rest/db/localchanged returns it. Directories carry the
// legacy synthetic size of 128, which is why the production filter keys on type.
const localEntry = (name, size, modified = '2026-09-16T10:00:00Z') => ({
  name, type: 'FILE_INFO_TYPE_FILE', size, deleted: false, modified,
});
const localDir = (name) => ({
  name, type: 'FILE_INFO_TYPE_DIRECTORY', size: 128, deleted: false, modified: '2026-09-16T10:00:00Z',
});

// eachDbLocalChanged hands its caller one page at a time and reports how the walk
// ended. A missing file list is the folder failing to answer, which is not the same
// as a folder holding nothing - so it reports read:false rather than an empty page.
const feed = (answer) => async (folderId, onBatch) => {
  const files = answer?.files;
  if (!Array.isArray(files)) return { read: false, pages: 0, truncated: false };
  onBatch(files);
  return { read: true, pages: 1, truncated: false };
};

// a directory entry as fs.readdir({ withFileTypes: true }) returns it
const dirent = (name, isFile = true) => ({
  name,
  isFile: () => isFile,
  isDirectory: () => !isFile,
});

// The real liveness module, stubbed only where it leaves the process. It carries
// both halves the state machine asks of a peer - whether it answered, and what
// this node's own syncthing says about it - so the decisions under test are still
// driven end to end by what a peer answers, what syncthing reports, and this
// node's own connectivity. Loaded before the state machine because the state
// machine is handed this same mocked copy: a second, unmocked one would reach the
// real syncthing service and answer every evidence question with silence.
const peerIdentityMock = makePeerIdentityDouble({ post: axiosMock.post });
const registryManagerMock = { shuttingDownNodes: sinon.stub() };
const peerFolderLivenessMock = proxyquire('../../ZelBack/src/services/appMonitoring/peerFolderLiveness', {
  '../peerIdentityService': peerIdentityMock,
  '../appDatabase/registryManager': registryManagerMock,
  '../fluxCommunication': fluxCommunicationMock,
  '../syncthingService': syncthingServiceMock,
  '../utils/globalState': globalStateMock,
  axios: axiosMock,
  '../utils/nodeSigner': nodeSignerMock,
});

// A fresh liveness object per call is the contract: it holds one pass's view.
const { createPeerFolderLiveness } = peerFolderLivenessMock;

// Load module with mocked dependencies
const primaryRoleMock = {
  holdAsStandby: sinon.stub().resolves(),
  holdForLostVolume: sinon.stub(),
  dropOwnIndex: sinon.stub(),
  owesIndexDrop: sinon.stub(),
};
const PeerComponent = Object.freeze({ RUNNING: 'running', NOT_RUNNING: 'notRunning', UNKNOWN: 'unknown' });
const peerComponentMock = {
  PeerComponent,
  componentStateOnPeers: sinon.stub(),
  componentStateOnOtherHolders: sinon.stub(),
};

const localChangeCheck = proxyquire('../../ZelBack/src/services/appMonitoring/localChangeCheck', {
  '../syncthingService': syncthingServiceMock,
});

// Lets every check the passes asked for run to its end.
async function checksSettled() {
  for (let i = 0; i < 50; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setImmediate(resolve); });
  }
}

// Whether the data of a folder's component is held, and the hold's release.
const syncthingFolderWritesMock = {
  dataHoldReason: sinon.stub().resolves(false),
  // as the module derives it: a hold nobody read holds
  dataMayBeHeld: async (folderId) => (await syncthingFolderWritesMock.dataHoldReason(folderId)) !== false,
  exclusive: sinon.stub().callsFake(async (ids, write) => write()),
};
const appsRuntimeStateMock = {
  dataHold: sinon.stub(),
  setHoldScanned: sinon.stub().resolves(),
  releaseDataHold: sinon.stub().resolves(),
  recordVolumeLostItsData: sinon.stub().resolves(true),
  holdData: sinon.stub().resolves(true),
  setHoldUnscanned: sinon.stub().resolves(true),
  changesAreTheApps: sinon.stub().resolves(false),
  setChangesAreTheApps: sinon.stub().resolves(),
  getVolumeImage: sinon.stub().resolves(null),
  isVolumeOwed: sinon.stub().resolves(false),
};

// The ignore lines syncthing holds for a folder: a spec with no ml: mount unless a test says otherwise.
const syncthingIgnorePolicyMock = {
  heldLines: sinon.stub(), holdBack: sinon.stub().resolves(true), letBack: sinon.stub().resolves(true), holdsBack: sinon.stub().returns(false),
};
const linesHeld = (unsyncedSubdirs = [], replicated = null) => syncthingIgnorePolicyMock.heldLines.resolves(syncthingIgnoreLines(unsyncedSubdirs, replicated));

// How many of the files the index lists are a file mount's own empty ones: none unless a test says otherwise.
const fileMountsMock = { emptyFilesIndexed: sinon.stub() };

// The walk of a volume's directory, on the same disk the state machine is given.
const volumeContents = proxyquire('../../ZelBack/src/services/appMonitoring/volumeContents', {
  '../serviceHelper': serviceHelperMock,
  'node:fs': fsMock,
});

const stateMachine = proxyquire('../../ZelBack/src/services/appMonitoring/syncthingFolderStateMachine', {
  './localChangeCheck': localChangeCheck,
  './volumeContents': volumeContents,
  '../appSystem/fileMounts': fileMountsMock,
  '../appSystem/syncthingIgnorePolicy': syncthingIgnorePolicyMock,
  './syncthingFolderWrites': syncthingFolderWritesMock,
  '../appManagement/appsRuntimeState': appsRuntimeStateMock,
  '../dockerService': dockerServiceMock,
  '../syncthingService': syncthingServiceMock,
  '../serviceHelper': serviceHelperMock,
  '../utils/volumeService': volumeServiceMock,
  '../appTamperingDetectionService': appTamperingDetectionServiceMock,
  'node:fs': fsMock,
  // stub new collaborators so the unit test doesn't load the real module graph
  './appReconciler': appReconcilerMock,
  './peerFolderLiveness': peerFolderLivenessMock,
  '../appQuery/appQueryService': appQueryServiceMock,
  '../appLifecycle/primaryRole': primaryRoleMock,
  './peerComponent': peerComponentMock,
});

describe('syncthingFolderStateMachine tests', () => {
  beforeEach(() => {
    syncthingIgnorePolicyMock.heldLines.reset();
    linesHeld();
    globalStateMock.folderStates.clear();
    syncthingFolderWritesMock.dataHoldReason.reset();
    syncthingFolderWritesMock.dataHoldReason.resolves(false);
    appsRuntimeStateMock.dataHold.reset();
    appsRuntimeStateMock.setHoldScanned.reset();
    appsRuntimeStateMock.setHoldScanned.resolves();
    appsRuntimeStateMock.releaseDataHold.reset();
    appsRuntimeStateMock.releaseDataHold.resolves();
    appsRuntimeStateMock.holdData.reset();
    appsRuntimeStateMock.holdData.resolves(true);
    appsRuntimeStateMock.recordVolumeLostItsData.reset();
    appsRuntimeStateMock.recordVolumeLostItsData.resolves(true);
    // the hold and the reconciler's look as primaryRole makes them, the index not dropped
    primaryRoleMock.holdForLostVolume.reset();
    primaryRoleMock.holdForLostVolume.callsFake(async (id) => {
      await appsRuntimeStateMock.recordVolumeLostItsData(id);
      appReconcilerMock.enqueue(id);
      return false;
    });
    primaryRoleMock.dropOwnIndex.reset();
    primaryRoleMock.dropOwnIndex.resolves(true);
    primaryRoleMock.owesIndexDrop.reset();
    primaryRoleMock.owesIndexDrop.returns(false);
    appsRuntimeStateMock.setHoldUnscanned.reset();
    appsRuntimeStateMock.setHoldUnscanned.resolves(true);
    appsRuntimeStateMock.changesAreTheApps.reset();
    appsRuntimeStateMock.changesAreTheApps.resolves(false);
    appsRuntimeStateMock.setChangesAreTheApps.reset();
    appsRuntimeStateMock.setChangesAreTheApps.resolves();
    syncthingIgnorePolicyMock.holdBack.reset();
    syncthingIgnorePolicyMock.holdBack.resolves(true);
    syncthingIgnorePolicyMock.letBack.reset();
    syncthingIgnorePolicyMock.letBack.resolves(true);
    syncthingIgnorePolicyMock.holdsBack.reset();
    syncthingIgnorePolicyMock.holdsBack.returns(false);
    appsRuntimeStateMock.getVolumeImage.reset();
    appsRuntimeStateMock.getVolumeImage.resolves(null);
    appsRuntimeStateMock.isVolumeOwed.reset();
    appsRuntimeStateMock.isVolumeOwed.resolves(false);
    peerIdentityMock.reset();
    primaryRoleMock.holdAsStandby.resetHistory();
    peerComponentMock.componentStateOnPeers.reset();
    peerComponentMock.componentStateOnOtherHolders.reset();
    // Reset only this file's own stubs (NOT a global sinon.reset(), which would
    // wipe stub behaviour set up by other test files in the same mocha process)
    syncthingServiceMock.getDbStatus.reset();
    syncthingServiceMock.syncthingVersion = 'v2.1.5';
    // default: this node holds the component, so no test is about demotion by accident
    appQueryServiceMock.holdsComponent.reset();
    appQueryServiceMock.holdsComponent.resolves(true);
    // default: the app has no file mounts
    appQueryServiceMock.fileMountNames.reset();
    appQueryServiceMock.fileMountNames.resolves([]);
    syncthingServiceMock.eachDbLocalChanged.reset();
    syncthingServiceMock.systemRestart.reset();
    syncthingServiceMock.systemRestart.resolves();
    syncthingServiceMock.getConfig.reset();
    syncthingServiceMock.getDbCompletion.reset();
    syncthingServiceMock.getConfigDevices.reset();
    // default: this node's syncthing has no device configured for the peer either,
    // so a cache miss stays a genuine "cannot say" rather than silently resolving
    syncthingServiceMock.getConfigDevices.resolves([]);
    globalStateMock.syncthingDevicesIDCache.clear();
    syncthingServiceMock.dbRevert.reset();
    syncthingServiceMock.dbRevert.resolves({ status: 'success' });
    // default: one local change, whose cluster version another device holds
    syncthingServiceMock.getDbLocalChanged.reset();
    syncthingServiceMock.getDbLocalChanged.resolves({ files: [{ name: 'appdata/changed' }] });
    syncthingServiceMock.getConfigFolders.reset();
    syncthingServiceMock.getConfigFolders.resolves({ id: 'test-app', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PRIMARY-DEVICE' }] });
    syncthingServiceMock.getDbFile.reset();
    syncthingServiceMock.getDbFile.resolves({ global: { localFlags: 0 }, local: { localFlags: 8 } });
    fileMountsMock.emptyFilesIndexed.reset();
    fileMountsMock.emptyFilesIndexed.resolves({ local: 0, global: 0 });
    syncthingServiceMock.scanFolder.reset();
    syncthingServiceMock.scanFolder.resolves({});
    // default: this node's syncthing has never been connected to any peer
    syncthingServiceMock.getDeviceStats.reset();
    syncthingServiceMock.getDeviceStats.resolves({});
    // this node's syncthing started before any connection the tests close
    syncthingServiceMock.getSystemStatus.reset();
    syncthingServiceMock.getSystemStatus.resolves({ startTime: '2026-09-25T13:00:00Z' });
    // no node has announced a shutdown
    registryManagerMock.shuttingDownNodes.reset();
    registryManagerMock.shuttingDownNodes.resolves([]);
    syncthingServiceMock.systemPause.reset();
    syncthingServiceMock.systemPause.resolves({ status: 'success' });
    syncthingServiceMock.systemResume.reset();
    syncthingServiceMock.systemResume.resolves({ status: 'success' });
    dockerServiceMock.dockerContainerInspect.reset();
    appReconcilerMock.dockerActual.reset();
    appReconcilerMock.dockerActual.callsFake(actualFromInspect);
    dockerServiceMock.appDockerStart.reset();
    dockerServiceMock.getAppIdentifier.reset();
    serviceHelperMock.delay.reset();
    serviceHelperMock.delay.resolves();
    serviceHelperMock.runCommand.reset();
    serviceHelperMock.runCommand.resolves({ error: null, stdout: '', stderr: '' });
    volumeServiceMock.isPathMounted.reset();
    volumeServiceMock.ensureAppVolumeMounted.reset();
    fsMock.promises.stat.reset();
    fsMock.promises.readdir.reset();
    appTamperingDetectionServiceMock.recordEvent.reset();
    appTamperingDetectionServiceMock.recordEvent.resolves();
    axiosMock.get.reset();
    axiosMock.post.reset();
    axiosMock.post.callsFake((url, body, config) => axiosMock.get(url, config));
    nodeSignerMock.nodeSigner.reset();
    nodeSignerMock.nodeSigner.resolves(version1Signer('PUB', () => 'SIG'));
    // default: no peer holds a writable copy, so the promotion path is unchanged
    // for every test that is not about this probe
    axiosMock.get.resolves({ data: { data: { ready: true, folders: [] } } });
    fluxCommunicationMock.peerResponsiveness.reset();
    // default: this node is evidently well connected, so an unreachable peer reads
    // as a dead peer rather than as this node's own isolation
    fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
    appReconcilerMock.setControllerDesired.reset();
    appReconcilerMock.enqueue.reset();

    // Default filesystem state: app dir exists, is a mountpoint, holds files with
    // bytes in them. This makes verifyFolderMountSafety return isSafe: true, and it
    // is what "holds data" means to the cold-start seed guard - a size, not a count.
    fsMock.promises.stat.resolves({ isDirectory: () => true, size: 4096 });
    volumeServiceMock.isPathMounted.resolves(true);
    fsMock.promises.readdir.resolves([dirent('state.db'), dirent('config.yaml')]);
    // Default: syncthing reports no local changes of the owner's. Tests that mean
    // "this node holds data" say so with localEntry, because a count of items is
    // exactly what cannot tell the owner's data from FluxOS scaffolding.
    syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: [] }));
  });

  describe('isDesignatedLeader', () => {
    it('should return false when no peers provided', () => {
      const result = stateMachine.isDesignatedLeader([], '10.0.0.1:16127');
      expect(result).to.be.false;
    });

    it('should return false when null peers provided', () => {
      const result = stateMachine.isDesignatedLeader(null, '10.0.0.1:16127');
      expect(result).to.be.false;
    });

    it('should return false when another peer is already running', () => {
      const peers = [
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
      ];

      const result = stateMachine.isDesignatedLeader(peers, '10.0.0.1:16127');
      expect(result).to.be.false;
    });

    it('elects the deterministic winner on a cold start when peers carry placement runningSince but none serves data', () => {
      // Every holder broadcasts runningSince on placement (not liveness). With no peer
      // actually serving the data (aPeerHasData=false) the election must NOT defer on
      // runningSince - else every node defers to every other and nobody seeds. It falls
      // through to the deterministic tiebreaker so EXACTLY ONE node (lowest IP) seeds.
      const peers = [
        { ip: '10.0.0.1:16127', runningSince: 2000, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
        { ip: '10.0.0.3:16127', runningSince: 2000, broadcastedAt: 1000 },
      ];

      expect(stateMachine.isDesignatedLeader(peers, '10.0.0.1:16127', false)).to.be.true;
      expect(stateMachine.isDesignatedLeader(peers, '10.0.0.2:16127', false)).to.be.false;
      expect(stateMachine.isDesignatedLeader(peers, '10.0.0.3:16127', false)).to.be.false;
    });

    it('still defers to a running peer that genuinely serves the data (aPeerHasData=true)', () => {
      const peers = [
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
      ];

      // a real source is serving - never seed, sync from it (even as the lowest IP)
      expect(stateMachine.isDesignatedLeader(peers, '10.0.0.1:16127', true)).to.be.false;
    });

    it('should return true for single peer deployment', () => {
      const peers = [{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }];

      const result = stateMachine.isDesignatedLeader(peers, '10.0.0.1:16127');
      expect(result).to.be.true;
    });

    it('elects the lowest IP regardless of broadcastedAt (consistent across nodes - no split-brain)', () => {
      // broadcastedAt is the latest re-broadcast time and propagates with per-node delay,
      // so it is NOT a safe election key - each node could order the timestamps differently
      // and elect itself. IP is the only globally-consistent key. Here the EARLIEST
      // broadcaster has the HIGHEST IP: it must NOT win; the lowest IP is the agreed seed.
      const peers = [
        { ip: '10.0.0.3:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 50000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 25000 },
      ];

      expect(stateMachine.isDesignatedLeader(peers, '10.0.0.1:16127')).to.be.true;
      expect(stateMachine.isDesignatedLeader(peers, '10.0.0.2:16127')).to.be.false;
      expect(stateMachine.isDesignatedLeader(peers, '10.0.0.3:16127')).to.be.false;
    });

    it('should return false when current node not in peer list', () => {
      const peers = [
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ];

      const result = stateMachine.isDesignatedLeader(peers, '10.0.0.3:16127');
      expect(result).to.be.false;
    });
  });

  describe('probeFolderSyncCompletion', () => {
    // A folder of directories alone holds no data, whichever release counts them.
    it('does not read a folder of directories alone as synced with data on syncthing before v2.1.2', async () => {
      syncthingServiceMock.syncthingVersion = 'v2.0.15';
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 256, globalDirectories: 2, globalFiles: 0, inSyncBytes: 256, state: 'idle',
      });

      const { status } = await stateMachine.probeFolderSyncCompletion('test-folder');

      expect(status).to.include({ globalBytes: 0, isSynced: false });
    });

    // Syncthing saying "no such folder" is a finding about the data. Syncthing
    // not answering is a finding about syncthing. The backup gate reports one of
    // these to an operator as a fact about their data, so they must not arrive
    // here as the same thing.
    it('calls a 404 absent - syncthing answered, and the folder is not there', async () => {
      syncthingServiceMock.getDbStatus.rejects(syncthingFailure(
        'Request failed with status code 404',
        { code: 'ERR_BAD_REQUEST', httpStatus: 404 },
      ));

      const result = await stateMachine.probeFolderSyncCompletion('test-folder');

      expect(result).to.deep.equal({ status: null, reason: 'absent' });
    });

    it('calls an unreachable daemon unknown, not absent', async () => {
      syncthingServiceMock.getDbStatus.rejects(syncthingFailure(
        'connect ECONNREFUSED 127.0.0.1:8384',
        { code: 'ECONNREFUSED' },
      ));

      const result = await stateMachine.probeFolderSyncCompletion('test-folder');

      expect(result).to.deep.equal({ status: null, reason: 'unknown' });
    });

    it('calls a server error unknown - a 500 is not the folder telling us anything', async () => {
      syncthingServiceMock.getDbStatus.rejects(syncthingFailure(
        'Request failed with status code 500',
        { code: 'ERR_BAD_RESPONSE', httpStatus: 500 },
      ));

      const result = await stateMachine.probeFolderSyncCompletion('test-folder');

      expect(result.reason).to.equal('unknown');
    });

    // Syncthing 2.1.7 answers so for a paused folder whatever it holds.
    const PAUSED = {
      globalBytes: 0, globalFiles: 0, inSyncBytes: 0, localBytes: 0, localFiles: 0, needBytes: 0, needFiles: 0, state: '',
    };

    it('calls a paused folder paused, and reads nothing from the zeros syncthing answers for it', async () => {
      syncthingServiceMock.getDbStatus.resolves(PAUSED);

      expect(await stateMachine.probeFolderSyncCompletion('test-folder')).to.deep.equal({ status: null, reason: 'paused' });
      expect(await stateMachine.getFolderSyncCompletion('test-folder')).to.equal(null);
    });

    it('leaves a paused folder over an emptied volume undecided: its zeros are not an index that lists nothing', async () => {
      syncthingServiceMock.getDbStatus.resolves(PAUSED);
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([dirent('.stignore'), dirent('appdata', false)]);

      expect(await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app')).to.include({ isSafe: true, undecided: true });
      expect(await stateMachine.volumeHoldsItsData('test-app', '/apps/test-app')).to.equal(null);
      expect(await stateMachine.ownCopyIsWhole('test-app', '/apps/test-app')).to.equal(false);
      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
    });

    it('calls a thrown lookup unknown', async () => {
      syncthingServiceMock.getDbStatus.rejects(new Error('socket hang up'));

      const result = await stateMachine.probeFolderSyncCompletion('test-folder');

      expect(result).to.deep.equal({ status: null, reason: 'unknown' });
    });

    it('reports a real reading as ok', async () => {
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 1000, inSyncBytes: 1000, state: 'idle' });

      const result = await stateMachine.probeFolderSyncCompletion('test-folder');

      expect(result.reason).to.equal('ok');
      expect(result.status.isSynced).to.equal(true);
    });
  });

  describe('getFolderSyncCompletion', () => {
    it('should return sync status when successful', async () => {
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 500,
        state: 'syncing',
      });

      const result = await stateMachine.getFolderSyncCompletion('test-folder');

      expect(result).to.deep.include({
        syncPercentage: 50,
        globalBytes: 1000,
        inSyncBytes: 500,
        state: 'syncing',
        isSynced: false,
      });
    });

    describe('of an index that holds no bytes', () => {
      const emptyFiles = (figures) => syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', globalFiles: 3, localFiles: 3, needFiles: 0, ...figures,
      });

      it('is synced when the index lists empty files of the owner\'s and this node needs none', async () => {
        emptyFiles({});
        fileMountsMock.emptyFilesIndexed.withArgs('test-folder').resolves({ local: 1, global: 1 });

        expect(await stateMachine.getFolderSyncCompletion('test-folder')).to.deep.include({ ownedEmptyFiles: 2, isSynced: true });
      });

      it('is not synced while this node still needs one of them', async () => {
        emptyFiles({ localFiles: 2, needFiles: 1 });
        fileMountsMock.emptyFilesIndexed.withArgs('test-folder').resolves({ local: 1, global: 1 });

        expect(await stateMachine.getFolderSyncCompletion('test-folder')).to.deep.include({ ownedEmptyFiles: 2, isSynced: false });
      });

      it('is not synced when every file it lists is a file mount\'s own empty one', async () => {
        emptyFiles({});
        fileMountsMock.emptyFilesIndexed.withArgs('test-folder').resolves({ local: 3, global: 3 });

        expect(await stateMachine.getFolderSyncCompletion('test-folder')).to.deep.include({ ownedEmptyFiles: 0, isSynced: false });
      });

      it('is not synced when syncthing does not say which of its files are file mounts\'', async () => {
        emptyFiles({});
        fileMountsMock.emptyFilesIndexed.withArgs('test-folder').resolves(null);

        expect(await stateMachine.getFolderSyncCompletion('test-folder')).to.deep.include({ ownedEmptyFiles: null, isSynced: false });
      });

      it('counts the file mounts the specification of the folder\'s app names', async () => {
        emptyFiles({});
        appQueryServiceMock.fileMountNames.withArgs('test-folder').resolves(['server.json']);
        fileMountsMock.emptyFilesIndexed.withArgs('test-folder', ['server.json']).resolves({ local: 2, global: 2 });

        expect(await stateMachine.getFolderSyncCompletion('test-folder')).to.deep.include({ ownedEmptyFiles: 1, isSynced: true });
      });

      it('is not synced when the specification cannot be read', async () => {
        emptyFiles({});
        appQueryServiceMock.fileMountNames.withArgs('test-folder').resolves(null);

        expect(await stateMachine.getFolderSyncCompletion('test-folder')).to.deep.include({ ownedEmptyFiles: null, isSynced: false });
        sinon.assert.notCalled(fileMountsMock.emptyFilesIndexed);
      });

      it('asks nothing of the file mounts for an index that lists no file, or one with bytes', async () => {
        emptyFiles({ globalFiles: 0, localFiles: 0 });
        expect(await stateMachine.getFolderSyncCompletion('test-folder')).to.deep.include({ ownedEmptyFiles: 0, isSynced: false });
        syncthingServiceMock.getDbStatus.resolves({ globalBytes: 1000, inSyncBytes: 1000, state: 'idle', globalFiles: 3 });
        expect(await stateMachine.getFolderSyncCompletion('test-folder')).to.deep.include({ ownedEmptyFiles: 0, isSynced: true });
        sinon.assert.notCalled(fileMountsMock.emptyFilesIndexed);
      });
    });

    it('should NOT treat an empty/unknown global (globalBytes 0) as synced', async () => {
      // An empty global index is "unknown / not yet synced", never "done": a node
      // holding the only copy before peers reconnect reads globalBytes 0. Treating
      // that as synced lets the promotion gate revert (delete the only copy) or
      // promote on unverified data (B1). syncPercentage stays 100 for display, but
      // isSynced must be false so the gate waits.
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0,
        inSyncBytes: 0,
        state: 'idle',
      });

      const result = await stateMachine.getFolderSyncCompletion('test-folder');

      expect(result.syncPercentage).to.equal(100);
      expect(result.isSynced).to.be.false;
    });

    it('should NOT treat an empty global with local changes as synced (the B1 trap)', async () => {
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0,
        inSyncBytes: 0,
        state: 'idle',
        receiveOnlyChangedFiles: 2,
      });

      const result = await stateMachine.getFolderSyncCompletion('test-folder');

      expect(result.receiveOnlyChangedFiles).to.equal(2);
      expect(result.isSynced).to.be.false;
    });

    it('reports locally changed directories apart from files', async () => {
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
        receiveOnlyChangedFiles: 0,
        receiveOnlyChangedDirectories: 3,
      });

      const result = await stateMachine.getFolderSyncCompletion('test-folder');

      expect(result.receiveOnlyChangedFiles).to.equal(0);
      expect(result.receiveOnlyChangedDirectories).to.equal(3);
    });

    it('should mark as synced when 100% complete', async () => {
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
      });

      const result = await stateMachine.getFolderSyncCompletion('test-folder');

      expect(result.syncPercentage).to.equal(100);
      expect(result.isSynced).to.be.true;
    });

    it('should return null on service error', async () => {
      syncthingServiceMock.getDbStatus.rejects(new Error('Service error'));

      const result = await stateMachine.getFolderSyncCompletion('test-folder');

      expect(result).to.be.null;
    });

    it('should return null when status is not success', async () => {
      syncthingServiceMock.getDbStatus.rejects(syncthingFailure('syncthing unavailable'));

      const result = await stateMachine.getFolderSyncCompletion('test-folder');

      expect(result).to.be.null;
    });
  });

  // What a node claims to hold, which is the input the ranking above compares. It had
  // no tests at all while the comparator that consumes it had six - and it is the more
  // dangerous half, because every exclusion here is the difference between "this node
  // holds the customer's world" and "this node holds what FluxOS put on the volume when
  // it built it". Every mount form a spec can declare leaves something in this list.
  describe('localHoldings', () => {
    const answer = (files) => { syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files })); };

    it('sums the owner\'s files and carries the newest of their timestamps', async () => {
      answer([
        localEntry('appdata/world.db', 4096, '2026-09-16T10:00:00Z'),
        localEntry('appdata/level.dat', 900, '2026-09-16T11:30:00Z'),
      ]);
      const held = await stateMachine.localHoldings('test-app');
      expect(held.bytes).to.equal(4996);
      expect(held.newestModified).to.equal(Date.parse('2026-09-16T11:30:00Z'));
    });

    // The m: and ml: mounts are mkdir'd on the volume before the app ever runs, and
    // syncthing gives a directory the legacy synthetic size of 128. Counted, an empty
    // node claims 256 bytes it does not hold and can outrank a real holder.
    it('does not count directories, whatever size syncthing gives them', async () => {
      answer([localDir('logs'), localDir('cache'), localDir('appdata')]);
      const held = await stateMachine.localHoldings('test-app');
      expect(held.bytes).to.equal(0);
      expect(held.newestModified).to.equal(0);
    });

    // The f: mount is touched at volume creation, so its mtime is the moment the volume
    // was built - which is NEWER than the owner's data on a node that has held it for
    // weeks. newestModified is the ranking's first key, so a zero-length file that
    // carried its timestamp would hand the seed to the node holding nothing.
    it('takes no timestamp from a zero-length file', async () => {
      answer([localEntry('server.json', 0, '2026-09-16T12:00:00Z')]);
      const held = await stateMachine.localHoldings('test-app');
      expect(held.bytes).to.equal(0);
      expect(held.newestModified).to.equal(0);
    });

    it('ignores a deleted entry, which is the absence of data', async () => {
      answer([{ ...localEntry('appdata/gone', 5000), deleted: true }]);
      expect((await stateMachine.localHoldings('test-app')).bytes).to.equal(0);
    });

    // Names in the volume root that belong to something other than the owner.
    //
    // SECOND LINE, NOT FIRST. Of the names below only lost+found can actually reach this
    // function: syncthing never scans its own internals (.stfolder, .stignore) and never
    // emits a FileInfo for a path its ignore patterns match (scanner/walk.go), and every
    // folder FluxOS replicates leads its .stignore with /backup and /.flux-op-*. So this
    // term fires only for a folder whose ignores are absent or failed to write - which is
    // exactly when a wrong answer here would be acted on, and why it is asserted.
    it('ignores syncthing\'s own markers, lost+found and the staging tree', async () => {
      answer([
        localEntry('.stignore', 300),
        localEntry('.stfolder/anything', 400),
        localEntry('lost+found/recovered', 5000),
        localEntry('.flux-op-b3f1c2de-4a5b-6c7d-8e9f-0a1b2c3d4e5f/staged', 6000),
      ]);
      expect((await stateMachine.localHoldings('test-app')).bytes).to.equal(0);
    });

    // Its own test rather than one more name in the list above: backup is excluded by a
    // separate term, and folded in with the reserved names it was covered by an
    // assertion that stayed green with that term deleted. Same standing as those - a
    // folder with its /backup ignore intact never lists it.
    it('ignores the backup directory, which is this node\'s own archive of the data', async () => {
      answer([localEntry('backup/archive.tar', 9000)]);
      expect((await stateMachine.localHoldings('test-app')).bytes).to.equal(0);
    });

    // An ml: directory holds what the component can obtain again for free. It is on the
    // volume and it is not the owner's data, so it must not buy that node the seed.
    // Also a second line: the same name is an anchored .stignore pattern, so a daemon
    // with its ignores intact does not list it either.
    it('ignores a subdirectory the spec declared local, by its top-level name', async () => {
      answer([localEntry('cache/pak0.pak', 8200000000), localEntry('appdata/world.db', 12)]);
      linesHeld(['cache']);
      const held = await stateMachine.localHoldings('test-app');
      expect(held.bytes).to.equal(12);
    });

    // UNKNOWN IS NOT EMPTY, and the difference is the whole cold start. A node that
    // cannot read its own holdings must not be ranked as one holding nothing - it would
    // publish an unknown folder over a known world. Both shapes below produced a fleet
    // where folderIsEmpty was false on every node at 0/0 bytes and nobody was ever
    // elected: two holders each waiting for the other, with the app down throughout.
    it('answers null when the read fails, rather than nothing-held', async () => {
      syncthingServiceMock.eachDbLocalChanged.rejects(new Error('connect ECONNREFUSED'));
      expect(await stateMachine.localHoldings('test-app')).to.equal(null);
    });

    it('answers null when the reply carries no file list at all', async () => {
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ total: 0 }));
      expect(await stateMachine.localHoldings('test-app')).to.equal(null);
    });
  });

  describe('bestHolder', () => {
    const peers = (...ips) => ips.map((ip) => ({ ip }));
    // '10.0.0.2' sorts BEFORE '9.0.0.1' as a string, so every case below would come out
    // differently under the address order - which is what makes them able to fail.
    const low = '10.0.0.2:16127';
    const high = '9.0.0.1:16127';

    it('orders by address when no candidate holds anything - a true cold start', () => {
      const claims = { [low]: { bytes: 0, newestModified: 0 }, [high]: { bytes: 0, newestModified: 0 } };
      expect(stateMachine.bestHolder(peers(low, high), claims)).to.equal(low);
    });

    it('gives it to the only candidate holding data, against the address order', () => {
      const claims = { [low]: { bytes: 0, newestModified: 0 }, [high]: { bytes: 5821604997, newestModified: 200 } };
      expect(stateMachine.bestHolder(peers(low, high), claims)).to.equal(high);
    });

    // Identical byte counts are the one case a timestamp can be read as the same
    // content written at different moments, so it decides only there.
    it('prefers the most recently written copy when both hold the same bytes', () => {
      const claims = { [low]: { bytes: 900, newestModified: 100 }, [high]: { bytes: 900, newestModified: 200 } };
      expect(stateMachine.bestHolder(peers(low, high), claims)).to.equal(high);
    });

    it('prefers the larger copy when both were written at the same moment', () => {
      const claims = { [low]: { bytes: 100, newestModified: 100 }, [high]: { bytes: 900, newestModified: 100 } };
      expect(stateMachine.bestHolder(peers(low, high), claims)).to.equal(high);
    });

    // The direction this ordering is chosen to fail in. A volume holding one recent
    // scrap must never publish over the owner's world: the holder's files would
    // become local changes in a folder that is now synced, and the revert deletes
    // them. Losing the scrap's own writes is the lesser loss, and the recoverable one.
    it('prefers the larger copy over a near-empty one written more recently', () => {
      const claims = {
        [low]: { bytes: 200, newestModified: 999 },
        [high]: { bytes: 5821604997, newestModified: 100 },
      };
      expect(stateMachine.bestHolder(peers(low, high), claims)).to.equal(high);
    });

    it('falls back to the address only between candidates that are otherwise equal', () => {
      const claims = { [low]: { bytes: 900, newestModified: 100 }, [high]: { bytes: 900, newestModified: 100 } };
      expect(stateMachine.bestHolder(peers(low, high), claims)).to.equal(low);
    });

    // A peer too old for the endpoint, or unreachable this pass, cannot be ranked -
    // and ranking only the ones that answered would put a silent HOLDER last and hand
    // the seed to an empty node. Unless the whole field can be compared, the address
    // order stands, which is what the fleet did before any node could answer.
    it('does not rank at all when a candidate could not answer', () => {
      const claims = { [high]: { bytes: 5821604997, newestModified: 200 } };
      expect(stateMachine.bestHolder(peers(low, high), claims)).to.equal(low);
    });

    // A claim is read from an unauthenticated endpoint, so it is input. Subtracting a
    // field that is not a number gives NaN, which sort() reads as EQUAL: the comparison
    // returns before the address tiebreak, and the winner becomes whichever candidate
    // the peer list carried first - a per-node database order, so two nodes elect two
    // leaders. Each case below is a field the ranking cannot compare, and `high` claims
    // enough to win if it were compared at all.
    [
      ['an empty claim, which an older peer sends', {}],
      ['a claim with no byte count', { newestModified: 200 }],
      ['a claim with no timestamp', { bytes: 5821604997 }],
      ['a byte count that is not a number', { bytes: '5821604997', newestModified: 200 }],
      ['a byte count that is not finite', { bytes: Infinity, newestModified: 200 }],
      ['a timestamp that is not a number', { bytes: 5821604997, newestModified: null }],
    ].forEach(([what, claim]) => {
      it(`does not rank at all against ${what}`, () => {
        const claims = { [low]: { bytes: 900, newestModified: 100 }, [high]: claim };
        expect(stateMachine.bestHolder(peers(low, high), claims)).to.equal(low);
        // The order the list arrives in must not decide it either.
        expect(stateMachine.bestHolder(peers(high, low), claims)).to.equal(low);
      });
    });

    // Comparable is all the ranking asks. A figure no measurement could produce is
    // still ordered against the rest, and refusing it would hand the whole field to
    // the address order - which here would return `low`, so this can fail.
    it('ranks a byte count no measurement could produce, and it loses', () => {
      const claims = {
        [low]: { bytes: -1, newestModified: 0 },
        [high]: { bytes: 900, newestModified: 100 },
      };
      expect(stateMachine.bestHolder(peers(low, high), claims)).to.equal(high);
    });
  });

  describe('manageFolderSyncState', () => {
    let mockParams;

    beforeEach(() => {
      mockParams = {
        appId: 'test-app',
        identifier: 'app_test',
        // a copy catching up holds a receive-only folder: its first pass created it
        syncFolder: { id: 'test-app', type: 'receiveonly' },
        containerDataFlags: 'r',
        syncthingAppsFirstRun: false,
        receiveOnlySyncthingAppsCache: new Map(),
        appLocation: sinon.stub().resolves([]),
        localSocketAddr: '10.0.0.1:16127',
        // As the monitor builds it: the fields it owns, and no type.
        syncthingFolder: {
          id: 'test-app',
        },
        installedAppName: 'test-app',
        liveness: createPeerFolderLiveness(),
      };
    });

    // A harness suite counts these from an event to know each holder has decided
    // since it, so every pass counts once, whichever way the folder stands.
    it('counts every pass over a folder, writable or not', async () => {
      const count = sinon.stub(fluxEventBus, 'count');
      try {
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } });
        mockParams.syncFolder = { type: 'sendreceive' };
        await stateMachine.manageFolderSyncState(mockParams);

        mockParams.syncFolder = { type: 'receiveonly' };
        mockParams.syncthingAppsFirstRun = true;
        await stateMachine.manageFolderSyncState(mockParams);

        expect(count.withArgs('syncthing:folderPass', 'test-app', 'evaluated').callCount).to.equal(2);
      } finally {
        count.restore();
      }
    });

    it('asks a stopped r: container to run and keeps the cache entry when the folder is already syncing', async () => {
      // The folder config comes back untouched on this path, so the two side
      // effects are the whole of what it does: an r: container that has stopped
      // is asked to run again, and the entry the health monitor tracks the
      // folder by survives the pass rather than being reset to a fresh one.
      mockParams.syncFolder = { type: 'sendreceive' };
      mockParams.receiveOnlySyncthingAppsCache = new Map([['test-app', { restarted: true, marker: 'kept' }]]);
      dockerServiceMock.dockerContainerInspect.resolves({
        State: { Running: false },
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
      expect(result.cache).to.deep.equal({ restarted: true, marker: 'kept' });
      expect(result.syncthingFolder).to.equal(mockParams.syncthingFolder);
    });

    [['an unfinished restore holds', 'restoreUnfinished'], ['whose volume lost its data holds it', 'volumeLostItsData']].forEach(([which, reason]) => {
      describe(`a single-writer folder ${which}`, () => {
        const PEER = '10.0.0.2:16127';
        // what syncthing reports for a copy that is whole against the cluster's index
        const syncedStatus = (changes = {}) => ({
          globalBytes: 4096, inSyncBytes: 4096, state: 'idle', receiveOnlyChangedFiles: 0, ...changes,
        });
        // What another holder answers for the folder this node names to it: its own copy
        // running, its volume looked at and holding its data, and this node's copy read
        // as connected and needing nothing.
        const wholeAndLookedAt = (changes = {}) => ({
          own: {
            running: true, diskHoldsItsData: true, needsNothing: true, listsData: true, ...changes.own,
          },
          global: { listsData: true, ...changes.global },
          asker: {
            remoteState: 'valid', needItems: 0, needDeletes: 0, ...changes.asker,
          },
        });
        // what the peer at PEER, whose device is PEER-DEVICE, answers this node
        const thePeerAnswers = (answer) => {
          globalStateMock.syncthingDevicesIDCache.set(PEER, 'PEER-DEVICE');
          axiosMock.get.resolves({ data: { data: { ready: true, folders: [], ...answer } } });
        };
        // this node held a part of the peer's list on the pass before this one
        const heldThePeersListBefore = () => {
          mockParams.receiveOnlySyncthingAppsCache.get('test-app').listsHeld = { 'PEER-DEVICE': true };
        };
        // a peer that holds the data: connected, and complete against the folder's index;
        // and, as a copy held for a lost volume asks of it, its volume looked at and this
        // node's copy needing nothing of it
        const aPeerHoldsTheData = () => {
          syncthingServiceMock.getConfig.resolves({
            folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }] }],
          });
          syncthingServiceMock.getDbCompletion.resolves({
            completion: 100, globalBytes: 4096, remoteState: 'valid', needItems: 0, needDeletes: 0, sequence: 7,
          });
          thePeerAnswers({ asked: { 'test-app': wholeAndLookedAt() } });
          heldThePeersListBefore();
        };
        // no peer: the folder lists this node alone
        const noPeer = () => syncthingServiceMock.getConfig.resolves({
          folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'LOCAL-DEVICE' }] }],
        });

        // the folder receiving and unpaused, and a scan of it asked for since the record
        // was set has finished
        const RECORD_AT = 1000;
        const record = (scanned) => appsRuntimeStateMock.dataHold.withArgs('test-app').resolves({ reason, at: RECORD_AT, scanned });
        const scannedSinceTheRestore = () => {
          syncthingServiceMock.getConfigFolders.withArgs('test-app').resolves({
            id: 'test-app', type: 'receiveonly', paused: false, devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }],
          });
          record(true);
        };
        // lets a scan the pass asked for, and what its answer writes, settle
        const settle = () => new Promise((resolve) => { setImmediate(resolve); });

        beforeEach(() => {
          mockParams.containerDataFlags = 'g';
          fsMock.promises.readdir.resolves([]);
          mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
            restarted: false, numberOfExecutions: 1, leaderStreak: 5,
          });
          mockParams.heldFor = reason;
          scannedSinceTheRestore();
          // the component's container is there and not running
          dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
        });

        // Syncthing counts local changes only in a receiving folder it has scanned, and
        // scans no paused folder: counts it has not scanned since the restore read as
        // no changes over a disk the restore left part replaced.
        describe('on counts syncthing has not scanned since the restore', () => {
          const unscanned = {
            'the folder sends': () => syncthingServiceMock.getConfigFolders.withArgs('test-app').resolves({ id: 'test-app', type: 'sendreceive', paused: false, devices: [] }),
            'the folder is paused': () => syncthingServiceMock.getConfigFolders.withArgs('test-app').resolves({ id: 'test-app', type: 'receiveonly', paused: true, devices: [] }),
            'syncthing is scanning it': () => syncthingServiceMock.getDbStatus.resolves(syncedStatus({ state: 'scanning', receiveOnlyChangedDeletes: 3 })),
            'no scan asked for since the restore has finished': () => record(false),
            'the record carries no time': () => appsRuntimeStateMock.dataHold.withArgs('test-app').resolves({ reason, at: null, scanned: true }),
            'the record cannot be read': () => appsRuntimeStateMock.dataHold.withArgs('test-app').rejects(new Error('connection reset')),
          };
          Object.entries(unscanned).forEach(([why, arrange]) => {
            it(`neither reverts nor releases it when ${why}`, async () => {
              aPeerHoldsTheData();
              mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
              syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 3 }));
              arrange();

              await stateMachine.manageFolderSyncState(mockParams);
              sinon.assert.notCalled(syncthingServiceMock.dbRevert);

              if (why !== 'syncthing is scanning it') syncthingServiceMock.getDbStatus.resolves(syncedStatus());
              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.cache.restarted, 'the election reads this as ready to start').to.not.equal(true);
            });
          });
        });

        it('asks syncthing for one scan of a receiving, unpaused folder, and marks the record when it finishes', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 3 }));
          record(false);
          let finish;
          syncthingServiceMock.scanFolder.returns(new Promise((resolve) => { finish = resolve; }));

          await stateMachine.manageFolderSyncState(mockParams);
          await stateMachine.manageFolderSyncState(mockParams);
          sinon.assert.calledOnceWithMatch(syncthingServiceMock.scanFolder, 'test-app');
          sinon.assert.notCalled(appsRuntimeStateMock.setHoldScanned);

          finish({});
          await settle();
          sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.setHoldScanned, 'test-app', { reason, at: RECORD_AT, scanned: false });
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        });

        it('reverts what the restore left on the pass after the scan it asked for finished', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 2 }));
          record(false);
          appsRuntimeStateMock.setHoldScanned.callsFake(async () => record(true));

          await stateMachine.manageFolderSyncState(mockParams);
          await settle();
          const result = await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
          expect(result.cache.restarted).to.not.equal(true);
          sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        });

        it('asks again on a later pass when the scan it asked for did not finish', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());
          record(false);
          syncthingServiceMock.scanFolder.rejects(new Error('folder is restarting'));

          await stateMachine.manageFolderSyncState(mockParams);
          await settle();
          await stateMachine.manageFolderSyncState(mockParams);
          await settle();

          sinon.assert.calledTwice(syncthingServiceMock.scanFolder);
          sinon.assert.notCalled(appsRuntimeStateMock.setHoldScanned);
          sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        });

        // A component still running can write after a scan has read its files.
        Object.entries({
          'still runs': () => dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } }),
          'cannot be read from docker': () => dockerServiceMock.dockerContainerInspect.rejects(new Error('docker unavailable')),
        }).forEach(([why, arrange]) => {
          it(`asks no scan, and neither reverts nor releases, while the component's container ${why}`, async () => {
            aPeerHoldsTheData();
            mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
            syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 3 }));
            record(false);
            arrange();

            const result = await stateMachine.manageFolderSyncState(mockParams);
            await settle();

            sinon.assert.notCalled(syncthingServiceMock.scanFolder);
            sinon.assert.notCalled(syncthingServiceMock.dbRevert);
            sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
            expect(result.heldFor).to.equal(reason);
          });
        });

        it('asks for the scan on the first pass that finds the container stopped', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 3 }));
          record(false);
          dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } });
          await stateMachine.manageFolderSyncState(mockParams);
          sinon.assert.notCalled(syncthingServiceMock.scanFolder);

          dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
          await stateMachine.manageFolderSyncState(mockParams);
          await settle();

          sinon.assert.calledOnceWithMatch(syncthingServiceMock.scanFolder, 'test-app');
        });

        it('asks no scan of a folder that is paused or sends', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());
          record(false);

          syncthingServiceMock.getConfigFolders.withArgs('test-app').resolves({ id: 'test-app', type: 'receiveonly', paused: true, devices: [] });
          await stateMachine.manageFolderSyncState(mockParams);
          syncthingServiceMock.getConfigFolders.withArgs('test-app').resolves({ id: 'test-app', type: 'sendreceive', paused: false, devices: [] });
          await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.notCalled(syncthingServiceMock.scanFolder);
        });

        it('decides on the counts read after the record says scanned, not the pass\'s earlier reading', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          // the pass reads the folder before the record: the scan finishes between the two
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());
          appsRuntimeStateMock.dataHold.withArgs('test-app').callsFake(async () => {
            syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 2 }));
            return { reason, at: RECORD_AT, scanned: true };
          });

          await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
          sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        });

        it('is not ready when it is the only holder, though syncthing calls its leftovers synced', async () => {
          noPeer();
          mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.cache.restarted, 'the election reads this as ready to start').to.not.equal(true);
          sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        });

        // Nothing releases an unfinished restore in a cluster whose index lists nothing.
        if (reason === 'restoreUnfinished') {
          it('heals from a peer without the other holders\' word, and keeps no record of whose lists it holds', async () => {
            aPeerHoldsTheData();
            delete mockParams.receiveOnlySyncthingAppsCache.get('test-app').listsHeld;
            mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
            syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedFiles: 1 }));

            const result = await stateMachine.manageFolderSyncState(mockParams);

            sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
            expect(result.cache.listsHeld).to.equal(undefined);
          });

          it('keeps its index, whatever drop was owed for the folder before the restore took its hold over', async () => {
            aPeerHoldsTheData();
            mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
            syncthingServiceMock.getDbStatus.resolves(syncedStatus());
            primaryRoleMock.owesIndexDrop.withArgs('test-app').returns(true);

            await stateMachine.manageFolderSyncState(mockParams);

            sinon.assert.notCalled(primaryRoleMock.dropOwnIndex);
            sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
          });

          it('is not seeded as a cold-start leader', async () => {
            noPeer();
            mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
            syncthingServiceMock.getDbStatus.resolves({
              globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
            });

            const result = await stateMachine.manageFolderSyncState(mockParams);

            expect(result.cache.restarted).to.not.equal(true);
            expect(result.cache.designatedLeader).to.not.equal(true);
            sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
            sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          });
        }

        // No holder has the data to heal from, and nothing is left for a send to delete.
        if (reason === 'volumeLostItsData') {
          describe('whose own index is still to be dropped', () => {
            beforeEach(() => {
              aPeerHoldsTheData();
              mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
              syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 3 }));
              primaryRoleMock.owesIndexDrop.withArgs('test-app').returns(true);
            });

            it('has it dropped by the heal, before anything is read or reverted, and stays held that pass', async () => {
              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.calledOnceWithExactly(primaryRoleMock.dropOwnIndex, 'test-app');
              sinon.assert.notCalled(syncthingServiceMock.scanFolder);
              sinon.assert.notCalled(syncthingServiceMock.dbRevert);
              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            });

            it('heals as any other once it is dropped', async () => {
              await stateMachine.manageFolderSyncState(mockParams);
              primaryRoleMock.owesIndexDrop.withArgs('test-app').returns(false);
              primaryRoleMock.dropOwnIndex.resetHistory();

              await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(primaryRoleMock.dropOwnIndex);
              sinon.assert.calledOnce(syncthingServiceMock.dbRevert);
            });
          });

          // Its own index was dropped, so what it still lacks, and who has the data, is
          // the other holders' word, each from its own syncthing and its own volume.
          describe('and what the other holders say of it', () => {
            const GONE = '10.0.0.3:16127';
            const synced = (answer) => {
              aPeerHoldsTheData();
              if (answer) thePeerAnswers(answer);
              mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
              syncthingServiceMock.getDbStatus.resolves(syncedStatus());
            };
            const says = (changes) => ({ asked: { 'test-app': wholeAndLookedAt(changes) } });
            const staysHeld = (result) => {
              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            };

            [['an item', { needItems: 1 }], ['a deletion', { needDeletes: 2 }]].forEach(([what, asker]) => {
              it(`stays held while the other holder reads it as needing ${what}`, async () => {
                synced(says({ asker }));

                staysHeld(await stateMachine.manageFolderSyncState(mockParams));
              });
            });

            it('stays held while the other holder does not read it as connected', async () => {
              synced(says({ asker: { remoteState: 'unknown' } }));

              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
            });

            it('stays held on an answer that leaves out how the holder reads it', async () => {
              const answer = wholeAndLookedAt();
              delete answer.asker;
              synced({ asked: { 'test-app': answer } });

              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
            });

            it('stays held, and reverts nothing, beside a holder that does not answer for the folder', async () => {
              synced({ asked: {} });
              syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedFiles: 1 }));

              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
              sinon.assert.notCalled(syncthingServiceMock.dbRevert);
            });

            it('stays held while no peer of the app\'s locations answers for a device of the folder', async () => {
              synced();
              globalStateMock.syncthingDevicesIDCache.clear();
              syncthingServiceMock.getConfigDevices.resolves([]);

              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
            });

            it('stays held on the pass that first holds a part of the holder\'s list, and is released on the next', async () => {
              synced();
              delete mockParams.receiveOnlySyncthingAppsCache.get('test-app').listsHeld;

              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
              expect(result.heldFor).to.equal(false);
            });

            it('takes no holder for a source, and reverts nothing, on the pass that first holds a part of its list', async () => {
              synced();
              delete mockParams.receiveOnlySyncthingAppsCache.get('test-app').listsHeld;
              syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedFiles: 1 }));

              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
              sinon.assert.notCalled(syncthingServiceMock.dbRevert);

              await stateMachine.manageFolderSyncState(mockParams);
              sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
            });

            it('stays held for as long as it holds nothing of the holder\'s list', async () => {
              synced();
              syncthingServiceMock.getDbCompletion.resolves({
                completion: 100, globalBytes: 4096, remoteState: 'valid', needItems: 0, needDeletes: 0, sequence: 0,
              });

              await stateMachine.manageFolderSyncState(mockParams);
              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
            });

            [['has not yet looked at its volume', { diskHoldsItsData: null }],
              ['looked at its volume and found it without its data', { diskHoldsItsData: false }],
              ['has a folder that does not run', { running: false }]].forEach(([why, own]) => {
              it(`takes no holder for a source, and reverts nothing, while the only holder ${why}`, async () => {
                synced(says({ own }));
                syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedFiles: 1, receiveOnlyChangedDeletes: 3 }));

                staysHeld(await stateMachine.manageFolderSyncState(mockParams));
                sinon.assert.notCalled(syncthingServiceMock.dbRevert);
              });
            });

            it('takes for a source a holder that looked and holds its data, though it needs files itself', async () => {
              synced(says({ own: { needsNothing: false } }));
              syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedFiles: 1 }));

              await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
            });

            describe('with a third holder', () => {
              // the folder has a third device, GONE-DEVICE, at the app's third location
              const third = (answer) => {
                synced();
                syncthingServiceMock.getConfig.resolves({
                  folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }, { deviceID: 'GONE-DEVICE' }] }],
                });
                mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }, { ip: GONE, runningSince: 1000, broadcastedAt: 1000 }]);
                globalStateMock.syncthingDevicesIDCache.set(GONE, 'GONE-DEVICE');
                axiosMock.get.callsFake(async (url) => ({
                  data: { data: { ready: true, folders: [], ...(url.includes('10.0.0.3') ? answer : says()) } },
                }));
              };

              it('is released beside one whose volume is gone, which answers for no list', async () => {
                third({ volumeGone: ['test-app'] });
                syncthingServiceMock.getDbCompletion.withArgs({ folder: 'test-app', device: 'GONE-DEVICE' }).resolves({ remoteState: 'paused', sequence: 0 });

                const result = await stateMachine.manageFolderSyncState(mockParams);

                sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
                expect(result.heldFor).to.equal(false);
              });

              it('stays held on the pass that first holds a part of the third holder\'s list, whatever that holder says, and is released on the next', async () => {
                third(says());

                staysHeld(await stateMachine.manageFolderSyncState(mockParams));
                const result = await stateMachine.manageFolderSyncState(mockParams);

                sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
                expect(result.heldFor).to.equal(false);
              });

              it('stays held beside one that does not answer for the folder', async () => {
                third({ asked: {} });

                staysHeld(await stateMachine.manageFolderSyncState(mockParams));
              });

              it('stays held beside one that reads it as needing an item, whatever the first says', async () => {
                third(says({ asker: { needItems: 4 } }));
                mockParams.receiveOnlySyncthingAppsCache.get('test-app').listsHeld = { 'PEER-DEVICE': true, 'GONE-DEVICE': true };

                staysHeld(await stateMachine.manageFolderSyncState(mockParams));
              });
            });
          });

          // A holder on a release that does not answer for named folders: its answer carries
          // no `asked`, and it is heard by what that release says and by this node's own
          // syncthing, once this node holds its whole list.
          describe('beside a holder on a release that does not answer for named folders', () => {
            const beside = (answer = { folders: ['test-app'] }) => {
              aPeerHoldsTheData();
              thePeerAnswers(answer);
              mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
              syncthingServiceMock.getDbStatus.resolves(syncedStatus());
            };
            // the sequence this node held of that holder's list on the pass before: it holds 7 of it now
            const heldItsListAt = (sequence) => { mockParams.receiveOnlySyncthingAppsCache.get('test-app').listsHeld = { 'PEER-DEVICE': sequence }; };
            const staysHeld = (result) => {
              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            };
            const withAChangeOfItsOwn = () => syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedFiles: 1 }));

            [['sends', { folders: ['test-app'] }], ['holds', { holding: { 'test-app': { unreadable: true } } }]].forEach(([how, answer]) => {
              it(`is released once it holds the whole list of a holder that ${how} the folder, and needs nothing`, async () => {
                beside(answer);
                heldItsListAt(7);

                const result = await stateMachine.manageFolderSyncState(mockParams);

                sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
                expect(result.heldFor).to.equal(false);
              });

              it(`reverts its own changes to the copy of a holder that ${how} the folder`, async () => {
                beside(answer);
                heldItsListAt(7);
                withAChangeOfItsOwn();

                await stateMachine.manageFolderSyncState(mockParams);

                sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
              });
            });

            [['has moved since the pass before', 5], ['is first held', undefined]].forEach(([which, before]) => {
              it(`stays held, nothing reverted, on the pass in which that holder's list ${which}, and is released on the next`, async () => {
                beside();
                if (before === undefined) delete mockParams.receiveOnlySyncthingAppsCache.get('test-app').listsHeld;
                else heldItsListAt(before);
                withAChangeOfItsOwn();

                staysHeld(await stateMachine.manageFolderSyncState(mockParams));
                sinon.assert.notCalled(syncthingServiceMock.dbRevert);

                syncthingServiceMock.getDbStatus.resolves(syncedStatus());
                const result = await stateMachine.manageFolderSyncState(mockParams);

                sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
                expect(result.heldFor).to.equal(false);
              });
            });

            it('stays held while that holder\'s device is not connected, its list unmoved', async () => {
              beside();
              heldItsListAt(7);
              syncthingServiceMock.getDbCompletion.resolves({
                completion: 100, globalBytes: 4096, remoteState: 'unknown', needItems: 0, needDeletes: 0, sequence: 7,
              });

              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
            });

            [['holds it out', { heldOut: ['test-app'], folders: ['test-app'] }],
              ['has not looked at it', { notLookedAt: ['test-app'], holding: { 'test-app': { unreadable: true } } }],
              ['names it nowhere in its answer', {}]].forEach(([why, answer]) => {
              it(`takes for no source a holder that ${why}, and reverts nothing`, async () => {
                beside(answer);
                heldItsListAt(7);
                withAChangeOfItsOwn();

                staysHeld(await stateMachine.manageFolderSyncState(mockParams));
                sinon.assert.notCalled(syncthingServiceMock.dbRevert);
              });
            });

            it('does not hear a holder that is not ready', async () => {
              beside({ ready: false, folders: ['test-app'] });
              heldItsListAt(7);

              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
            });

            it('stays held beside one whose list has moved, though a holder that answers is a source and reads it as needing nothing', async () => {
              const OLD = '10.0.0.3:16127';
              beside();
              syncthingServiceMock.getConfig.resolves({
                folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }, { deviceID: 'OLD-DEVICE' }] }],
              });
              mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }, { ip: OLD, runningSince: 1000, broadcastedAt: 1000 }]);
              globalStateMock.syncthingDevicesIDCache.set(OLD, 'OLD-DEVICE');
              axiosMock.get.callsFake(async (url) => ({
                data: { data: { ready: true, folders: ['test-app'], ...(url.includes('10.0.0.3') ? {} : { asked: { 'test-app': wholeAndLookedAt() } }) } },
              }));
              mockParams.receiveOnlySyncthingAppsCache.get('test-app').listsHeld = { 'PEER-DEVICE': 7, 'OLD-DEVICE': 5 };

              staysHeld(await stateMachine.manageFolderSyncState(mockParams));
              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
              expect(result.heldFor).to.equal(false);
            });

            it('keeps the sequence it holds of each holder\'s list for the next pass', async () => {
              beside();
              heldItsListAt(5);

              const result = await stateMachine.manageFolderSyncState(mockParams);

              expect(result.cache.listsHeld).to.deep.equal({ 'PEER-DEVICE': 7 });
            });
          });

          describe('whose own index has not been read', () => {
            it('is not healed, reverted or released, whatever the other holders say', async () => {
              aPeerHoldsTheData();
              mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
              syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedFiles: 1 }));
              appsRuntimeStateMock.dataHold.withArgs('test-app').resolves({
                reason, at: RECORD_AT, scanned: true, indexUnread: true,
              });

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(syncthingServiceMock.dbRevert);
              sinon.assert.notCalled(syncthingServiceMock.scanFolder);
              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            });
          });

          describe('in a cluster whose index lists nothing', () => {
            // another holder, connected, whose own index of the cluster lists none of the owner's data
            const besideAHolderThatLists = (listsData) => {
              syncthingServiceMock.getConfig.resolves({
                folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }] }],
              });
              mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
              syncthingServiceMock.getDbCompletion.resolves({ completion: 100, remoteState: 'valid', sequence: 0 });
              thePeerAnswers({ asked: listsData === undefined ? {} : { 'test-app': { own: { running: true }, global: { listsData } } } });
            };
            const nothingListed = (changes = {}) => {
              noPeer();
              mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
              syncthingServiceMock.getDbStatus.resolves({
                globalBytes: 0, globalFiles: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0, ...changes,
              });
            };
            const holds = (files) => syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files }));
            const SAVED = {
              name: 'appdata/world.sav', type: 'FILE_INFO_TYPE_FILE', size: 700, modified: '2026-01-01T00:00:00Z',
            };

            it('is released as it stands, nothing reverted, when it holds data of its own', async () => {
              nothingListed({ receiveOnlyChangedFiles: 1, receiveOnlyChangedDeletes: 3 });
              holds([SAVED]);

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(syncthingServiceMock.dbRevert);
              sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
              expect(result.heldFor).to.equal(false);
            });

            it('sheds its changes first, and stays held that pass, when it holds none', async () => {
              nothingListed({ receiveOnlyChangedDeletes: 3 });
              holds([]);

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            });

            it('is released once it holds no data and no change', async () => {
              nothingListed();
              holds([]);

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(syncthingServiceMock.dbRevert);
              sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
              expect(result.heldFor).to.equal(false);
            });

            it('has the reconciler look at its component once it is released, and not while it stays held', async () => {
              nothingListed({ receiveOnlyChangedDeletes: 3 });
              holds([]);
              await stateMachine.manageFolderSyncState(mockParams);
              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              sinon.assert.neverCalledWith(appReconcilerMock.enqueue, 'test-app');

              nothingListed();
              await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
              sinon.assert.calledWithExactly(appReconcilerMock.enqueue, 'test-app');
              sinon.assert.callOrder(appsRuntimeStateMock.releaseDataHold, appReconcilerMock.enqueue);
            });

            it('stays held while what it holds cannot be read', async () => {
              nothingListed({ receiveOnlyChangedDeletes: 3 });
              syncthingServiceMock.eachDbLocalChanged.rejects(new Error('syncthing unavailable'));

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(syncthingServiceMock.dbRevert);
              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            });

            it('stays held while whether the index lists files of the owner\'s cannot be said', async () => {
              nothingListed({ globalFiles: 2 });
              appQueryServiceMock.fileMountNames.resolves(null);
              holds([]);

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            });

            it('stays held on counts syncthing has not scanned since the hold', async () => {
              nothingListed();
              holds([SAVED]);
              record(false);

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            });

            it('is released as it stands beside a holder whose own index lists nothing either, holding none of that holder\'s list', async () => {
              nothingListed({ receiveOnlyChangedFiles: 1 });
              holds([SAVED]);
              besideAHolderThatLists(false);

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(syncthingServiceMock.dbRevert);
              sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
              expect(result.heldFor).to.equal(false);
            });

            [['whose own index lists data', true],
              ['that cannot say whether its index lists data', null],
              ['that does not answer for the folder', undefined]].forEach(([which, listsData]) => {
              it(`stays held, nothing reverted, beside a holder ${which}`, async () => {
                nothingListed({ receiveOnlyChangedDeletes: 3 });
                holds([]);
                besideAHolderThatLists(listsData);

                const result = await stateMachine.manageFolderSyncState(mockParams);

                sinon.assert.notCalled(syncthingServiceMock.dbRevert);
                sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
                expect(result.heldFor).to.equal(reason);
              });
            });

            it('is released as it stands beside a holder on a release that does not answer for named folders, once it holds that holder\'s whole list', async () => {
              nothingListed({ receiveOnlyChangedFiles: 1 });
              holds([SAVED]);
              besideAHolderThatLists(undefined);
              syncthingServiceMock.getDbCompletion.resolves({ completion: 100, remoteState: 'valid', sequence: 3 });
              thePeerAnswers({ folders: ['test-app'] });

              const first = await stateMachine.manageFolderSyncState(mockParams);
              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(first.heldFor).to.equal(reason);

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(syncthingServiceMock.dbRevert);
              sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
              expect(result.heldFor).to.equal(false);
            });

            it('stays held beside a holder on such a release whose device is not connected, its list unmoved', async () => {
              nothingListed({ receiveOnlyChangedFiles: 1 });
              holds([SAVED]);
              besideAHolderThatLists(undefined);
              syncthingServiceMock.getDbCompletion.resolves({ completion: 100, remoteState: 'unknown', sequence: 3 });
              thePeerAnswers({ folders: ['test-app'] });

              await stateMachine.manageFolderSyncState(mockParams);
              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            });

            it('is released as it stands beside a holder whose volume is gone', async () => {
              nothingListed({ receiveOnlyChangedFiles: 1 });
              holds([SAVED]);
              besideAHolderThatLists(undefined);
              thePeerAnswers({ volumeGone: ['test-app'] });

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
              expect(result.heldFor).to.equal(false);
            });

            it('stays held while its own syncthing does not say which devices the folder has', async () => {
              nothingListed({ receiveOnlyChangedFiles: 1 });
              holds([SAVED]);
              syncthingServiceMock.getDeviceId.rejects(new Error('syncthing unreachable'));

              const result = await stateMachine.manageFolderSyncState(mockParams);
              syncthingServiceMock.getDeviceId.resolves('LOCAL-DEVICE');

              sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
              expect(result.heldFor).to.equal(reason);
            });
          });

          // A held copy that cannot take the data is nudged, and in the end removed.
          describe('while it cannot take the data', () => {
            const MIN = 60 * 1000;
            const stalled = (progress) => {
              aPeerHoldsTheData();
              syncthingServiceMock.getConfig.resolves({
                folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'PEER-DEVICE' }] }],
              });
              mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
              syncthingServiceMock.getDbStatus.resolves({
                globalBytes: 4096, inSyncBytes: 1024, state: 'idle', receiveOnlyChangedFiles: 0,
              });
              mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
                restarted: false, numberOfExecutions: 1, lastProgressBytes: 1024, ...progress,
              });
              heldThePeersListBefore();
            };

            it('is nudged once it has made no progress for the stall time', async () => {
              stalled({ lastProgressAt: Date.now() - 4 * MIN });

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.calledOnce(syncthingServiceMock.systemPause);
              expect(result.cannotSync).to.equal(undefined);
              expect(result.heldFor).to.equal(reason);
            });

            it('is to be removed with sustained evidence, whatever its volume now holds', async () => {
              stalled({
                lastProgressAt: Date.now() - 30 * MIN, nudgeCount: 3, lastNudgeAt: Date.now() - 16 * MIN, evidenceSince: Date.now() - 25 * MIN,
              });
              syncthingServiceMock.getDbStatus.resolves({
                globalBytes: 4096, inSyncBytes: 1024, state: 'idle', receiveOnlyChangedFiles: 1,
              });
              mockParams.everyHolderWrites = true;

              const result = await stateMachine.manageFolderSyncState(mockParams);

              expect(result.cannotSync, 'the pass is told the app is to be removed').to.equal(true);
            });

            it('is left alone while it is making progress', async () => {
              stalled({ lastProgressBytes: 512, lastProgressAt: Date.now() - 30 * MIN });

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(syncthingServiceMock.systemPause);
              expect(result.cannotSync).to.equal(undefined);
            });

            it('is neither nudged nor removed while no holder\'s node has looked at its volume and found the data', async () => {
              stalled({
                lastProgressAt: Date.now() - 30 * MIN, nudgeCount: 3, lastNudgeAt: Date.now() - 16 * MIN, evidenceSince: Date.now() - 25 * MIN,
              });
              thePeerAnswers({ asked: { 'test-app': wholeAndLookedAt({ own: { diskHoldsItsData: null } }) } });

              const result = await stateMachine.manageFolderSyncState(mockParams);

              sinon.assert.notCalled(syncthingServiceMock.systemPause);
              expect(result.cannotSync, 'the app is to be removed on a list alone').to.equal(undefined);
            });
          });
        } else {
          it('is neither nudged nor removed while it cannot take the data', async () => {
            const MIN = 60 * 1000;
            aPeerHoldsTheData();
            mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
            syncthingServiceMock.getDbStatus.resolves({
              globalBytes: 4096, inSyncBytes: 1024, state: 'idle', receiveOnlyChangedFiles: 0,
            });
            mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
              restarted: false, numberOfExecutions: 1, lastProgressBytes: 1024, lastProgressAt: Date.now() - 30 * MIN, nudgeCount: 3, lastNudgeAt: Date.now() - 16 * MIN, evidenceSince: Date.now() - 25 * MIN,
            });

            const result = await stateMachine.manageFolderSyncState(mockParams);

            sinon.assert.notCalled(syncthingServiceMock.systemPause);
            expect(result.cannotSync).to.equal(undefined);
          });
        }

        it('is released once it has synced from a peer that holds the data and keeps no local change', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());

          const result = await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
          sinon.assert.calledWithExactly(appReconcilerMock.enqueue, 'test-app');
          expect(result.heldFor, 'what the pass tells the monitor of the hold').to.equal(false);
        });

        it('tells the monitor the record still holds a folder it did not heal', async () => {
          noPeer();
          mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.heldFor).to.equal(reason);
        });

        it('reads no record of its own: it decides on the one the monitor read for the pass', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());

          await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.notCalled(syncthingFolderWritesMock.dataHoldReason);
        });

        it('reverts the deletions it holds to the peers\' copy, and stays held until they are gone', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 3 }));

          const result = await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
          expect(result.cache.restarted).to.not.equal(true);
          sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        });

        it('claims no holdings while held, so no peer defers to it', async () => {
          noPeer();
          mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());

          globalStateMock.folderStates.set('test-app', { state: 'notLookedAt' });

          await stateMachine.manageFolderSyncState(mockParams);

          expect(globalStateMock.folderStates.get('test-app')).to.deep.equal({ state: 'restoring' });
        });

        it('claims none at any moment of the pass, whatever it claimed before', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 3 }));
          globalStateMock.folderStates.set('test-app', { state: 'measured', bytes: 7, newestModified: 3 });
          let whileHealing;
          syncthingServiceMock.dbRevert.callsFake(async () => {
            whileHealing = { ...globalStateMock.folderStates.get('test-app') };
            return { status: 'success', data: {} };
          });

          await stateMachine.manageFolderSyncState(mockParams);

          expect(whileHealing).to.deep.equal({ state: 'restoring' });
        });

        it('stays held, without throwing, when its healed record cannot be cleared', async () => {
          aPeerHoldsTheData();
          mockParams.appLocation.resolves([{ ip: PEER, runningSince: 1000, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());
          appsRuntimeStateMock.releaseDataHold.rejects(new Error('database unavailable'));

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.cache.restarted).to.not.equal(true);
          sinon.assert.neverCalledWith(appReconcilerMock.enqueue, 'test-app');
          appsRuntimeStateMock.releaseDataHold.resolves();
        });

        it('is not released by its own folder sending, with no connected peer holding the data', async () => {
          syncthingServiceMock.getConfig.resolves({
            folders: [{ id: 'test-app', type: 'sendreceive', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }] }],
          });
          syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'unknown' });
          mockParams.syncFolder = { id: 'test-app', type: 'sendreceive' };
          mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus());

          await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        });

        // The heal of a folder the state machine does not run for asks no other holder,
        // so it releases a restore's hold and never a lost volume's.
        if (reason === 'restoreUnfinished') {
          it('releases a shared folder only from a connected peer that holds the data', async () => {
            syncthingServiceMock.getConfig.resolves({
              folders: [{ id: 'test-app', type: 'sendreceive', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }] }],
            });
            syncthingServiceMock.getDbStatus.resolves(syncedStatus());
            syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'unknown' });

            expect(await stateMachine.healHeldSharedFolder('test-app'), 'released with no connected peer').to.equal(false);
            sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);

            syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'valid' });
            expect(await stateMachine.healHeldSharedFolder('test-app'), 'released from a connected peer').to.equal(true);
            sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
          });
        } else {
          it('is not released by the heal of a shared folder, which asks no other holder', async () => {
            aPeerHoldsTheData();
            syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedFiles: 1 }));

            expect(await stateMachine.healHeldSharedFolder('test-app')).to.equal(false);

            sinon.assert.notCalled(syncthingServiceMock.dbRevert);
            sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
          });
        }

        describe('holding the app', () => {
          afterEach(() => operationRegistry.clear());

          // the heal that asks no other holder decides only a restore's hold
          if (reason === 'restoreUnfinished') {
            it('holds the app while it decides, so no restore sets a record it then clears', async () => {
              aPeerHoldsTheData();
              syncthingServiceMock.getDbStatus.resolves(syncedStatus());
              let answer;
              syncthingServiceMock.getDbCompletion.callsFake(() => new Promise((resolve) => { answer = resolve; }));

              const healing = stateMachine.healHeldSharedFolder('test-app');
              await settle();

              expect(operationRegistry.acquire('test-app', 'restore', 'test'), 'a restore asked for while the heal decides').to.equal(null);
              syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'valid' });
              answer({ completion: 100, globalBytes: 4096, remoteState: 'valid' });
              expect(await healing).to.equal(true);
              expect(operationRegistry.isHeld('test-app'), 'released once the heal ends').to.equal(false);
            });
          }

          it('holds a v1-3 app under the app\'s name, as a restore does', async () => {
            let answer;
            appsRuntimeStateMock.dataHold.withArgs('fluxlegacyapp').callsFake(() => new Promise((resolve) => { answer = resolve; }));

            const healing = stateMachine.healHeldSharedFolder('fluxlegacyapp');
            await settle();

            expect(operationRegistry.acquire('legacyapp', 'restore', 'test'), 'a restore asked for while the heal decides').to.equal(null);
            answer(null);
            expect(await healing).to.equal(false);
            expect(operationRegistry.isHeld('legacyapp'), 'released once the heal ends').to.equal(false);
          });

          it('does not run while another operation holds the app, and the folder stays held', async () => {
            aPeerHoldsTheData();
            syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 3 }));
            operationRegistry.acquire('test-app', 'restore', 'test');

            expect(await stateMachine.healHeldSharedFolder('test-app')).to.equal(false);

            sinon.assert.notCalled(syncthingServiceMock.dbRevert);
            sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
            expect(operationRegistry.get('test-app').type, 'the restore still holds it').to.equal('restore');
          });
        });

        it('reverts nothing when no peer holds the data, and stays held', async () => {
          noPeer();
          mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
          syncthingServiceMock.getDbStatus.resolves(syncedStatus({ receiveOnlyChangedDeletes: 3 }));

          const result = await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          expect(result.cache.restarted).to.not.equal(true);
          sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        });
      });

      describe(`a replicated (r:) folder ${which}`, () => {
        beforeEach(() => {
          mockParams.containerDataFlags = 'r';
          fsMock.promises.readdir.resolves([]);
          mockParams.heldFor = reason;
          mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
          syncthingServiceMock.getConfig.resolves({
            folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'SELF' }] }],
          });
          syncthingServiceMock.getDbStatus.resolves({
            globalBytes: 4096, inSyncBytes: 4096, state: 'idle', receiveOnlyChangedFiles: 0,
          });
        });

        it('takes healing, and receives, when the folder already sends', async () => {
          mockParams.syncFolder = { id: 'test-app', type: 'sendreceive' };
          mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.syncthingFolder.type).to.equal('receiveonly');
          expect(result.cache.restarted).to.equal(false);
          sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
        });

        it('takes healing when its folder was settled as ready', async () => {
          mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
          mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.syncthingFolder.type).to.equal('receiveonly');
          expect(result.cache.restarted).to.equal(false);
        });
      });
    });

    describe('an r: container already running on a syncing folder', () => {
      beforeEach(() => {
        mockParams.syncFolder = { type: 'sendreceive' };
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } });
        appReconcilerMock.setControllerDesired.resetHistory();
        appReconcilerMock.hasControllerOpinion.reset();
        appReconcilerMock.adoptControllerDesired.reset();
        appReconcilerMock.adoptControllerDesired.resolves(true);
      });

      it('leaves an opinion this process holds alone', async () => {
        appReconcilerMock.hasControllerOpinion.returns(true);

        await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.calledWith(appReconcilerMock.hasControllerOpinion, 'test-app');
        sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
        sinon.assert.notCalled(appReconcilerMock.adoptControllerDesired);
      });

      // A FluxOS restart leaves the container running with no opinion in this
      // process. Nothing needs starting, so the verdict is adopted, not requested.
      it('adopts running when this process holds no opinion', async () => {
        appReconcilerMock.hasControllerOpinion.returns(false);

        await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.calledOnceWithExactly(appReconcilerMock.adoptControllerDesired, 'test-app', 'running', sinon.match.string);
        sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
      });

      it('leaves a g: component to the election', async () => {
        mockParams.containerDataFlags = 'g';
        appReconcilerMock.hasControllerOpinion.returns(false);

        await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.notCalled(appReconcilerMock.adoptControllerDesired);
        sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
      });
    });

    // A FluxOS restart between an update taking a container away and making its new
    // one leaves the component with no container and this process with no opinion:
    // asked to run, the reconciler makes it again.
    describe('an r: component whose container is gone, on a syncing folder', () => {
      beforeEach(() => {
        mockParams.syncFolder = { type: 'sendreceive' };
        dockerServiceMock.dockerContainerInspect.rejects(Object.assign(new Error('no such container'), { statusCode: 404 }));
        appReconcilerMock.setControllerDesired.resetHistory();
        appReconcilerMock.hasControllerOpinion.reset();
        appReconcilerMock.hasControllerOpinion.returns(false);
      });

      it('is asked to run', async () => {
        await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
      });

      it('is left for the next pass while docker cannot say whether it is there', async () => {
        dockerServiceMock.dockerContainerInspect.rejects(new Error('docker unavailable'));

        await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
      });
    });

    // An r: copy has caught up only while its folder sends: one whose folder receives
    // or is missing catches up before it runs, whatever its container is doing and
    // on every pass, the first included.
    describe('an r: copy whose folder does not send', () => {
      const catchesUp = (result) => {
        expect(result.syncthingFolder.type).to.equal('receiveonly');
        expect(result.cache).to.deep.equal({ numberOfExecutions: 1 });
        sinon.assert.calledOnceWithExactly(appReconcilerMock.setControllerDesired, 'test-app', 'stopped', sinon.match.string);
      };

      [
        ['no folder', null],
        ['a receive-only folder', { type: 'receiveonly' }],
      ].forEach(([what, syncFolder]) => {
        it(`stops a running container and receives first on the first pass, with ${what}`, async () => {
          mockParams.syncthingAppsFirstRun = true;
          mockParams.syncFolder = syncFolder;
          dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } });

          catchesUp(await stateMachine.manageFolderSyncState(mockParams));
        });

        it(`receives first on the first pass with its container stopped, with ${what}`, async () => {
          mockParams.syncthingAppsFirstRun = true;
          mockParams.syncFolder = syncFolder;
          dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });

          catchesUp(await stateMachine.manageFolderSyncState(mockParams));
        });
      });

      it('catches up again when its folder is gone after it was ready', async () => {
        mockParams.syncFolder = null;
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } });

        catchesUp(await stateMachine.manageFolderSyncState(mockParams));
      });
    });

    // Whether a g: component runs is its election's: the state machine never stops
    // it, and says only whether its copy is ready to be elected.
    describe('a g: copy with no recorded progress', () => {
      beforeEach(() => {
        mockParams.containerDataFlags = 'g';
      });

      [
        ['on the first pass, with no folder', true, null, undefined],
        ['on the first pass, with a receive-only folder', true, { type: 'receiveonly' }, undefined],
        ['met again after it was passed over', false, { type: 'receiveonly' }, { firstEncounterSkipped: true }],
      ].forEach(([when, firstRun, syncFolder, cached]) => {
        it(`is ready and not stopped while it runs here as the primary, ${when}`, async () => {
          mockParams.syncthingAppsFirstRun = firstRun;
          mockParams.syncFolder = syncFolder;
          if (cached) mockParams.receiveOnlySyncthingAppsCache.set('test-app', cached);
          dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } });

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.cache).to.deep.equal({ restarted: true });
          sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
        });

        it(`is a standby not yet ready, and nothing is started, while it is stopped, ${when}`, async () => {
          mockParams.syncthingAppsFirstRun = firstRun;
          mockParams.syncFolder = syncFolder;
          if (cached) mockParams.receiveOnlySyncthingAppsCache.set('test-app', cached);
          dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.cache).to.deep.equal({ restarted: false, numberOfExecutions: 1 });
          sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
        });
      });

      it('is taken as a standby when its container cannot be inspected', async () => {
        mockParams.syncthingAppsFirstRun = true;
        mockParams.syncFolder = null;
        dockerServiceMock.dockerContainerInspect.rejects(new Error('docker unavailable'));

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cache).to.deep.equal({ restarted: false, numberOfExecutions: 1 });
        sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
      });
    });

    it('runs no permission sweep on promotion: synced files arrive owned by their writer', async () => {
      fsMock.promises.readdir.resolves([]);
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
      mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);
      expect(result.syncthingFolder.type, 'the fixture must reach a promotion, or nothing could have been swept').to.equal('sendreceive');

      const chmods = serviceHelperMock.runCommand.getCalls().filter((call) => call.args[0] === 'chmod');
      expect(chmods, 'a mode sweep over a synced folder is a modification of every file in it').to.have.length(0);
    });

    it('names a single-writer leader without deciding its folder type: the role makes it send when it starts', async () => {
      mockParams.containerDataFlags = 'g';
      fsMock.promises.readdir.resolves([]);
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
      mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder, 'a g: folder\'s type is its primary role\'s').to.not.have.property('type');
      expect(result.cache.restarted, 'the election reads this as ready to start').to.be.true;
      sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
    });

    it('keeps the ready mark of a single-writer standby, and decides no type for its folder', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder, 'a g: folder\'s type is its primary role\'s').to.not.have.property('type');
      expect(result.cache).to.deep.equal({ restarted: true });
      sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
    });

    // A ready standby is not measured, so a peer about to seed must not wait on it:
    // every state but a measurement it already holds becomes no claim.
    [
      ['not looked at', { state: 'notLookedAt' }, { state: 'noClaim' }],
      ['held out', { state: 'heldOut' }, { state: 'noClaim' }],
      ['measured', { state: 'measured', bytes: 7, newestModified: 3 }, { state: 'measured', bytes: 7, newestModified: 3 }],
    ].forEach(([what, before, after]) => {
      it(`records a ready single-writer standby it found ${what} as ${after.state}`, async () => {
        mockParams.containerDataFlags = 'g';
        mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
        globalStateMock.folderStates.set('test-app', before);

        await stateMachine.manageFolderSyncState(mockParams);

        expect(globalStateMock.folderStates.get('test-app')).to.deep.equal(after);
      });
    });

    // A receiveonly folder keeps its own deviations, owner and mode included, and
    // the primary counts every one of them as outstanding for this node.
    it('reverts a ready single-writer standby whose directories differ from the cluster', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
        receiveOnlyChangedFiles: 0,
        receiveOnlyChangedDirectories: 1,
      });

      const publish = sinon.stub(fluxEventBus, 'publish');
      try {
        // The primary runs the app on another holder.
        peerComponentMock.componentStateOnOtherHolders.resolves('running');
        // The first pass asks for the check; the next asks for the revert its answer allows.
        await stateMachine.manageFolderSyncState(mockParams);
        await checksSettled();
        const result = await stateMachine.manageFolderSyncState(mockParams);
        await checksSettled();

        sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
        expect(result.syncthingFolder, 'a g: folder\'s type is its primary role\'s').to.not.have.property('type');
        expect(result.cache).to.include({ restarted: true });
        sinon.assert.calledWithExactly(publish, 'syncthing:localChangesReverted', {
          folder: 'test-app', files: 0, directories: 1, deletes: 0,
        });
      } finally {
        publish.restore();
      }
    });

    it('reports no revert when syncthing refuses it', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
        receiveOnlyChangedFiles: 2,
        receiveOnlyChangedDirectories: 0,
      });
      syncthingServiceMock.dbRevert.resolves({ status: 'error', data: { message: 'folder is not running' } });

      const publish = sinon.stub(fluxEventBus, 'publish');
      try {
        // The primary runs the app on another holder.
        peerComponentMock.componentStateOnOtherHolders.resolves('running');
        // The first pass asks for the check; the next asks for the revert its answer allows.
        await stateMachine.manageFolderSyncState(mockParams);
        await checksSettled();
        await stateMachine.manageFolderSyncState(mockParams);
        await checksSettled();

        sinon.assert.calledOnce(syncthingServiceMock.dbRevert);
        sinon.assert.neverCalledWith(publish, 'syncthing:localChangesReverted');
      } finally {
        publish.restore();
      }
    });

    it('does not revert a ready single-writer standby that is still pulling', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 400,
        state: 'syncing',
        receiveOnlyChangedFiles: 2,
        receiveOnlyChangedDirectories: 1,
      });

      await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.notCalled(syncthingServiceMock.dbRevert);
    });

    it('does not revert a ready single-writer standby with no local changes', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
        receiveOnlyChangedFiles: 0,
        receiveOnlyChangedDirectories: 0,
      });

      await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.calledOnce(syncthingServiceMock.getDbStatus);
      sinon.assert.notCalled(syncthingServiceMock.dbRevert);
    });

    it('stops at its checkpoint before asking for a sending folder it does not hold to be held as a standby', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'sendreceive' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      appQueryServiceMock.holdsComponent.resolves(false);
      const checkpoint = sinon.stub(fluxEventBus, 'checkpoint').resolves();
      try {
        await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.calledWithExactly(checkpoint, 'syncthing:beforeStandbyHold', 'test-app');
        sinon.assert.callOrder(checkpoint.withArgs('syncthing:beforeStandbyHold'), primaryRoleMock.holdAsStandby);
      } finally {
        checkpoint.restore();
      }
    });

    it('demotes a single-writer folder found sendreceive on a node that does not hold it', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'sendreceive' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      appQueryServiceMock.holdsComponent.resolves(false);

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.calledWith(appQueryServiceMock.holdsComponent, 'test-app');
      sinon.assert.calledOnceWithExactly(primaryRoleMock.holdAsStandby, 'app_test', 'test-app', { othersHold: sinon.match.func });
      expect(result.syncthingFolder, 'a g: folder\'s type is its primary role\'s').to.not.have.property('type');
      expect(result.cache).to.deep.equal({ restarted: false, numberOfExecutions: 0 });
      sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
    });

    describe('a single-writer folder that sends on a node that does not hold it', () => {
      const demote = async () => {
        mockParams.containerDataFlags = 'g';
        mockParams.syncFolder = { id: 'test-app', type: 'sendreceive', paused: true };
        mockParams.syncthingFolder = { id: 'test-app', paused: false };
        appQueryServiceMock.holdsComponent.resolves(false);
        const result = await stateMachine.manageFolderSyncState(mockParams);
        return { result, othersHold: primaryRoleMock.holdAsStandby.firstCall.args[2].othersHold };
      };

      it('leaves its pause out of the pass\'s write, for its primary role to decide', async () => {
        mockParams.readAppLocation = sinon.stub().resolves([]);

        const { result } = await demote();

        expect(result.syncthingFolder).to.not.have.property('paused');
      });

      // The election asks the same question of the same holders, through the
      // same function, so whichever reaches the folder first answers alike.
      it('asks every other holder its location records name', async () => {
        mockParams.readAppLocation = sinon.stub().resolves([]);
        peerComponentMock.componentStateOnOtherHolders.resolves(PeerComponent.RUNNING);

        const { othersHold } = await demote();

        expect(await othersHold()).to.equal(PeerComponent.RUNNING);
        const [readLocations, localSocketAddr, ctx, options] = peerComponentMock.componentStateOnOtherHolders.firstCall.args;
        expect(readLocations).to.equal(mockParams.readAppLocation);
        expect(localSocketAddr).to.equal(mockParams.localSocketAddr);
        expect(ctx).to.include({ identifier: 'app_test', appName: 'test-app' });
        expect(ctx.appIds).to.deep.equal(['test-app']);
        expect(options, 'a node FDM names').to.equal(undefined);
      });

      // A holder running any g: component of the app is its primary, and this
      // folder's unsent changes are not to go out beside it.
      it('asks about every g: component of the app', async () => {
        mockParams.readAppLocation = sinon.stub().resolves([]);
        mockParams.electedSiblings = ['fluxweb_test-app'];

        const { othersHold } = await demote();
        await othersHold();

        const [, , ctx] = peerComponentMock.componentStateOnOtherHolders.firstCall.args;
        expect(ctx.appIds).to.deep.equal(['test-app', 'fluxweb_test-app']);
      });
    });

    it('leaves the pause of a sending single-writer folder out of the write when what it holds cannot be read', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'sendreceive', paused: true };
      mockParams.syncthingFolder = { id: 'test-app', paused: false };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      appQueryServiceMock.holdsComponent.resolves(null);
      dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder).to.not.have.property('paused');
      sinon.assert.notCalled(primaryRoleMock.holdAsStandby);
    });

    it('unpauses a sending single-writer folder this node holds', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'sendreceive', paused: true };
      mockParams.syncthingFolder = { id: 'test-app', paused: false };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      appQueryServiceMock.holdsComponent.resolves(true);
      dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder).to.include({ paused: false });
    });

    // Held covers a primary its owner stopped to work on its data, which has no
    // running container: demoting it would revert the owner's edits.
    it('does not demote a single-writer folder while this node holds it, running or not', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'sendreceive' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
      appQueryServiceMock.holdsComponent.resolves(true);

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.notCalled(primaryRoleMock.holdAsStandby);
      expect(result.syncthingFolder, 'a g: folder\'s type is its primary role\'s').to.not.have.property('type');
      expect(result.cache).to.deep.equal({ restarted: true });
    });

    it('does not demote when what this node holds cannot be read', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.syncFolder = { id: 'test-app', type: 'sendreceive' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      appQueryServiceMock.holdsComponent.resolves(null);

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.notCalled(primaryRoleMock.holdAsStandby);
      expect(result.syncthingFolder, 'a g: folder\'s type is its primary role\'s').to.not.have.property('type');
    });

    it('never demotes a replicated folder for a stopped container', async () => {
      mockParams.containerDataFlags = 'r';
      mockParams.syncFolder = { id: 'test-app', type: 'sendreceive' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
      dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
      appQueryServiceMock.holdsComponent.resolves(false);

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
    });

    // The figure peers rank this node by. It is published where it is computed, and
    // it has to mean the same thing as the node's own use of it.
    it('publishes what it holds for the peers that rank it', async () => {
      fsMock.promises.readdir.resolves([]);
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
      mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({
        files: [localEntry('appdata/world.db', 5821604997, '2026-09-16T23:00:00Z')],
      }));

      await stateMachine.manageFolderSyncState(mockParams);

      expect(globalStateMock.folderStates.get('test-app')).to.include({ state: 'measured', bytes: 5821604997 });
    });

    // A read it cannot make is not a smaller claim, it is no claim - and the node
    // stands down on exactly that. Left up, the last good figure makes every peer
    // defer to a node that is refusing to lead, and nobody seeds. Recorded as
    // no claim rather than removed, so the folder is not one it has yet to look at.
    it('records the folder as no claim when it can no longer read what it holds', async () => {
      globalStateMock.folderStates.set('test-app', { state: 'measured', bytes: 5821604997, newestModified: 200 });
      globalStateMock.folderStates.set('other-app', { state: 'measured', bytes: 900, newestModified: 100 });
      fsMock.promises.readdir.resolves([]);
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
      mockParams.appLocation.resolves([{ ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });
      syncthingServiceMock.eachDbLocalChanged.rejects(new Error('connect ECONNREFUSED'));

      await stateMachine.manageFolderSyncState(mockParams);

      expect(globalStateMock.folderStates.get('test-app'), 'an unreadable folder still claims its last good figure').to.deep.equal({ state: 'noClaim' });
      expect(globalStateMock.folderStates.get('other-app'), 'another folder\'s claim is not this folder\'s to withdraw').to.include({ state: 'measured' });
    });

    // The status read for the decision is the one the disk is judged against. Read
    // a second time, a status that failed or read empty in between paired this
    // reading's "synced" with that one's "nothing to check", and an empty volume
    // was promoted - its missing files sent to every peer as deletions.
    it('does not promote a synced folder over an empty disk when syncthing\'s status reads empty a moment later', async () => {
      fsMock.promises.readdir.resolves([]);
      mockParams.containerDataFlags = 'r';
      mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: false, numberOfExecutions: 1 });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: '2026-01-01T00:00:00Z', broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: '2026-01-01T00:01:00Z', broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resetBehavior();
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, globalFiles: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });
      syncthingServiceMock.getDbStatus.onFirstCall().resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type, 'the empty volume was promoted').to.equal('receiveonly');
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
    });

    describe('a synced copy whose volume is found without its data at the promotion check', () => {
      const syncedOver = (disk) => {
        fsMock.promises.readdir.resolves(disk);
        mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: false, numberOfExecutions: 1 });
        mockParams.appLocation.resolves([
          { ip: '10.0.0.0:16127', runningSince: '2026-01-01T00:00:00Z', broadcastedAt: 1000 },
          { ip: '10.0.0.1:16127', runningSince: '2026-01-01T00:01:00Z', broadcastedAt: 1000 },
        ]);
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, state: 'idle', receiveOnlyChangedFiles: 0,
        });
      };

      ['r', 'g'].forEach((mode) => {
        it(`has its data held, and is not made ready, as a ${mode}: folder`, async () => {
          mockParams.containerDataFlags = mode;
          syncedOver([]);
          appReconcilerMock.enqueue.resetHistory();

          const result = await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'test-app');
          sinon.assert.calledWith(appReconcilerMock.enqueue, 'test-app');
          expect(result.cache.restarted).to.not.equal(true);
          expect(result.skipProcessing, 'a folder whose index was not dropped is written by the pass').to.not.equal(true);
        });

        it(`is left out of the rest of the pass once its index is dropped, as a ${mode}: folder`, async () => {
          mockParams.containerDataFlags = mode;
          syncedOver([]);
          primaryRoleMock.holdForLostVolume.resolves(true);

          const result = await stateMachine.manageFolderSyncState(mockParams);

          sinon.assert.calledOnceWithExactly(primaryRoleMock.holdForLostVolume, 'test-app');
          expect(result.skipProcessing).to.equal(true);
          expect(result.cache.restarted).to.not.equal(true);
          // the next pass is not left out for it
          primaryRoleMock.holdForLostVolume.resolves(false);
          expect((await stateMachine.manageFolderSyncState(mockParams)).skipProcessing).to.not.equal(true);
        });
      });

      it('holds nothing when the promotion is refused for a volume that is not mounted', async () => {
        mockParams.containerDataFlags = 'r';
        syncedOver([]);
        volumeServiceMock.isPathMounted.resolves(false);

        const result = await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        expect(result.cache.restarted).to.not.equal(true);
      });
    });

    it('should elect leader and start immediately', async () => {
      // A cold start holds nothing, so the volume is empty too - the seed guard reads
      // the disk, and the suite default puts files there for verifyFolderMountSafety.
      fsMock.promises.readdir.resolves([]);
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5, // leadership already confirmed over prior cycles
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      // cold start: the folder is empty, which is what makes the unchecked seed sound
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
      // The state machine only DECIDES: it records intent, and the monitor
      // raises designatedLeader once the folder batch is applied. Raised here,
      // masterSlaveApps could start a primary against a folder whose
      // promotion has not reached syncthing yet.
      expect(result.cache.designationPending).to.be.true;
      expect(result.cache.designatedLeader).to.not.equal(true);
      // the start is now declared to the reconciler, not done imperatively here
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
    });

    it('does not crown itself while its own peers are silent - an isolated node cannot seed', async () => {
      // The same floor holderIsGone asks of a silent holder, asked of this node
      // before its own election can confirm: a node whose peers have all gone
      // quiet is the one that fell over, and letting it seed anyway starts the
      // app on a partition's minority side while the majority defers to its IP.
      // Identical to the seed test above in every respect but the peers.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 0, total: 8 });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.not.equal('sendreceive');
      expect(result.cache.designatedLeader).to.not.equal(true);
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
      // The confirmation itself must not survive isolation: a heal is followed
      // by LEADER_CONFIRM_COUNT clean passes, not an instant seed on stale wins.
      expect(result.cache.leaderStreak).to.equal(0);
    });

    it('confirms again after a heal - isolation resets the streak, it does not end the candidacy', async () => {
      // A cold start holds nothing, so the volume is empty too - the seed guard reads
      // the disk, and the suite default puts files there for verifyFolderMountSafety.
      fsMock.promises.readdir.resolves([]);
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      fluxCommunicationMock.peerResponsiveness.returns({ responding: 0, total: 8 });
      let result = await stateMachine.manageFolderSyncState(mockParams);
      expect(result.syncthingFolder.type).to.not.equal('sendreceive');

      // Healed. The stale streak is gone, so the win must confirm afresh over
      // LEADER_CONFIRM_COUNT passes - deliberately not seeding on the first.
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
      for (let pass = 1; pass <= 2; pass += 1) {
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', result.cache);
        // A liveness view is one pass's snapshot - the monitor builds a fresh
        // one each pass, and so does this loop, else the isolated verdict is
        // memoized across the heal.
        mockParams.liveness = createPeerFolderLiveness();
        // eslint-disable-next-line no-await-in-loop
        result = await stateMachine.manageFolderSyncState(mockParams);
        if (pass === 1) expect(result.syncthingFolder.type).to.not.equal('sendreceive');
      }
      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.designationPending).to.be.true;
    });

    it('does not seed a partial copy: a confirmed leader mid-sync stays receiveonly', async () => {
      // The seed path skips the sync check because a cold-start seed has nothing
      // to lose - an empty folder, or a synced survivor. A node can now reach the
      // seed election MID-SYNC (its source dropped from the election as provably
      // gone, the list collapsed to itself), and promoting there publishes a
      // partial copy as the truth: the missing files become deletions on every
      // peer the moment a source returns.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 100000, inSyncBytes: 40000, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
    });

    it('takes over when the elected holder is gone and this node is well connected', async () => {
      // The election picks by identity and carries no liveness, so a dead holder
      // keeps winning it and every survivor defers to a node that is not there -
      // until its location broadcast expires, 125 minutes later, with the app down
      // the whole time. This node is NOT the lowest IP, so without the exclusion it
      // would never elect itself at all.
      mockParams.localSocketAddr = '10.0.0.2:16127';
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      // the lowest-IP holder answers nothing; this node's own peers are fine
      axiosMock.get.rejects(new Error('connect ECONNREFUSED'));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
      // and the exclusion has its evidence: this node's syncthing was asked
      // about the holder's device and answered that it is not connected
      globalStateMock.syncthingDevicesIDCache.set('10.0.0.1:16127', 'HOLDER-DEVICE-ID');
      syncthingServiceMock.getDbCompletion.resolves({ remoteState: 'unknown', completion: 0, globalBytes: 0 });
      syncthingServiceMock.getDeviceStats.resolves({ 'HOLDER-DEVICE-ID': { lastSeen: '2026-09-25T14:00:00Z' } });
      // the survivor had been syncing alongside and holds a full copy - a partial
      // survivor must NOT take over (covered by the partial-copy test above)
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 100000, inSyncBytes: 100000, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
    });

    it('cannot declare a holder gone without evidence - an unresolvable device keeps it', async () => {
      // Same silent holder, same healthy peers - but this node never resolved
      // the holder's syncthing device: its own process restarted during the
      // holder's outage, and a device it cannot ask about proves nothing.
      // Gone requires evidence, and the node with the least knowledge must
      // not be the one that authorises a second writer.
      mockParams.localSocketAddr = '10.0.0.2:16127';
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.rejects(new Error('connect ECONNREFUSED'));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
      // an empty folder, so no route to sendreceive exists except winning the
      // election - which requires the holder's exclusion, which has no evidence
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.not.equal('sendreceive');
      expect(result.cache.designationPending).to.not.equal(true);
      expect(result.cache.designatedLeader).to.not.equal(true);
    });

    it('leaves a holder that announced a shutdown in the election until its expiry has passed', async () => {
      // A clean shutdown closes the holder's connection as surely as a death,
      // and a node back from a reboot within ABSENCE_GRACE_MS keeps what it holds.
      mockParams.localSocketAddr = '10.0.0.2:16127';
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.rejects(new Error('connect ECONNREFUSED'));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
      globalStateMock.syncthingDevicesIDCache.set('10.0.0.1:16127', 'HOLDER-DEVICE-ID');
      syncthingServiceMock.getDbCompletion.resolves({ remoteState: 'unknown', completion: 0, globalBytes: 0 });
      syncthingServiceMock.getDeviceStats.resolves({ 'HOLDER-DEVICE-ID': { lastSeen: '2026-09-25T14:00:00Z' } });
      // an empty folder, so no route to sendreceive exists except winning the
      // election - which requires the holder's exclusion
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });
      registryManagerMock.shuttingDownNodes.resolves(['10.0.0.1:16127']);

      const result = await stateMachine.manageFolderSyncState(mockParams);

      // the holder's closed connection was read, and only its shutdown kept it
      // in the election, which this node therefore did not win
      expect(registryManagerMock.shuttingDownNodes.called).to.be.true;
      expect(result.syncthingFolder.type).to.not.equal('sendreceive');
      expect(result.cache.designationPending).to.not.equal(true);
      expect(result.cache.designatedLeader).to.not.equal(true);
    });

    it('leaves a holder whose syncthing is still connected in the election - its FluxOS is restarting, not gone', async () => {
      // FluxOS and syncthing are separate processes on that node. A FluxOS
      // restart takes the API away for tens of seconds while syncthing and the
      // container carry on writing, so API silence alone would drop a live
      // writer out of the election and put a second writable copy beside it.
      // A live sync connection is the evidence the API cannot give.
      mockParams.localSocketAddr = '10.0.0.2:16127';
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      // Same conditions as the takeover test above: the holder's API is silent
      // and this node's own peers are healthy. Only the sync connection differs.
      axiosMock.get.rejects(new Error('connect ECONNREFUSED'));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 100000, inSyncBytes: 100000, state: 'idle', receiveOnlyChangedFiles: 0,
      });
      globalStateMock.syncthingDevicesIDCache.set('10.0.0.1:16127', 'HOLDER-DEVICE-ID');
      syncthingServiceMock.getDbCompletion.resolves({ remoteState: 'valid', completion: 100, globalBytes: 100000 });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      // The holder stays in the election, so this node does not win it. Asserted
      // on the designation rather than on the folder type, because a synced
      // follower reaches sendreceive by its own route and that route is not what
      // this guard governs.
      expect(result.cache.designatedLeader).to.not.equal(true);
      // Asked about THIS folder: the completion endpoint's aggregate form never
      // sets remoteState, so a query without one reports 'unknown' and would
      // veto nothing.
      const asked = syncthingServiceMock.getDbCompletion.getCalls()
        .find((call) => call.args[0]?.device === 'HOLDER-DEVICE-ID');
      expect(asked, 'the holder was never asked about').to.not.equal(undefined);
      expect(asked.args[0].folder).to.equal('test-app');
    });

    it('leaves a holder that answers an error status in the election - it replied, so it is alive', async () => {
      // The whole second-writer path this PR could have shipped. /apps/promotedfolders
      // is new, so every node not yet upgraded answers 404 - and a 404 read as death
      // drops a live holder out of the election, lets this node win it, and puts a
      // second writable copy alongside a holder that is still writing. A reply is a
      // reply: silence is the only thing that means gone.
      mockParams.localSocketAddr = '10.0.0.2:16127';
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.rejects(httpStatus(404));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
      // An empty folder, so the election is the only thing that can promote here:
      // a synced one promotes on its own completion and would hide the answer.
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
    });

    it('keeps deferring to an unreachable holder when this node is the one cut off', async () => {
      // Identical failed request, opposite meaning. The holder is very likely still
      // serving on the other side of the split, and electing ourselves over it is a
      // second writable copy - the outage is the correct outcome here.
      mockParams.localSocketAddr = '10.0.0.2:16127';
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.rejects(new Error('connect ECONNREFUSED'));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 0, total: 8 });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
    });

    it('leaves the election alone while the elected holder still answers', async () => {
      // The probe runs on the deferring path every pass, so a reachable holder must
      // cost nothing but the request - it must not be dropped, and this node must
      // not elect itself over it.
      mockParams.localSocketAddr = '10.0.0.2:16127';
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.resolves({ data: { data: { ready: true, folders: [] } } });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
    });

    it('names no seed while a peer already holds the writable copy', async () => {
      // The peer decided from a smaller view of the holder list and seeded; seeding
      // here too would leave two first copies of the same folder. With the copy
      // already held there is nothing left to seed, so this node is not elected, and
      // announces no intent to seed for its peers to stand aside for.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.resolves({ data: { data: { ready: true, folders: ['test-app'] } } });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
      sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
      expect(globalStateMock.seedMarks.has('test-app'), 'a seed mark raised beside the writable copy').to.equal(false);
      expect(result.cache.leaderStreak, 'elected to seed beside the writable copy').to.equal(0);
    });

    // Two holders can each be elected to seed - each decides from its own view of
    // the claims - and confirm on the same pass. Each announces its intent when it is
    // elected, marks itself deciding before it reads its peers, and reads them fresh:
    // a holder that has decided, or that also intends to and ranks first, keeps this
    // node from seeding.
    describe('the seed decision between holders that can reach each other', () => {
      const confirmedSeed = ({ local = '10.0.0.1:16127', ownFiles = [] } = {}) => {
        mockParams.localSocketAddr = local;
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
          restarted: false, numberOfExecutions: 1, leaderStreak: 5,
        });
        mockParams.appLocation.resolves([
          { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
          { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
        ]);
        fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
        fsMock.promises.readdir.resolves([]);
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
        });
        syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: ownFiles }));
      };
      const rivalAnswers = (seeding) => {
        axiosMock.get.resolves({ data: { data: { ready: true, folders: [], seeding } } });
      };
      let count;
      beforeEach(() => { count = sinon.stub(fluxEventBus, 'count'); });
      afterEach(() => { count.restore(); });
      const outcomes = () => count.getCalls()
        .filter((call) => call.args[0] === 'syncthing:seedDecision').map((call) => call.args[2]);

      it('seeds, and marks it decided, when no rival answers with a mark', async () => {
        confirmedSeed();
        rivalAnswers({});

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
        expect(globalStateMock.seedMarks.get('test-app')).to.include({ stage: 'decided' });
        expect(outcomes()).to.deep.equal(['seeded']);
      });

      it('marks itself deciding before it reads its peers', async () => {
        confirmedSeed();
        const seenAtRead = [];
        axiosMock.get.callsFake(async () => {
          seenAtRead.push(globalStateMock.seedMarks.get('test-app')?.stage);
          return { data: { data: { ready: true, folders: [], seeding: {} } } };
        });

        await stateMachine.manageFolderSyncState(mockParams);

        expect(seenAtRead.at(-1), 'the deciding read happened before this node was marked deciding').to.equal('deciding');
      });

      it('yields to a rival that has already decided to seed', async () => {
        confirmedSeed();
        rivalAnswers({ 'test-app': { stage: 'decided', bytes: 0, newestModified: 0 } });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('receiveonly');
        expect(result.cache.restarted).to.not.equal(true);
        expect(outcomes()).to.deep.equal(['yieldedToDecided']);
        expect(globalStateMock.seedMarks.get('test-app'), 'still elected, so still announcing').to.include({ stage: 'intent' });
        sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
      });

      ['intent', 'deciding'].forEach((stage) => {
        it(`yields to a rival whose ${stage} carries more data`, async () => {
          confirmedSeed();
          rivalAnswers({ 'test-app': { stage, bytes: 500, newestModified: 10 } });

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.syncthingFolder.type).to.equal('receiveonly');
          expect(outcomes()).to.deep.equal(['yieldedToRank']);
        });
      });

      it('seeds over a rival whose claim ranks below its own', async () => {
        confirmedSeed({ ownFiles: [localEntry('appdata/world.db', 800)] });
        rivalAnswers({ 'test-app': { stage: 'deciding', bytes: 500, newestModified: Date.parse('2027-01-01T00:00:00Z') } });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
        expect(outcomes()).to.deep.equal(['seeded']);
      });

      it('separates equal claims by the lower address, the same way on both sides', async () => {
        confirmedSeed({ local: '10.0.0.1:16127' });
        rivalAnswers({ 'test-app': { stage: 'deciding', bytes: 0, newestModified: 0 } });
        expect((await stateMachine.manageFolderSyncState(mockParams)).syncthingFolder.type, 'the lower address').to.equal('sendreceive');

        globalStateMock.seedMarks.clear();
        mockParams.syncthingFolder = { id: 'test-app' };
        mockParams.liveness = createPeerFolderLiveness();
        confirmedSeed({ local: '10.0.0.2:16127' });
        rivalAnswers({ 'test-app': { stage: 'deciding', bytes: 0, newestModified: 0 } });
        expect((await stateMachine.manageFolderSyncState(mockParams)).syncthingFolder.type, 'the higher address').to.equal('receiveonly');
      });

      it('reads its peers fresh for the decision, not from the answer the pass opened with', async () => {
        confirmedSeed();
        axiosMock.get.onFirstCall().resolves({ data: { data: { ready: true, folders: [], seeding: {} } } });
        axiosMock.get.resolves({ data: { data: { ready: true, folders: [], seeding: { 'test-app': { stage: 'decided' } } } } });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(axiosMock.get.callCount, 'the rival was asked again for the decision').to.be.at.least(2);
        expect(result.syncthingFolder.type).to.equal('receiveonly');
        expect(outcomes()).to.deep.equal(['yieldedToDecided']);
      });

      it('decides nothing when the decision took longer than a pass, and decides again on the next', async () => {
        confirmedSeed();
        const clock = sinon.useFakeTimers({ toFake: ['hrtime'] });
        try {
          axiosMock.get.callsFake(async () => {
            clock.tick(30001);
            return { data: { data: { ready: true, folders: [], seeding: {} } } };
          });
          const slow = await stateMachine.manageFolderSyncState(mockParams);
          expect(slow.syncthingFolder.type).to.equal('receiveonly');
          expect(outcomes()).to.deep.equal(['overBudget']);
          expect(globalStateMock.seedMarks.get('test-app')).to.include({ stage: 'intent' });

          rivalAnswers({});
          mockParams.receiveOnlySyncthingAppsCache.set('test-app', slow.cache);
          mockParams.syncthingFolder = { id: 'test-app' };
          mockParams.liveness = createPeerFolderLiveness();
          const next = await stateMachine.manageFolderSyncState(mockParams);
          expect(next.syncthingFolder.type).to.equal('sendreceive');
        } finally {
          clock.restore();
        }
      });

      // The budget bounds the time from this node's read to its decision: a rival
      // its read missed marked its intent after the read began. Time before the read
      // is not in it.
      [
        ['before the read, which does not count', 'syncthing:beforeSeedDecision', 'sendreceive', 'seeded'],
        ['after the read, which does', 'syncthing:beforeSeedRecord', 'receiveonly', 'overBudget'],
      ].forEach(([when, name, type, outcome]) => {
        it(`times the decision from its read: a pass spent ${when}`, async () => {
          confirmedSeed();
          rivalAnswers({});
          const clock = sinon.useFakeTimers({ toFake: ['hrtime'] });
          const checkpoint = sinon.stub(fluxEventBus, 'checkpoint').callsFake(async (held) => {
            if (held === name) clock.tick(30001);
          });
          try {
            const result = await stateMachine.manageFolderSyncState(mockParams);

            expect(result.syncthingFolder.type).to.equal(type);
            expect(outcomes()).to.deep.equal([outcome]);
          } finally {
            checkpoint.restore();
            clock.restore();
          }
        });
      });

      // Two holders that cannot reach each other are a partition, which only an
      // election agreed across the fleet settles; one that cannot answer at all is
      // decided as it was before peers could be asked.
      it('does not count a rival it cannot read', async () => {
        confirmedSeed();
        axiosMock.get.rejects(new Error('connect ECONNREFUSED'));

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
      });

      it('does not count a rival too old to be asked', async () => {
        confirmedSeed();
        axiosMock.get.rejects(httpStatus(404));

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
      });

      it('announces intent on the pass it is elected, and withdraws it once it is not', async () => {
        confirmedSeed();
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: false, numberOfExecutions: 1, leaderStreak: 0 });
        rivalAnswers({});

        const first = await stateMachine.manageFolderSyncState(mockParams);
        expect(first.syncthingFolder.type).to.equal('receiveonly');
        expect(globalStateMock.seedMarks.get('test-app')).to.include({ stage: 'intent' });

        // A peer holding the owner's data now outranks it, so it is no longer elected.
        mockParams.liveness = createPeerFolderLiveness();
        mockParams.syncthingFolder = { id: 'test-app' };
        rivalAnswers({});
        axiosMock.get.resolves({ data: { data: { ready: true, folders: [], holding: { 'test-app': { bytes: 900, newestModified: 5 } } } } });
        await stateMachine.manageFolderSyncState(mockParams);
        expect(globalStateMock.seedMarks.has('test-app')).to.equal(false);
      });

      it('has its data held when the volume it would seed from is found without its data', async () => {
        confirmedSeed();
        rivalAnswers({});
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 1000, globalFiles: 1, inSyncBytes: 1000, state: 'idle', receiveOnlyChangedFiles: 0,
        });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'test-app');
        expect(result.syncthingFolder.type).to.equal('receiveonly');
        expect(result.cache.restarted).to.not.equal(true);
      });

      it('is left out of the rest of the pass once the index of the volume it would seed from is dropped', async () => {
        confirmedSeed();
        rivalAnswers({});
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 1000, globalFiles: 1, inSyncBytes: 1000, state: 'idle', receiveOnlyChangedFiles: 0,
        });
        primaryRoleMock.holdForLostVolume.resolves(true);

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.skipProcessing).to.equal(true);
        expect(result.cache.restarted).to.not.equal(true);
      });

      it('goes back to intent when it is not safe to seed after all', async () => {
        confirmedSeed();
        rivalAnswers({});
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 1000, globalFiles: 1, inSyncBytes: 500, state: 'idle', receiveOnlyChangedFiles: 0,
        });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('receiveonly');
        expect(globalStateMock.seedMarks.get('test-app')).to.include({ stage: 'intent' });
      });
    });

    // A node whose peer holds the writable copy is a standby like any other
    // holder: kept receiveonly for as long as that peer holds the copy, it would
    // receive the data and never be eligible to take over.
    it('goes on as a standby once a peer holds the writable copy, and turns writable when synced', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.resolves({ data: { data: { ready: true, folders: ['test-app'] } } });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 100000, inSyncBytes: 100000, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
      expect(result.cache.designationPending, 'a standby promotion was recorded as a seed').to.not.equal(true);
    });

    it('a single-writer seed taken by a peer becomes ready when synced, with no type decided for its folder', async () => {
      mockParams.containerDataFlags = 'g';
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.resolves({ data: { data: { ready: true, folders: ['test-app'] } } });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 100000, inSyncBytes: 100000, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      // The election reads a synced single-writer standby as ready; only the
      // primary's folder sends.
      expect(result.syncthingFolder, 'a g: folder\'s type is its primary role\'s').to.not.have.property('type');
      expect(result.cache.restarted, 'the standby never became ready to take over').to.be.true;
      expect(result.cache.designationPending, 'a standby promotion was recorded as a seed').to.not.equal(true);
    });

    describe('a peer whose address another node answers', () => {
      const leaderWithOnePeer = () => {
        // A cold start holds nothing, so the volume is empty too.
        fsMock.promises.readdir.resolves([]);
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
        });
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
          restarted: false,
          numberOfExecutions: 1,
          leaderStreak: 5,
        });
        mockParams.appLocation.resolves([
          { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
          { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
        ]);
        // Whatever answers holds nothing.
        axiosMock.get.resolves({ data: { data: { ready: true, folders: [] } } });
        axiosMock.post.resolves({ data: { data: { ready: true, folders: [] } } });
      };

      it('promotes the elected node when the peer proves it holds nothing - the control', async () => {
        leaderWithOnePeer();
        peerIdentityMock.verified('10.0.0.2:16127');

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
      });

      it('does not promote on "holds nothing" from a different node, because the peer may hold the copy', async () => {
        leaderWithOnePeer();
        peerIdentityMock.misrouted('10.0.0.2:16127', '10.0.0.7:16137');

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('receiveonly');
        expect(result.cache.restarted).to.not.equal(true);
      });

      it('does not promote on "holds nothing" in a reply a peer that proves who it is did not sign', async () => {
        leaderWithOnePeer();
        peerIdentityMock.verified('10.0.0.2:16127');
        peerIdentityMock.repliesUnsigned('10.0.0.2:16127');

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('receiveonly');
        expect(result.cache.restarted).to.not.equal(true);
      });

      it('keeps a holder another node answers for in the election, rather than dropping it as gone', async () => {
        mockParams.localSocketAddr = '10.0.0.2:16127';
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
          restarted: false,
          numberOfExecutions: 1,
          leaderStreak: 5,
        });
        mockParams.appLocation.resolves([
          { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
          { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
        ]);
        peerIdentityMock.misrouted('10.0.0.1:16127', '10.0.0.7:16137');

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('receiveonly');
        expect(result.cache.restarted).to.not.equal(true);
      });
    });

    it('withdraws the designation when a gate turns the winner back', async () => {
      // masterSlaveApps reads this flag to skip the primary-selection index
      // stagger and start the container, so it has to mean "is the writable
      // holder". A node that wins the election and then stands down - here
      // because a peer already holds the copy - is not, and leaving the flag up
      // starts its primary against a folder it deliberately left receiveonly.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.resolves({ data: { data: { ready: true, folders: ['test-app'] } } });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.cache.designatedLeader).to.not.equal(true);
    });

    it('waits on a peer that has not determined its own folder state yet', async () => {
      // A booting peer cannot tell "I hold nothing" from "I have not looked", so its
      // empty list is not a clearance - a fleet-wide restart puts every holder of an
      // app in that state at once, and reading it as free promotes all of them.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.resolves({ data: { data: { ready: false, folders: [] } } });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
    });

    it('promotes once that peer has determined it holds nothing', async () => {
      // A cold start holds nothing, so the volume is empty too - the seed guard reads
      // the disk, and the suite default puts files there for verifyFolderMountSafety.
      fsMock.promises.readdir.resolves([]);
      // The wait needs no bound because it resolves itself: the peer completes its
      // pass and answers, or it stops responding and becomes the unreachable case,
      // which does not block.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.onFirstCall().resolves({ data: { data: { ready: false, folders: [] } } });
      axiosMock.get.resolves({ data: { data: { ready: true, folders: [] } } });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const waited = await stateMachine.manageFolderSyncState(mockParams);
      expect(waited.syncthingFolder.type).to.equal('receiveonly');

      mockParams.syncthingFolder = { id: 'test-app', type: 'receiveonly', path: '/test/path' };
      // The next pass asks again. A pass's peer view never outlives it - carried
      // over, this node would still be holding the answer that made it wait.
      mockParams.liveness = createPeerFolderLiveness();
      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
    });

    it('promotes when no peer holds the writable copy', async () => {
      // A cold start holds nothing, so the volume is empty too - the seed guard reads
      // the disk, and the suite default puts files there for verifyFolderMountSafety.
      fsMock.promises.readdir.resolves([]);
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.resolves({ data: { data: { ready: true, folders: [] } } });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
    });

    it('promotes over an unreachable peer when this node is evidently well connected', async () => {
      // A cold start holds nothing, so the volume is empty too - the seed guard reads
      // the disk, and the suite default puts files there for verifyFolderMountSafety.
      fsMock.promises.readdir.resolves([]);
      // A node still trading pings with the fleet is watching one peer fall over,
      // not sitting in a partition. Deferring there would let a dead node strand the
      // app with no writable copy anywhere.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.rejects(new Error('connect ECONNREFUSED'));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
    });

    it('still seeds a cold start when a peer cannot be asked, instead of waiting to be upgraded', async () => {
      // A cold start holds nothing, so the volume is empty too - the seed guard reads
      // the disk, and the suite default puts files there for verifyFolderMountSafety.
      fsMock.promises.readdir.resolves([]);
      // The other half, and the reason a peer that cannot answer must not be filed
      // as "not ready yet": unready blocks with no bound, which it earns by
      // resolving itself. A peer that predates the endpoint never will. Blocking
      // there would hold this open until somebody upgrades that node - and since
      // every other holder defers to this same lowest IP, one un-upgraded peer
      // would stop the app starting anywhere at all.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.rejects(httpStatus(404));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 8, total: 8 });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
    });

    it('does not promote over an unreachable peer when this node is the one gone quiet', async () => {
      // Same failed request, opposite meaning. A node whose own peers have stopped
      // answering is the one that was cut off, and the holder it cannot reach is
      // very likely still running on the other side of the split - promoting there
      // is a second writable copy.
      //
      // Read from missed-pong state rather than the peer list on purpose: a socket
      // survives three missed rounds (~45s) before it is dropped, which lands after
      // the two confirmed passes (~30-60s) a promotion needs. Missed pongs move
      // within one ping round (~15s), so the signal arrives before the decision.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.rejects(new Error('connect ECONNREFUSED'));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 0, total: 8 });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
    });

    it('judges its connectivity proportionally, so a small fleet is not stalled forever', async () => {
      // An absolute floor would be a fleet size in disguise: a node holding two
      // peers could never clear a bar written for a node holding twelve, and would
      // refuse to promote over a genuinely dead holder for good.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.rejects(new Error('connect ECONNREFUSED'));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 2, total: 2 });
      // the survivor holds a full copy; the proportional bar is what is under test
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 100000, inSyncBytes: 100000, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
    });

    it('does not read having no peers at all as evidence of health', async () => {
      // Nobody to talk to is the isolation case, not a clean bill: this node holds
      // an app whose other holders demonstrably exist.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      axiosMock.get.rejects(new Error('connect ECONNREFUSED'));
      fluxCommunicationMock.peerResponsiveness.returns({ responding: 0, total: 0 });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
    });

    it('should not self-promote to leader on a single observation (debounce)', async () => {
      // sole peer -> isDesignatedLeader is true, but with no confirmed streak yet a
      // single transient observation must NOT start the app as leader.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      // valid, not-synced, not-yet-stalled status so the non-leader path just waits
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 1000, inSyncBytes: 500, state: 'syncing' });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, sinon.match.any, 'running');
      expect(result.cache.restarted).to.not.equal(true);
      expect(result.cache.leaderStreak).to.equal(1);
      // unconfirmed leadership must not claim the stagger skip
      expect(result.cache.designatedLeader).to.be.false;
    });

    it('withdraws the designated-leader claim when the election is lost', async () => {
      // a node that was on a leader streak but loses the election (a peer now
      // serves) must retract designatedLeader - a stale claim would let it
      // skip the primary-selection stagger it no longer deserves.
      // The loss is a peer that can be SHOWN to hold the data; holding data of its
      // own no longer costs a node the election, because there would be nobody to
      // defer to.
      peerHoldsTheData();
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 3,
        designatedLeader: false,
      });
      mockParams.appLocation.resolves([
        { ip: '9.0.0.1:16127', runningSince: 1000, broadcastedAt: 900 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 1000, inSyncBytes: 500, state: 'syncing' });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.cache.leaderStreak).to.equal(0);
      expect(result.cache.designatedLeader).to.be.false;
    });

    it('should let a confirmed leader start even while stall evidence is accumulating', async () => {
      // A cold start holds nothing, so the volume is empty too - the seed guard reads
      // the disk, and the suite default puts files there for verifyFolderMountSafety.
      fsMock.promises.readdir.resolves([]);
      // The old machinery stopped the container during its stall recovery, so
      // leadership had to be suppressed mid-recovery. The ladder never stops the
      // container before an (atomic) removal, so a confirmed leader simply starts -
      // that is the cold-start fallback when no peer runs the app.
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        leaderStreak: 5,
        lastProgressBytes: 500,
        lastProgressAt: Date.now() - 30 * 60 * 1000,
        nudgeCount: 3,
        lastNudgeAt: Date.now() - 16 * 60 * 1000,
        evidenceSince: Date.now() - 25 * 60 * 1000,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }, // sole peer -> leader
      ]);
      // the sources this folder was stalling against have gone entirely - their
      // index entries expired and the global collapsed to empty. The stall fields
      // above are the residue; an empty folder is the legitimate cold-start seed.
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
    });

    it('should wait for sync completion when not leader', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 500,
        state: 'syncing',
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.numberOfExecutions).to.equal(2);
      expect(result.cache.restarted).to.be.false; // Still waiting, not restarted yet
    });

    it('should transition to sendreceive when sync complete', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
    });

    // Contract: a receive-only folder with LOCAL changes must never be promoted to
    // sendreceive — promotion broadcasts the local changes cluster-wide (verified
    // live: ~2s to reach peers). Completion metrics are blind to local changes
    // (needBytes stays 0, completion stays 100); only receiveOnlyChangedFiles
    // reveals them. The remedy is db/revert (undo local changes), then promote on a
    // later cycle once the folder is verifiably clean. The LEADER path is exempt:
    // the leader's local data IS the seed by design.
    it('should revert local changes instead of promoting a polluted receive-only folder', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
        receiveOnlyChangedFiles: 1,
        receiveOnlyChangedBytes: 555,
      });

      // The first pass asks for the check; the next acts on its answer.
      await stateMachine.manageFolderSyncState(mockParams);
      await checksSettled();
      const result = await stateMachine.manageFolderSyncState(mockParams);
      await checksSettled();

      sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.be.false;
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, sinon.match.any, 'running');
    });

    it('reverts a receive-only folder whose only local changes are deletions, which syncthing reads as synced', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
        receiveOnlyChangedFiles: 0,
        receiveOnlyChangedDeletes: 1,
      });

      await stateMachine.manageFolderSyncState(mockParams);
      await checksSettled();
      const result = await stateMachine.manageFolderSyncState(mockParams);
      await checksSettled();

      sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
      expect(result.cache.restarted).to.be.false;
    });

    // A change whose cluster version is this node's own is held by no other device:
    // syncthing reverts it by deleting it. One to data another device wrote is the
    // only copy of that data, so it is kept and promoted with the rest; one this node
    // made itself is reverted, as any pollution is. The check runs off the pass, and
    // its answer is acted on only while the folder is the one it was checked against.
    describe('a local change no other device holds', () => {
      const FROM_PRIMARY = ['PRIMARY:5', 'LOCAL-D:9'];
      const changes = (...files) => syncthingServiceMock.getDbLocalChanged.resolves({ files });
      const onlyHere = (name) => syncthingServiceMock.getDbFile.withArgs('test-app', name).resolves({ global: { localFlags: 8 }, local: { localFlags: 8 } });
      const heldElsewhere = (name) => syncthingServiceMock.getDbFile.withArgs('test-app', name).resolves({ global: { localFlags: 0 }, local: { localFlags: 8 } });
      const status = (over = {}) => syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000, inSyncBytes: 1000, state: 'idle', receiveOnlyChangedFiles: 0, receiveOnlyChangedDirectories: 1,
        sequence: 10, remoteSequence: { 'PRIMARY-DEVICE': 5 }, ...over,
      });
      const sharedWith = (...devices) => syncthingServiceMock.getConfigFolders.resolves({ id: 'test-app', devices: devices.map((deviceID) => ({ deviceID })) });
      const pollutedCandidate = () => {
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: false, numberOfExecutions: 1 });
        mockParams.appLocation.resolves([
          { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 1000 },
          { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        ]);
        status();
      };
      const readyStandby = () => {
        mockParams.containerDataFlags = 'g';
        mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: true });
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
        status();
      };
      const pass = () => stateMachine.manageFolderSyncState(mockParams);
      const checkedPass = async () => {
        await pass();
        await checksSettled();
        const result = await pass();
        await checksSettled();
        return result;
      };

      it('is neither reverted nor promoted before the check has answered', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/held', version: FROM_PRIMARY });
        heldElsewhere('appdata/held');

        const result = await pass();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        expect(result.cache.restarted).to.be.false;
      });

      it('is kept, and the folder is promoted', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/only-here', version: FROM_PRIMARY });
        onlyHere('appdata/only-here');

        const result = await checkedPass();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        expect(result.cache.restarted, 'a change only this node holds kept the folder from promoting').to.be.true;
      });

      it('is reverted on an r: folder when this node made it, asking nothing about it', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/made-here', version: ['LOCAL-D:9'] });

        const result = await checkedPass();

        sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
        sinon.assert.notCalled(syncthingServiceMock.getDbFile);
        expect(result.cache.restarted).to.be.false;
      });

      it('is reverted when another device holds the cluster\'s version', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/held', version: FROM_PRIMARY });
        heldElsewhere('appdata/held');

        await checkedPass();

        sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
      });

      it('is found behind changes other devices hold', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/held', version: FROM_PRIMARY }, { name: 'appdata/only-here', version: FROM_PRIMARY });
        heldElsewhere('appdata/held');
        onlyHere('appdata/only-here');

        await checkedPass();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
      });

      it('is found on a later page', async () => {
        pollutedCandidate();
        const held = Array.from({ length: 1000 }, (_, k) => ({ name: `appdata/held-${k}`, version: FROM_PRIMARY }));
        syncthingServiceMock.getDbLocalChanged.withArgs('test-app', 1).resolves({ files: held });
        syncthingServiceMock.getDbLocalChanged.withArgs('test-app', 2).resolves({ files: [{ name: 'appdata/only-here', version: FROM_PRIMARY }] });
        syncthingServiceMock.getDbFile.resolves({ global: { localFlags: 0 } });
        onlyHere('appdata/only-here');

        await checkedPass();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
      });

      // The primary dies and is dropped from the folder: a change it held is now the
      // only copy. Neither counter moves when a device leaves, so the device list is
      // what makes the answer from before stale.
      it('is not reverted on an answer from before the primary left the folder', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/save', version: FROM_PRIMARY });
        heldElsewhere('appdata/save');
        await pass();
        await checksSettled();
        sharedWith('LOCAL-DEVICE');
        onlyHere('appdata/save');

        await pass();
        await checksSettled();
        const result = await pass();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        expect(result.cache.restarted, 'the only copy, kept, is promoted').to.be.true;
      });

      // A pull moves the folder's sequences and not its counts of this node's changes,
      // so the answer stands while the primary keeps writing.
      it('reverts on its answer while the folder only pulls, its sequences moving every pass', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/held', version: FROM_PRIMARY });
        heldElsewhere('appdata/held');
        await pass();
        await checksSettled();
        status({ sequence: 11, remoteSequence: { 'PRIMARY-DEVICE': 6 } });

        await pass();
        await checksSettled();

        sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
      });

      [
        ['another change on this node', { receiveOnlyChangedFiles: 1 }],
        ['a change of what this node changed', { receiveOnlyChangedBytes: 4096 }],
      ].forEach(([what, moved]) => {
        it(`is checked again after ${what}, and not reverted on the answer from before it`, async () => {
          pollutedCandidate();
          changes({ name: 'appdata/held', version: FROM_PRIMARY });
          heldElsewhere('appdata/held');
          await pass();
          await checksSettled();
          status(moved);

          await pass();
          await checksSettled();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.calledTwice(syncthingServiceMock.getDbLocalChanged);
        });
      });

      // The counts can stay the same while the changes do not: the revert reads them
      // again, and goes ahead only on the ones the check examined.
      it('does not revert changes other than the ones checked, and checks them before any revert', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/held', version: FROM_PRIMARY });
        heldElsewhere('appdata/held');
        await pass();
        await checksSettled();
        changes({ name: 'appdata/other', version: FROM_PRIMARY });
        onlyHere('appdata/other');

        await pass();
        await checksSettled();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        expect(mockParams.receiveOnlySyncthingAppsCache.get('test-app'), 'the answer the revert did not rest on').to.not.have.property('localChangeCheck');

        await checkedPass();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        expect(mockParams.receiveOnlySyncthingAppsCache.get('test-app').localChangeCheck.onlyCopy).to.equal('appdata/other');
      });

      it('does not revert when its changes cannot be read again', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/held', version: FROM_PRIMARY });
        heldElsewhere('appdata/held');
        await pass();
        await checksSettled();
        syncthingServiceMock.getDbLocalChanged.rejects(new Error('connect ECONNREFUSED'));

        await pass();
        await checksSettled();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
      });

      it('leaves no answer on a folder whose entry was replaced while it was checked', async () => {
        pollutedCandidate();
        changes({ name: 'appdata/held', version: FROM_PRIMARY });
        heldElsewhere('appdata/held');
        await pass();
        const checked = mockParams.receiveOnlySyncthingAppsCache.get('test-app');
        const replacement = { restarted: false, numberOfExecutions: 0 };
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', replacement);
        await checksSettled();

        expect(checked, 'the replaced entry took the answer').to.not.have.property('localChangeCheck');
        expect(replacement).to.not.have.property('localChangeCheck');
        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
      });

      it('is neither reverted nor promoted while the changes cannot be read, and is asked about again', async () => {
        pollutedCandidate();
        syncthingServiceMock.getDbLocalChanged.rejects(new Error('connect ECONNREFUSED'));

        const result = await checkedPass();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        expect(result.cache.restarted).to.be.false;
        sinon.assert.calledTwice(syncthingServiceMock.getDbLocalChanged);
      });

      it('is neither reverted nor promoted while which devices share the folder cannot be read', async () => {
        pollutedCandidate();
        syncthingServiceMock.getConfigFolders.rejects(new Error('connect ECONNREFUSED'));

        const result = await checkedPass();

        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        sinon.assert.notCalled(syncthingServiceMock.getDbLocalChanged);
        expect(result.cache.restarted).to.be.false;
      });

      // Every holder of an s: folder writes to it: what this node changed is the app's
      // data while its volume holds what the index lists, and its loss once it does not.
      describe('on a folder every holder writes to, coming back as an r: folder does', () => {
        const MADE_HERE = ['LOCAL-D:9'];
        const sharedCandidate = () => {
          pollutedCandidate();
          mockParams.everyHolderWrites = true;
          status({ receiveOnlyChangedFiles: 2, receiveOnlyChangedDeletes: 1 });
          changes({ name: 'appdata/written-here', version: MADE_HERE }, { name: 'appdata/app.pid', version: FROM_PRIMARY, deleted: true });
          heldElsewhere('appdata/app.pid');
        };
        const dataGone = () => fsMock.promises.readdir.resolves([]);

        it('is kept while its volume holds its data, and goes out with the folder', async () => {
          sharedCandidate();

          const result = await pass();
          await checksSettled();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.notCalled(syncthingServiceMock.getDbLocalChanged);
          expect(result.syncthingFolder.type).to.equal('sendreceive');
          expect(result.cache.restarted).to.be.true;
        });

        it('has its data held, and is neither reverted nor promoted here, once its volume is found without its data', async () => {
          sharedCandidate();
          dataGone();
          appReconcilerMock.enqueue.resetHistory();

          const result = await checkedPass();

          sinon.assert.calledWith(appsRuntimeStateMock.recordVolumeLostItsData, 'test-app');
          sinon.assert.calledWith(appReconcilerMock.enqueue, 'test-app');
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.notCalled(syncthingServiceMock.getDbLocalChanged);
          expect(result.syncthingFolder.type).to.equal('receiveonly');
          expect(result.cache.restarted).to.be.false;
        });

        it('holds nothing while its volume holds its data, or while that cannot be said', async () => {
          sharedCandidate();
          await pass();
          syncthingIgnorePolicyMock.heldLines.resolves(null);
          await pass();

          sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        });

        it('is neither reverted nor promoted while whether its volume holds its data cannot be said', async () => {
          sharedCandidate();
          syncthingIgnorePolicyMock.heldLines.resolves(null);

          const result = await checkedPass();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.notCalled(syncthingServiceMock.getDbLocalChanged);
          expect(result.syncthingFolder.type).to.equal('receiveonly');
          expect(result.cache.restarted).to.be.false;
        });

        it('is reverted on an r: folder whose volume holds its data', async () => {
          sharedCandidate();
          mockParams.everyHolderWrites = false;

          await checkedPass();

          sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
        });
      });

      // A repair leaves out files. The folder below answers as syncthing 2.1.7 does: a scan counts
      // what is not ignored, a revert takes every change counted, and files let back are counted by
      // the scan that follows, which a revert asked for meanwhile waits for.
      describe('on a folder whose volume was repaired', () => {
        const RECORD_AT = 1700000000000;
        const DELETED = 'appdata/lost.sav';
        const OWN = ['appdata/last.sav', 'appdata/made/new.sav'];
        let volume;
        let hold;
        let ignored;
        let counted;
        let elsewhere;
        let peer;
        let released;
        let comesBack;
        let toCome;

        const scan = () => {
          counted = [
            ...volume.missing.map((name) => ({ name, deleted: true, type: 'FILE_INFO_TYPE_FILE' })),
            ...volume.own.filter((name) => !ignored?.includes(name)).map((name) => ({ name, type: 'FILE_INFO_TYPE_FILE' })),
            ...(volume.own.length ? [{ name: 'appdata/made', type: 'FILE_INFO_TYPE_DIRECTORY' }] : []),
          ];
        };

        beforeEach(() => {
          volume = { missing: [DELETED], own: [...OWN] };
          hold = { reason: 'volumeRepaired', at: RECORD_AT, scanned: false, keepsFiles: false };
          ignored = null;
          counted = [];
          elsewhere = true;
          peer = true;
          released = false;
          comesBack = true;
          toCome = 0;
          mockParams.heldFor = 'volumeRepaired';
          mockParams.containerDataFlags = 'r';
          mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: false, numberOfExecutions: 1 });
          mockParams.appLocation.resolves([{ ip: '10.0.0.2:16127', runningSince: 1000, broadcastedAt: 1000 }]);
          dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
          syncthingServiceMock.getConfigFolders.withArgs('test-app').resolves({ id: 'test-app', type: 'receiveonly', paused: false, devices: [{ deviceID: 'PEER-DEVICE' }] });
          syncthingServiceMock.getConfig.resolves({ folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'PEER-DEVICE' }] }] });
          syncthingServiceMock.getDbCompletion.callsFake(async () => ({ completion: 100, remoteState: peer ? 'valid' : 'unknown' }));
          syncthingServiceMock.getDbStatus.callsFake(async () => ({
            globalBytes: 1024, inSyncBytes: 1024, needFiles: toCome, state: 'idle', receiveOnlyChangedFiles: counted.filter((item) => !item.deleted).length, receiveOnlyChangedDeletes: counted.filter((item) => item.deleted).length,
          }));
          syncthingServiceMock.scanFolder.callsFake(async () => scan());
          syncthingServiceMock.getDbLocalChanged.callsFake(async () => ({ files: [...counted] }));
          syncthingServiceMock.getDbFile.callsFake(async () => ({ global: elsewhere ? { deleted: false, localFlags: 0 } : { deleted: true, localFlags: 8 } }));
          syncthingServiceMock.dbRevert.callsFake(async () => {
            if (!ignored) scan();
            if (!comesBack) toCome = volume.missing.length;
            volume.missing = [];
            volume.own = volume.own.filter((name) => !counted.some((item) => item.name === name));
            counted = [];
            return { status: 'success' };
          });
          appsRuntimeStateMock.dataHold.callsFake(async () => (released ? null : { ...hold }));
          appsRuntimeStateMock.setHoldScanned.callsFake(async () => { hold.scanned = true; });
          appsRuntimeStateMock.setHoldUnscanned.callsFake(async (id, held, keepsFiles) => { Object.assign(hold, { scanned: false, keepsFiles }); return true; });
          appsRuntimeStateMock.releaseDataHold.callsFake(async () => { released = true; });
          syncthingIgnorePolicyMock.holdsBack.callsFake(() => ignored !== null);
          syncthingIgnorePolicyMock.holdBack.callsFake(async (id, names) => { ignored = [...(ignored ?? []), ...names]; return true; });
          syncthingIgnorePolicyMock.letBack.callsFake(async () => { ignored = null; return true; });
        });

        const onePass = async () => {
          const result = await stateMachine.manageFolderSyncState(mockParams);
          await checksSettled();
          return result;
        };
        const passes = async (count) => {
          for (let i = 0; i < count && !released; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            await onePass();
          }
        };

        it('takes back what another holder has, and keeps every file its app last wrote', async () => {
          appsRuntimeStateMock.changesAreTheApps.resolves(true);
          await passes(20);
          expect(released, 'released').to.equal(true);
          sinon.assert.neverCalledWith(appsRuntimeStateMock.setChangesAreTheApps, 'test-app', true);
          expect(volume).to.deep.equal({ missing: [], own: OWN });
          expect(ignored, 'files still held back').to.equal(null);
          sinon.assert.calledOnce(syncthingServiceMock.dbRevert);
        });

        // A FluxOS that starts again forgets what is held back, and the converge of its first pass
        // takes the lines off, whatever syncthing has counted by then.
        [1, 2, 3, 4, 5, 6, 7, 8].forEach((after) => {
          it(`does so when FluxOS starts again after pass ${after}`, async () => {
            await passes(after);
            ignored = null;
            await passes(25);
            expect(released, 'released').to.equal(true);
            expect(volume).to.deep.equal({ missing: [], own: OWN });
          });
        });

        it('is released with nothing reverted or held back when no other holder has what is missing', async () => {
          elsewhere = false;
          await passes(5);
          expect(released).to.equal(true);
          expect(volume.own).to.deep.equal(OWN);
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.notCalled(syncthingIgnorePolicyMock.holdBack);
        });

        it('is released on the pass after its scan when nothing is missing', async () => {
          volume.missing = [];
          await passes(2);
          expect(released).to.equal(true);
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        });

        it('waits as it is while no peer that has everything is connected, and is filled once one is', async () => {
          peer = false;
          await passes(6);
          expect(released).to.equal(false);
          expect(volume).to.deep.equal({ missing: [DELETED], own: OWN });
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.notCalled(syncthingIgnorePolicyMock.holdBack);

          peer = true;
          await passes(20);
          expect(volume).to.deep.equal({ missing: [], own: OWN });
        });

        // Reverted, a missing file is one the folder needs, and no change of its own.
        it('stays held, and is nudged and not removed, while a file it reverted for has not come back, and is released once it has', async () => {
          comesBack = false;
          await passes(20);
          sinon.assert.calledOnce(syncthingServiceMock.dbRevert);
          expect(released, 'released with a file still to come').to.equal(false);
          expect(ignored, 'files still held back').to.equal(null);

          mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
            restarted: false, numberOfExecutions: 1, lastProgressBytes: 512, lastProgressAt: Date.now() - 200 * 60000, evidenceSince: Date.now() - 190 * 60000, nudgeCount: 9, lastNudgeAt: Date.now() - 100 * 60000,
          });
          syncthingServiceMock.getDbStatus.callsFake(async () => ({
            globalBytes: 1024, inSyncBytes: 512, needFiles: toCome, state: 'idle', receiveOnlyChangedFiles: counted.length,
          }));
          const result = await onePass();
          sinon.assert.called(syncthingServiceMock.systemPause);
          expect(result.cannotSync).to.equal(undefined);
          expect(result.handOver).to.equal(undefined);
          expect(released).to.equal(false);

          toCome = 0;
          syncthingServiceMock.getDbStatus.callsFake(async () => ({
            globalBytes: 1024, inSyncBytes: 1024, needFiles: toCome, state: 'idle', receiveOnlyChangedFiles: counted.length,
          }));
          await passes(3);
          expect(released).to.equal(true);
          expect(volume.own).to.deep.equal(OWN);
        });

        it('stays held while syncthing does not say how many files it needs', async () => {
          volume.missing = [];
          toCome = undefined;
          await passes(4);
          expect(released).to.equal(false);
        });

        it('holds nothing back while that cannot be stored', async () => {
          appsRuntimeStateMock.setHoldUnscanned.rejects(new Error('database down'));
          await passes(6);
          expect(released).to.equal(false);
          sinon.assert.notCalled(syncthingIgnorePolicyMock.holdBack);
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        });

        it('stays held while what it changed, or who else has it, cannot be read', async () => {
          syncthingServiceMock.getDbFile.rejects(new Error('no answer'));
          await passes(4);
          syncthingServiceMock.getDbLocalChanged.rejects(new Error('no answer'));
          await passes(4);
          expect(released).to.equal(false);
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        });

        it('is nudged when it cannot take the files, and never removed', async () => {
          await onePass();
          syncthingServiceMock.getDbStatus.resolves({ globalBytes: 4096, inSyncBytes: 1024, state: 'idle' });
          mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
            restarted: false, numberOfExecutions: 1, lastProgressBytes: 1024, lastProgressAt: Date.now() - 200 * 60000, evidenceSince: Date.now() - 190 * 60000, nudgeCount: 9, lastNudgeAt: Date.now() - 180 * 60000,
          });
          const result = await onePass();
          sinon.assert.called(syncthingServiceMock.systemPause);
          expect(result.cannotSync).to.equal(undefined);
        });
      });

      describe('on an r: folder whose changes are on record as its app\'s', () => {
        beforeEach(() => {
          pollutedCandidate();
          mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: false, numberOfExecutions: 1 });
          status({ receiveOnlyChangedFiles: 1 });
          changes({ name: 'appdata/written-here', version: ['LOCAL-D:9'] });
          appsRuntimeStateMock.changesAreTheApps.resolves(true);
        });

        it('keeps them, sends them, and is on record so no more', async () => {
          const result = await pass();
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          expect(result.syncthingFolder.type).to.equal('sendreceive');
          sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.setChangesAreTheApps, 'test-app', false);
        });

        it('is neither reverted nor promoted while that cannot be read', async () => {
          appsRuntimeStateMock.changesAreTheApps.rejects(new Error('database down'));
          const result = await checkedPass();
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          expect(result.syncthingFolder.type).to.equal('receiveonly');
          expect(result.cache.restarted).to.equal(false);
        });
      });

      // An r: component runs while its folder sends. A copy that was sending when it was
      // held from sending has changes of its app's; a joining copy, whose entry says no
      // such thing, has none.
      describe('on an r: folder that was sending when it was held', () => {
        const MADE_HERE = ['LOCAL-D:9'];
        const heldCandidate = (entry) => {
          pollutedCandidate();
          mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: false, numberOfExecutions: 1, ...entry });
          status({ receiveOnlyChangedFiles: 2, receiveOnlyChangedDeletes: 1 });
          changes({ name: 'appdata/written-here', version: MADE_HERE }, { name: 'appdata/app.pid', version: FROM_PRIMARY, deleted: true });
          heldElsewhere('appdata/app.pid');
        };
        const dataGone = () => fsMock.promises.readdir.resolves([]);

        it('is kept while its volume holds its data, and goes out with the folder', async () => {
          heldCandidate({ heldWhileSending: true });

          const result = await pass();
          await checksSettled();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.notCalled(syncthingServiceMock.getDbLocalChanged);
          expect(result.syncthingFolder.type).to.equal('sendreceive');
          expect(result.cache.restarted).to.be.true;
        });

        it('says nothing of how it was held once it is promoted', async () => {
          heldCandidate({ heldWhileSending: true });

          const result = await pass();

          expect(result.cache).to.not.have.property('heldWhileSending');
        });

        it('has its data held once its volume has lost it, and is neither reverted nor promoted', async () => {
          heldCandidate({ heldWhileSending: true });
          dataGone();

          const result = await checkedPass();

          sinon.assert.calledWith(appsRuntimeStateMock.recordVolumeLostItsData, 'test-app');
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          expect(result.syncthingFolder.type).to.equal('receiveonly');
          expect(result.cache.restarted).to.be.false;
        });

        it('is neither reverted nor promoted while whether its volume holds its data cannot be said, and is kept once it can', async () => {
          heldCandidate({ heldWhileSending: true });
          syncthingIgnorePolicyMock.heldLines.resolves(null);

          const waiting = await checkedPass();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.notCalled(syncthingServiceMock.getDbLocalChanged);
          expect(waiting.syncthingFolder.type).to.equal('receiveonly');
          expect(waiting.cache.restarted).to.be.false;

          syncthingIgnorePolicyMock.heldLines.resolves([]);
          const result = await pass();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          expect(result.syncthingFolder.type).to.equal('sendreceive');
          expect(result.cache.restarted).to.be.true;
        });

        it('is reverted on a copy that was not sending when it was held', async () => {
          heldCandidate({ heldWhileSending: false });

          await checkedPass();

          sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
        });

        it('is judged by who runs the app on a g: folder, whatever its entry says', async () => {
          heldCandidate({ heldWhileSending: true });
          mockParams.containerDataFlags = 'g';
          status();
          changes({ name: 'appdata/stray', version: MADE_HERE });
          peerComponentMock.componentStateOnOtherHolders.resolves('running');

          await checkedPass();

          sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
        });
      });

      // A change only this node made, on a single-writer folder, is the app's data
      // while no other holder runs the app - its own writes as an earlier primary
      // included - and junk beside a holder that runs it.
      describe('made on this node, on a single-writer folder', () => {
        const MADE_HERE = ['LOCAL-D:9'];
        const othersRun = (state) => peerComponentMock.componentStateOnOtherHolders.resolves(state);

        it('is reverted while another holder runs the app', async () => {
          readyStandby();
          changes({ name: 'appdata/stray', version: MADE_HERE });
          othersRun('running');

          await checkedPass();

          sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
        });

        it('is kept while no other holder runs the app, and said once', async () => {
          readyStandby();
          changes({ name: 'appdata/written-as-primary', version: MADE_HERE }, { name: 'appdata', version: MADE_HERE });
          othersRun('notRunning');
          const publish = sinon.stub(fluxEventBus, 'publish');
          try {
            await checkedPass();
            await pass();

            sinon.assert.notCalled(syncthingServiceMock.dbRevert);
            sinon.assert.calledOnceWithExactly(
              publish.withArgs('syncthing:localChangesKept'),
              'syncthing:localChangesKept',
              {
                folder: 'test-app', files: 0, directories: 1, deletes: 0, reason: 'noHolderRunsTheApp',
              },
            );
          } finally {
            publish.restore();
          }
        });

        it('is neither reverted nor promoted while whether another holder runs the app cannot be said', async () => {
          pollutedCandidate();
          mockParams.containerDataFlags = 'g';
          changes({ name: 'appdata/stray', version: MADE_HERE });
          othersRun('unknown');

          const result = await checkedPass();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          expect(result.cache.restarted).to.be.false;
        });

        // The sole survivor of an app it was once the primary of: its folder becomes
        // ready to take over with its changes, rather than being held for a revert
        // that deletes them.
        it('lets a folder become ready to take over while no other holder runs the app', async () => {
          pollutedCandidate();
          mockParams.containerDataFlags = 'g';
          changes({ name: 'appdata/written-as-primary', version: MADE_HERE });
          othersRun('notRunning');

          const result = await checkedPass();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          expect(result.cache.restarted).to.be.true;
        });

        it('is reverted once a holder runs the app, though it was kept while none did', async () => {
          readyStandby();
          changes({ name: 'appdata/stray', version: MADE_HERE });
          othersRun('notRunning');
          await checkedPass();
          sinon.assert.notCalled(syncthingServiceMock.dbRevert);

          othersRun('running');
          await pass();
          await checksSettled();

          sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
        });

        it('is kept beside a holder that runs the app when another change is the only copy of another device\'s data', async () => {
          readyStandby();
          changes({ name: 'appdata/stray', version: MADE_HERE }, { name: 'appdata/only-here', version: FROM_PRIMARY });
          onlyHere('appdata/only-here');
          othersRun('running');

          await checkedPass();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.notCalled(peerComponentMock.componentStateOnOtherHolders);
        });

        it('does not ask whether another holder runs the app when every change names another device', async () => {
          readyStandby();
          changes({ name: 'appdata/held', version: FROM_PRIMARY });
          heldElsewhere('appdata/held');

          await checkedPass();

          sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
          sinon.assert.notCalled(peerComponentMock.componentStateOnOtherHolders);
        });
      });

      it('is kept on a ready standby, said once, and costs nothing on the passes after', async () => {
        readyStandby();
        changes({ name: 'appdata/only-here', version: FROM_PRIMARY });
        onlyHere('appdata/only-here');
        const publish = sinon.stub(fluxEventBus, 'publish');
        try {
          await checkedPass();
          await pass();
          await pass();

          sinon.assert.notCalled(syncthingServiceMock.dbRevert);
          sinon.assert.calledOnceWithExactly(
            publish.withArgs('syncthing:localChangesKept'),
            'syncthing:localChangesKept',
            {
              folder: 'test-app', files: 0, directories: 1, deletes: 0, reason: 'onlyCopy',
            },
          );
          sinon.assert.calledOnce(syncthingServiceMock.getDbLocalChanged);
          sinon.assert.calledOnce(syncthingServiceMock.getDbFile);
        } finally {
          publish.restore();
        }
      });
    });

    // Three properties of what counts as "holding", each able to hand the seed to the
    // wrong node. In all three this node's address sorts FIRST, so the address order
    // would give it the seed; only the holdings decide otherwise.
    const peerHoldsOlderData = (bytes = 900, modified = 100) => {
      axiosMock.get.resolves({
        data: { data: { ready: true, folders: [], holding: { 'test-app': { bytes, newestModified: modified } } } },
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: 2000, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 2,
      });
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
    };

    // A holder that has not yet measured what it holds of the folder - an install its
    // monitor has not reached - would read as holding nothing, and the field would fall
    // to the address order over a holder that may hold the owner's data. So nobody
    // seeds while one has not looked. This node's address sorts first and it holds
    // nothing, so the address order would give it the seed.
    describe('what a sending folder publishes', () => {
      beforeEach(() => {
        globalStateMock.publishedFileBytes.clear();
        mockParams.syncFolder = { type: 'sendreceive' };
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } });
        syncthingServiceMock.getDbStatus.resetHistory();
      });

      it('reads a folder publishing nothing on every pass, so a joiner decides on this pass', async () => {
        syncthingServiceMock.getDbStatus.resolves({ globalBytes: 0, inSyncBytes: 0, state: 'idle' });
        await stateMachine.manageFolderSyncState(mockParams);
        expect(globalStateMock.publishedFileBytes.get('test-app')).to.equal(0);

        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 4096, globalFiles: 1, inSyncBytes: 4096, state: 'idle',
        });
        await stateMachine.manageFolderSyncState(mockParams);
        expect(globalStateMock.publishedFileBytes.get('test-app')).to.equal(4096);
      });

      it('reads nothing for a folder publishing bytes', async () => {
        globalStateMock.publishedFileBytes.set('test-app', 4096);

        await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.notCalled(syncthingServiceMock.getDbStatus);
      });

      it('withdraws the figure when the status cannot be read', async () => {
        globalStateMock.publishedFileBytes.set('test-app', 0);
        syncthingServiceMock.getDbStatus.rejects(new Error('down'));

        await stateMachine.manageFolderSyncState(mockParams);

        expect(globalStateMock.publishedFileBytes.has('test-app')).to.equal(false);
      });
    });

    describe('a copy whose cluster index holds nothing', () => {
      const HOLDER_B = '10.0.0.2:16127';
      const HOLDER_C = '10.0.0.3:16127';
      const writable = (published) => ({ ready: true, folders: ['test-app'], published });
      const answers = (byHolder) => axiosMock.get.callsFake(async (url) => {
        const holder = Object.keys(byHolder).find((ip) => url.includes(ip.split(':')[0]));
        const answer = byHolder[holder];
        if (answer instanceof Error) throw answer;
        return { data: { data: answer } };
      });
      const expectWaits = (result) => {
        expect(result.syncthingFolder.type).to.equal('receiveonly');
        expect(result.cache.restarted).to.not.equal(true);
        sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
      };

      beforeEach(() => {
        mockParams.containerDataFlags = 'r';
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: false, numberOfExecutions: 1 });
        mockParams.appLocation.resolves([
          { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
          { ip: HOLDER_B, runningSince: null, broadcastedAt: 1000 },
        ]);
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
        });
        fsMock.promises.readdir.resolves([]);
        syncthingServiceMock.scanFolder.resetHistory();
      });

      it('holding nothing, starts beside a writable peer that published nothing', async () => {
        answers({ [HOLDER_B]: writable({ 'test-app': 0 }) });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
        expect(result.cache.restarted).to.be.true;
        sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running', sinon.match.string);
      });

      it('holding nothing on a g: folder, becomes a ready standby with no type decided', async () => {
        mockParams.containerDataFlags = 'g';
        answers({ [HOLDER_B]: writable({ 'test-app': 0 }) });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cache.restarted).to.be.true;
        sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
      });

      it('waits while a writable peer has published bytes its index has not brought here', async () => {
        answers({ [HOLDER_B]: writable({ 'test-app': 4096 }) });

        expectWaits(await stateMachine.manageFolderSyncState(mockParams));
        sinon.assert.notCalled(fsMock.promises.readdir);
      });

      it('waits on a writable peer that does not say what it published', async () => {
        answers({ [HOLDER_B]: { ready: true, folders: ['test-app'] } });

        expectWaits(await stateMachine.manageFolderSyncState(mockParams));
      });

      it('asks every holder, not the first writable one', async () => {
        mockParams.appLocation.resolves([
          { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
          { ip: HOLDER_B, runningSince: null, broadcastedAt: 1000 },
          { ip: HOLDER_C, runningSince: null, broadcastedAt: 1000 },
        ]);
        answers({ [HOLDER_B]: writable({ 'test-app': 0 }), [HOLDER_C]: writable({ 'test-app': 4096 }) });

        expectWaits(await stateMachine.manageFolderSyncState(mockParams));
      });

      it('waits on a holder that is up and does not answer', async () => {
        mockParams.appLocation.resolves([
          { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
          { ip: HOLDER_B, runningSince: null, broadcastedAt: 1000 },
          { ip: HOLDER_C, runningSince: null, broadcastedAt: 1000 },
        ]);
        answers({ [HOLDER_B]: writable({ 'test-app': 0 }), [HOLDER_C]: { ready: false, folders: [] } });

        expectWaits(await stateMachine.manageFolderSyncState(mockParams));
      });

      it('waits with no writable peer, leaving the cold start to the election', async () => {
        answers({ [HOLDER_B]: { ready: true, folders: [], published: {} } });
        mockParams.receiveOnlySyncthingAppsCache.get('test-app').leaderStreak = 0;

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cache.designationPending, 'promoted outside the election').to.not.equal(true);
      });

      it('hands syncthing a file only the disk shows, and waits', async () => {
        fsMock.promises.readdir.resolves([dirent('unscanned.db')]);
        answers({ [HOLDER_B]: writable({ 'test-app': 0 }) });

        expectWaits(await stateMachine.manageFolderSyncState(mockParams));
        sinon.assert.calledOnceWithExactly(syncthingServiceMock.scanFolder, 'test-app');
      });

      it('waits on a volume that is not mounted', async () => {
        volumeServiceMock.isPathMounted.resolves(false);
        answers({ [HOLDER_B]: writable({ 'test-app': 0 }) });

        expectWaits(await stateMachine.manageFolderSyncState(mockParams));
      });

      it('holding what the cluster has no index of, publishes it', async () => {
        syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: [localEntry('world.db', 5000)] }));
        answers({ [HOLDER_B]: writable({ 'test-app': 0 }) });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
        sinon.assert.notCalled(fsMock.promises.readdir);
      });

      it('holding data on a g: folder, leaves it to the election', async () => {
        mockParams.containerDataFlags = 'g';
        syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: [localEntry('world.db', 5000)] }));
        answers({ [HOLDER_B]: writable({ 'test-app': 0 }) });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cache.restarted).to.not.equal(true);
      });

      it('with holdings it cannot read, waits', async () => {
        syncthingServiceMock.eachDbLocalChanged.rejects(new Error('syncthing down'));
        answers({ [HOLDER_B]: writable({ 'test-app': 0 }) });

        expectWaits(await stateMachine.manageFolderSyncState(mockParams));
      });
    });

    describe('a holder that has not yet looked at the folder', () => {
      const coldStartBeside = (peerAnswer) => {
        mockParams.localSocketAddr = '10.0.0.1:16127';
        mockParams.appLocation.resolves([
          { ip: '10.0.0.1:16127', runningSince: 2000, broadcastedAt: 1000 },
          { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
        ]);
        syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: [] }));
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
        });
        axiosMock.get.resolves({ data: { data: { ready: true, folders: [], holding: {}, ...peerAnswer } } });
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
          restarted: false, numberOfExecutions: 1, leaderStreak: 5,
        });
      };

      it('keeps any node from seeding until it has', async () => {
        const count = sinon.spy(fluxEventBus, 'count');
        try {
          coldStartBeside({ notLookedAt: ['test-app'] });

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.syncthingFolder.type, 'seeded over a holder that had not looked at what it holds').to.equal('receiveonly');
          sinon.assert.calledWith(count, 'syncthing:seedDecision', 'test-app', 'holderNotLookedAt');
        } finally {
          count.restore();
        }
      });

      it('a canary: the same holder, having looked and holding nothing, leaves the seed to the address order', async () => {
        coldStartBeside({ notLookedAt: [] });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
      });

      it('is waited on for one of the app\'s other elected folders too', async () => {
        coldStartBeside({ notLookedAt: ['sibling-app'] });
        mockParams.electedSiblings = ['sibling-app'];
        // no node writes the app's other folder yet, so the election decides this one
        appQueryServiceMock.holdsComponent.resolves(false);
        globalStateMock.folderStates.set('sibling-app', { state: 'measured', bytes: 0, newestModified: 0 });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('receiveonly');
      });

      // A peer too old to say reads as having looked at everything, as it always has.
      it('is not assumed of a peer that does not say', async () => {
        coldStartBeside({});

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
      });
    });

    // A holder whose volume will not mount cannot seed, and the address order would
    // give it the seed whenever it sorts first. Here it does: 10.0.0.1, beside this
    // node at 10.0.0.2.
    describe('a holder that cannot mount a volume', () => {
      const BROKEN = '10.0.0.1:16127';
      const coldStartBesideBroken = (brokenAnswer, { holdsData = false, others = {} } = {}) => {
        mockParams.localSocketAddr = '10.0.0.2:16127';
        mockParams.appLocation.resolves([
          { ip: BROKEN, runningSince: 2000, broadcastedAt: 1000 },
          { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
          ...Object.keys(others).map((ip) => ({ ip, runningSince: 2000, broadcastedAt: 1000 })),
        ]);
        syncthingServiceMock.eachDbLocalChanged.callsFake(feed({
          files: holdsData ? [localEntry('world.dat', 5821604997, '2026-09-16T10:00:00Z')] : [],
        }));
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: holdsData ? 2 : 0,
        });
        axiosMock.get.callsFake(async (url) => {
          const other = Object.keys(others).find((ip) => url.includes(ip.split(':')[0]));
          const answer = url.includes(BROKEN.split(':')[0]) ? brokenAnswer : (others[other] ?? {});
          return { data: { data: { ready: true, folders: [], holding: {}, ...answer } } };
        });
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
          restarted: false, numberOfExecutions: 1, leaderStreak: 5,
        });
      };
      const counting = async (run) => {
        const count = sinon.spy(fluxEventBus, 'count');
        try {
          return await run(count);
        } finally {
          count.restore();
        }
      };

      it('seeds from the holder with data, leaving out one whose volume image is on it and will not mount', async () => {
        await counting(async (count) => {
          coldStartBesideBroken({ heldOut: ['test-app'] }, { holdsData: true });

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.syncthingFolder.type, 'the holder with data did not seed').to.equal('sendreceive');
          sinon.assert.calledWith(count, 'syncthing:seedDecision', 'test-app', 'holderCannotSeed');
        });
      });

      it('seeds nothing while a holder whose volume image is on it will not mount and no other holder has data', async () => {
        await counting(async (count) => {
          coldStartBesideBroken({ heldOut: ['test-app'] });

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.syncthingFolder.type, 'an empty copy seeded over a volume that may hold the app\'s data').to.equal('receiveonly');
          sinon.assert.calledWith(count, 'syncthing:seedDecision', 'test-app', 'holderVolumeHeldOut');
        });
      });

      it('seeds an empty copy beside a holder whose volume image is gone', async () => {
        await counting(async (count) => {
          coldStartBesideBroken({ volumeGone: ['test-app'] });

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.syncthingFolder.type, 'the address order gave the seed to a holder with no volume').to.equal('sendreceive');
          sinon.assert.calledWith(count, 'syncthing:seedDecision', 'test-app', 'holderCannotSeed');
          sinon.assert.neverCalledWith(count, 'syncthing:seedDecision', 'test-app', 'holderVolumeHeldOut');
        });
      });

      // A canary for the three above: the same holder, mounted and holding nothing,
      // keeps the seed by the address order.
      it('leaves the seed to the address order when that holder says neither', async () => {
        coldStartBesideBroken({});

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('receiveonly');
      });

      it('leaves out a holder that cannot mount the volume of one of the app\'s other elected folders', async () => {
        coldStartBesideBroken({ volumeGone: ['sibling-app'] });
        mockParams.electedSiblings = ['sibling-app'];
        appQueryServiceMock.holdsComponent.resolves(false);
        globalStateMock.folderStates.set('sibling-app', { state: 'measured', bytes: 0, newestModified: 0 });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
      });

      it('seeds from the holder with data among the rest, not from the next empty address', async () => {
        // 10.0.0.1 cannot mount; 10.0.0.2 (this node) holds data; 10.0.0.3 holds nothing.
        coldStartBesideBroken({ heldOut: ['test-app'] }, {
          holdsData: true,
          others: { '10.0.0.3:16127': { holding: { 'test-app': { bytes: 0, newestModified: 0 } } } },
        });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
      });

      it('leaves the seed to another holder\'s larger copy among the rest', async () => {
        coldStartBesideBroken({ heldOut: ['test-app'] }, {
          others: { '10.0.0.3:16127': { holding: { 'test-app': { bytes: 900, newestModified: 100 } } } },
        });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type, 'an empty copy seeded beside a holder with data').to.equal('receiveonly');
      });

      it('seeds nothing while every other holder cannot mount', async () => {
        coldStartBesideBroken({ volumeGone: ['test-app'] }, {
          others: { '10.0.0.3:16127': { heldOut: ['test-app'] } },
        });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('receiveonly');
      });
    });

    // Every claim is filed under the address the election list carries, because an
    // object key matches exactly where addresses compare tolerantly. Keyed from
    // anywhere else, this node stops finding its OWN claim as soon as the two
    // spellings differ - and a missing claim is not a tie, it drops the whole field
    // back to the address order with nothing said about it.
    it('finds its own claim when the election list spells its address differently', async () => {
      // This node holds the world; the peer holds almost nothing. The address order
      // gives the seed to the peer, so only the ranking can promote this node - and
      // the ranking runs only if this node's own claim is found.
      mockParams.localSocketAddr = '10.0.0.2:16127';
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: 2000, broadcastedAt: 1000 },
        { ip: '10.0.0.2', runningSince: 2000, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({
        files: [localEntry('world.dat', 5821604997, '2026-09-16T10:00:00Z')],
      }));
      axiosMock.get.resolves({
        data: { data: { ready: true, folders: [], holding: { 'test-app': { bytes: 900, newestModified: 100 } } } },
      });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 2,
      });
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type, 'the ranking never ran, so the address order seeded the near-empty peer').to.equal('sendreceive');
    });

    it('does not let FluxOS scaffolding outrank a peer holding the owner data', async () => {
      // Directories carry the legacy synthetic size of 128 and a mtime of their own.
      // Counted, they would make this node look both non-empty and more recently
      // written than the peer actually holding the world.
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({
        files: [localDir('appdata'), localDir('lost+found'), localEntry('server.json', 0, '2026-09-16T23:00:00Z')],
      }));
      peerHoldsOlderData();

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
    });

    it('does not let a full ml: directory outrank a peer holding the owner data', async () => {
      // The game files are excluded from replication, so they are not the cluster's to
      // hold and must not buy this node the seed over the node with the world.
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({
        files: [localEntry('cache/enshrouded_server_000.dat', 257000000, '2026-09-16T23:00:00Z')],
      }));
      linesHeld(['cache']);
      peerHoldsOlderData();

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
    });

    it('stands down when it cannot read its own holdings and a peer can show it holds data', async () => {
      // Unknown is not empty and is not a claim. A third holder that cannot be asked
      // means the field cannot be ranked, so the address order would otherwise stand -
      // and this node sorts first, so it would publish an unknown folder over a known
      // world. Two peers, because with every peer answering the ranking already sinks
      // an empty node and the distinction between "empty" and "unknown" never shows.
      syncthingServiceMock.eachDbLocalChanged.rejects(new Error('syncthing unreachable'));
      axiosMock.get.withArgs(sinon.match(/10\.0\.0\.2/)).resolves({
        data: { data: { ready: true, folders: [], holding: { 'test-app': { bytes: 900, newestModified: 100 } } } },
      });
      axiosMock.get.withArgs(sinon.match(/10\.0\.0\.3/)).rejects(new Error('connect ECONNREFUSED'));
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: 2000, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
        { ip: '10.0.0.3:16127', runningSince: 2000, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 2,
      });
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
    });

    // The ranking has to reach the ELECTION, not just be correct in isolation. This
    // node's address sorts LAST ('9.0.0.1' after '10.0.0.2' as a string), so under the
    // address order it loses and the empty peer publishes an empty folder over the
    // customer's world. It holds the data, so it must win.
    // An app with more than one g: component is seeded on one node: its primary
    // runs them all, so a folder seeded anywhere else leaves no node holding every
    // copy it may run on.
    describe('a g: folder of an app with more than one g: component', () => {
      const SIBLING = 'fluxdb_test-app';
      // A brand-new folder: nothing indexed, nothing synced, nothing held here.
      const freshFolder = ({ self = '10.0.0.1:16127', peer = '10.0.0.2:16127', peerAnswer } = {}) => {
        mockParams.containerDataFlags = 'g';
        mockParams.electedSiblings = [SIBLING];
        mockParams.localSocketAddr = self;
        mockParams.appLocation.resolves([
          { ip: self, runningSince: 2000, broadcastedAt: 1000 },
          { ip: peer, runningSince: 2000, broadcastedAt: 1000 },
        ]);
        axiosMock.get.resolves({ data: { data: { ready: true, folders: [], holding: {}, ...peerAnswer } } });
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
        });
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
          restarted: false, numberOfExecutions: 1, leaderStreak: 5,
        });
      };
      const seeds = (result) => result.cache.designationPending === true;

      afterEach(() => {
        globalStateMock.folderStates.clear();
      });

      describe('a component the spec has just added', () => {
        // This node's address sorts last, so the address order seeds the peer.
        const lastInOrder = { self: '9.0.0.1:16127', peer: '10.0.0.2:16127' };

        it('is seeded by the node that holds the app\'s other g: component, wherever its address falls', async () => {
          freshFolder({ ...lastInOrder, peerAnswer: { holding: { 'test-app': { bytes: 0, newestModified: 0 } } } });
          appQueryServiceMock.holdsComponent.withArgs(SIBLING).resolves(true);

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(true);
        });

        // Canary for the test above: the same node holding none of the app leaves
        // the seed to the address order.
        it('is not seeded by a node holding none of the app when its address sorts last', async () => {
          freshFolder({ ...lastInOrder, peerAnswer: { holding: { 'test-app': { bytes: 0, newestModified: 0 } } } });
          appQueryServiceMock.holdsComponent.withArgs(SIBLING).resolves(false);

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(false);
        });

        // What a standby holds in the folder and never sent is a local change
        // against the app's primary: the writer seeds over it, and the standby's
        // copy is reverted as any standby's local change is.
        it('is seeded by the writer over a standby holding bytes of this folder it never sent', async () => {
          freshFolder({ ...lastInOrder, peerAnswer: { holding: { 'test-app': { bytes: 900, newestModified: 5 } } } });
          appQueryServiceMock.holdsComponent.withArgs(SIBLING).resolves(true);

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(true);
        });

        // Canary for the test above: a peer that serves the folder is a source.
        // The writer's synced copy carrying local changes of its own is reverted
        // to it, never published as the seed.
        it('reverts the writer\'s own local changes to a peer that serves the folder, rather than seeding them', async () => {
          freshFolder({ ...lastInOrder, peerAnswer: { holding: { 'test-app': { bytes: 0, newestModified: 0 } } } });
          appQueryServiceMock.holdsComponent.withArgs(SIBLING).resolves(true);
          peerHoldsTheData();
          syncthingServiceMock.getDbStatus.resolves({
            globalBytes: 4096, globalFiles: 1, inSyncBytes: 4096, state: 'idle', receiveOnlyChangedFiles: 1,
          });

          // The primary runs the app on another holder.
          peerComponentMock.componentStateOnOtherHolders.resolves('running');
          // The first pass asks for the check; the next acts on its answer.
          await stateMachine.manageFolderSyncState(mockParams);
          await checksSettled();
          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(false);
          await checksSettled();
          sinon.assert.calledWith(syncthingServiceMock.dbRevert, 'test-app');
        });

        // A standby on a release that elects one g: component takes the empty
        // folder as its seed by the address order, and never withdraws the mark.
        // It never starts the component, so its folder never sends.
        it('is seeded by the writer over a peer\'s seed mark for it', async () => {
          freshFolder({ ...lastInOrder, peerAnswer: { seeding: { 'test-app': { stage: 'decided', bytes: 0, newestModified: 0 } } } });
          appQueryServiceMock.holdsComponent.withArgs(SIBLING).resolves(true);

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(true);
        });

        // Canary for the test above: a peer whose folder already sends has seeded
        // it, and the writer stands aside.
        it('is not seeded by the writer over a peer whose folder for it already sends', async () => {
          freshFolder({ ...lastInOrder, peerAnswer: { folders: ['test-app'] } });
          appQueryServiceMock.holdsComponent.withArgs(SIBLING).resolves(true);

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(false);
        });

        it('is left to a peer whose folder for the app\'s other g: component sends, though this node sorts first', async () => {
          freshFolder({ peerAnswer: { folders: [SIBLING] } });
          appQueryServiceMock.holdsComponent.withArgs(SIBLING).resolves(false);

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(false);
        });

        // Canary for the test above: with no writer anywhere, the node sorting
        // first seeds.
        it('is seeded by the node sorting first when no node writes the app', async () => {
          freshFolder({ peerAnswer: { folders: [] } });
          appQueryServiceMock.holdsComponent.withArgs(SIBLING).resolves(false);

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(true);
        });
      });

      describe('a cold start where the holders hold different folders', () => {
        // This node holds a little of this folder; the peer holds nothing of it
        // and the whole of the other one.
        const split = () => {
          freshFolder({
            peerAnswer: {
              holding: { 'test-app': { bytes: 0, newestModified: 0 }, [SIBLING]: { bytes: 5000, newestModified: 9 } },
            },
          });
          appQueryServiceMock.holdsComponent.withArgs(SIBLING).resolves(false);
          syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: [localEntry('a.dat', 100)] }));
          globalStateMock.folderStates.set(SIBLING, { state: 'measured', bytes: 0, newestModified: 0 });
        };

        it('ranks the whole app, so the node holding the most of it seeds every folder', async () => {
          split();

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(false);
        });

        // Canary for the test above: ranked on this folder alone, this node wins.
        it('would seed this folder here ranked on this folder alone', async () => {
          split();
          mockParams.electedSiblings = [];

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(true);
        });

        it('falls back to the address order while this node cannot say what it holds of the other folder', async () => {
          split();
          globalStateMock.folderStates.delete(SIBLING);

          expect(seeds(await stateMachine.manageFolderSyncState(mockParams))).to.equal(true);
        });
      });
    });

    it('the node holding the data wins the election though its address sorts last', async () => {
      mockParams.localSocketAddr = '9.0.0.1:16127';
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: [localEntry('world.sav', 5821604997, '2026-09-16T09:00:00Z')] }));
      // the peer answers, is ready, and claims nothing for this folder
      axiosMock.get.resolves({
        data: { data: { ready: true, folders: [], holding: { 'test-app': { bytes: 0, newestModified: 0 } } } },
      });
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '9.0.0.1:16127', runningSince: 2000, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 1,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
    });

    // The scaffolding FluxOS puts on a volume before anything runs is not the owner's
    // data, and a guard that counts it defers on every node at once - nobody seeds and
    // the app never starts. mkfs leaves lost+found, the primary mount leaves appdata,
    // and an f: mount leaves a ZERO-LENGTH file because docker would otherwise create a
    // directory in its place. Measured on a stuck app: receiveOnlyChangedFiles 1,
    // receiveOnlyChangedBytes 256, and not one byte of it the owner's.
    //
    // Directories carry syncthing's legacy synthetic size of 128, so the filter keys on
    // TYPE - a size test would read them as content and reinstate the standoff.
    it('seeds a cold start whose only local changes are FluxOS scaffolding', async () => {
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({
        files: [localDir('appdata'), localDir('lost+found'), localEntry('server.json', 0)],
      }));
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: 2000, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 1, receiveOnlyChangedBytes: 256,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      sinon.assert.notCalled(syncthingServiceMock.dbRevert);
    });

    // A directory the spec declared local with ml: is excluded from replication, so its
    // bytes are not the cluster's to hold and must not make this node look like a
    // holder - otherwise the standoff returns the first time a game finishes
    // downloading into it.
    it('seeds a cold start though an ml: directory is full', async () => {
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({
        files: [localDir('appdata'), localEntry('cache/enshrouded_server_000.dat', 257000000)],
      }));
      linesHeld(['cache']);
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: 2000, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 2,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
    });

    // A peer that demonstrably holds the data is a real source, and this node must sync
    // from it rather than publish its own copy over the top. That half of the original
    // B1 guard is unchanged and is what keeps a node from broadcasting unverified data.
    it('defers to a peer that demonstrably holds the data, rather than publishing its own', async () => {
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: [localEntry('world.sav', 4096)] }));
      peerHoldsTheData();
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 4096, globalFiles: 1, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 1,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, sinon.match.any, 'running');
    });

    // The other half, and the one that was wrong. A node holding the ONLY copy used to
    // defer here too - waiting for a source to verify against. No source can ever
    // arrive: a receive-only folder publishes its local files with a zeroed version
    // vector, so no peer can take them and none can become the source being waited for.
    // The wait was unbounded and the data unreachable. Seen live on an app with 5.8 GB
    // of a customer's world on one node and both instances down.
    it('publishes the only copy when no peer holds the data', async () => {
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: [localEntry('world.sav', 5821604997)] }));
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false, numberOfExecutions: 1, leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.2:16127', runningSince: 2000, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 1,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      sinon.assert.notCalled(syncthingServiceMock.dbRevert);
    });

    it('should NOT promote when the revert of local changes fails', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
        receiveOnlyChangedFiles: 2,
        receiveOnlyChangedBytes: 555,
      });
      syncthingServiceMock.dbRevert.rejects(new Error('syncthing api down'));

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.be.false;
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, sinon.match.any, 'running');
    });

    it('reverts instead of promoting when only directories differ locally', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
        receiveOnlyChangedFiles: 0,
        receiveOnlyChangedDirectories: 2,
      });

      // The first pass asks for the check; the next acts on its answer.
      await stateMachine.manageFolderSyncState(mockParams);
      await checksSettled();
      const result = await stateMachine.manageFolderSyncState(mockParams);
      await checksSettled();

      sinon.assert.calledOnceWithExactly(syncthingServiceMock.dbRevert, 'test-app');
      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.be.false;
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, sinon.match.any, 'running');
    });

    it('should let the leader promote without reverting (its local data is the seed)', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      // synced, with local receive-only changes: the revert exemption is the
      // subject here - the leader's local data is the seed, so it promotes
      // without reverting. (A PARTIAL leader no longer promotes at all; that is
      // the partial-copy test above, not this one.)
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 1000,
        state: 'idle',
        receiveOnlyChangedFiles: 7,
        receiveOnlyChangedBytes: 555,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
      sinon.assert.notCalled(syncthingServiceMock.dbRevert);
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
    });

    // Pre-flip safety: completion metrics come from the index, and a stale index
    // claims bytes the disk does not hold. A folder must pass the sendreceive
    // safety verification BEFORE it flips - promoting first and demoting a cycle
    // later leaves a window where sendreceive broadcasts the missing files as
    // deletions.
    it('does not promote a synced folder whose index claims data over an empty disk', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 1000, inSyncBytes: 1000, state: 'idle' });
      // only syncthing housekeeping on disk - no sync-scoped files
      fsMock.promises.readdir.resolves([dirent('.stignore'), dirent('backup', false)]);

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, sinon.match.any, 'running');
    });

    it('does not let an elected leader seed when the index claims data over an empty disk', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 1000, inSyncBytes: 1000, state: 'idle' });
      fsMock.promises.readdir.resolves([dirent('.stignore'), dirent('backup', false)]);

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, sinon.match.any, 'running');
    });

    it('still lets the leader seed a cold start (empty index over an empty disk)', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
        leaderStreak: 5,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 0, inSyncBytes: 0, state: 'idle' });
      fsMock.promises.readdir.resolves([dirent('.stignore')]);

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('sendreceive');
      expect(result.cache.restarted).to.be.true;
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'test-app', 'running');
    });

    it('should NOT start on unsynced data while sync is still progressing (no force-start)', async () => {
      // not the leader, sync at 50% and still progressing (not stalled)
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 119,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 900 }, // leader
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 }, // this node
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 1000,
        inSyncBytes: 500,
        state: 'syncing',
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      // must stay receiveonly and never start — starting here would propagate
      // unsynced data to peers
      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, sinon.match.any, 'running');
    });

    it('should skip processing on first encounter when not first run and syncFolder exists', async () => {
      mockParams.syncthingAppsFirstRun = false;
      // syncFolder exists (app existed before) but not in cache
      mockParams.syncFolder = { id: 'test-app', type: 'receiveonly' };

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.skipProcessing).to.be.true;
      expect(result.cache.firstEncounterSkipped).to.be.true;
    });

    it('should treat as new app when syncFolder does not exist even if not first run', async () => {
      mockParams.syncthingAppsFirstRun = false;
      mockParams.syncFolder = null; // NEW app installation - no syncFolder

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.numberOfExecutions).to.equal(1);
      sinon.assert.calledOnceWithExactly(appReconcilerMock.setControllerDesired, 'test-app', 'stopped', sinon.match.string);
    });

    it('should process skipped app on second encounter', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        firstEncounterSkipped: true,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.numberOfExecutions).to.equal(1);
      sinon.assert.calledOnceWithExactly(appReconcilerMock.setControllerDesired, 'test-app', 'stopped', sinon.match.string);
    });

    it('never force-starts when sync status is unavailable (stays receiveonly on unverified data)', async () => {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        numberOfExecutions: 1,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 1000 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.rejects(syncthingFailure('syncthing unavailable'));

      const result = await stateMachine.manageFolderSyncState(mockParams);

      // cannot verify the data is synced -> must not flip to sendreceive or start, and
      // must not remove yet (well under the removal threshold on the first unreadable cycle)
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, sinon.match.any, 'running');
      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      expect(result.syncthingFolder.type).to.equal('receiveonly');
      expect(result.cache.restarted).to.not.equal(true);
    });

    // --- stall ladder ------------------------------------------------------
    // Contract (verified live against the fleet's syncthing v2.0.x):
    //  - inSyncBytes is block-granular while pulling, so byte movement IS progress;
    //  - an ACTIVE folder state with flat bytes is still healthy (e.g. a long
    //    sync-preparing phase on a large folder);
    //  - flat bytes while idle has causes that need DIFFERENT responses:
    //      source offline -> wait (syncthing auto-resumes when it returns);
    //      dormant puller (failed-pull retry backoff, or the inert no-retry state)
    //        -> nudge: device pause/resume forces a reconnect + index re-exchange,
    //           which re-arms the puller;
    //      node provably cannot ingest -> remove, ONLY with a CONNECTED synced
    //        source, repeated nudges and zero progress over a minimum window;
    //  - a syncthing process restart is never a remedy.
    const MIN = 60 * 1000;

    function setupIdleNoProgress(cacheFields, completionData) {
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        ...cacheFields,
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 900 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      // The folder's total is the one figure every peer's completion carries.
      const globalBytes = completionData?.globalBytes ?? 1000;
      syncthingServiceMock.getDbStatus.resolves({ globalBytes, inSyncBytes: Math.min(500, globalBytes), state: 'idle' });
      syncthingServiceMock.getConfig = sinon.stub().resolves({ folders: [{ id: 'test-app', type: 'receiveonly', devices: [{ deviceID: 'DEVICE123' }] }] });
      syncthingServiceMock.getDbCompletion = sinon.stub().resolves(completionData ?? { completion: 100, globalBytes: 1000, remoteState: 'valid' });
    }

    it('should nudge the folder devices (pause/resume) when idle with no progress and a connected synced peer', async () => {
      setupIdleNoProgress({ lastProgressBytes: 500, lastProgressAt: Date.now() - 4 * MIN });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.calledOnce(syncthingServiceMock.systemPause);
      expect(syncthingServiceMock.systemPause.firstCall.args[0]).to.equal('DEVICE123');
      sinon.assert.calledOnce(syncthingServiceMock.systemResume);
      expect(syncthingServiceMock.systemResume.firstCall.args[0]).to.equal('DEVICE123');
      sinon.assert.notCalled(syncthingServiceMock.systemRestart);
      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      expect(result.cache.nudgeCount).to.equal(1);
      expect(result.syncthingFolder.type).to.equal('receiveonly');
    });

    it('should treat byte progress as healthy and reset the nudge ladder', async () => {
      setupIdleNoProgress({
        lastProgressBytes: 400,
        lastProgressAt: Date.now() - 10 * MIN,
        nudgeCount: 2,
        lastNudgeAt: Date.now() - 5 * MIN,
        evidenceSince: Date.now() - 10 * MIN,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.notCalled(syncthingServiceMock.systemPause);
      sinon.assert.notCalled(syncthingServiceMock.systemRestart);
      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      expect(result.cache.nudgeCount).to.equal(0);
      expect(result.cache.evidenceSince).to.equal(null);
      expect(result.cache.lastProgressBytes).to.equal(500);
      // lastNudgeAt is part of the stall state machine and must reset with its
      // siblings on progress - leaving it stale is an incoherent half-reset
      expect(result.cache.lastNudgeAt).to.equal(null);
    });

    it('should take no action while the folder state is active, even with flat bytes', async () => {
      setupIdleNoProgress({ lastProgressBytes: 500, lastProgressAt: Date.now() - 10 * MIN });
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 1000, inSyncBytes: 500, state: 'sync-preparing' });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.notCalled(syncthingServiceMock.systemPause);
      sinon.assert.notCalled(syncthingServiceMock.systemRestart);
      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      expect(result.syncthingFolder.type).to.equal('receiveonly');
    });

    it('should wait out the no-progress window before nudging', async () => {
      setupIdleNoProgress({ lastProgressBytes: 500, lastProgressAt: Date.now() - 1 * MIN });

      const outcome = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.notCalled(syncthingServiceMock.systemPause);
      expect(outcome.cannotSync, 'the app is to be removed').to.equal(undefined);
    });

    it('should not nudge again before the nudge backoff elapses', async () => {
      setupIdleNoProgress({
        lastProgressBytes: 500,
        lastProgressAt: Date.now() - 10 * MIN,
        nudgeCount: 1,
        lastNudgeAt: Date.now() - 2 * MIN,
        evidenceSince: Date.now() - 8 * MIN,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      sinon.assert.notCalled(syncthingServiceMock.systemPause);
      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      expect(result.cache.nudgeCount).to.equal(1);
    });

    it('should say the app is to be removed only with sustained evidence: nudges exhausted over the window, zero progress, connected synced peer', async () => {
      setupIdleNoProgress({
        lastProgressBytes: 500,
        lastProgressAt: Date.now() - 30 * MIN,
        nudgeCount: 3,
        lastNudgeAt: Date.now() - 16 * MIN,
        evidenceSince: Date.now() - 25 * MIN,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.cannotSync, 'the pass is told the app is to be removed').to.equal(true);
      sinon.assert.notCalled(syncthingServiceMock.systemRestart);
      expect(result.cache.restarted).to.be.true;
    });

    describe('a copy that is being handed over', () => {
      const HELD_AT = 1000;
      // what syncthing says of a copy that still needs a file it has no room for
      const behind = (changes = {}) => ({
        globalBytes: 4096, inSyncBytes: 1024, needBytes: 3072, needFiles: 1, state: 'idle', ...changes,
      });
      const hold = (scanned) => appsRuntimeStateMock.dataHold.withArgs('test-app').resolves({ reason: 'handingOver', at: HELD_AT, scanned });
      const folderIs = (type, paused = false) => syncthingServiceMock.getConfigFolders.withArgs('test-app').resolves({
        id: 'test-app', type, paused, devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }],
      });
      // this node's syncthing's account of the other holder
      const otherHolder = (account) => {
        syncthingServiceMock.getConfig.resolves({
          folders: [{ id: 'test-app', type: 'sendreceive', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }] }],
        });
        syncthingServiceMock.getDbCompletion.withArgs({ folder: 'test-app', device: 'PEER-DEVICE' }).resolves(account);
      };
      const NEEDS_NOTHING = {
        completion: 100, needBytes: 0, needItems: 0, needDeletes: 0, remoteState: 'valid',
      };
      const settle = () => new Promise((resolve) => { setImmediate(resolve); });

      beforeEach(() => {
        mockParams.containerDataFlags = 'r';
        mockParams.heldFor = 'handingOver';
        mockParams.everyHolderWrites = true;
        mockParams.receiveOnlySyncthingAppsCache.set('test-app', { restarted: false, numberOfExecutions: 1 });
        mockParams.appLocation.resolves([{ ip: '10.0.0.2:16127', runningSince: 1000, broadcastedAt: 1000 }]);
        fsMock.promises.readdir.resolves([]);
        syncthingServiceMock.getDbStatus.resolves(behind());
        syncthingServiceMock.getDbCompletion.resolves({ completion: 0, needItems: 9, needDeletes: 9, remoteState: 'unknown' });
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
        folderIs('sendreceive');
        hold(true);
        otherHolder(NEEDS_NOTHING);
      });

      it('has its folder decided sending while it still receives, and nothing is asked of it yet', async () => {
        folderIs('receiveonly');
        hold(false);

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.syncthingFolder.type).to.equal('sendreceive');
        expect(result.heldFor).to.equal('handingOver');
        expect(result.cannotSync).to.equal(undefined);
        sinon.assert.notCalled(syncthingServiceMock.scanFolder);
        sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
      });

      it('is asked for one scan once its folder sends, and nothing is decided before syncthing has answered it', async () => {
        hold(false);

        const result = await stateMachine.manageFolderSyncState(mockParams);
        await settle();

        sinon.assert.calledOnceWithMatch(syncthingServiceMock.scanFolder, 'test-app');
        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.setHoldScanned, 'test-app', { reason: 'handingOver', at: HELD_AT, scanned: false });
        expect(result.cannotSync, 'removed on an account read before the scan').to.equal(undefined);
        expect(result.syncthingFolder.type).to.equal('sendreceive');
      });

      it('is not scanned while its container still runs, or its folder is paused', async () => {
        hold(false);
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: true } });
        await stateMachine.manageFolderSyncState(mockParams);
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
        folderIs('sendreceive', true);
        const result = await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.notCalled(syncthingServiceMock.scanFolder);
        expect(result.cannotSync).to.equal(undefined);
      });

      it('is to be removed from this node once a connected holder needs nothing more of it, its hold left for the removal', async () => {
        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cannotSync, 'the pass is told the app is to be removed').to.equal(true);
        expect(result.syncthingFolder.type).to.equal('sendreceive');
        expect(result.heldFor).to.equal('handingOver');
        sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        sinon.assert.notCalled(syncthingServiceMock.dbRevert);
        sinon.assert.notCalled(syncthingServiceMock.systemPause);
      });

      [
        ['the holder still needs an item, whatever its bytes say', { ...NEEDS_NOTHING, needItems: 1 }],
        ['the holder still needs a deletion', { ...NEEDS_NOTHING, completion: 95, needDeletes: 1 }],
        ['the holder is not connected', { ...NEEDS_NOTHING, remoteState: 'unknown' }],
        ['syncthing gives no count for the holder', { completion: 100, remoteState: 'valid' }],
      ].forEach(([why, account]) => {
        it(`waits, neither removed nor nudged, while ${why}`, async () => {
          otherHolder(account);

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.cannotSync).to.equal(undefined);
          expect(result.heldFor).to.equal('handingOver');
          expect(result.syncthingFolder.type).to.equal('sendreceive');
          sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
          sinon.assert.notCalled(syncthingServiceMock.systemPause);
        });
      });

      it('waits while what syncthing says of the holder cannot be read', async () => {
        syncthingServiceMock.getDbCompletion.withArgs({ folder: 'test-app', device: 'PEER-DEVICE' }).rejects(new Error('syncthing unavailable'));

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cannotSync).to.equal(undefined);
      });

      it('never takes this node itself for the holder', async () => {
        syncthingServiceMock.getConfig.resolves({ folders: [{ id: 'test-app', type: 'sendreceive', devices: [{ deviceID: 'LOCAL-DEVICE' }] }] });
        syncthingServiceMock.getDbCompletion.resolves(NEEDS_NOTHING);

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cannotSync).to.equal(undefined);
        sinon.assert.neverCalledWith(syncthingServiceMock.getDbCompletion, { folder: 'test-app', device: 'LOCAL-DEVICE' });
      });

      it('waits while its folder is busy', async () => {
        syncthingServiceMock.getDbStatus.resolves(behind({ state: 'syncing' }));

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cannotSync).to.equal(undefined);
      });

      it('is released, an ordinary holder again, once it has caught up after all', async () => {
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 4096, inSyncBytes: 4096, needBytes: 0, needFiles: 0, state: 'idle',
        });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'test-app');
        sinon.assert.calledWithExactly(appReconcilerMock.enqueue, 'test-app');
        expect(result.heldFor).to.equal(false);
        expect(result.cannotSync).to.equal(undefined);
        expect(result.syncthingFolder.type).to.equal('sendreceive');
        expect(result.cache.restarted).to.equal(true);
      });

      it('has its changes on record as its app\'s no more once it is released, and not before', async () => {
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 4096, inSyncBytes: 4096, needBytes: 0, needFiles: 0, state: 'idle',
        });
        appsRuntimeStateMock.releaseDataHold.onFirstCall().rejects(new Error('database down'));
        await stateMachine.manageFolderSyncState(mockParams);
        sinon.assert.notCalled(appsRuntimeStateMock.setChangesAreTheApps);

        await stateMachine.manageFolderSyncState(mockParams);
        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.setChangesAreTheApps, 'test-app', false);
      });

      it('answers a caller that only asks whether the hold was released with no', async () => {
        expect(await stateMachine.healHeldSharedFolder('test-app')).to.equal(false);
      });
    });

    describe('an s: copy coming back, with sustained evidence it cannot take the data', () => {
      const stalled = (changed) => {
        setupIdleNoProgress({
          lastProgressBytes: 500,
          lastProgressAt: Date.now() - 30 * MIN,
          nudgeCount: 3,
          lastNudgeAt: Date.now() - 16 * MIN,
          evidenceSince: Date.now() - 25 * MIN,
        });
        mockParams.everyHolderWrites = true;
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 1000, inSyncBytes: 500, state: 'idle', ...changed,
        });
      };

      it('is handed over while it holds changes of its own and its volume holds its data: held, neither removed nor nudged', async () => {
        stalled({ receiveOnlyChangedFiles: 1 });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.holdData, 'test-app', 'handingOver');
        sinon.assert.calledWithExactly(appReconcilerMock.enqueue, 'test-app');
        sinon.assert.callOrder(appsRuntimeStateMock.holdData, appReconcilerMock.enqueue);
        expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
        expect(result, 'what the pass is given').to.not.have.property('handOver');
        sinon.assert.notCalled(syncthingServiceMock.systemPause);
        expect(result.cache.nudgeCount).to.equal(3);
      });

      it('is nudged, and not yet handed over, while its removal is not due', async () => {
        stalled({ receiveOnlyChangedFiles: 1 });
        mockParams.receiveOnlySyncthingAppsCache.get('test-app').nudgeCount = 2;

        const result = await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.notCalled(appsRuntimeStateMock.holdData);
        sinon.assert.calledOnce(syncthingServiceMock.systemPause);
        expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      });

      it('is not handed over where its changes are not the app\'s: a copy only one holder writes to', async () => {
        stalled({ receiveOnlyChangedFiles: 1 });
        mockParams.everyHolderWrites = false;

        const result = await stateMachine.manageFolderSyncState(mockParams);

        sinon.assert.notCalled(appsRuntimeStateMock.holdData);
        expect(result.cannotSync, 'the app is to be removed').to.equal(true);
      });

      it('is to be removed when its volume has lost its data', async () => {
        stalled({ receiveOnlyChangedFiles: 1 });
        fsMock.promises.readdir.resolves([]);

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cannotSync, 'the pass is told the app is to be removed').to.equal(true);
      });

      it('is to be removed when it holds no change of its own', async () => {
        stalled({});

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cannotSync, 'the pass is told the app is to be removed').to.equal(true);
      });
    });

    describe('an r: copy coming back, with sustained evidence it cannot take the data', () => {
      const stalled = (entry, changed) => {
        setupIdleNoProgress({
          lastProgressBytes: 500,
          lastProgressAt: Date.now() - 30 * MIN,
          nudgeCount: 3,
          lastNudgeAt: Date.now() - 16 * MIN,
          evidenceSince: Date.now() - 25 * MIN,
          ...entry,
        });
        syncthingServiceMock.getDbStatus.resolves({
          globalBytes: 1000, inSyncBytes: 500, state: 'idle', ...changed,
        });
      };

      [['its entry says it was sending when held', true, false], ['its changes are on record as its app\'s', false, true]].forEach(([how, heldWhileSending, onRecord]) => {
        it(`is handed over, neither removed nor nudged, while it holds changes of its own and its volume holds its data: ${how}`, async () => {
          stalled({ heldWhileSending }, { receiveOnlyChangedFiles: 1 });
          appsRuntimeStateMock.changesAreTheApps.resolves(onRecord);

          const result = await stateMachine.manageFolderSyncState(mockParams);

          expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
          sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.holdData, 'test-app', 'handingOver');
          sinon.assert.notCalled(syncthingServiceMock.systemPause);
        });
      });

      it('is to be removed when its volume has lost its data', async () => {
        stalled({ heldWhileSending: true }, { receiveOnlyChangedFiles: 1 });
        fsMock.promises.readdir.resolves([]);

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cannotSync, 'the pass is told the app is to be removed').to.equal(true);
      });

      it('is to be removed when it was not sending when held, whatever it has changed', async () => {
        stalled({}, { receiveOnlyChangedFiles: 1 });

        const result = await stateMachine.manageFolderSyncState(mockParams);

        expect(result.cannotSync, 'the pass is told the app is to be removed').to.equal(true);
      });
    });

    it('should keep nudging instead of removing while the evidence window has not elapsed', async () => {
      setupIdleNoProgress({
        lastProgressBytes: 500,
        lastProgressAt: Date.now() - 18 * MIN,
        nudgeCount: 3,
        lastNudgeAt: Date.now() - 16 * MIN,
        evidenceSince: Date.now() - 15 * MIN,
      });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      sinon.assert.calledOnce(syncthingServiceMock.systemPause);
      expect(result.cache.nudgeCount).to.equal(4);
    });

    // A peer's completion figure is only trustworthy while that peer is CONNECTED.
    // Syncthing computes db/completion from the last-known index, so a dead/offline
    // peer still reports completion=100 (verified live on v2.0.x). remoteState is
    // the connectivity discriminator: 'valid' when connected. Without a connected
    // synced source there is no evidence: no nudge (nothing to reconnect), no
    // removal - syncthing auto-resumes when the source returns.
    it('should neither nudge nor remove when the only "synced" peer is disconnected (stale completion)', async () => {
      setupIdleNoProgress({
        lastProgressBytes: 500,
        lastProgressAt: Date.now() - 30 * MIN,
        nudgeCount: 3,
        lastNudgeAt: Date.now() - 16 * MIN,
        evidenceSince: Date.now() - 25 * MIN,
      }, { completion: 100, globalBytes: 1000, remoteState: 'unknown' });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      sinon.assert.notCalled(syncthingServiceMock.systemPause);
      expect(result.cache.restarted).to.be.false;
      expect(result.syncthingFolder.type).to.equal('receiveonly');
    });

    it('should neither nudge nor remove when the peer completion carries no remoteState (untrusted)', async () => {
      setupIdleNoProgress({
        lastProgressBytes: 500,
        lastProgressAt: Date.now() - 30 * MIN,
        nudgeCount: 3,
        lastNudgeAt: Date.now() - 16 * MIN,
        evidenceSince: Date.now() - 25 * MIN,
      }, { completion: 100, globalBytes: 1000 });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      sinon.assert.notCalled(syncthingServiceMock.systemPause);
      expect(result.cache.restarted).to.be.false;
      expect(result.syncthingFolder.type).to.equal('receiveonly');
    });

    it('should not remove when the only peer reports 100% but holds no data (empty)', async () => {
      // Syncthing reports completion 100 for an empty folder too; an empty peer must
      // not count as a synced source or we would drop the good local copy (data loss).
      setupIdleNoProgress({
        lastProgressBytes: 500,
        lastProgressAt: Date.now() - 30 * MIN,
        nudgeCount: 3,
        lastNudgeAt: Date.now() - 16 * MIN,
        evidenceSince: Date.now() - 25 * MIN,
      }, { completion: 100, globalBytes: 0, remoteState: 'valid' });

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      expect(result.cache.restarted).to.be.false;
    });

    it('should never remove when the sync status is unreadable (no evidence)', async () => {
      // Unreadable status means we can verify nothing - neither that the data is
      // synced nor that a peer holds it. No removal without positive evidence; alert
      // and wait instead (an operator or recovery elsewhere resolves it).
      mockParams.receiveOnlySyncthingAppsCache.set('test-app', {
        restarted: false,
        statusUnreadableSince: Date.now() - 3 * 60 * MIN, // far past any old threshold
      });
      mockParams.appLocation.resolves([
        { ip: '10.0.0.0:16127', runningSince: null, broadcastedAt: 900 },
        { ip: '10.0.0.1:16127', runningSince: null, broadcastedAt: 1000 },
      ]);
      syncthingServiceMock.getDbStatus.rejects(syncthingFailure('syncthing unavailable'));

      const result = await stateMachine.manageFolderSyncState(mockParams);

      expect(result.cannotSync, 'the app is to be removed').to.equal(undefined);
      expect(result.cache.restarted).to.be.false;
      expect(result.syncthingFolder.type).to.equal('receiveonly');
    });
  });

  // The nudge pauses then resumes each DEVICE the folder shares with (source-
  // confirmed device-level pause: /rest/system/pause?device= drops that device's
  // connection - so the pause briefly affects every folder shared with that peer).
  // The resume MUST therefore always run once a pause succeeded: a device left
  // paused stays disconnected, silently degrading its folders until some unrelated
  // later nudge happens to resume it. (Folder-level pause cannot substitute - our
  // POC proved it does not cure the inert no-retry stall; only device pause does.)
  describe('folderHoldsNothing', () => {
    const emptyIndex = {
      globalBytes: 0, inSyncBytes: 0, state: 'idle', receiveOnlyChangedFiles: 0,
    };

    beforeEach(() => {
      syncthingServiceMock.getDbStatus.resolves(emptyIndex);
      fsMock.promises.readdir.resolves([]);
      syncthingServiceMock.scanFolder.resetHistory();
    });

    it('answers true for an empty index, no local changes and an empty mounted disk', async () => {
      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(true);
    });

    it('answers false for an index that lists an empty file of the owner\'s, and true for one that lists only a file mount\'s', async () => {
      syncthingServiceMock.getDbStatus.resolves({ ...emptyIndex, globalFiles: 2, localFiles: 2, needFiles: 0 });
      fileMountsMock.emptyFilesIndexed.withArgs('test-app').resolves({ local: 1, global: 1 });
      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);

      fileMountsMock.emptyFilesIndexed.withArgs('test-app').resolves({ local: 2, global: 2 });
      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(true);
    });

    it('answers false from the index without touching the disk', async () => {
      syncthingServiceMock.getDbStatus.resolves({ ...emptyIndex, globalBytes: 4096, globalFiles: 1 });

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
      sinon.assert.notCalled(fsMock.promises.readdir);
    });

    it('answers false while syncthing is scanning', async () => {
      syncthingServiceMock.getDbStatus.resolves({ ...emptyIndex, state: 'scanning' });

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
    });

    it('answers false on an unreadable status', async () => {
      syncthingServiceMock.getDbStatus.rejects(new Error('down'));

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
    });

    it('answers false from local changes without touching the disk', async () => {
      syncthingServiceMock.eachDbLocalChanged.callsFake(feed({ files: [localEntry('world.db', 5000)] }));

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
      sinon.assert.notCalled(fsMock.promises.readdir);
    });

    it('answers false on holdings it cannot read', async () => {
      syncthingServiceMock.eachDbLocalChanged.rejects(new Error('down'));

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
    });

    it('answers false on a volume that is not mounted', async () => {
      volumeServiceMock.isPathMounted.resolves(false);

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
      sinon.assert.notCalled(fsMock.promises.readdir);
    });

    it('stops at the first file with bytes and hands it to syncthing', async () => {
      fsMock.promises.readdir.resolves([dirent('a.db'), dirent('b.db'), dirent('c.db')]);

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
      sinon.assert.calledOnce(fsMock.promises.stat);
      sinon.assert.calledOnceWithExactly(syncthingServiceMock.scanFolder, 'test-app');
    });

    it('answers false when a scan cannot be asked for', async () => {
      fsMock.promises.readdir.resolves([dirent('a.db')]);
      syncthingServiceMock.scanFolder.rejects(new Error('down'));

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
    });

    it('answers false on a disk nothing could read', async () => {
      const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
      fsMock.promises.readdir.rejects(denied);
      serviceHelperMock.runCommand.resolves({ error: new Error('refused'), stdout: '', stderr: '' });

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
    });

    it('reads a tree of empty files as holding nothing', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.onFirstCall().resolves([dirent('appdata', false)]);
      fsMock.promises.readdir.onSecondCall().resolves([dirent('marker')]);
      fsMock.promises.stat.resolves({ size: 0 });

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(true);
      sinon.assert.notCalled(syncthingServiceMock.scanFolder);
    });

    it('finds bytes below the volume root', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.onFirstCall().resolves([dirent('appdata', false)]);
      fsMock.promises.readdir.onSecondCall().resolves([dirent('world.db')]);

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
    });

    it('takes a file it cannot stat for one with bytes', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.onFirstCall().resolves([dirent('appdata', false)]);
      fsMock.promises.readdir.onSecondCall().resolves([dirent('private.db')]);
      fsMock.promises.stat.rejects(Object.assign(new Error('denied'), { code: 'EACCES' }));

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(false);
    });

    it('asks root only for a file with bytes', async () => {
      fsMock.promises.readdir.rejects(Object.assign(new Error('denied'), { code: 'EACCES' }));
      serviceHelperMock.runCommand.resolves({ error: null, stdout: '', stderr: '' });

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(true);
      expect(serviceHelperMock.runCommand.firstCall.args[1].params).to.include.members(['-size', '+0c']);
    });

    it('leaves a directory-only volume empty', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.onFirstCall().resolves([dirent('appdata', false)]);

      expect(await stateMachine.folderHoldsNothing('test-app')).to.equal(true);
    });
  });

  describe('nudgeFolderDevices', () => {
    function folderWithDevices(...deviceIds) {
      syncthingServiceMock.getConfig.resolves({ folders: [{ id: 'test-app', devices: deviceIds.map((deviceID) => ({ deviceID })) }] });
    }

    it('pauses then resumes each device the folder shares with', async () => {
      folderWithDevices('DEVICE_A', 'DEVICE_B');

      await stateMachine.nudgeFolderDevices('test-app');

      sinon.assert.calledTwice(syncthingServiceMock.systemPause);
      sinon.assert.calledTwice(syncthingServiceMock.systemResume);
      sinon.assert.callOrder(syncthingServiceMock.systemPause, syncthingServiceMock.systemResume);
    });

    // The fix: resume must run even when something between the pause and the resume
    // throws (here the inter-step delay). Without the finally, a paused device is
    // never resumed - it stays disconnected.
    it('still resumes the device when the inter-step delay throws', async () => {
      folderWithDevices('DEVICE_A');
      serviceHelperMock.delay.rejects(new Error('interrupted'));

      await stateMachine.nudgeFolderDevices('test-app');

      sinon.assert.calledOnce(syncthingServiceMock.systemPause);
      sinon.assert.calledOnce(syncthingServiceMock.systemResume);
    });

    it('does not throw when the resume itself fails (it was still attempted)', async () => {
      folderWithDevices('DEVICE_A');
      syncthingServiceMock.systemResume.rejects(new Error('syncthing api down'));

      await stateMachine.nudgeFolderDevices('test-app'); // must not reject

      sinon.assert.calledOnce(syncthingServiceMock.systemResume);
    });

    it('does not resume a device whose pause failed (nothing to undo)', async () => {
      folderWithDevices('DEVICE_A');
      syncthingServiceMock.systemPause.rejects(new Error('pause failed'));

      await stateMachine.nudgeFolderDevices('test-app');

      sinon.assert.notCalled(syncthingServiceMock.systemResume);
    });

    it('resumes a later device even if an earlier device resume throws', async () => {
      folderWithDevices('DEVICE_A', 'DEVICE_B');
      // first resume (DEVICE_A) throws; DEVICE_B must still be paused AND resumed
      syncthingServiceMock.systemResume.onFirstCall().rejects(new Error('blip'));
      syncthingServiceMock.systemResume.resolves({ status: 'success' });

      await stateMachine.nudgeFolderDevices('test-app');

      sinon.assert.calledTwice(syncthingServiceMock.systemPause);
      sinon.assert.calledTwice(syncthingServiceMock.systemResume);
      expect(syncthingServiceMock.systemResume.secondCall.args[0]).to.equal('DEVICE_B');
    });
  });

  describe('verifyFolderMountSafety', () => {
    it('is unsafe when the dir is not mounted even if it has content', async () => {
      // the deletion-propagation regression: syncthing had pulled the master's
      // data onto the BARE dir, so content used to buy a pass while unmounted -
      // and the stale sendreceive folder then broadcast deletions to the master
      volumeServiceMock.isPathMounted.resolves(false);
      fsMock.promises.readdir.resolves([dirent('leaked.db')]);

      const result = await stateMachine.verifyFolderMountSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('unmounted_with_content');
      expect(result.hasContent).to.be.true;
      sinon.assert.calledWith(appTamperingDetectionServiceMock.recordEvent, 'test-app', 'mount_vanished');
    });

    it('is unsafe when the dir is not mounted and empty', async () => {
      volumeServiceMock.isPathMounted.resolves(false);
      fsMock.promises.readdir.resolves([]);

      const result = await stateMachine.verifyFolderMountSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('empty_unmounted_directory');
    });

    it('is safe when mounted with content', async () => {
      const result = await stateMachine.verifyFolderMountSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
      expect(result.isMounted).to.be.true;
    });

    it('is unsafe when the base directory is missing', async () => {
      fsMock.promises.stat.rejects(new Error('ENOENT'));

      const result = await stateMachine.verifyFolderMountSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('base_directory_missing');
      sinon.assert.calledWith(appTamperingDetectionServiceMock.recordEvent, 'test-app', 'mount_vanished');
    });

    it('records nothing when the base directory went with a volume FluxOS is deleting', async () => {
      fsMock.promises.stat.rejects(new Error('ENOENT'));
      appsRuntimeStateMock.getVolumeImage.withArgs('test-app').resolves({ path: '/dat/test-appFLUXFSVOL', fsUuid: null, removedByFluxOs: true });

      const result = await stateMachine.verifyFolderMountSafety('test-app', '/apps/test-app');

      expect(result.reason).to.equal('base_directory_missing');
      sinon.assert.notCalled(appTamperingDetectionServiceMock.recordEvent);
    });

    it('records nothing when the base directory is missing for a volume FluxOS owes', async () => {
      fsMock.promises.stat.rejects(new Error('ENOENT'));
      appsRuntimeStateMock.isVolumeOwed.withArgs('test-app').resolves(true);

      const result = await stateMachine.verifyFolderMountSafety('test-app', '/apps/test-app');

      expect(result.reason).to.equal('base_directory_missing');
      sinon.assert.notCalled(appTamperingDetectionServiceMock.recordEvent);
    });

    it('records nothing when whether FluxOS is deleting the volume cannot be read', async () => {
      fsMock.promises.stat.rejects(new Error('ENOENT'));
      appsRuntimeStateMock.getVolumeImage.withArgs('test-app').rejects(new Error('MongoNetworkError'));

      const result = await stateMachine.verifyFolderMountSafety('test-app', '/apps/test-app');

      expect(result.reason).to.equal('base_directory_missing');
      sinon.assert.notCalled(appTamperingDetectionServiceMock.recordEvent);
    });
  });

  describe('mount-safety observation logging', () => {
    // eslint-disable-next-line global-require
    const log = require('../../ZelBack/src/lib/log');
    let sandbox;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      sandbox.spy(log, 'warn');
      sandbox.spy(log, 'error');
      sandbox.spy(log, 'info');
    });

    afterEach(() => {
      sandbox.restore();
    });

    const callsMentioning = (spy, appId) => spy.getCalls().filter((c) => String(c.args[0]).includes(appId));

    it('logs a persistent mounted-but-empty observation once, not per pass', async () => {
      fsMock.promises.readdir.resolves([]); // mounted, no content

      await stateMachine.verifyFolderMountSafety('obs-empty-app', '/apps/obs-empty-app');
      await stateMachine.verifyFolderMountSafety('obs-empty-app', '/apps/obs-empty-app');
      await stateMachine.verifyFolderMountSafety('obs-empty-app', '/apps/obs-empty-app');

      expect(callsMentioning(log.warn, 'obs-empty-app')).to.have.lengthOf(1);
    });

    it('logs recovery once when the observation returns to ok', async () => {
      fsMock.promises.readdir.resolves([]);
      await stateMachine.verifyFolderMountSafety('obs-recover-app', '/apps/obs-recover-app');

      fsMock.promises.readdir.resolves([dirent('state.db')]);
      await stateMachine.verifyFolderMountSafety('obs-recover-app', '/apps/obs-recover-app');
      await stateMachine.verifyFolderMountSafety('obs-recover-app', '/apps/obs-recover-app');

      const recoveries = callsMentioning(log.info, 'obs-recover-app').filter((c) => String(c.args[0]).includes('recovered'));
      expect(recoveries).to.have.lengthOf(1);
    });

    it('logs again when the observation changes to a different condition', async () => {
      fsMock.promises.readdir.resolves([]); // mounted empty -> warn
      await stateMachine.verifyFolderMountSafety('obs-change-app', '/apps/obs-change-app');
      expect(callsMentioning(log.warn, 'obs-change-app')).to.have.lengthOf(1);

      volumeServiceMock.isPathMounted.resolves(false); // unmounted now -> error
      await stateMachine.verifyFolderMountSafety('obs-change-app', '/apps/obs-change-app');
      await stateMachine.verifyFolderMountSafety('obs-change-app', '/apps/obs-change-app');

      expect(callsMentioning(log.error, 'obs-change-app')).to.have.lengthOf(1);
    });

    it('re-logs a persisting unsafe observation after the relog interval', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['hrtime'] });
      try {
        fsMock.promises.readdir.resolves([]);
        await stateMachine.verifyFolderMountSafety('obs-relog-app', '/apps/obs-relog-app');
        expect(callsMentioning(log.warn, 'obs-relog-app')).to.have.lengthOf(1);

        clock.tick(6 * 60 * 1000); // past the 5-minute relog interval
        await stateMachine.verifyFolderMountSafety('obs-relog-app', '/apps/obs-relog-app');

        expect(callsMentioning(log.warn, 'obs-relog-app')).to.have.lengthOf(2);
      } finally {
        clock.restore();
      }
    });
  });

  // A component's volume root IS its syncthing folder, so the disk side and the
  // index have to be reading the same set. A name FluxOS skips on disk while
  // syncthing indexes it is counted by one and not the other, which misreads the
  // phantom check and the holdings figure - and replicates something that is not
  // the owner's to every node holding the app.
  describe('the scope of a folder whose lines admit names and ignore every other', () => {
    const lines = syncthingIgnoreLines(['cache'], ['appdata', 'mods', 'file-mounts']);

    it('counts the names the lines admit, and a name inside one', () => {
      ['appdata', 'mods', 'file-mounts'].forEach((name) => expect(stateMachine.isSyncedPayloadName(name, lines), name).to.equal(true));
    });

    it('counts neither a name no line admits nor one kept local, as syncthing indexes neither', () => {
      ['export.zip', 'html', 'settings.json', 'cache', 'backup', '.flux-op', 'lost+found', '.stfolder', '.syncthing.settings.json.tmp']
        .forEach((name) => expect(stateMachine.isSyncedPayloadName(name, lines), name).to.equal(false));
    });

    it('counts every name no line covers in a folder whose lines ignore no other name', () => {
      const open = syncthingIgnoreLines(['cache']);

      ['appdata', 'export.zip', 'html'].forEach((name) => expect(stateMachine.isSyncedPayloadName(name, open), name).to.equal(true));
      expect(stateMachine.isSyncedPayloadName('cache', open)).to.equal(false);
    });
  });

  describe('a folder whose lines syncthing has yet to say', () => {
    beforeEach(() => { syncthingIgnorePolicyMock.heldLines.resolves(null); });

    it('has holdings that cannot be established', async () => {
      expect(await stateMachine.localHoldings('test-app')).to.equal(null);
    });

    it('is not known to hold nothing', async () => {
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, globalFiles: 0, inSyncBytes: 0, state: 'idle',
      });

      expect(await stateMachine.folderHoldsNothing('test-app', { holdings: { bytes: 0, newestModified: 0 } })).to.equal(false);
    });
  });

  describe('what the disk skips and what syncthing indexes are the same set', () => {
    // Syncthing's own, and the whole of them: lib/fs/filesystem.go, `internals`.
    const syncthingInternals = ['.stfolder', '.stignore', '.stversions'];
    // And the temporary file of a pull under way: lib/fs/tempname.go, IsTemporary.
    const syncthingTemporary = (name) => name.startsWith('.syncthing.') || name.startsWith('~syncthing~');
    // An ignore line is anchored at the folder root, and one of them is still a glob.
    const covers = (line, name) => (line.endsWith('*')
      ? `/${name}`.startsWith(line.slice(0, -1))
      : line === `/${name}`);

    [
      '.stfolder', '.stignore', '.stversions', 'lost+found', 'backup', '.flux-op', 'cache',
      // The released staging shape, and the glob that covers it takes any suffix -
      // so the disk side has to take any suffix too, not only the ids FluxOS mints.
      '.flux-op-3f2504e0-4f89-11d3-9a0c-0305e82c3301', '.flux-op-anything',
      '.syncthing.settings.json.tmp', '~syncthing~settings.json.tmp',
    ].forEach((name) => {
      it(`excludes ${name} on both sides`, () => {
        expect(stateMachine.isSyncedPayloadName(name, syncthingIgnoreLines(['cache'])), `${name} counted on disk`).to.be.false;
        const lines = syncthingIgnoreLines(['cache']);
        const excluded = syncthingInternals.includes(name) || syncthingTemporary(name) || lines.some((line) => covers(line, name));
        expect(excluded, `${name} is skipped on disk but syncthing indexes it: ${lines.join(', ')}`).to.be.true;
      });
    });
  });

  describe('verifySendReceiveFolderSafety', () => {
    it('judges the disk against the status it is given, and asks syncthing for none of its own', async () => {
      fsMock.promises.readdir.resolves([]);
      syncthingServiceMock.getDbStatus.resetHistory();
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 0, inSyncBytes: 0, state: 'idle' });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app', {
        syncStatus: {
          globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, isSynced: true,
        },
      });

      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('phantom_index_empty_disk');
      sinon.assert.notCalled(syncthingServiceMock.getDbStatus);
    });

    it('is unsafe when the index claims files and the disk holds none of them', async () => {
      // stale ("phantom") index over a wiped volume: the mount structure FluxOS built
      // it from is still there, as it is after any wipe, and not one of the files the
      // index claims - sendreceive would broadcast every one as a deletion
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('backup', false), dirent('appdata', false),
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('phantom_index_empty_disk');
    });

    describe('over a disk that holds no data, by what this node\'s own index says', () => {
      // What the cluster's index holds is the same in every case: 5000 bytes in one file.
      const cluster = { globalBytes: 5000, globalFiles: 1, inSyncBytes: 5000, state: 'idle' };
      const unchanged = {
        receiveOnlyChangedFiles: 0, receiveOnlyChangedDirectories: 0, receiveOnlyChangedSymlinks: 0, receiveOnlyChangedDeletes: 0,
      };
      const own = {
        localBytes: 0, localFiles: 0, localDirectories: 1, needBytes: 0, ...unchanged,
      };
      beforeEach(() => {
        fsMock.promises.readdir.resolves([]);
        fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
          dirent('.stignore'), dirent('backup', false), dirent('appdata', false),
        ]);
      });
      const verdict = async (figures) => {
        syncthingServiceMock.getDbStatus.resolves({ ...cluster, ...own, ...figures });
        return stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');
      };

      it('is safe when it holds no bytes, has changed nothing and needs nothing', async () => {
        expect((await verdict({})).isSafe).to.be.true;
      });

      it('is safe the same on a syncthing that counts 128 bytes for each directory', async () => {
        syncthingServiceMock.syncthingVersion = 'v2.0.15';
        const result = await verdict({
          globalBytes: 5128, globalDirectories: 1, inSyncBytes: 5128, localBytes: 128,
        });
        expect(result.isSafe).to.be.true;
      });

      [
        ['it holds bytes the disk does not', { localBytes: 5000 }],
        ['it has recorded a deletion', { receiveOnlyChangedDeletes: 1 }],
        ['a file was changed here', { receiveOnlyChangedFiles: 1 }],
        ['a directory was changed here', { receiveOnlyChangedDirectories: 1, localDirectories: 2 }],
        ['a symlink was changed here', { receiveOnlyChangedSymlinks: 1 }],
        ['it still needs bytes from the cluster', { needBytes: 5000, inSyncBytes: 0 }],
        ['syncthing gave no local figure', { localBytes: undefined }],
        ['syncthing gave no count of its files', { localFiles: undefined }],
        ['it lists empty files of the owner\'s', { localFiles: 3 }],
        ['syncthing gave no need figure', { needBytes: undefined }],
        ...Object.keys(unchanged).map((figure) => [`syncthing gave no ${figure}`, { [figure]: undefined }]),
      ].forEach(([when, figures]) => {
        it(`is unsafe when ${when}`, async () => {
          const result = await verdict(figures);
          expect(result.isSafe).to.be.false;
          expect(result.reason).to.equal('phantom_index_empty_disk');
        });
      });

      describe('with empty files in the index', () => {
        // The cluster's index holds three empty files and no bytes.
        const emptyFiles = { globalBytes: 0, globalFiles: 3, inSyncBytes: 0, localFiles: 3 };

        it('is safe when every file it lists is a file mount\'s own empty one', async () => {
          fileMountsMock.emptyFilesIndexed.withArgs('test-app').resolves({ local: 3, global: 3 });
          expect((await verdict(emptyFiles)).isSafe).to.be.true;
        });

        it('is unsafe when it lists empty files that are not a file mount\'s and the disk holds none', async () => {
          fileMountsMock.emptyFilesIndexed.withArgs('test-app').resolves({ local: 1, global: 1 });
          const result = await verdict(emptyFiles);
          expect(result.isSafe).to.be.false;
          expect(result.reason).to.equal('phantom_index_empty_disk');
        });

        it('is safe when the disk holds an empty file of the owner\'s below a directory the app mounts', async () => {
          fsMock.promises.readdir.withArgs('/apps/test-app/appdata').resolves([dirent('a.lock')]);
          expect((await verdict(emptyFiles)).isSafe).to.be.true;
        });

        it('is left as it stands when syncthing does not say which of its files are file mounts\'', async () => {
          fileMountsMock.emptyFilesIndexed.withArgs('test-app').resolves(null);
          expect(await verdict(emptyFiles)).to.include({ isSafe: true, undecided: true });
        });

        it('is left as it stands when the specification cannot be read', async () => {
          appQueryServiceMock.fileMountNames.withArgs('test-app').resolves(null);
          expect(await verdict(emptyFiles)).to.include({ isSafe: true, undecided: true });
          sinon.assert.notCalled(fileMountsMock.emptyFilesIndexed);
        });

        describe('at the volume\'s top and in its file-mounts folder', () => {
          // The specification names server.json; the index lists its two names and one more file.
          const onDisk = (top, inFolder) => {
            fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
              dirent('.stignore'), dirent('appdata', false), dirent('file-mounts', false), ...top.map((name) => dirent(name)),
            ]);
            fsMock.promises.readdir.withArgs('/apps/test-app/file-mounts').resolves(inFolder.map((name) => dirent(name)));
            [...top.map((name) => `/apps/test-app/${name}`), ...inFolder.map((name) => `/apps/test-app/file-mounts/${name}`)].forEach((file) => {
              fsMock.promises.stat.withArgs(file).resolves({ isDirectory: () => false, size: 0 });
            });
          };
          beforeEach(() => {
            appQueryServiceMock.fileMountNames.withArgs('test-app').resolves(['server.json']);
            fileMountsMock.emptyFilesIndexed.withArgs('test-app', ['server.json']).resolves({ local: 2, global: 2 });
          });

          it('is safe when the disk holds the empty file the specification does not name', async () => {
            onDisk(['server.json', 'notes.txt'], ['server.json']);
            expect((await verdict(emptyFiles)).isSafe, 'at the top').to.be.true;
            onDisk(['server.json'], ['server.json', 'old.json']);
            expect((await verdict(emptyFiles)).isSafe, 'in the folder').to.be.true;
          });

          it('is unsafe when only temporary files of syncthing\'s are beside them, at any depth', async () => {
            onDisk(['server.json', '.syncthing.notes.txt.tmp'], ['server.json', '.syncthing.server.json.tmp']);
            fsMock.promises.readdir.withArgs('/apps/test-app/appdata').resolves([dirent('.syncthing.a.lock.tmp'), dirent('~syncthing~b.lock.tmp')]);
            expect((await verdict(emptyFiles)).reason).to.equal('phantom_index_empty_disk');
          });

          it('is unsafe when that file is gone and only the file mount\'s own are left', async () => {
            onDisk(['server.json'], ['server.json']);
            expect((await verdict(emptyFiles)).reason).to.equal('phantom_index_empty_disk');
          });

          it('is unsafe when the index holds bytes, or a deletion, and the disk only empty files there', async () => {
            onDisk(['server.json', 'notes.txt'], ['server.json']);
            expect((await verdict({ localBytes: 5000 })).reason, 'bytes').to.equal('phantom_index_empty_disk');
            expect((await verdict({ ...emptyFiles, receiveOnlyChangedDeletes: 1 })).reason, 'a deletion').to.equal('phantom_index_empty_disk');
          });
        });

        it('is safe, and asks nothing more, when the cluster\'s index lists no file at all', async () => {
          expect((await verdict({ globalBytes: 0, globalFiles: 0, inSyncBytes: 0, localFiles: 0 })).isSafe).to.be.true;
          sinon.assert.notCalled(fileMountsMock.emptyFilesIndexed);
        });

        it('counts a file mount\'s empty files beside bytes the cluster holds in entries this node ignores', async () => {
          fileMountsMock.emptyFilesIndexed.withArgs('test-app').resolves({ local: 2, global: 2 });
          expect((await verdict({ localFiles: 2 })).isSafe).to.be.true;
          expect((await verdict({ localFiles: 3 })).isSafe).to.be.false;
        });
      });

      it('is safe, and nothing says its data is there, when syncthing does not say what its index or its lines are', async () => {
        syncthingIgnorePolicyMock.heldLines.resolves(null);
        expect(await verdict({ localBytes: 5000 })).to.include({ isSafe: true, undecided: true });
        syncthingServiceMock.getDbStatus.rejects(new Error('syncthing did not answer'));
        expect(await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app')).to.include({ isSafe: true, undecided: true });
      });

      it('is decided when the disk holds data, and when the index lists nothing', async () => {
        expect(await verdict({ globalBytes: 0, globalFiles: 0, inSyncBytes: 0 })).to.not.have.property('undecided');
        fsMock.promises.readdir.withArgs('/apps/test-app/appdata').resolves([dirent('world.sav')]);
        expect(await verdict({ localBytes: 5000 })).to.include({ isSafe: true }).and.not.have.property('undecided');
      });

      describe('ownCopyIsWhole', () => {
        const whole = async (figures) => {
          syncthingServiceMock.getDbStatus.resolves({
            ...cluster, ...own, localBytes: 5000, localFiles: 1, needFiles: 0, ...figures,
          });
          return stateMachine.ownCopyIsWhole('test-app', '/apps/test-app');
        };
        const dataOnDisk = () => fsMock.promises.readdir.withArgs('/apps/test-app/appdata').resolves([dirent('world.sav')]);

        it('is true with the data on the disk, and with an index that lists nothing', async () => {
          dataOnDisk();
          expect(await whole({})).to.equal(true);
          fsMock.promises.readdir.withArgs('/apps/test-app/appdata').resolves([]);
          expect(await whole({ globalBytes: 0, globalFiles: 0, inSyncBytes: 0, localBytes: 0, localFiles: 0 })).to.equal(true);
        });

        it('is false with the data gone', async () => {
          expect(await whole({})).to.equal(false);
        });

        it('is true with the data on the disk, whatever syncthing counts as changed or deleted there', async () => {
          dataOnDisk();
          expect(await whole({ receiveOnlyChangedDeletes: 1, receiveOnlyChangedFiles: 2 })).to.equal(true);
        });

        [
          ['it still needs a file, though the rest is there', { needFiles: 1 }],
          ['it still needs bytes', { needBytes: 10 }],
          ['syncthing is not done with the folder', { state: 'scanning' }],
        ].forEach(([when, figures]) => {
          it(`is false while ${when}`, async () => {
            dataOnDisk();
            expect(await whole(figures)).to.equal(false);
          });
        });

        it('is false when it cannot be established', async () => {
          dataOnDisk();
          syncthingIgnorePolicyMock.heldLines.resolves(null);
          expect(await whole({}), 'the lines').to.equal(false);
          syncthingServiceMock.getDbStatus.rejects(new Error('syncthing did not answer'));
          expect(await stateMachine.ownCopyIsWhole('test-app', '/apps/test-app'), 'the status').to.equal(false);
        });
      });

      describe('volumeHoldsItsData', () => {
        const holds = async (figures) => {
          syncthingServiceMock.getDbStatus.resolves({
            ...cluster, ...own, localBytes: 5000, localFiles: 1, ...figures,
          });
          return stateMachine.volumeHoldsItsData('test-app', '/apps/test-app');
        };
        const dataOnDisk = () => fsMock.promises.readdir.withArgs('/apps/test-app/appdata').resolves([dirent('world.sav')]);

        it('is true with the data on the disk, with one of its files deleted there and others changed', async () => {
          dataOnDisk();
          expect(await holds({ receiveOnlyChangedDeletes: 1, receiveOnlyChangedFiles: 2 })).to.equal(true);
        });

        it('is false with the data gone, recorded as deleted or not', async () => {
          expect(await holds({}), 'not yet scanned').to.equal(false);
          expect(await holds({ localBytes: 0, localFiles: 0, receiveOnlyChangedDeletes: 1 }), 'scanned').to.equal(false);
        });

        it('is null while it cannot be established', async () => {
          dataOnDisk();
          syncthingIgnorePolicyMock.heldLines.resolves(null);
          expect(await holds({}), 'the lines').to.equal(null);
          linesHeld();
          volumeServiceMock.isPathMounted.rejects(new Error('the mount table could not be read'));
          expect(await holds({}), 'the mount').to.equal(null);
        });

        it('is null for a volume that is not mounted: nothing was found of what it holds', async () => {
          volumeServiceMock.isPathMounted.resolves(false);
          expect(await holds({}), 'an empty directory').to.equal(null);
          dataOnDisk();
          expect(await holds({}), 'files on the bare directory').to.equal(null);
        });

        it('is judged on the status it is given', async () => {
          syncthingServiceMock.getDbStatus.resetHistory();
          expect(await stateMachine.volumeHoldsItsData('test-app', '/apps/test-app', { ...cluster, ...own, localBytes: 5000, localFiles: 1 })).to.equal(false);
          sinon.assert.notCalled(syncthingServiceMock.getDbStatus);
        });
      });

      it('is judged on the status it is given', async () => {
        syncthingServiceMock.getDbStatus.resolves({ ...cluster, ...own, localBytes: 5000 });
        const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app', {
          syncStatus: {
            globalBytes: 5000, globalFiles: 1, inSyncBytes: 5000, isSynced: true, localBytes: 0, localFiles: 0, needBytes: 0, ...unchanged,
          },
        });
        expect(result.isSafe).to.be.true;
      });
    });

    it('is safe when the synced payload is only (empty) directories', async () => {
      // The 2026-07-04 false positive: an app whose synced content is empty
      // directories. syncthing before v2.1.2 counts each directory as 128 bytes, so
      // the index reads 256 bytes while the disk holds no regular file. None of those
      // bytes are in files, so there is nothing to verify.
      syncthingServiceMock.syncthingVersion = 'v2.0.15';
      fsMock.promises.readdir.resolves([]); // nested dirs are empty
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('.stfolder', false), dirent('data', false),
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 256, globalFiles: 0, globalDirectories: 2, inSyncBytes: 256, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
    });

    it('still flags a phantom when only housekeeping survives a wiped disk', async () => {
      // the guard must keep protecting: a genuinely wiped volume keeps only what
      // FluxOS/syncthing recreate - .stignore, the .stfolder marker, the ignored
      // backup/ - none of which is synced payload, so an index that still claims
      // bytes is a stale index over an empty disk and must stay blocked.
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('.stfolder', false), dirent('backup', false),
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 0, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('phantom_index_empty_disk');
    });

    // Everything a wiped volume ACTUALLY holds. lost+found is there before the app is
    // (ext4), the staging directory is permanent, an ml: directory is built with the
    // volume - the primary mount and every m: directory survive the wipe itself, which
    // preserves the mount structure, and an f: mount leaves a zero-length FILE at the
    // root, because docker creates a directory where a bind source is missing and
    // FluxOS touches the file instead. A walk that counts any of them finds every
    // volume occupied, and a fixture without them describes a volume that cannot exist.
    it('still flags a phantom over the scaffolding a real volume is built with', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('.stfolder', false), dirent('lost+found', false),
        dirent('.flux-op', false), dirent('backup', false), dirent('cache', false),
        dirent('appdata', false), dirent('logs', false), dirent('server.json'),
      ]);
      fsMock.promises.stat.withArgs('/apps/test-app/server.json')
        .resolves({ isDirectory: () => false, size: 0 });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 0, state: 'idle',
      });

      linesHeld(['cache']);
      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('phantom_index_empty_disk');
    });

    // The f: mount's file is kept in the volume's file-mounts folder, made there as
    // empty as its name at the root, and a wipe leaves both.
    it('still flags a phantom over an empty file mount in the file-mounts folder', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('.stfolder', false), dirent('lost+found', false),
        dirent('appdata', false), dirent('file-mounts', false), dirent('server.json'),
      ]);
      fsMock.promises.readdir.withArgs('/apps/test-app/file-mounts').resolves([dirent('server.json')]);
      ['/apps/test-app/server.json', '/apps/test-app/file-mounts/server.json'].forEach((file) => {
        fsMock.promises.stat.withArgs(file).resolves({ isDirectory: () => false, size: 0 });
      });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 0, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('phantom_index_empty_disk');
    });

    it('counts a file mount in the file-mounts folder once the app has written bytes into it', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([dirent('.stignore'), dirent('appdata', false), dirent('file-mounts', false)]);
      fsMock.promises.readdir.withArgs('/apps/test-app/file-mounts').resolves([dirent('server.json')]);
      fsMock.promises.stat.withArgs('/apps/test-app/file-mounts/server.json').resolves({ isDirectory: () => false, size: 2048 });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
    });

    // The other half of the same rule, and the reason it is anchored at the root: below
    // it, an empty file is the owner's. An app whose payload is lock files and sentinels
    // holds exactly what its index claims, and a rule that skipped those everywhere
    // would read its volume as wiped and stop it.
    it('counts an empty file inside the owner tree, where it is theirs', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('appdata', false), dirent('server.json'),
      ]);
      fsMock.promises.readdir.withArgs('/apps/test-app/appdata').resolves([dirent('app.lock')]);
      fsMock.promises.stat.resolves({ isDirectory: () => true, size: 0 });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe, 'a volume of the owner empty files read as wiped').to.be.true;
    });

    // An f: file the app has actually written to is data like any other.
    it('counts a root file once the app has written bytes into it', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('appdata', false), dirent('server.json'),
      ]);
      fsMock.promises.stat.withArgs('/apps/test-app/server.json')
        .resolves({ isDirectory: () => false, size: 2048 });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
    });

    // The scaffolding every mount form leaves - the primary mount and an m:
    // directory, and the zero-length file an f: mount needs - is all the index
    // holds before the app writes anything. On syncthing before v2.1.2 its two
    // directories count 256 bytes and the empty file counts as a file, and none
    // of that is data the disk could be missing.
    it('has nothing to verify when the index holds only scaffolding', async () => {
      syncthingServiceMock.syncthingVersion = 'v2.0.15';
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('lost+found', false), dirent('appdata', false), dirent('logs', false), dirent('server.json'),
      ]);
      fsMock.promises.stat.withArgs('/apps/test-app/server.json').resolves({ isDirectory: () => false, size: 0 });
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 256, globalFiles: 1, globalDirectories: 2, inSyncBytes: 256, state: 'idle',
        localBytes: 256, localFiles: 1, localDirectories: 2, needBytes: 0,
        receiveOnlyChangedFiles: 0, receiveOnlyChangedDirectories: 0, receiveOnlyChangedSymlinks: 0, receiveOnlyChangedDeletes: 0,
      });
      fileMountsMock.emptyFilesIndexed.withArgs('test-app').resolves({ local: 1, global: 1 });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
    });

    // Taking the directories off takes off nothing else: bytes in a file the disk
    // does not hold are still a phantom on syncthing before v2.1.2.
    it('still flags a phantom on syncthing before v2.1.2 when a file\'s bytes are missing', async () => {
      syncthingServiceMock.syncthingVersion = 'v2.0.15';
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('lost+found', false), dirent('appdata', false), dirent('logs', false),
      ]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 256 + 300, globalFiles: 1, globalDirectories: 2, inSyncBytes: 556, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('phantom_index_empty_disk');
    });

    it('is safe when the index claims files and the disk holds one', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('lost+found', false), dirent('appdata', false),
      ]);
      fsMock.promises.readdir.withArgs('/apps/test-app/appdata').resolves([dirent('world.db')]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
    });

    // The spec decides which directories are unsynced, not the name. A directory the
    // specification never declared is the owner's data whatever it is called.
    it('counts a directory the specification did not declare unsynced', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('lost+found', false), dirent('cache', false),
      ]);
      fsMock.promises.readdir.withArgs('/apps/test-app/cache').resolves([dirent('world.db')]);
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 0, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
    });

    // A volume holds what the app's container wrote, under the ownership and mode that
    // container chose - postgres keeps PGDATA at 0700 and refuses to start otherwise,
    // on every start - while syncthing indexes it as root. On a node where FluxOS is
    // not root the two sides of this check see different filesystems, and the one that
    // can see less is the one deciding whether to stop the app.
    const lockedAppdata = () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('lost+found', false), dirent('appdata', false),
      ]);
      fsMock.promises.readdir.withArgs('/apps/test-app/appdata').rejects(
        Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
      );
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, state: 'idle',
      });
    };

    const findCall = () => serviceHelperMock.runCommand.getCalls().find((call) => call.args[0] === 'find');

    it('does not demote a volume whose data this process is not permitted to see', async () => {
      lockedAppdata();
      serviceHelperMock.runCommand.resolves({ error: null, stdout: '/apps/test-app/appdata/base/world.db\n', stderr: '' });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
      // The probe has to have happened, and on the subtree the walk was refused: a
      // verdict that holds whether or not it ran proves nothing about the escalation.
      expect(findCall(), 'the refused subtree is asked of root').to.exist;
      expect(findCall().args[1].runAsRoot).to.be.true;
      expect(findCall().args[1].params).to.deep.equal([
        '/apps/test-app/appdata', '-type', 'f', '!', '-name', '.syncthing.*', '!', '-name', '~syncthing~*', '-print', '-quit',
      ]);
    });

    it('flags a phantom when root confirms the unreadable volume holds nothing', async () => {
      lockedAppdata();
      serviceHelperMock.runCommand.resolves({ error: null, stdout: '', stderr: '' });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(findCall(), 'the refused subtree is asked of root').to.exist;
      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('phantom_index_empty_disk');
    });

    // find reports a subtree it could not read as a non-zero exit, which is the only
    // signal that survives the node's locale.
    it('leaves the folder alone when nothing on the node can read the volume', async () => {
      lockedAppdata();
      serviceHelperMock.runCommand.resolves({ error: new Error('command exited with code 1'), stdout: '', stderr: '' });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('test-app', 'volume_unreadable')).to.be.true;
    });

    // The privileged read carries the caller's notion of content unchanged. A folder
    // whose payload is empty directories holds no regular file at all, so asking root
    // for one would answer every such folder "empty" and demote it. Reached through an
    // unreadable volume root, which is the only way this reading gets that far: below
    // the root, a directory nothing can enter has already been counted where it sits.
    it('asks root for any entry when the index claims directories', async () => {
      fsMock.promises.readdir.rejects(
        Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
      );
      serviceHelperMock.runCommand.resolves({ error: null, stdout: '/apps/test-app/a\n', stderr: '' });

      const check = await stateMachine.checkDirectoryHasSyncScopedContent('/apps/test-app', syncthingIgnoreLines(), { countDirs: true });

      expect(findCall().args[1].params).to.deep.equal([
        '/apps/test-app', '-mindepth', '1', '-print', '-quit',
      ]);
      expect(check.hasContent).to.be.true;
    });

    // An entry that is GONE is an answer about the disk, and a walk meets one whenever
    // something is removed under it. Only a refusal is worth a privileged read.
    it('treats a vanished directory as the answer it is, without escalating', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('lost+found', false), dirent('appdata', false),
      ]);
      fsMock.promises.readdir.withArgs('/apps/test-app/appdata').rejects(
        Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' }),
      );
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 500000, globalFiles: 12, inSyncBytes: 500000, state: 'idle',
      });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(findCall(), 'a missing entry is not asked of root').to.not.exist;
      expect(result.isSafe).to.be.false;
      expect(result.reason).to.equal('phantom_index_empty_disk');
    });

    // find reads a leading dash as an option, and an app names the directories on its
    // own volume: handed `--version` as a bare name it prints its own version and exits
    // 0, which reads as a file found and disables this guard. Absolute paths cannot be
    // parsed that way, and that is the property enforced rather than assumed.
    it('refuses to hand find a path it could read as an option', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('relative-root').resolves([dirent('--version', false)]);
      fsMock.promises.readdir.withArgs('relative-root/--version').rejects(
        Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
      );

      const check = await stateMachine.checkDirectoryHasSyncScopedContent('relative-root', syncthingIgnoreLines(), { countDirs: false });

      expect(findCall(), 'a relative path is never handed to find').to.not.exist;
      expect(check.hasContent).to.be.false;
      expect(check.readable, 'unread is not the same as empty').to.be.false;
    });

    // Every one of these exclusions is a .stignore line anchored to the folder root, so
    // the same name inside the owner's own tree is their data. Asserted on the count,
    // which is where it shows: the verdict is already decided by the root entry above it.
    it('counts a scaffolding name that appears below the volume root', async () => {
      fsMock.promises.readdir.resolves([]);
      fsMock.promises.readdir.withArgs('/apps/test-app').resolves([
        dirent('.stignore'), dirent('lost+found', false), dirent('appdata', false),
      ]);
      fsMock.promises.readdir.withArgs('/apps/test-app/appdata').resolves([
        dirent('backup', false),
      ]);

      const check = await stateMachine.checkDirectoryHasSyncScopedContent('/apps/test-app', syncthingIgnoreLines());

      expect(check.fileCount, 'appdata and the backup directory inside it').to.equal(2);
    });

    it('is safe on an empty disk when the index is empty too (cold-start seed)', async () => {
      fsMock.promises.readdir.resolves([dirent('.stignore')]);
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 0, inSyncBytes: 0, state: 'idle' });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
    });

    it('is safe when the disk holds real data matching a non-empty index', async () => {
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 500000, inSyncBytes: 500000, state: 'idle' });

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
    });

    it('falls back to the mount-level verdict when the sync status is unreadable', async () => {
      syncthingServiceMock.getDbStatus.rejects(new Error('syncthing down'));

      const result = await stateMachine.verifySendReceiveFolderSafety('test-app', '/apps/test-app');

      expect(result.isSafe).to.be.true;
    });
  });

  describe('findSyncedPeer skips a peer the caller rules out', () => {
    beforeEach(() => {
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 4096, globalFiles: 1 });
    });

    it('passes over an excluded peer and accepts the next full one', async () => {
      syncthingServiceMock.getConfig.resolves({
        folders: [{ id: 'fluxappone', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'LEAVING' }, { deviceID: 'STAYING' }] }],
      });
      syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'valid' });

      const peer = await stateMachine.findSyncedPeer('fluxappone', { exclude: new Set(['LEAVING']) });

      expect(peer.deviceID).to.equal('STAYING');
    });

    it('finds no peer when the only full one is excluded', async () => {
      syncthingServiceMock.getConfig.resolves({
        folders: [{ id: 'fluxappone', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'LEAVING' }] }],
      });
      syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'valid' });

      expect(await stateMachine.findSyncedPeer('fluxappone', { exclude: new Set(['LEAVING']) })).to.equal(null);
    });
  });

  // What the folder holds is one figure for the cluster; only completion and
  // connection differ by peer.
  describe('findSyncedPeer reads the folder once and each peer\'s completion', () => {
    const peers = (...ids) => syncthingServiceMock.getConfig.resolves({
      folders: [{ id: 'fluxappone', devices: [{ deviceID: 'LOCAL-DEVICE' }, ...ids.map((deviceID) => ({ deviceID }))] }],
    });
    const completionOf = (byPeer) => syncthingServiceMock.getDbCompletion.callsFake(async ({ device }) => byPeer[device]);

    beforeEach(() => {
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 4096, globalFiles: 1 });
    });

    it('reads the folder\'s status once for a walk over several peers', async () => {
      peers('GONE', 'BEHIND', 'FULL');
      completionOf({
        GONE: { completion: 100, globalBytes: 4096, remoteState: 'notSharing' },
        BEHIND: { completion: 40, globalBytes: 4096, remoteState: 'valid' },
        FULL: { completion: 100, globalBytes: 4096, remoteState: 'valid' },
      });

      const peer = await stateMachine.findSyncedPeer('fluxappone');

      expect(peer).to.deep.equal({ deviceID: 'FULL', globalBytes: 4096 });
      sinon.assert.calledOnce(syncthingServiceMock.getDbStatus);
      sinon.assert.calledThrice(syncthingServiceMock.getDbCompletion);
    });

    it('asks about no peer when the folder holds no file bytes', async () => {
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 0 });
      peers('FULL');
      completionOf({ FULL: { completion: 100, globalBytes: 0, remoteState: 'valid' } });

      expect(await stateMachine.findSyncedPeer('fluxappone')).to.equal(null);
      sinon.assert.notCalled(syncthingServiceMock.getDbCompletion);
    });

    it('stops at the first peer that is complete and connected', async () => {
      peers('FIRST', 'SECOND');
      completionOf({
        FIRST: { completion: 100, globalBytes: 4096, remoteState: 'valid' },
        SECOND: { completion: 100, globalBytes: 4096, remoteState: 'valid' },
      });

      const peer = await stateMachine.findSyncedPeer('fluxappone');

      expect(peer.deviceID).to.equal('FIRST');
      sinon.assert.calledOnce(syncthingServiceMock.getDbCompletion);
    });

    it('finds no peer when the folder\'s status cannot be read', async () => {
      syncthingServiceMock.getDbStatus.rejects(new Error('syncthing unavailable'));
      peers('FULL');
      completionOf({ FULL: { completion: 100, globalBytes: 4096, remoteState: 'valid' } });

      expect(await stateMachine.findSyncedPeer('fluxappone')).to.equal(null);
    });
  });

  // syncthing before v2.1.2 counts each directory as 128 bytes, so a peer whose copy
  // is only directories reports bytes. It holds no data, and a peer holding none is
  // not a source to revert to.
  // Completion is of bytes: 100 for every peer of an index that holds none.
  describe('findSyncedPeer for a folder of the owner\'s empty files', () => {
    const peers = (...ids) => syncthingServiceMock.getConfig.resolves({
      folders: [{ id: 'fluxappone', devices: [{ deviceID: 'LOCAL-DEVICE' }, ...ids.map((deviceID) => ({ deviceID }))] }],
    });
    const completionOf = (byPeer) => syncthingServiceMock.getDbCompletion.callsFake(async ({ device }) => byPeer[device]);

    beforeEach(() => {
      syncthingServiceMock.getDbStatus.resolves({
        globalBytes: 0, inSyncBytes: 0, state: 'idle', globalFiles: 3, localFiles: 1, needFiles: 2,
      });
      fileMountsMock.emptyFilesIndexed.withArgs('fluxappone').resolves({ local: 1, global: 1 });
    });

    it('takes a connected peer that needs none of the items, and passes over one that does', async () => {
      peers('BEHIND', 'WHOLE');
      completionOf({
        BEHIND: { completion: 100, remoteState: 'valid', needItems: 2, needDeletes: 0 },
        WHOLE: { completion: 100, remoteState: 'valid', needItems: 0, needDeletes: 0 },
      });

      expect((await stateMachine.findSyncedPeer('fluxappone')).deviceID).to.equal('WHOLE');
    });

    it('finds no peer when none says how many items it needs', async () => {
      peers('SILENT');
      completionOf({ SILENT: { completion: 100, remoteState: 'valid' } });

      expect(await stateMachine.findSyncedPeer('fluxappone')).to.equal(null);
    });

    it('finds no peer for a folder that lists only its file mounts\' own empty files', async () => {
      fileMountsMock.emptyFilesIndexed.withArgs('fluxappone').resolves({ local: 1, global: 3 });
      peers('WHOLE');
      completionOf({ WHOLE: { completion: 100, remoteState: 'valid', needItems: 0, needDeletes: 0 } });

      expect(await stateMachine.findSyncedPeer('fluxappone')).to.equal(null);
      sinon.assert.notCalled(syncthingServiceMock.getDbCompletion);
    });
  });

  describe('findSyncedPeer on syncthing before v2.1.2', () => {
    beforeEach(() => {
      syncthingServiceMock.syncthingVersion = 'v2.0.15';
      syncthingServiceMock.getConfig.resolves({
        folders: [{ id: 'fluxappone', devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER' }] }],
      });
    });

    it('does not take a peer whose copy is only directories as a source', async () => {
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 256, globalDirectories: 2, globalFiles: 1 });
      syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 256, remoteState: 'valid' });

      expect(await stateMachine.findSyncedPeer('fluxappone')).to.equal(null);
    });

    it('takes a peer that holds files beside its directories', async () => {
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 256 + 4096, globalDirectories: 2, globalFiles: 2 });
      syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 256 + 4096, remoteState: 'valid' });

      const peer = await stateMachine.findSyncedPeer('fluxappone');

      expect(peer).to.deep.equal({ deviceID: 'PEER', globalBytes: 4096 });
    });
  });

  describe('findSyncedPeer excludes this node', () => {
    // Every folder's device list BEGINS with the local device - see
    // syncthingMonitorHelpers, `const devices = [{ deviceID: myDeviceId }]` -
    // and this node's own copy trivially reports 100% with globalBytes > 0.
    // What separated "a peer holds it" from "I hold it" was only that syncthing
    // does not report remoteState 'valid' for the local device: an incidental
    // property of a field read with a default, not an intention.
    // getConfig and getDbCompletion answer with the value, not a {status, data}
    // envelope. Stubbed the old way, findSyncedPeer bailed at the folder lookup
    // and returned null without asking a device - which is what the first test
    // below asserts, so it passed with the self-exclusion it exists to prove
    // deleted.
    beforeEach(() => {
      syncthingServiceMock.getConfig.resolves({
        folders: [{ id: 'fluxappone', devices: [{ deviceID: 'LOCAL-DEVICE' }] }],
      });
      syncthingServiceMock.getDbStatus.resolves({ globalBytes: 4096, globalFiles: 1 });
    });

    it('does not accept this node\'s own copy as a peer holding the data', async () => {
      // If it were asked, the local device would answer exactly like a healthy
      // peer - so the test makes it answer that way.
      syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'valid' });

      const peer = await stateMachine.findSyncedPeer('fluxappone');

      expect(peer).to.equal(null);
      sinon.assert.notCalled(syncthingServiceMock.getDbCompletion);
    });

    it('still accepts a genuine peer alongside the local device', async () => {
      syncthingServiceMock.getConfig.resolves({
        folders: [{
          id: 'fluxappone',
          devices: [{ deviceID: 'LOCAL-DEVICE' }, { deviceID: 'PEER-DEVICE' }],
        }],
      });
      syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'valid' });

      const peer = await stateMachine.findSyncedPeer('fluxappone');

      expect(peer).to.not.equal(null);
      expect(peer.deviceID).to.equal('PEER-DEVICE');
    });

    it('excludes nothing when this node cannot establish its own device id', async () => {
      // The safe direction: the completion checks still have to pass.
      syncthingServiceMock.getDeviceId.rejects(new Error('syncthing unreachable'));
      syncthingServiceMock.getDbCompletion.resolves({ completion: 100, globalBytes: 4096, remoteState: 'valid' });

      const peer = await stateMachine.findSyncedPeer('fluxappone');

      expect(peer).to.not.equal(null);
    });
  });
});
