// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { appsFolder } = require('../../ZelBack/src/services/utils/appConstants');
const eventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const folderStates = require('../../ZelBack/src/services/appMonitoring/folderStates');
const globalStateModule = require('../../ZelBack/src/services/utils/globalState');

const { folderStates: folderStateMap } = globalStateModule;
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const mountCheckOwed = require('../../ZelBack/src/services/appMonitoring/mountCheckOwed');
const mountedAnew = require('../../ZelBack/src/services/appMonitoring/mountedAnew');

// Create mocks for all dependencies
const dbHelperMock = {
  databaseConnection: sinon.stub(),
  findInDatabase: sinon.stub(),
};

const serviceHelperMock = {
  delay: sinon.stub().resolves(),
};

const dockerServiceMock = {
  getAppIdentifier: sinon.stub((id) => id),
  dockerContainerInspect: sinon.stub(),
  isContainerNotFound: (error) => error?.code === 'CONTAINER_NOT_FOUND' || error?.statusCode === 404,
  appDockerStart: sinon.stub(),
};

const fluxNetworkHelperMock = {
  getLocalSocketAddress: sinon.stub(),
};

const syncthingServiceMock = {
  getDeviceId: sinon.stub(),
  getConfigFolders: sinon.stub(),
  getConfigDevices: sinon.stub(),
  adjustConfigDevices: sinon.stub().resolves(),
  adjustConfigFolders: sinon.stub().resolves(),
  getFolderIdErrors: sinon.stub(),
  systemRestart: sinon.stub().resolves(),
  systemPause: sinon.stub().resolves(),
  systemResume: sinon.stub().resolves(),
  refetchesDroppedDevices: sinon.stub().resolves(true),
  getDbStatus: sinon.stub(),
  getDbStatusInFileBytes: sinon.stub(),
  getDbCompletion: sinon.stub().resolves({ remoteState: 'notSharing' }),
  getDeviceStats: sinon.stub().resolves({}),
};

const sharedVolumesMock = { recheckContainersSharing: sinon.stub().resolves(), recheck: sinon.stub() };

const syncthingFolderStateMachineMock = {
  manageFolderSyncState: sinon.stub().resolves({
    syncthingFolder: { type: 'sendreceive' },
    cache: null,
  }),
  getFolderSyncCompletion: sinon.stub(),
  isDesignatedLeader: sinon.stub(),
  verifyFolderMountSafety: sinon.stub().resolves({ isSafe: true, isMounted: true, fileCount: 1 }),
  verifySendReceiveFolderSafety: sinon.stub().resolves({ isSafe: true, isMounted: true, fileCount: 1 }),
  healHeldSharedFolder: sinon.stub().resolves(false),
  ownCopyIsWhole: sinon.stub().resolves(false),
  volumeHoldsItsData: sinon.stub().resolves(true),
  VOLUME_WITHOUT_ITS_DATA: 'phantom_index_empty_disk',
};

const volumeServiceMock = {
  ensureAppVolumeMounted: sinon.stub().resolves({ mounted: true, alreadyMounted: true }),
  // every app directory has its volume mounted unless a test says otherwise
  isPathMounted: sinon.stub().resolves(true),
  readMounts: sinon.stub().resolves(() => true),
};

const appReconcilerMock = {
  setControllerDesired: sinon.stub(),
  hasControllerOpinion: sinon.stub().returns(false),
  controllerOpinion: sinon.stub().returns(null),
  foldersRead: sinon.stub(),
  clearControllerDesired: sinon.stub(),
  enqueue: sinon.stub(),
};

const syncthingMonitorHelpersMock = {
  sortAndFilterLocations: sinon.stub((locs) => locs),
  buildDeviceConfiguration: sinon.stub().resolves([]),
  createSyncthingFolderConfig: sinon.stub().callsFake((id, label, path, devices) => ({
    id,
    label,
    path,
    devices,
  })),
  ensureStfolderExists: sinon.stub().resolves(true),
  hasStfolder: sinon.stub().resolves(true),
  getContainerFolderPath: sinon.stub().returns(''),
  getContainerDataFlags: sinon.stub().returns(''),
  requiresSyncing: sinon.stub().returns(false),
  folderNeedsUpdate: sinon.stub().returns(false),
};

const syncthingIgnorePolicyMock = {
  ensureStignoreCovers: sinon.stub().resolves(),
};

const syncthingHealthMonitorMock = {
  monitorFolderHealth: sinon.stub().resolves({
    actions: [],
    summary: { healthy: 0, warnings: 0, issues: 0 },
  }),
};

const appQueryServiceMock = {
  // default: nothing to decrypt, so the list comes back as-is. callsFake rather
  // than returnsArg so a test can override it - sinon resolves returnsArg first
  decryptEnterpriseApps: sinon.stub().callsFake(async (apps) => ({ readable: apps, unreadable: [], inPlace: apps })),
};

const syncthingEventsConsumerMock = {
  start: sinon.stub(),
  stop: sinon.stub().resolves(),
  isRunning: sinon.stub().returns(false),
  getFolderErrors: sinon.stub(),
  mountVerifyPendingIds: sinon.stub().returns([]),
  resolveMountVerify: sinon.stub(),
};

// One pass's view of its peers. The pass builds it and hands it to the state
// machine; what it asks for, and whether it asks at all, is the contract here.
const livenessMock = {
  read: sinon.stub().resolves({ reachable: true, ready: true, folders: [] }),
  prewarm: sinon.stub().resolves(),
  localConnectivity: sinon.stub().returns({ connected: true, responding: 8, total: 8 }),
};
const peerFolderLivenessMock = {
  createPeerFolderLiveness: sinon.stub().returns(livenessMock),
};

// Load module with mocked dependencies
const appTamperingDetectionServiceMock = { recordEvent: sinon.stub().resolves() };

// The real writers, over the same syncthing mock the monitor reads, with no device
// recorded as taken out of a folder.
const syncthingDroppedDevicesMock = {
  dropped: sinon.stub().resolves(),
  addedBack: sinon.stub().resolves(new Map()),
  cleared: sinon.stub().resolves(),
  folderRemoved: sinon.stub().resolves(),
};
// Whether an unfinished restore holds a folder's component.
const appsRuntimeStateMock = {
  dataHold: sinon.stub().resolves(null),
  recordVolumeLostItsData: sinon.stub().resolves(true),
  recordOwnIndexRead: sinon.stub().resolves(),
  releaseDataHold: sinon.stub().resolves('volumeLostItsData'),
  storeHoldsNotStored: sinon.stub().resolves(),
  holdIsStored: sinon.stub().returns(true),
  isComingBack: sinon.stub().resolves(false),
  cameBackFromSending: sinon.stub().resolves(false),
  recordComingBack: sinon.stub().resolves(),
  clearComingBack: sinon.stub().resolves(),
};
// What a walk of a volume's directory finds: data, unless a test says otherwise.
const volumeContentsMock = { volumeHoldsData: sinon.stub().resolves(true) };
const syncthingFolderWrites = proxyquire('../../ZelBack/src/services/appMonitoring/syncthingFolderWrites', {
  '../appManagement/appsRuntimeState': appsRuntimeStateMock,
  '../dockerService': dockerServiceMock,
  './volumeContents': volumeContentsMock,
  './syncthingDroppedDevices': syncthingDroppedDevicesMock,
  '../serviceHelper': serviceHelperMock,
  '../syncthingService': syncthingServiceMock,
  '../utils/volumeService': volumeServiceMock,
});
const primaryRole = proxyquire('../../ZelBack/src/services/appLifecycle/primaryRole', {
  '../appMonitoring/appReconciler': appReconcilerMock,
  '../appMonitoring/syncthingFolderWrites': syncthingFolderWrites,
  '../appManagement/appsRuntimeState': appsRuntimeStateMock,
});

const appUninstallerMock = { removeAppLocally: sinon.stub().resolves() };
const askedFolders = require('../../ZelBack/src/services/appMonitoring/askedFolders');
const volumeLooks = require('../../ZelBack/src/services/appMonitoring/volumeLooks');

const syncthingMonitor = proxyquire('../../ZelBack/src/services/appMonitoring/syncthingMonitor', {
  './peerFolderLiveness': peerFolderLivenessMock,
  '../dbHelper': dbHelperMock,
  '../serviceHelper': serviceHelperMock,
  '../dockerService': dockerServiceMock,
  '../fluxNetworkHelper': fluxNetworkHelperMock,
  '../syncthingService': syncthingServiceMock,
  '../appQuery/appQueryService': appQueryServiceMock,
  '../utils/volumeService': volumeServiceMock,
  '../appManagement/appsRuntimeState': appsRuntimeStateMock,
  '../appTamperingDetectionService': appTamperingDetectionServiceMock,
  './appReconciler': appReconcilerMock,
  './syncthingFolderWrites': syncthingFolderWrites,
  './volumeContents': volumeContentsMock,
  '../appLifecycle/primaryRole': primaryRole,
  '../appLifecycle/sharedVolumes': sharedVolumesMock,
  './syncthingFolderStateMachine': syncthingFolderStateMachineMock,
  './syncthingMonitorHelpers': syncthingMonitorHelpersMock,
  '../appSystem/syncthingIgnorePolicy': syncthingIgnorePolicyMock,
  './syncthingHealthMonitor': syncthingHealthMonitorMock,
  './syncthingEventsConsumer': syncthingEventsConsumerMock,
  '../appLifecycle/appUninstaller': appUninstallerMock,
});

describe('syncthingMonitor tests', () => {
  beforeEach(() => {
    // Every pass waits for the local database to answer.
    globalStateModule.localDatabase.open('test');
    appsRuntimeStateMock.dataHold.reset();
    appsRuntimeStateMock.dataHold.resolves(null);
    appsRuntimeStateMock.recordVolumeLostItsData.reset();
    appsRuntimeStateMock.recordVolumeLostItsData.resolves(true);
    appsRuntimeStateMock.recordOwnIndexRead.reset();
    appsRuntimeStateMock.recordOwnIndexRead.resolves();
    appsRuntimeStateMock.releaseDataHold.reset();
    appsRuntimeStateMock.releaseDataHold.resolves('volumeLostItsData');
    // A folder brought up to have its own index read answers as halted, listing a file with bytes.
    syncthingServiceMock.getDbStatusInFileBytes.reset();
    syncthingServiceMock.getDbStatusInFileBytes.resolves({
      state: 'error', localFileBytes: 30, localFiles: 1, receiveOnlyChangedFiles: 0, receiveOnlyChangedDirectories: 0, receiveOnlyChangedSymlinks: 0, receiveOnlyChangedDeletes: 0,
    });
    appsRuntimeStateMock.storeHoldsNotStored.reset();
    appsRuntimeStateMock.storeHoldsNotStored.resolves();
    appsRuntimeStateMock.holdIsStored.reset();
    appsRuntimeStateMock.holdIsStored.returns(true);
    appsRuntimeStateMock.isComingBack.reset();
    appsRuntimeStateMock.isComingBack.resolves(false);
    volumeContentsMock.volumeHoldsData.reset();
    volumeContentsMock.volumeHoldsData.resolves(true);
    syncthingFolderStateMachineMock.ownCopyIsWhole.reset();
    syncthingFolderStateMachineMock.ownCopyIsWhole.resolves(false);
    syncthingFolderStateMachineMock.volumeHoldsItsData.reset();
    syncthingFolderStateMachineMock.volumeHoldsItsData.resolves(true);
    syncthingFolderStateMachineMock.healHeldSharedFolder.reset();
    syncthingFolderStateMachineMock.healHeldSharedFolder.resolves(false);
  });

  let mockState;
  let mockInstalledAppsFn;
  let mockGetGlobalStateFn;
  let mockAppDockerStopFn;
  let mockAppDockerRestartFn;
  let mockAppDeleteDataFn;
  let mockRemoveAppLocallyFn;
  let monitorControl;
  let clock;

  beforeEach(() => {
    globalStateModule.receiveOnlySyncthingAppsCache.clear();
    mockState = {
      updateSyncthingRunning: false,
      // globalState's view of the operation registry
      get heldApps() { return operationRegistry.listHeld(); },
      syncthingDevicesIDCache: new Map(),
      // the one map: the write module records a copy as coming back in globalState's
      receiveOnlySyncthingAppsCache: globalStateModule.receiveOnlySyncthingAppsCache,
      syncthingAppsFirstRun: false,
    };
    mockInstalledAppsFn = sinon.stub();
    mockGetGlobalStateFn = sinon.stub();
    mockAppDockerStopFn = sinon.stub().resolves();
    mockAppDockerRestartFn = sinon.stub().resolves();
    mockAppDeleteDataFn = sinon.stub().resolves();
    mockRemoveAppLocallyFn = sinon.stub().resolves();

    // Reset all mocked services
    syncthingServiceMock.getDeviceId.reset();
    syncthingServiceMock.getConfigFolders.reset();
    syncthingServiceMock.getConfigDevices.reset();
    syncthingServiceMock.adjustConfigDevices.reset();
    syncthingServiceMock.adjustConfigFolders.reset();
    syncthingServiceMock.getFolderIdErrors.reset();
    syncthingServiceMock.systemRestart.reset();
    syncthingServiceMock.systemResume.reset();
    syncthingServiceMock.systemResume.resolves();
    fluxNetworkHelperMock.getLocalSocketAddress.reset();
    dockerServiceMock.dockerContainerInspect.reset();
    dockerServiceMock.appDockerStart.reset();
    syncthingHealthMonitorMock.monitorFolderHealth.reset();
    syncthingEventsConsumerMock.start.reset();
    syncthingEventsConsumerMock.stop.reset();
    syncthingEventsConsumerMock.stop.resolves();
    syncthingEventsConsumerMock.mountVerifyPendingIds.reset();
    syncthingEventsConsumerMock.mountVerifyPendingIds.returns([]);
    syncthingEventsConsumerMock.resolveMountVerify.reset();

    volumeServiceMock.ensureAppVolumeMounted.reset();
    volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: true });
    // what a pass's status log reads for each folder it configured
    syncthingServiceMock.getDbStatus.reset();
    syncthingServiceMock.getDbStatus.resolves({ globalBytes: 0, inSyncBytes: 0, state: 'idle' });
    appReconcilerMock.setControllerDesired.reset();
    appReconcilerMock.hasControllerOpinion.reset();
    appReconcilerMock.hasControllerOpinion.returns(false);
    appReconcilerMock.controllerOpinion.reset();
    appReconcilerMock.controllerOpinion.returns(null);
    appReconcilerMock.foldersRead.reset();
    appReconcilerMock.clearControllerDesired.reset();
    appReconcilerMock.enqueue.reset();
    syncthingFolderStateMachineMock.verifyFolderMountSafety.reset();
    syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: true, isMounted: true, fileCount: 1 });
    syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.reset();
    syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resolves({ isSafe: true, isMounted: true, fileCount: 1 });
    syncthingFolderStateMachineMock.manageFolderSyncState.reset();
    syncthingFolderStateMachineMock.manageFolderSyncState.resolves({
      syncthingFolder: { type: 'sendreceive' },
      cache: null,
    });
    appUninstallerMock.removeAppLocally.reset();
    appUninstallerMock.removeAppLocally.resolves();

    // the sync-flag and mount-marker reads a test means to control: reset() wipes
    // behaviour as well as history, so each default is restored here
    syncthingMonitorHelpersMock.requiresSyncing.reset();
    syncthingMonitorHelpersMock.requiresSyncing.returns(false);
    syncthingMonitorHelpersMock.getContainerDataFlags.reset();
    syncthingMonitorHelpersMock.getContainerDataFlags.returns('');
    syncthingMonitorHelpersMock.ensureStfolderExists.reset();
    syncthingMonitorHelpersMock.ensureStfolderExists.resolves(true);
    syncthingMonitorHelpersMock.hasStfolder.reset();
    syncthingMonitorHelpersMock.hasStfolder.resolves(true);
    syncthingIgnorePolicyMock.ensureStignoreCovers.reset();
    syncthingIgnorePolicyMock.ensureStignoreCovers.resolves();

    appQueryServiceMock.decryptEnterpriseApps.reset();
    appQueryServiceMock.decryptEnterpriseApps.callsFake(async (apps) => ({ readable: apps, unreadable: [], inPlace: apps }));

    livenessMock.prewarm.reset();
    livenessMock.prewarm.resolves();
    peerFolderLivenessMock.createPeerFolderLiveness.resetHistory();
    dbHelperMock.databaseConnection.reset();
    dbHelperMock.findInDatabase.reset();
    // An app's location records, read for every folder the pass configures: none.
    dbHelperMock.databaseConnection.returns({ db: () => ({}) });
    dbHelperMock.findInDatabase.resolves([]);

    // Default stub behaviors
    // The node's own identity, which a real pass always has: mount safety is
    // verified after it, so a test that leaves it unstubbed never reaches the
    // block it means to exercise and passes on an early bail instead.
    syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
    fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
    syncthingServiceMock.getConfigFolders.resolves([]);
    syncthingServiceMock.getConfigDevices.resolves([]);
    syncthingHealthMonitorMock.monitorFolderHealth.resolves({
      actions: [],
      summary: { healthy: 0, warnings: 0, issues: 0 },
    });

    // Use fake timers to control setInterval
    clock = sinon.useFakeTimers();
  });

  afterEach(() => {
    // Stop monitoring service if running
    if (monitorControl && monitorControl.isActive()) {
      monitorControl.stop();
    }
    clock.restore();
    operationRegistry.clear();
    mountCheckOwed.keepOnly(() => false);
    mountedAnew.ids().forEach(mountedAnew.settle);
    syncthingFolderStateMachineMock.getFolderSyncCompletion.reset();
    syncthingFolderStateMachineMock.getFolderSyncCompletion.resolves({ state: 'idle' });
  });

  // Which folders this node holds writable is answered by the FOLDER
  // configuration. The device configuration is a second read on the same pass
  // and answers a different question - so a device read that fails must not
  // withhold a folder list the pass already has. Sharing one try did exactly
  // that: peers asking before promoting a folder of their own were told to wait,
  // and kept being told, for as long as the device read failed.
  describe('publishing the folders it holds when the device read fails', () => {
    // eslint-disable-next-line global-require
    const globalState = require('../../ZelBack/src/services/utils/globalState');

    const runOnePass = async () => {
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(10000);
    };

    beforeEach(() => {
      globalState.promotedFolderIds = null;
      syncthingServiceMock.getConfigFolders.resolves([
        { id: 'fluxcomp_heldapp', path: '/apps/fluxcomp_heldapp', type: 'sendreceive' },
        { id: 'fluxcomp_followed', path: '/apps/fluxcomp_followed', type: 'receiveonly' },
      ]);
    });

    it('publishes them even though the device read threw', async () => {
      syncthingServiceMock.getConfigDevices.rejects(new Error('simulated unreadable device configuration'));

      await runOnePass();

      expect(globalState.promotedFolderIds, 'the pass withheld folders it had read').to.not.equal(null);
      expect([...globalState.promotedFolderIds]).to.deep.equal(['fluxcomp_heldapp']);
    });

    // The control: without it the assertion above passes on a pass that publishes
    // regardless of anything, including one that never reads a folder at all.
    it('publishes the same folders when the device read succeeds', async () => {
      syncthingServiceMock.getConfigDevices.resolves([]);

      await runOnePass();

      expect([...globalState.promotedFolderIds]).to.deep.equal(['fluxcomp_heldapp']);
    });

    // A folder read it could not complete is different: there is then nothing to
    // publish, and the last good answer must stand rather than be replaced by a
    // claim that this node holds nothing.
    it('leaves the previous answer alone when the folder read itself threw', async () => {
      globalState.promotedFolderIds = new Set(['fluxcomp_heldapp']);
      syncthingServiceMock.getConfigFolders.rejects(new Error('simulated unreadable folder configuration'));

      await runOnePass();

      expect([...globalState.promotedFolderIds]).to.deep.equal(['fluxcomp_heldapp']);
    });
  });

  // A syncthing started paused pauses every device, and only the monitor
  // resumes them.
  describe('resuming paused devices', () => {
    // eslint-disable-next-line global-require
    const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

    const runOnePass = async () => {
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(10000);
    };

    afterEach(() => {
      sinon.restore();
    });

    it('resumes every paused peer device, and leaves running ones and its own alone', async () => {
      const published = sinon.spy(fluxEventBus, 'publish');
      syncthingServiceMock.getConfigDevices.resolves([
        { deviceID: 'DEVICE-ID', paused: true },
        { deviceID: 'PEER-PAUSED-1', paused: true },
        { deviceID: 'PEER-RUNNING', paused: false },
        { deviceID: 'PEER-PAUSED-2', paused: true },
      ]);

      await runOnePass();

      expect(syncthingServiceMock.systemResume.args.map(([id]) => id)).to.have.members(['PEER-PAUSED-1', 'PEER-PAUSED-2']);
      const event = published.getCalls().find((call) => call.args[0] === 'syncthing:devicesResumed');
      expect(event?.args[1]).to.deep.equal({ devices: ['PEER-PAUSED-1', 'PEER-PAUSED-2'] });
    });

    it('resumes nothing and says nothing when no device is paused', async () => {
      const published = sinon.spy(fluxEventBus, 'publish');
      syncthingServiceMock.getConfigDevices.resolves([{ deviceID: 'PEER-RUNNING', paused: false }]);

      await runOnePass();

      sinon.assert.notCalled(syncthingServiceMock.systemResume);
      expect(published.getCalls().filter((call) => call.args[0] === 'syncthing:devicesResumed')).to.have.lengthOf(0);
    });

    it('resumes the others and goes on with the pass when one resume fails', async () => {
      const published = sinon.spy(fluxEventBus, 'publish');
      syncthingServiceMock.getConfigDevices.resolves([
        { deviceID: 'PEER-STUCK', paused: true },
        { deviceID: 'PEER-PAUSED', paused: true },
      ]);
      syncthingServiceMock.systemResume.withArgs('PEER-STUCK').rejects(new Error('syncthing refused'));

      await runOnePass();

      const event = published.getCalls().find((call) => call.args[0] === 'syncthing:devicesResumed');
      expect(event?.args[1]).to.deep.equal({ devices: ['PEER-PAUSED'] });
      sinon.assert.called(syncthingHealthMonitorMock.monitorFolderHealth);
    });
  });

  describe('syncthingApps tests', () => {
    it('should return control object with stop and isActive methods', () => {
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );

      expect(monitorControl).to.have.property('stop').that.is.a('function');
      expect(monitorControl).to.have.property('isActive').that.is.a('function');
      expect(monitorControl.isActive()).to.be.true;
    });

    it('should stop monitoring when stop is called', () => {
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );

      expect(monitorControl.isActive()).to.be.true;
      monitorControl.stop();
      expect(monitorControl.isActive()).to.be.false;
    });

    it('changes no folder while the node is shutting down', async () => {
      mockState.shutdownInProgress = true;
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );

      await clock.tickAsync(100);

      sinon.assert.notCalled(mockInstalledAppsFn);
    });

    it('should not run if already running', async () => {
      mockState.updateSyncthingRunning = true;
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );

      // Wait for first execution to complete
      await clock.tickAsync(100);

      sinon.assert.notCalled(mockInstalledAppsFn);
    });

    it('demotes an unsafe-mount sendreceive folder on first run WITHOUT restarting syncthing', async () => {
      // The receiveonly PATCH applies live on syncthing v2 (verified against the
      // fleet's v2.0.x) - a process restart here drops every folder's transfers
      // and delays startup by 5s for nothing.
      mockState.syncthingAppsFirstRun = true;
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', path: '/apps/testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resolves({ isSafe: false, isMounted: true, reason: 'phantom_index_empty_disk' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(10000);

      // its volume holds none of its data: its own index is dropped, the folder put back a receiver
      sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'testapp');
      sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'put', [{ id: 'testapp', path: '/apps/testapp', type: 'receiveonly', paused: false }]);
      sinon.assert.notCalled(syncthingServiceMock.systemRestart);
    });

    it('restarts the promotion count of a folder whose volume it finds without its data', async () => {
      mockState.syncthingAppsFirstRun = true;
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      mockState.receiveOnlySyncthingAppsCache.set('testapp', { numberOfExecutions: 9, restarted: true });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', path: '/apps/testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resolves({ isSafe: false, isMounted: true, reason: 'phantom_index_empty_disk' });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'testapp');
      expect(mockState.receiveOnlySyncthingAppsCache.get('testapp')).to.deep.equal({ numberOfExecutions: 0 });
    });

    // This pass replaces the record when it mounts from somewhere other than
    // where the record puts it, so no later pass can re-derive the fact: the
    // one that mounted has to record it, or the population this data exists to
    // make countable is undercounted for exactly the syncthing-flagged apps.
    it('records an image found elsewhere when it is this pass that mounts it', async () => {
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      // whichever of the two the folder's direction selects, the mount is what
      // has to be repaired
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: false, imageMoved: true });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', path: '/apps/testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      // the canary: the repair path really ran, so the assertion below is about
      // the recording and not about a path that was never reached
      sinon.assert.called(volumeServiceMock.ensureAppVolumeMounted);
      expect(
        appTamperingDetectionServiceMock.recordEvent.getCalls().some((c) => c.args[1] === 'volume_image_moved'),
        'the pass that mounted it recorded nothing',
      ).to.equal(true);
    });

    it('judges a sendreceive folder on the phantom index, not the mount alone', async () => {
      // A mounted volume whose disk holds none of the data its index claims is
      // the deletion-broadcast case: sendreceive would push the missing files
      // out as deletions. Only a folder that can broadcast is asked, so the
      // shallow check is what a receiveonly folder gets.
      mockState.syncthingAppsFirstRun = true;
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'sending', version: 3, containerData: 'g:/appdata' }, { name: 'receiving', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingServiceMock.getConfigFolders.resolves([
        { id: 'sending', path: '/apps/sending', type: 'sendreceive' },
        { id: 'receiving', path: '/apps/receiving', type: 'receiveonly' },
      ]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(10000);

      sinon.assert.calledWith(syncthingFolderStateMachineMock.verifySendReceiveFolderSafety, 'sending');
      sinon.assert.neverCalledWith(syncthingFolderStateMachineMock.verifySendReceiveFolderSafety, 'receiving');
      sinon.assert.calledWith(syncthingFolderStateMachineMock.verifyFolderMountSafety, 'receiving');
    });

    it('restarts the promotion count when it demotes, so a blocked folder does not resume mid-progress', async () => {
      // The folder re-enters the receiveonly machinery from the start: resuming
      // at the old count would promote on a sync state established before the
      // volume went away.
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      mockState.receiveOnlySyncthingAppsCache.set('testapp', { numberOfExecutions: 9, restarted: true });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', path: '/apps/testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      expect(mockState.receiveOnlySyncthingAppsCache.get('testapp').numberOfExecutions).to.equal(0);
      expect(mockState.receiveOnlySyncthingAppsCache.get('testapp').restarted).to.not.equal(true);
    });

    // The demotion abandons a promotion in progress as it is called, so a promotion
    // cannot ask to run the component after the hold is written.
    it('demotes before it holds the container', async () => {
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'unmounted_with_content' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
      // its folder syncs, so its container is held before the demotion
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      const demote = sinon.spy(primaryRole, 'pauseForVolumeAway');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.calledWith(demote, 'testapp');
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'testapp', 'stopped');
      sinon.assert.callOrder(demote, appReconcilerMock.setControllerDesired);
      demote.restore();
    });

    // A folder that receives raises nothing when its volume goes: syncthing halts it
    // and reports no pull error. With no flag, no check owed and its marker read as
    // there, the missing mount at its path alone brings the check.
    describe('a folder that receives with no volume mounted at its path', () => {
      let demote;

      beforeEach(() => {
        mockInstalledAppsFn.resolves({
          status: 'success',
          data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }, { name: 'otherapp', version: 3, containerData: 'g:/appdata' }],
        });
        syncthingMonitorHelpersMock.requiresSyncing.returns(true);
        syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
        fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
        syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
        volumeServiceMock.readMounts.resolves((dir) => !dir.endsWith('/testapp'));
        syncthingFolderStateMachineMock.verifyFolderMountSafety.withArgs('testapp').resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
        volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_failed' });
        demote = sinon.spy(primaryRole, 'pauseForVolumeAway');
      });

      afterEach(() => {
        demote.restore();
        volumeServiceMock.readMounts.reset();
        volumeServiceMock.readMounts.resolves(() => true);
      });

      const folders = (testapp) => syncthingServiceMock.getConfigFolders.resolves([
        { id: 'testapp', path: `${appsFolder}testapp`, ...testapp },
        { id: 'otherapp', path: `${appsFolder}otherapp`, type: 'receiveonly' },
      ]);
      const pass = async () => {
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);
      };

      it('is paused and its component held when the volume cannot be mounted again', async () => {
        folders({ type: 'receiveonly' });

        await pass();

        sinon.assert.calledWith(volumeServiceMock.ensureAppVolumeMounted, 'testapp');
        sinon.assert.calledWith(demote, 'testapp');
        sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'testapp', 'stopped');
        // the folder beside it, whose volume is mounted, is asked nothing
        sinon.assert.neverCalledWith(syncthingFolderStateMachineMock.verifyFolderMountSafety, 'otherapp');
        sinon.assert.neverCalledWith(demote, 'otherapp');
      });

      it('is left as it is when the volume mounts again', async () => {
        folders({ type: 'receiveonly' });
        syncthingFolderStateMachineMock.verifyFolderMountSafety.withArgs('testapp')
          .onSecondCall().resolves({ isSafe: true, isMounted: true, fileCount: 1 });
        volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: false });

        await pass();

        sinon.assert.calledWith(volumeServiceMock.ensureAppVolumeMounted, 'testapp');
        sinon.assert.notCalled(demote);
        sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'testapp', 'stopped');
      });

      it('is asked nothing while it is paused', async () => {
        folders({ type: 'receiveonly', paused: true });

        await pass();

        sinon.assert.neverCalledWith(syncthingFolderStateMachineMock.verifyFolderMountSafety, 'testapp');
        sinon.assert.neverCalledWith(volumeServiceMock.ensureAppVolumeMounted, 'testapp');
        sinon.assert.notCalled(demote);
      });

      it('is asked nothing while what is mounted cannot be read', async () => {
        folders({ type: 'receiveonly' });
        volumeServiceMock.readMounts.resolves(null);

        await pass();

        sinon.assert.neverCalledWith(syncthingFolderStateMachineMock.verifyFolderMountSafety, 'testapp');
        sinon.assert.notCalled(demote);
      });

      it('reads what is mounted once for every folder of the pass', async () => {
        folders({ type: 'receiveonly' });
        volumeServiceMock.readMounts.resetHistory();

        await pass();

        sinon.assert.calledOnce(volumeServiceMock.readMounts);
      });
    });

    it('leaves a folder whose volume FluxOS is shrinking for a later pass, neither demoted nor held', async () => {
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_reshaping' });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', path: '/apps/testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      const demote = sinon.spy(primaryRole, 'pauseForVolumeAway');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.calledWith(volumeServiceMock.ensureAppVolumeMounted, 'testapp', { awaitCheck: false });
      sinon.assert.notCalled(demote);
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'testapp', 'stopped');
      sinon.assert.neverCalledWith(syncthingEventsConsumerMock.resolveMountVerify, 'testapp');
      demote.restore();
    });

    it('demotes a sendreceive folder over an unrepairable mount and holds it out of the pass', async function () {
      // syncthing raised FolderErrors for the folder (storage went bad) and the
      // repair fails (no backing image) - a folder left sendreceive over the bad
      // mount could still broadcast its disk state, so it must be demoted and its
      // container held. The demotion is patched directly, no config pre-read: the
      // safety action is never conditioned on a read that could silently fail.
      // The rest of the pass still runs.
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'unmounted_with_content' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'patch', { type: 'receiveonly', paused: true }, 'testapp');
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'testapp', 'stopped');
      // the action completed - only now is the flag resolved
      sinon.assert.calledWithExactly(syncthingEventsConsumerMock.resolveMountVerify, 'testapp');
    });

    it('demotes an unreadable app\'s sendreceive folder over a bad mount - the check needs no spec', async function () {
      // The mount verdict derives entirely from the folder id. An app whose
      // encrypted spec will not decrypt this pass is protected from the sweep,
      // not from mount safety: left sendreceive over a bad mount, its folder
      // broadcasts the missing disk state to every healthy peer.
      mockState.syncthingAppsFirstRun = true;
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'secretapp', version: 8, compose: [] }],
      });
      appQueryServiceMock.decryptEnterpriseApps.callsFake(async (apps) => ({ readable: [], unreadable: apps, inPlace: [] }));
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'fluxcomp_secretapp', path: '/apps/fluxcomp_secretapp', type: 'sendreceive' }]);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'patch', { type: 'receiveonly', paused: true }, 'fluxcomp_secretapp');
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'fluxcomp_secretapp', 'stopped');
    });

    it('leaves an unreadable app\'s folder alone when its mount is healthy', async function () {
      // The sweep protection the unreadable app was given stays exactly as it
      // was: a healthy folder is neither reconfigured nor removed.
      mockState.syncthingAppsFirstRun = true;
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'secretapp', version: 8, compose: [] }],
      });
      appQueryServiceMock.decryptEnterpriseApps.callsFake(async (apps) => ({ readable: [], unreadable: apps, inPlace: [] }));
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'fluxcomp_secretapp', path: '/apps/fluxcomp_secretapp', type: 'sendreceive' }]);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: true, isMounted: true });
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resolves({ isSafe: true, isMounted: true });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'patch', { type: 'receiveonly' }, 'fluxcomp_secretapp');
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete');
      sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'fluxcomp_secretapp', 'stopped');
    });

    it('clears the first-run flag even when an app volume can never be mounted', async function () {
      // syncthingAppsFirstRun also gates the g: primary election node-wide, so
      // holding it set is not a local skip - it stops every masterSlave app on
      // the node from ever electing a primary. An app whose backing image is
      // gone is permanently unrepairable, so a flag that waits for it never
      // clears.
      mockState.syncthingAppsFirstRun = true;
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'brokenapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      syncthingServiceMock.getConfigFolders.resolves([]);
      syncthingServiceMock.getConfigDevices.resolves([]);

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      expect(mockState.syncthingAppsFirstRun).to.equal(false);
    });

    it('still processes healthy apps when another app has an unsafe mount', async function () {
      // the fault is the broken app's, not the node's
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [
          { name: 'brokenapp', version: 3, containerData: 'g:/appdata' },
          { name: 'healthyapp', version: 3, containerData: 'g:/appdata' },
        ],
      });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['brokenapp']);
      // brokenapp's folder is sendreceive, so it is judged at the deeper level
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety
        .withArgs('brokenapp', sinon.match.string)
        .resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'brokenapp', type: 'sendreceive' }]);
      syncthingServiceMock.getConfigDevices.resolves([]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      const configured = syncthingMonitorHelpersMock.ensureStfolderExists.getCalls().map((call) => call.args[0]);
      expect(configured.some((folderPath) => folderPath.endsWith('/healthyapp'))).to.equal(true);
      expect(configured.some((folderPath) => folderPath.endsWith('/brokenapp'))).to.equal(false);
    });

    it('stands the device sweep down while an app is held out of the pass', async function () {
      // a peer device is attributed to an app by processing that app, so while
      // any app is held out the pass's view of who is still needed is
      // incomplete - sweeping on it would drop a live peer of the very app
      // whose data is waiting to be healed. The folder survives this pass on
      // ownership, which is a separate guarantee: never visited is not unused.
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'brokenapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['brokenapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'brokenapp', type: 'receiveonly' }]);
      syncthingServiceMock.getConfigDevices.resolves([{ deviceID: 'PEER-DEVICE' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
      syncthingServiceMock.adjustConfigDevices.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'PEER-DEVICE');
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'brokenapp');
    });

    describe('folders a peer offers', () => {
      // Held out of the pass, the app stands the unused-device sweep down, so the
      // configured peer device is kept and only its auto-accept is in question.
      function aPeerDeviceIsKept(device) {
        mockInstalledAppsFn.resolves({
          status: 'success',
          data: [{ name: 'brokenapp', version: 3, containerData: 'g:/appdata' }],
        });
        syncthingMonitorHelpersMock.requiresSyncing.returns(true);
        syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['brokenapp']);
        syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
        volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
        syncthingServiceMock.getConfigFolders.resolves([{ id: 'brokenapp', type: 'receiveonly' }]);
        syncthingServiceMock.getConfigDevices.resolves([device]);
        syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
        syncthingServiceMock.adjustConfigDevices.resolves({ status: 'success', data: {} });
      }

      it('stops a configured peer device auto-accepting folders', async function () {
        aPeerDeviceIsKept({ deviceID: 'PEER-DEVICE', autoAcceptFolders: true });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.calledWith(syncthingServiceMock.adjustConfigDevices, 'patch', { autoAcceptFolders: false }, 'PEER-DEVICE');
        sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'PEER-DEVICE');
      });

      it('reaches a configured peer device over TCP alone', async function () {
        aPeerDeviceIsKept({ deviceID: 'PEER-DEVICE', autoAcceptFolders: false, addresses: ['tcp://10.0.0.2:16129', 'quic://10.0.0.2:16129'] });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.calledWith(syncthingServiceMock.adjustConfigDevices, 'patch', { addresses: ['tcp://10.0.0.2:16129'] }, 'PEER-DEVICE');
      });

      it('corrects a peer device in one write when it auto-accepts and is reached over QUIC', async function () {
        aPeerDeviceIsKept({ deviceID: 'PEER-DEVICE', autoAcceptFolders: true, addresses: ['tcp://10.0.0.2:16129', 'quic://10.0.0.2:16129'] });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        const patches = syncthingServiceMock.adjustConfigDevices.getCalls().filter((call) => call.args[0] === 'patch' && call.args[2] === 'PEER-DEVICE');
        expect(patches.map((call) => call.args[1])).to.deep.equal([{ autoAcceptFolders: false, addresses: ['tcp://10.0.0.2:16129'] }]);
      });

      it('leaves a peer device with no TCP address as it is', async function () {
        aPeerDeviceIsKept({ deviceID: 'PEER-DEVICE', autoAcceptFolders: false, addresses: ['dynamic'] });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'patch', sinon.match.any, 'PEER-DEVICE');
      });

      it('writes nothing for a peer device that does not auto-accept', async function () {
        aPeerDeviceIsKept({ deviceID: 'PEER-DEVICE', autoAcceptFolders: false, addresses: ['tcp://10.0.0.2:16129'] });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'patch', sinon.match.any, 'PEER-DEVICE');
      });

      it('removes an unused auto-accepting device rather than rewriting it', async function () {
        mockInstalledAppsFn.resolves({ status: 'success', data: [] });
        syncthingServiceMock.getConfigFolders.resolves([]);
        syncthingServiceMock.getConfigDevices.resolves([{ deviceID: 'PEER-DEVICE', autoAcceptFolders: true }]);
        syncthingServiceMock.adjustConfigDevices.resolves({ status: 'success', data: {} });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.calledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'PEER-DEVICE');
        sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'patch', sinon.match.any, 'PEER-DEVICE');
      });
    });

    // The container writes over the bad mount too, and holding it needs nothing
    // from syncthing.
    describe('the container of a component that syncs the folder', () => {
      const unsafeSyncingApp = () => {
        mockInstalledAppsFn.resolves({
          status: 'success',
          data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
        });
        syncthingMonitorHelpersMock.requiresSyncing.returns(true);
        syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
        syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'unmounted_with_content' });
        volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
        syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
        fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      };
      const demotion = () => syncthingServiceMock.adjustConfigFolders.getCalls()
        .find((call) => call.args[0] === 'patch' && call.args[2] === 'testapp' && call.args[1].type === 'receiveonly');

      it('is held before the folder is demoted', async function () {
        unsafeSyncingApp();
        syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        const hold = appReconcilerMock.setControllerDesired.getCalls().find((call) => call.args[0] === 'testapp' && call.args[1] === 'stopped');
        expect(hold, 'the container was held').to.not.equal(undefined);
        expect(demotion(), 'the folder was demoted').to.not.equal(undefined);
        expect(hold.calledBefore(demotion()), 'held before the demotion').to.equal(true);
        expect(appReconcilerMock.setControllerDesired.getCalls().filter((call) => call.args[0] === 'testapp'), 'held once').to.have.lengthOf(1);
      });

      it('is held when the demotion fails', async function () {
        unsafeSyncingApp();
        syncthingServiceMock.adjustConfigFolders.resolves({ status: 'error', data: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:8384' } });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        expect(demotion(), 'the demotion was attempted').to.not.equal(undefined);
        sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'testapp', 'stopped');
        sinon.assert.notCalled(syncthingEventsConsumerMock.resolveMountVerify);
      });
    });

    it('keeps the flag standing when the demotion fails, so the next pass retries', async function () {
      // the exact defect class this design exists for: the one pass with the
      // signal hits a transient failure - under the old drained-edge contract
      // the signal was already consumed and the demotion was permanently
      // missed, silently
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'unmounted_with_content' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'error', data: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:8384' } });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.notCalled(syncthingEventsConsumerMock.resolveMountVerify);
      sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
    });

    it('resolves a flagged component that does not sync when syncthing has no such folder', async function () {
      // no installed component owns this folder id (the primary mount carries
      // no g:/r:/s: flag), so the 4xx confirms there is nothing to demote and
      // nothing left to act on
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'unmounted_with_content' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'error', data: { code: 'ERR_BAD_REQUEST', name: 'AxiosError', message: 'Request failed with status code 404' } });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.calledWithExactly(syncthingEventsConsumerMock.resolveMountVerify, 'testapp');
      sinon.assert.notCalled(appReconcilerMock.setControllerDesired);
    });

    it('resolves the flag when the folder verifies safe, and processing continues', async function () {
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: true, isMounted: true, fileCount: 3 });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.calledWithExactly(syncthingEventsConsumerMock.resolveMountVerify, 'testapp');
      sinon.assert.notCalled(syncthingServiceMock.adjustConfigFolders);
      // the cycle was NOT skipped
      sinon.assert.called(syncthingServiceMock.getDeviceId);
    });

    it('resolves a flagged folder no installed app carries', async function () {
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['ghostfolder']);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.calledWithExactly(syncthingEventsConsumerMock.resolveMountVerify, 'ghostfolder');
    });

    it('should start the events consumer (edge accelerator) and stop it on shutdown', async () => {
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );

      sinon.assert.calledOnce(syncthingEventsConsumerMock.start);
      const handlers = syncthingEventsConsumerMock.start.firstCall.args[0];
      expect(handlers.onFolderActivity).to.be.a('function');
      expect(handlers.onResync).to.be.a('function');

      monitorControl.stop();
      sinon.assert.calledOnce(syncthingEventsConsumerMock.stop);
    });

    it('should run an early evaluation for a folder in active transition', async () => {
      // events never decide anything - they only run the SAME monitoring pass
      // earlier than the interval would, and only for folders the state
      // machine is actively transitioning
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      mockState.receiveOnlySyncthingAppsCache.set('fluxcomp_app1', { numberOfExecutions: 3 });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );
      await clock.tickAsync(100); // initial run completes
      const runsAfterStart = mockInstalledAppsFn.callCount;

      const handlers = syncthingEventsConsumerMock.start.firstCall.args[0];
      handlers.onFolderActivity('fluxcomp_app1', 'FolderSummary');
      handlers.onFolderActivity('fluxcomp_app1', 'StateChanged'); // coalesces

      // a continuous event stream must not drive back-to-back passes: nothing
      // fires before the min gap from the last completed pass
      await clock.tickAsync(2500);
      expect(mockInstalledAppsFn.callCount).to.equal(runsAfterStart);

      // past the min gap, before the interval
      await clock.tickAsync(8500);
      expect(mockInstalledAppsFn.callCount).to.equal(runsAfterStart + 1);
    });

    it('does not sweep mounts in steady state (no FolderErrors, not first run)', async () => {
      // an unsafe mount exists, but nothing flagged it - the steady-state pass
      // must not go looking: syncthing's .stfolder marker converts real
      // storage loss into FolderErrors, which is the only trigger
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }],
      });
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);

      sinon.assert.notCalled(syncthingFolderStateMachineMock.verifyFolderMountSafety);
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'patch', { type: 'receiveonly' }, 'testapp');
      // and the pass itself proceeded - it was not skipped
      sinon.assert.called(syncthingServiceMock.getDeviceId);
    });

    it('should NOT accelerate on activity from steady-state folders', async () => {
      // a healthy folder (synced, or simply a busy app writing into it) emits
      // events continuously - those belong to the level pass, never the
      // accelerator, or a busy g: app degenerates the 30s cadence into
      // back-to-back full passes
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      // a completed transition (restarted) is steady state too
      mockState.receiveOnlySyncthingAppsCache.set('fluxcomp_done', { restarted: true });

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );
      await clock.tickAsync(100); // initial run completes
      const runsAfterStart = mockInstalledAppsFn.callCount;

      const handlers = syncthingEventsConsumerMock.start.firstCall.args[0];
      handlers.onFolderActivity('fluxcomp_untracked', 'FolderSummary');
      handlers.onFolderActivity('fluxcomp_done', 'FolderSummary');
      handlers.onFolderActivity('fluxcomp_done', 'StateChanged');

      await clock.tickAsync(15000); // well past debounce and min gap

      expect(mockInstalledAppsFn.callCount).to.equal(runsAfterStart);
    });

    it('should accelerate on FolderErrors regardless of folder state', async () => {
      // FolderErrors is syncthing's own storage-went-bad signal (e.g. the
      // .stfolder marker vanished with its mount) - always worth an early pass
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );
      await clock.tickAsync(100); // initial run completes
      const runsAfterStart = mockInstalledAppsFn.callCount;

      const handlers = syncthingEventsConsumerMock.start.firstCall.args[0];
      handlers.onFolderActivity('fluxcomp_untracked', 'FolderErrors');

      await clock.tickAsync(11000);

      expect(mockInstalledAppsFn.callCount).to.equal(runsAfterStart + 1);
    });

    it('should prevent overlapping executions', async () => {
      let resolveFirst;
      const firstPromise = new Promise((resolve) => {
        resolveFirst = resolve;
      });

      mockInstalledAppsFn.onFirstCall().returns(firstPromise);
      mockInstalledAppsFn.onSecondCall().resolves({ status: 'success', data: [] });

      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );

      // First execution starts immediately
      await clock.tickAsync(1);

      // Advance to next interval while first is still running
      await clock.tickAsync(30000);

      // First execution still not complete - should skip second call
      expect(mockInstalledAppsFn.callCount).to.equal(1);

      // Complete first execution
      resolveFirst({ status: 'success', data: [] });
      // Give time for all async operations in the promise chain to complete
      await clock.tickAsync(100);

      // Now advance to next interval - should execute again
      await clock.tickAsync(30000);
      await clock.tickAsync(100);

      expect(mockInstalledAppsFn.callCount).to.be.greaterThan(1);
    });

    it('should run at regular intervals', async () => {
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');

      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
        mockAppDockerStopFn,
        mockAppDockerRestartFn,
        mockAppDeleteDataFn,
        mockRemoveAppLocallyFn,
      );

      // Wait for first execution to complete
      await clock.tickAsync(100);
      const firstCallCount = mockInstalledAppsFn.callCount;

      // Advance to next interval and let it complete
      await clock.tickAsync(30000);
      await clock.tickAsync(100);

      expect(mockInstalledAppsFn.callCount).to.be.greaterThan(firstCallCount);
    });
  });

  // Peer liveness is asked once for the pass, before the folder loop, and only
  // for folders that will actually put a question to a peer. The loop is
  // sequential and an unreachable peer costs a full timeout, so asking inside it
  // multiplied that timeout by the folder count until the pass outran its own
  // interval - but a node whose synced apps are all running must still ask
  // nothing at all.
  describe('per-pass peer liveness', () => {
    const syncingApp = { name: 'testapp', version: 3, containerData: 'g:/appdata' };

    function primaryMountSyncs() {
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
    }

    function locationsAre(entries) {
      dbHelperMock.databaseConnection.returns({ db: () => ({}) });
      dbHelperMock.findInDatabase.resolves(entries);
    }

    async function runOnePass() {
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);
    }

    it('asks about no peer at all while every synced folder is already running', async () => {
      // The steady state, and the overwhelming majority of passes. A promoted
      // folder never re-enters the election, so there is nothing to ask and no
      // node on the network should see a request.
      primaryMountSyncs();
      mockState.receiveOnlySyncthingAppsCache.set('testapp', { restarted: true });
      locationsAre([{ ip: '10.0.0.2:16127' }, { ip: '10.0.0.3:16127' }]);
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });

      await runOnePass();

      sinon.assert.notCalled(livenessMock.prewarm);
    });

    it('asks about the holders of a folder still awaiting promotion', async () => {
      primaryMountSyncs();
      mockState.receiveOnlySyncthingAppsCache.set('testapp', { restarted: false });
      locationsAre([{ ip: '10.0.0.2:16127' }, { ip: '10.0.0.3:16127' }]);
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });

      await runOnePass();

      sinon.assert.calledOnce(livenessMock.prewarm);
      expect(livenessMock.prewarm.firstCall.args[0]).to.have.members(['10.0.0.2:16127', '10.0.0.3:16127']);
    });

    it('does not ask about itself', async () => {
      // This node is in its own app's location list. Probing itself proves
      // nothing and the answer is never consulted.
      primaryMountSyncs();
      mockState.receiveOnlySyncthingAppsCache.set('testapp', { restarted: false });
      locationsAre([{ ip: '10.0.0.1:16127' }, { ip: '10.0.0.2:16127' }]);
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });

      await runOnePass();

      expect(livenessMock.prewarm.firstCall.args[0]).to.deep.equal(['10.0.0.2:16127']);
    });

    it('asks once for a peer two of an app\'s folders both wait on', async () => {
      // The defect this replaces: the same holder was asked once per folder, and
      // an unreachable one charged its full timeout every time.
      primaryMountSyncs();
      const twoComponents = {
        name: 'testapp',
        version: 4,
        compose: [
          { name: 'db', containerData: 'g:/appdata' },
          { name: 'web', containerData: 'g:/appdata' },
        ],
      };
      mockState.receiveOnlySyncthingAppsCache.set('db_testapp', { restarted: false });
      mockState.receiveOnlySyncthingAppsCache.set('web_testapp', { restarted: false });
      locationsAre([{ ip: '10.0.0.2:16127' }]);
      mockInstalledAppsFn.resolves({ status: 'success', data: [twoComponents] });

      await runOnePass();

      sinon.assert.calledOnce(livenessMock.prewarm);
      expect(livenessMock.prewarm.firstCall.args[0]).to.deep.equal(['10.0.0.2:16127']);
    });

    // An operation builds, pauses or tears down its app's folders; a promotion
    // decision is not made underneath it.
    ['backup', 'install'].forEach((type) => {
      it(`asks nothing about an app a ${type} holds`, async () => {
        primaryMountSyncs();
        mockState.receiveOnlySyncthingAppsCache.set('testapp', { restarted: false });
        operationRegistry.acquire('testapp', type, 'test');
        locationsAre([{ ip: '10.0.0.2:16127' }]);
        mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });

        await runOnePass();

        sinon.assert.notCalled(livenessMock.prewarm);
      });
    });

    it('builds a fresh view for every pass', async () => {
      // Liveness must never outlive the pass that measured it: carried over, a
      // recovered holder stays dead and a dead one stays serving.
      primaryMountSyncs();
      mockState.receiveOnlySyncthingAppsCache.set('testapp', { restarted: false });
      locationsAre([{ ip: '10.0.0.2:16127' }]);
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });

      await runOnePass();
      const afterFirst = peerFolderLivenessMock.createPeerFolderLiveness.callCount;
      await clock.tickAsync(30000);
      await clock.tickAsync(100);

      expect(peerFolderLivenessMock.createPeerFolderLiveness.callCount).to.be.greaterThan(afterFirst);
    });
  });

  // An app directory with no volume mounted is skipped before its folder is
  // configured, so it never reaches the batch the folder writer refuses whole.
  describe('an unmounted volume among folders that need writing', () => {
    const mounted = (dir) => !dir.endsWith('/brokenapp');

    function twoSendingFolders() {
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [
          { name: 'brokenapp', version: 3, containerData: 's:/appdata' },
          { name: 'goodapp', version: 3, containerData: 's:/appdata' },
        ],
      });
      syncthingMonitorHelpersMock.buildDeviceConfiguration.callsFake(async () => []);
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('s');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingMonitorHelpersMock.folderNeedsUpdate.returns(true);
      syncthingServiceMock.getConfigFolders.resolves([]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
      volumeServiceMock.isPathMounted.callsFake(async (dir) => mounted(dir));
    }

    const putFolderIds = () => syncthingServiceMock.adjustConfigFolders.getCalls()
      .filter((call) => call.args[0] === 'put')
      .map((call) => call.args[1].map((folder) => folder.id));

    afterEach(() => {
      volumeServiceMock.isPathMounted.reset();
      volumeServiceMock.isPathMounted.resolves(true);
    });

    it('writes the mounted folder and leaves the unmounted one out', async () => {
      twoSendingFolders();
      syncthingMonitorHelpersMock.ensureStfolderExists.callsFake(async (dir) => mounted(dir));

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(putFolderIds(), 'one unmounted volume stopped every other folder being written').to.deep.equal([['goodapp']]);
    });

    it('writes a folder an unfinished restore holds receiveonly, and the others as they are, in one batch', async () => {
      twoSendingFolders();
      // both mounted: the record alone decides
      volumeServiceMock.isPathMounted.resolves(true);
      appsRuntimeStateMock.dataHold.withArgs('brokenapp').resolves({ reason: 'restoreUnfinished', at: 1, scanned: false });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      const put = syncthingServiceMock.adjustConfigFolders.getCalls().find((call) => call.args[0] === 'put');
      expect(put, 'the batch was not written').to.not.equal(undefined);
      const types = Object.fromEntries(put.args[1].map((folder) => [folder.id, folder.type]));
      expect(types).to.deep.equal({ brokenapp: 'receiveonly', goodapp: 'sendreceive' });
    });

    it('writes nothing for a held folder already receiving', async () => {
      twoSendingFolders();
      // both mounted: the record alone decides
      volumeServiceMock.isPathMounted.resolves(true);
      syncthingMonitorHelpersMock.folderNeedsUpdate.callsFake((existing, wanted) => wanted.id === 'goodapp' || existing?.type !== wanted.type);
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'brokenapp', path: `${appsFolder}brokenapp`, type: 'receiveonly' }]);
      appsRuntimeStateMock.dataHold.withArgs('brokenapp').resolves({ reason: 'restoreUnfinished', at: 1, scanned: false });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(putFolderIds().flat()).to.not.include('brokenapp');
    });

    it('leaves a folder whose record cannot be read as it is, healing nothing, and writes the others', async () => {
      twoSendingFolders();
      volumeServiceMock.isPathMounted.resolves(true);
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'brokenapp', path: `${appsFolder}brokenapp`, type: 'sendreceive' }]);
      appsRuntimeStateMock.dataHold.withArgs('brokenapp').rejects(new Error('database unavailable'));

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(putFolderIds()).to.deep.equal([['goodapp']]);
      sinon.assert.neverCalledWith(syncthingFolderStateMachineMock.healHeldSharedFolder, 'brokenapp');
    });

    // The record is read once per folder per pass. A pass that could read it for the
    // state machine and not after would leave a designation made for a folder it never
    // wrote, which the end of the pass turns into a start as primary.
    it('asks the state machine nothing for a g: folder whose record cannot be read, and designates nothing', async () => {
      twoSendingFolders();
      volumeServiceMock.isPathMounted.resolves(true);
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      appsRuntimeStateMock.dataHold.withArgs('brokenapp').rejects(new Error('database unavailable'));
      syncthingFolderStateMachineMock.manageFolderSyncState.callsFake(async ({ syncthingFolder }) => ({
        syncthingFolder, cache: { restarted: true, designationPending: true }, heldFor: false,
      }));
      try {
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        const asked = syncthingFolderStateMachineMock.manageFolderSyncState.getCalls().map((call) => call.args[0].appId);
        expect(asked, 'fixture: the pass reached the readable folder').to.include('goodapp');
        expect(asked).to.not.include('brokenapp');
        expect(mockState.receiveOnlySyncthingAppsCache.get('brokenapp')?.designatedLeader).to.not.equal(true);
        expect(mockState.receiveOnlySyncthingAppsCache.get('goodapp')?.designatedLeader, 'fixture: a designation the pass wrote').to.equal(true);
      } finally {
        syncthingFolderStateMachineMock.manageFolderSyncState.resetBehavior();
        syncthingFolderStateMachineMock.manageFolderSyncState.resolves({ syncthingFolder: { type: 'sendreceive' }, cache: null });
      }
    });

    it('writes a held s: folder sending once it has healed', async () => {
      twoSendingFolders();
      // both mounted: the record alone decides
      volumeServiceMock.isPathMounted.resolves(true);
      appsRuntimeStateMock.dataHold.withArgs('brokenapp').resolves({ reason: 'restoreUnfinished', at: 1, scanned: false });
      syncthingFolderStateMachineMock.healHeldSharedFolder.withArgs('brokenapp').callsFake(async () => {
        appsRuntimeStateMock.dataHold.withArgs('brokenapp').resolves(null);
        return true;
      });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      const put = syncthingServiceMock.adjustConfigFolders.getCalls().find((call) => call.args[0] === 'put');
      expect(Object.fromEntries(put.args[1].map((folder) => [folder.id, folder.type]))).to.deep.equal({ brokenapp: 'sendreceive', goodapp: 'sendreceive' });
    });

    it('refuses the whole batch when the unmounted folder reaches it', async () => {
      // The control: with the skip gone, the folder writer's own check is all
      // that stands between the batch and syncthing.
      twoSendingFolders();

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(putFolderIds()).to.deep.equal([]);
    });
  });

  // What a peer about to seed reads of each receive-only folder here: it waits on one
  // this node has not looked at, so every folder a pass reaches must leave that state.
  describe('the folders it tells peers it has not looked at', () => {
    // Folder ids already in identifier form, so the state the install records and the
    // one the pass records name the same folder.
    const installedApps = (apps) => mockInstalledAppsFn.resolves({ status: 'success', data: apps });
    const notLookedAt = () => folderStates.answer(new Set()).notLookedAt;

    beforeEach(() => {
      folderStateMap.clear();
    });

    afterEach(() => {
      folderStateMap.clear();
    });

    // After a restart the volumes still hold their data and nothing has been measured,
    // so a peer must wait on every folder until this node has looked.
    it('records every receive-only folder of an installed app as not looked at, and no other', async () => {
      installedApps([
        { name: 'fluxg', version: 3, containerData: 'g:/appdata' },
        { name: 'fluxr', version: 3, containerData: 'r:/appdata' },
        { name: 'fluxs', version: 3, containerData: 's:/appdata' },
        { name: 'fluxplain', version: 3, containerData: '/appdata' },
      ]);

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(notLookedAt()).to.have.members(['fluxg', 'fluxr']);
    });

    it('keeps a state a folder already has', async () => {
      installedApps([{ name: 'fluxg', version: 3, containerData: 'g:/appdata' }]);
      folderStateMap.set('fluxg', { state: 'measured', bytes: 10, newestModified: 1 });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxg')).to.deep.equal({ state: 'measured', bytes: 10, newestModified: 1 });
    });

    // A volume that did not mount is never measured. Left not looked at, every peer
    // would wait on this node for as long as the mount stays broken, and the app would
    // start nowhere.
    const volumeWillNotMount = (reason) => {
      installedApps([{ name: 'fluxg', version: 3, containerData: 'g:/appdata' }]);
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['fluxg']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'fluxg', path: '/apps/fluxg', type: 'receiveonly' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
    };

    it('records a folder whose volume image is on the node and will not mount as held out, which no peer waits on', async () => {
      volumeWillNotMount('volume_image_unrecognised');

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxg')).to.deep.equal({ state: 'heldOut' });
      expect(notLookedAt()).to.deep.equal([]);
    });

    it('records a folder whose volume image is gone as volume gone', async () => {
      volumeWillNotMount('volume_file_missing');

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxg')).to.deep.equal({ state: 'volumeGone' });
    });

    it('records a folder whose volume FluxOS owes as volume gone', async () => {
      volumeWillNotMount('volume_owed');

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxg')).to.deep.equal({ state: 'volumeGone' });
    });

    it('records a folder whose volume image FluxOS deleted as volume gone', async () => {
      volumeWillNotMount('volume_removed_by_fluxos');

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxg')).to.deep.equal({ state: 'volumeGone' });
    });

    it('keeps a folder whose volume image is gone so on a pass that finds it unmounted without asking why', async () => {
      folderStateMap.set('fluxg', { state: 'volumeGone' });
      installedApps([{ name: 'fluxg', version: 3, containerData: 'g:/appdata' }]);
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingMonitorHelpersMock.ensureStfolderExists.resolves(false);
      syncthingServiceMock.getConfigFolders.resolves([]);

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxg')).to.deep.equal({ state: 'volumeGone' });
    });

    it('records a folder whose volume directory is not mounted as held out', async () => {
      installedApps([{ name: 'fluxg', version: 3, containerData: 'g:/appdata' }]);
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingMonitorHelpersMock.ensureStfolderExists.resolves(false);
      syncthingServiceMock.getConfigFolders.resolves([]);

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxg')).to.deep.equal({ state: 'heldOut' });
    });

    // A folder of an app whose spec cannot be read is never measured. Left not looked
    // at, every peer would wait on this node for as long as the spec stays unreadable,
    // even beside a holder that has the app's data.
    const specUnreadable = (folders) => {
      installedApps([{ name: 'entapp', version: 8, enterprise: 'blob' }]);
      appQueryServiceMock.decryptEnterpriseApps.callsFake(async (apps) => ({ readable: [], unreadable: apps, inPlace: [] }));
      syncthingServiceMock.getConfigFolders.resolves(folders);
    };

    it('records a receive-only folder of an app whose spec cannot be read as held out, which no peer waits on', async () => {
      folderStateMap.set('fluxwebentapp_entapp', { state: 'notLookedAt' });
      specUnreadable([{ id: 'fluxwebentapp_entapp', path: '/apps/fluxwebentapp_entapp', type: 'receiveonly' }]);

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxwebentapp_entapp')).to.deep.equal({ state: 'heldOut' });
      expect(notLookedAt()).to.deep.equal([]);
    });

    it('records the receive-only folders of an app whose spec cannot be read after a restart, and no other', async () => {
      specUnreadable([
        { id: 'fluxwebentapp_entapp', path: '/apps/fluxwebentapp_entapp', type: 'receiveonly' },
        { id: 'fluxdbentapp_entapp', path: '/apps/fluxdbentapp_entapp', type: 'sendreceive' },
        { id: 'fluxwebother_other', path: '/apps/fluxwebother_other', type: 'receiveonly' },
      ]);

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect([...folderStateMap.entries()]).to.deep.equal([['fluxwebentapp_entapp', { state: 'heldOut' }]]);
    });

    it('keeps a folder of an app whose spec cannot be read as volume gone when its volume image is gone', async () => {
      folderStateMap.set('fluxwebentapp_entapp', { state: 'volumeGone' });
      specUnreadable([{ id: 'fluxwebentapp_entapp', path: '/apps/fluxwebentapp_entapp', type: 'receiveonly' }]);

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxwebentapp_entapp')).to.deep.equal({ state: 'volumeGone' });
    });

    // A read that failed says nothing about what the volume holds.
    const locationsUnreadable = () => {
      installedApps([{ name: 'fluxg', version: 3, containerData: 'g:/appdata' }]);
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingMonitorHelpersMock.ensureStfolderExists.resolves(true);
      dbHelperMock.findInDatabase.rejects(new Error('database unavailable'));
      syncthingServiceMock.getConfigFolders.resolves([]);
    };

    it('leaves what it measured of a folder whose locations could not be read', async () => {
      folderStateMap.set('fluxg', { state: 'measured', bytes: 10, newestModified: 1 });
      locationsUnreadable();

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxg')).to.deep.equal({ state: 'measured', bytes: 10, newestModified: 1 });
    });

    it('leaves a folder it has not looked at whose locations could not be read as not looked at, which peers wait on', async () => {
      locationsUnreadable();

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(folderStateMap.get('fluxg')).to.deep.equal({ state: 'notLookedAt' });
    });
  });

  describe('the mount check every component installed at start is owed', () => {
    const held = { name: 'heldapp', version: 3, containerData: 'g:/appdata' };
    const other = { name: 'otherapp', version: 3, containerData: 'g:/appdata' };
    const verified = () => [
      ...syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.getCalls(),
      ...syncthingFolderStateMachineMock.verifyFolderMountSafety.getCalls(),
    ].map((call) => call.args[0]);
    const decided = () => syncthingFolderStateMachineMock.manageFolderSyncState.getCalls().map((call) => call.args[0].appId);
    const forgetCalls = () => {
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resetHistory();
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resetHistory();
      syncthingFolderStateMachineMock.manageFolderSyncState.resetHistory();
    };

    beforeEach(() => {
      mockState.syncthingAppsFirstRun = true;
      syncthingMonitorHelpersMock.buildDeviceConfiguration.callsFake(async () => []);
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      mockInstalledAppsFn.resolves({ status: 'success', data: [held, other] });
      syncthingServiceMock.getConfigFolders.resolves([
        { id: 'heldapp', path: '/apps/heldapp', type: 'sendreceive' },
        { id: 'otherapp', path: '/apps/otherapp', type: 'sendreceive' },
      ]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
    });

    it('verifies on a later pass an app an operation held on the first', async () => {
      const rebuild = operationRegistry.acquire('heldapp', 'rebuild', 'test');

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(verified(), 'verified by the first pass').to.deep.equal(['otherapp']);
      expect(mockState.syncthingAppsFirstRun, 'the first pass ended').to.equal(false);
      expect(mountCheckOwed.owedIds()).to.deep.equal(['heldapp']);

      operationRegistry.release('heldapp', rebuild);
      forgetCalls();
      await clock.tickAsync(30000);

      expect(verified(), 'verified by the next pass').to.deep.equal(['heldapp']);
      expect(mountCheckOwed.owedIds()).to.deep.equal([]);
    });

    it('gives a component whose check fails no verdict, and every other component its own', async () => {
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('heldapp').rejects(new Error('syncthing did not answer'));

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(verified(), 'asked of both on the first pass').to.deep.equal(['heldapp', 'otherapp']);
      expect(mountCheckOwed.owedIds(), 'still owed its check').to.deep.equal(['heldapp']);
      expect(decided(), 'the folders the pass went on to decide').to.deep.equal(['otherapp']);
      expect(mockState.syncthingAppsFirstRun, 'the first pass ended').to.equal(false);

      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('heldapp').resolves({ isSafe: true, isMounted: true, fileCount: 1 });
      forgetCalls();
      await clock.tickAsync(30000);

      expect(verified(), 'asked again on the next pass').to.deep.equal(['heldapp']);
      expect(mountCheckOwed.owedIds()).to.deep.equal([]);
    });

    it('demotes on a later pass a sending folder found unsafe once its app is released', async () => {
      const rebuild = operationRegistry.acquire('heldapp', 'rebuild', 'test');
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('heldapp')
        .resolves({ isSafe: false, isMounted: true, reason: 'phantom_index_empty_disk' });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'heldapp');

      operationRegistry.release('heldapp', rebuild);
      await clock.tickAsync(30000);

      sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'heldapp');
      expect(mountCheckOwed.owedIds()).to.deep.equal([]);
    });

    it('leaves the folders of an app released during the pass that gave it no verdict', async () => {
      const rebuild = operationRegistry.acquire('heldapp', 'rebuild', 'test');
      // released after its turn in the mount check, before its turn in the folder loop
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').callsFake(async () => {
        operationRegistry.release('heldapp', rebuild);
        return { isSafe: true, isMounted: true, fileCount: 1 };
      });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(verified()).to.deep.equal(['otherapp']);
      expect(decided(), 'the folders the first pass decided').to.deep.equal(['otherapp']);

      forgetCalls();
      await clock.tickAsync(30000);

      expect(verified()).to.deep.equal(['heldapp']);
      expect(decided(), 'the folders the next pass decided').to.have.members(['heldapp', 'otherapp']);
    });

    it('asks again on the next pass when a volume being reshaped deferred the verdict', async () => {
      mockInstalledAppsFn.resolves({ status: 'success', data: [held] });
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('heldapp')
        .resolves({ isSafe: false, isMounted: false, reason: 'empty_unmounted_directory' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_reshaping' });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      expect(mountCheckOwed.owedIds()).to.deep.equal(['heldapp']);
      expect(decided(), 'a folder with no verdict was decided').to.deep.equal([]);

      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('heldapp').resolves({ isSafe: true, isMounted: true, fileCount: 1 });
      forgetCalls();
      await clock.tickAsync(30000);

      expect(verified()).to.deep.equal(['heldapp']);
      expect(decided()).to.deep.equal(['heldapp']);
      expect(mountCheckOwed.owedIds()).to.deep.equal([]);
    });

    it('asks again on the next pass when the demotion did not land', async () => {
      mockInstalledAppsFn.resolves({ status: 'success', data: [held] });
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('heldapp')
        .resolves({ isSafe: false, isMounted: true, reason: 'phantom_index_empty_disk' });
      // its index is not dropped, and the write that sets it to receive in its place does not land either
      syncthingServiceMock.adjustConfigFolders.withArgs('delete', undefined, 'heldapp')
        .onFirstCall().resolves({ status: 'error', data: { message: 'socket hang up' } });
      syncthingServiceMock.adjustConfigFolders.withArgs('patch', { type: 'receiveonly' }, 'heldapp')
        .onFirstCall().resolves({ status: 'error', data: { message: 'socket hang up' } });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);
      expect(mountCheckOwed.owedIds()).to.deep.equal(['heldapp']);

      await clock.tickAsync(30000);

      sinon.assert.calledTwice(syncthingServiceMock.adjustConfigFolders.withArgs('delete', undefined, 'heldapp'));
      expect(mountCheckOwed.owedIds()).to.deep.equal([]);
    });

    it('keeps the check of a held app whose specification then cannot be read, and makes it once it reads', async () => {
      // a pass keeps only the readable apps in the list it was handed
      mockInstalledAppsFn.callsFake(async () => ({ status: 'success', data: [held, other] }));
      const rebuild = operationRegistry.acquire('heldapp', 'rebuild', 'test');
      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);
      expect(mountCheckOwed.owedIds()).to.deep.equal(['heldapp']);

      // released, its specification unreadable and its folder receiving: nothing verifies it by id
      operationRegistry.release('heldapp', rebuild);
      appQueryServiceMock.decryptEnterpriseApps.callsFake(async (apps) => ({
        readable: apps.filter((app) => app.name !== 'heldapp'), unreadable: apps.filter((app) => app.name === 'heldapp'), inPlace: apps.filter((app) => app.name !== 'heldapp'),
      }));
      syncthingServiceMock.getConfigFolders.resolves([
        { id: 'heldapp', path: '/apps/heldapp', type: 'receiveonly' },
        { id: 'otherapp', path: '/apps/otherapp', type: 'sendreceive' },
      ]);
      forgetCalls();
      await clock.tickAsync(30000);
      expect(verified(), 'verified while its specification cannot be read').to.deep.equal([]);
      expect(mountCheckOwed.owedIds(), 'still owed').to.deep.equal(['heldapp']);

      appQueryServiceMock.decryptEnterpriseApps.callsFake(async (apps) => ({ readable: apps, unreadable: [], inPlace: apps }));
      await clock.tickAsync(30000);
      expect(verified(), 'verified once its specification reads').to.deep.equal(['heldapp']);
      expect(mountCheckOwed.owedIds()).to.deep.equal([]);
    });

    describe('an s: folder', () => {
      const putTypes = () => Object.fromEntries(syncthingServiceMock.adjustConfigFolders.getCalls()
        .filter((call) => call.args[0] === 'put').flatMap((call) => call.args[1]).map((folder) => [folder.id, folder.type]));
      const pass = async (type) => {
        syncthingMonitorHelpersMock.getContainerDataFlags.returns('s');
        syncthingMonitorHelpersMock.folderNeedsUpdate.returns(true);
        syncthingServiceMock.getConfigFolders.resolves([
          { id: 'heldapp', path: '/apps/heldapp', type: 'sendreceive' }, { id: 'otherapp', path: '/apps/otherapp', type },
        ]);
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);
      };
      const asked = () => syncthingFolderStateMachineMock.manageFolderSyncState.getCalls()
        .map((call) => [call.args[0].appId, call.args[0].containerDataFlags, call.args[0].everyHolderWrites]);
      const askedHeldFor = () => syncthingFolderStateMachineMock.manageFolderSyncState.getCalls().map((call) => call.args[0].heldFor);
      const LOST = { reason: 'volumeLostItsData', at: 1, scanned: false };
      const stillHeld = () => syncthingFolderStateMachineMock.manageFolderSyncState.callsFake(async ({ syncthingFolder, heldFor }) => ({
        syncthingFolder: { ...syncthingFolder, type: 'receiveonly' }, cache: { restarted: false }, heldFor,
      }));
      const decidedAsReceiving = () => syncthingFolderStateMachineMock.manageFolderSyncState.callsFake(async ({ syncthingFolder }) => ({
        syncthingFolder: { ...syncthingFolder, type: 'receiveonly' }, cache: { restarted: false }, heldFor: false,
      }));
      const comingBack = () => mockState.receiveOnlySyncthingAppsCache.set('otherapp', { numberOfExecutions: 0 });
      beforeEach(() => syncthingFolderStateMachineMock.manageFolderSyncState.resetHistory());
      afterEach(() => {
        syncthingFolderStateMachineMock.manageFolderSyncState.resetBehavior();
        syncthingFolderStateMachineMock.manageFolderSyncState.resolves({ syncthingFolder: { type: 'sendreceive' }, cache: null });
        mockState.receiveOnlySyncthingAppsCache.delete('otherapp');
      });

      describe('and what this node asks the other holders about', () => {
        afterEach(() => askedFolders.keepOnly(() => false));

        it('is named there while its data is held for a lost volume, and no other folder is', async () => {
          appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
          stillHeld();

          await pass('receiveonly');

          expect(Object.keys(askedFolders.named())).to.deep.equal(['otherapp']);
        });

        it('is named no longer from the pass that finds the hold gone', async () => {
          appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
          stillHeld();
          await pass('receiveonly');

          appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(null);
          await clock.tickAsync(30000);

          expect(askedFolders.named()).to.deep.equal({});
        });

        it('is not named for a hold of another kind', async () => {
          appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves({ reason: 'restoreUnfinished', at: 1, scanned: false });
          stillHeld();

          await pass('receiveonly');

          expect(askedFolders.named()).to.deep.equal({});
        });

        it('is named no longer once its component is gone', async () => {
          askedFolders.ask('fluxgone_app', 'volumeLostItsData');

          await pass('sendreceive');

          expect(askedFolders.named()).to.deep.equal({});
        });

        it('has no look at its volume kept once its component is gone', async () => {
          const ASKER = '10.0.0.9:16127';
          const holdsData = async () => true;
          try {
            volumeLooks.askedBy('fluxgone_app', ASKER, '1', holdsData);
            await clock.tickAsync(1);
            expect(volumeLooks.askedBy('fluxgone_app', ASKER, '1', holdsData), 'fixture: the look made for this asker is told to it').to.equal(true);

            await pass('sendreceive');

            expect(volumeLooks.askedBy('fluxgone_app', ASKER, '1', holdsData)).to.equal(null);
          } finally {
            volumeLooks.keepOnly(() => false);
          }
        });
      });

      it('that sends goes on sending, with no decider asked', async () => {
        await pass('sendreceive');

        expect(asked()).to.deep.equal([]);
        expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'sendreceive' });
        sinon.assert.notCalled(appReconcilerMock.clearControllerDesired);
      });

      it('found receiving sends again at once when its volume holds its data, with no decider asked', async () => {
        await pass('receiveonly');

        sinon.assert.calledOnce(syncthingFolderStateMachineMock.volumeHoldsItsData);
        expect(syncthingFolderStateMachineMock.volumeHoldsItsData.firstCall.args[0]).to.equal('otherapp');
        sinon.assert.notCalled(syncthingFolderStateMachineMock.ownCopyIsWhole);
        expect(asked()).to.deep.equal([]);
        expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'sendreceive' });
        sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'otherapp', 'stopped');
      });

      it('found receiving without its data has its data held and its own index dropped, and is left to the next pass', async () => {
        syncthingFolderStateMachineMock.volumeHoldsItsData.withArgs('otherapp').resolves(false);
        stillHeld();
        await pass('receiveonly');

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp');
        sinon.assert.calledWith(appReconcilerMock.enqueue, 'otherapp');
        sinon.assert.callOrder(appsRuntimeStateMock.recordVolumeLostItsData, syncthingServiceMock.adjustConfigFolders.withArgs('delete', undefined, 'otherapp'));
        sinon.assert.notCalled(syncthingFolderStateMachineMock.ownCopyIsWhole);
        expect(asked(), 'a folder read before its index was dropped is decided by no one that pass').to.deep.equal([]);
        // put back by the drop; the pass's own batch has only the other folder
        expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'receiveonly' });
        const batches = syncthingServiceMock.adjustConfigFolders.getCalls().filter((call) => call.args[0] === 'put').map((call) => call.args[1].map((folder) => folder.id));
        expect(batches).to.deep.equal([['otherapp'], ['heldapp']]);
      });

      it('found receiving without its data, its index not dropped, takes it back as an r: folder none of whose changes is the app\'s', async () => {
        syncthingFolderStateMachineMock.volumeHoldsItsData.withArgs('otherapp').resolves(false);
        syncthingServiceMock.adjustConfigFolders.withArgs('delete', undefined, 'otherapp').resolves({ status: 'error', data: { message: 'refused' } });
        stillHeld();
        await pass('receiveonly');

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp');
        expect(asked()).to.deep.equal([['otherapp', 'r', false]]);
        expect(askedHeldFor()).to.deep.equal(['volumeLostItsData']);
        expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'receiveonly' });
        sinon.assert.neverCalledWith(syncthingFolderStateMachineMock.healHeldSharedFolder, 'otherapp');
      });

      it('coming back, and found without its data before its own copy is asked about, has its data held', async () => {
        comingBack();
        syncthingFolderStateMachineMock.volumeHoldsItsData.withArgs('otherapp').resolves(false);
        syncthingFolderStateMachineMock.ownCopyIsWhole.withArgs('otherapp').resolves(true);
        stillHeld();
        await pass('receiveonly');

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp');
        sinon.assert.notCalled(syncthingFolderStateMachineMock.ownCopyIsWhole);
        sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'otherapp');
        expect(asked()).to.deep.equal([]);
      });

      it('held for a lost volume is asked nothing of its volume, and takes its data back through the decider on every pass', async () => {
        appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
        syncthingFolderStateMachineMock.ownCopyIsWhole.withArgs('otherapp').resolves(true);
        stillHeld();
        await pass('receiveonly');
        await clock.tickAsync(30000);

        sinon.assert.notCalled(syncthingFolderStateMachineMock.volumeHoldsItsData);
        sinon.assert.notCalled(syncthingFolderStateMachineMock.ownCopyIsWhole);
        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        expect(asked()).to.deep.equal([['otherapp', 'r', false], ['otherapp', 'r', false]]);
        expect(askedHeldFor()).to.deep.equal(['volumeLostItsData', 'volumeLostItsData']);
        sinon.assert.neverCalledWith(syncthingFolderStateMachineMock.healHeldSharedFolder, 'otherapp');
        expect(putTypes().otherapp).to.equal('receiveonly');
      });

      it('held for a lost volume and found sending is made to receive', async () => {
        appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
        stillHeld();
        await pass('sendreceive');

        expect(asked()).to.deep.equal([['otherapp', 'r', false]]);
        expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'receiveonly' });
      });

      it('held for a lost volume sends again in the pass that heals it', async () => {
        appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
        // the heal releases the hold before the pass writes the folder
        syncthingFolderStateMachineMock.manageFolderSyncState.callsFake(async ({ syncthingFolder }) => {
          appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(null);
          return { syncthingFolder: { ...syncthingFolder, type: 'sendreceive' }, cache: { restarted: true }, heldFor: false };
        });
        await pass('receiveonly');

        expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'sendreceive' });
      });

      it('held for a lost volume is not written sending while the hold stands, whatever the decider answers', async () => {
        appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
        syncthingFolderStateMachineMock.manageFolderSyncState.callsFake(async ({ syncthingFolder, heldFor }) => ({
          syncthingFolder: { ...syncthingFolder, type: 'sendreceive' }, cache: { restarted: false }, heldFor,
        }));
        await pass('receiveonly');

        expect(putTypes().otherapp).to.equal('receiveonly');
      });

      describe('that is being handed over', () => {
        const HANDING_OVER = { reason: 'handingOver', at: 1, scanned: true };
        beforeEach(() => appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(HANDING_OVER));

        it('is decided as an r: folder, told of the hold, and written sending whichever way it stands', async () => {
          stillHeld();
          await pass('receiveonly');

          expect(asked()).to.deep.equal([['otherapp', 'r', false]]);
          expect(askedHeldFor()).to.deep.equal(['handingOver']);
          expect(putTypes().otherapp).to.equal('sendreceive');
          sinon.assert.notCalled(syncthingFolderStateMachineMock.volumeHoldsItsData);
          sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        });

        it('has its app removed from this node once the decider says it is handed over', async () => {
          syncthingFolderStateMachineMock.manageFolderSyncState.callsFake(async ({ syncthingFolder, heldFor }) => ({
            syncthingFolder: { ...syncthingFolder, type: 'sendreceive' }, cache: { restarted: true }, heldFor, cannotSync: true,
          }));
          await pass('sendreceive');

          sinon.assert.calledOnce(appUninstallerMock.removeAppLocally);
          expect(appUninstallerMock.removeAppLocally.firstCall.args[0]).to.equal('otherapp');
        });

        it('is not healed by the pass itself, which would read a hand-over as a release', async () => {
          stillHeld();
          await pass('sendreceive');

          sinon.assert.notCalled(syncthingFolderStateMachineMock.healHeldSharedFolder);
        });
      });

      describe('found receiving while whether its volume holds its data cannot be said', () => {
        // the reconciler as it keeps a decider's word, and gives it up when cleared
        const reconcilerKeepsItsWord = () => {
          appReconcilerMock.setControllerDesired.callsFake((id, state) => {
            appReconcilerMock.controllerOpinion.withArgs(id).returns(state);
            appReconcilerMock.hasControllerOpinion.withArgs(id).returns(true);
          });
          appReconcilerMock.clearControllerDesired.callsFake((id) => {
            appReconcilerMock.controllerOpinion.withArgs(id).returns(null);
            appReconcilerMock.hasControllerOpinion.withArgs(id).returns(false);
          });
        };
        const stops = () => appReconcilerMock.setControllerDesired.getCalls().filter((call) => call.args[0] === 'otherapp' && call.args[1] === 'stopped');

        beforeEach(() => {
          reconcilerKeepsItsWord();
          syncthingFolderStateMachineMock.volumeHoldsItsData.withArgs('otherapp').resolves(null);
        });

        it('is left as it stands, and its component is not run', async () => {
          await pass('receiveonly');

          expect(asked()).to.deep.equal([]);
          expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive' });
          expect(stops()).to.have.length(1);
          expect(mockState.receiveOnlySyncthingAppsCache.has('otherapp')).to.equal(false);
        });

        it('is among the folders that receive, though nothing is written of it and the pass is not the first', async () => {
          mockState.syncthingAppsFirstRun = false;
          globalStateModule.receivingFolderIds.clear();
          await pass('receiveonly');

          expect([...globalStateModule.receivingFolderIds]).to.deep.equal(['otherapp']);
          globalStateModule.receivingFolderIds.clear();
        });

        it('has the reconciler told once, however many passes find it so', async () => {
          await pass('receiveonly');
          await clock.tickAsync(90000);

          expect(syncthingFolderStateMachineMock.volumeHoldsItsData.withArgs('otherapp').callCount, 'fixture: passes that asked').to.be.at.least(3);
          expect(stops()).to.have.length(1);
        });

        it('is told when the reconciler holds a word to run the component', async () => {
          appReconcilerMock.controllerOpinion.withArgs('otherapp').returns('running');
          appReconcilerMock.hasControllerOpinion.withArgs('otherapp').returns(true);

          await pass('receiveonly');

          expect(stops()).to.have.length(1);
        });

        it('is told again when something else let the component go meanwhile', async () => {
          await pass('receiveonly');
          appReconcilerMock.clearControllerDesired('otherapp');
          await clock.tickAsync(30000);

          expect(stops()).to.have.length(2);
        });

        it('has its component let go by the pass that sets it to send, once its volume is found to hold its data', async () => {
          await pass('receiveonly');
          sinon.assert.notCalled(appReconcilerMock.clearControllerDesired);

          syncthingFolderStateMachineMock.volumeHoldsItsData.withArgs('otherapp').resolves(true);
          await clock.tickAsync(30000);

          expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'sendreceive' });
          sinon.assert.calledOnceWithExactly(appReconcilerMock.clearControllerDesired, 'otherapp');
          sinon.assert.calledWith(appReconcilerMock.enqueue, 'otherapp');
        });

        it('found without its data next, held and then healed, has its component let go only by the pass that sets it to send', async () => {
          await pass('receiveonly');

          // its volume is found without its data: held, its index dropped
          syncthingFolderStateMachineMock.volumeHoldsItsData.withArgs('otherapp').resolves(false);
          appsRuntimeStateMock.recordVolumeLostItsData.callsFake(async (id) => {
            appsRuntimeStateMock.dataHold.withArgs(id).resolves(LOST);
            return true;
          });
          stillHeld();
          await clock.tickAsync(60000);
          sinon.assert.calledWith(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp');
          sinon.assert.notCalled(appReconcilerMock.clearControllerDesired);

          // healed: the hold is gone, the volume holds its data and the copy is whole
          appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(null);
          syncthingFolderStateMachineMock.volumeHoldsItsData.withArgs('otherapp').resolves(true);
          syncthingFolderStateMachineMock.ownCopyIsWhole.withArgs('otherapp').resolves(true);
          syncthingFolderStateMachineMock.manageFolderSyncState.resetHistory();
          await clock.tickAsync(30000);

          sinon.assert.calledOnceWithExactly(appReconcilerMock.clearControllerDesired, 'otherapp');
          expect(asked(), 'the pass that let it go decided it as an s: folder').to.deep.equal([]);
        });
      });

      it('coming back sends again at once when its own copy is whole, its component let go and nothing left of its coming back', async () => {
        comingBack();
        syncthingFolderStateMachineMock.ownCopyIsWhole.withArgs('otherapp').resolves(true);
        appReconcilerMock.hasControllerOpinion.withArgs('otherapp').returns(true);
        await pass('receiveonly');

        sinon.assert.callOrder(syncthingFolderStateMachineMock.volumeHoldsItsData, syncthingFolderStateMachineMock.ownCopyIsWhole);
        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        expect(asked()).to.deep.equal([]);
        expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'sendreceive' });
        sinon.assert.calledWithExactly(appReconcilerMock.clearControllerDesired, 'otherapp');
        expect(mockState.receiveOnlySyncthingAppsCache.has('otherapp')).to.equal(false);
      });

      describe('found receiving with nothing in memory of its coming back', () => {
        it('is coming back still when the component\'s state says so: decided as an r: folder, recorded again, its component kept stopped', async () => {
          appsRuntimeStateMock.isComingBack.withArgs('otherapp').resolves(true);
          decidedAsReceiving();
          await pass('receiveonly');

          sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'otherapp', 'stopped');

          sinon.assert.calledWith(syncthingFolderStateMachineMock.ownCopyIsWhole, 'otherapp');
          expect(asked()).to.deep.equal([['otherapp', 'r', true]]);
          expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'receiveonly' });
          expect(mockState.receiveOnlySyncthingAppsCache.has('otherapp')).to.equal(true);
        });

        it('sends at once when the component\'s state says nothing of it and its volume holds its data', async () => {
          await pass('receiveonly');

          sinon.assert.calledWith(appsRuntimeStateMock.isComingBack, 'otherapp');
          sinon.assert.notCalled(syncthingFolderStateMachineMock.ownCopyIsWhole);
          expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'sendreceive' });
        });

        it('is left as it stands for the pass when the component\'s state cannot be read', async () => {
          appsRuntimeStateMock.isComingBack.withArgs('otherapp').rejects(new Error('connection reset'));
          await pass('receiveonly');

          expect(asked()).to.deep.equal([]);
          expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive' });
          expect(mockState.receiveOnlySyncthingAppsCache.has('otherapp')).to.equal(false);
        });

        it('is among the folders that receive from the pass that finds it so', async () => {
          appsRuntimeStateMock.isComingBack.withArgs('otherapp').resolves(true);
          decidedAsReceiving();
          globalStateModule.receivingFolderIds.clear();
          await pass('receiveonly');

          expect([...globalStateModule.receivingFolderIds]).to.deep.equal(['otherapp']);
          globalStateModule.receivingFolderIds.clear();
        });

        it('tells the reconciler its folders are read once its first pass since FluxOS started has ended, and not after later passes', async () => {
          mockState.syncthingAppsFirstRun = true;
          await pass('sendreceive');

          expect(mockState.syncthingAppsFirstRun, 'fixture: the first pass ended').to.equal(false);
          sinon.assert.calledOnce(appReconcilerMock.foldersRead);

          await clock.tickAsync(30000);
          sinon.assert.calledOnce(appReconcilerMock.foldersRead);
        });

        it('has every folder its first pass reads as receiving among those that receive', async () => {
          mockState.syncthingAppsFirstRun = true;
          globalStateModule.receivingFolderIds.clear();
          syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
          syncthingMonitorHelpersMock.folderNeedsUpdate.returns(false);
          syncthingServiceMock.getConfigFolders.resolves([
            { id: 'heldapp', path: '/apps/heldapp', type: 'sendreceive' }, { id: 'otherapp', path: '/apps/otherapp', type: 'receiveonly' },
          ]);
          monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
          await clock.tickAsync(100);

          expect([...globalStateModule.receivingFolderIds]).to.deep.equal(['otherapp']);
          globalStateModule.receivingFolderIds.clear();
        });

        it('asks the component\'s state nothing while its coming back is in memory', async () => {
          comingBack();
          decidedAsReceiving();
          await pass('receiveonly');

          sinon.assert.notCalled(appsRuntimeStateMock.isComingBack);
        });
      });

      it('coming back stays so until its own copy is whole, decided as an r: folder meanwhile', async () => {
        comingBack();
        decidedAsReceiving();
        await pass('receiveonly');

        expect(asked()).to.deep.equal([['otherapp', 'r', true]]);
        expect(putTypes()).to.deep.equal({ heldapp: 'sendreceive', otherapp: 'receiveonly' });
        sinon.assert.neverCalledWith(appReconcilerMock.setControllerDesired, 'otherapp', 'stopped');
      });

      it('that sends again has its component let go, once', async () => {
        appReconcilerMock.hasControllerOpinion.withArgs('otherapp').returns(true);
        appReconcilerMock.clearControllerDesired.withArgs('otherapp').callsFake(() => appReconcilerMock.hasControllerOpinion.withArgs('otherapp').returns(false));
        await pass('sendreceive');
        await clock.tickAsync(30000);

        sinon.assert.calledOnceWithExactly(appReconcilerMock.clearControllerDesired, 'otherapp');
        sinon.assert.calledOnceWithExactly(appReconcilerMock.enqueue, 'otherapp');
      });
    });

    describe('a folder syncthing holds paused', () => {
      const LOST = { reason: 'volumeLostItsData', at: 1, scanned: false };
      const puts = () => Object.fromEntries(syncthingServiceMock.adjustConfigFolders.getCalls()
        .filter((call) => call.args[0] === 'put').flatMap((call) => call.args[1]).map((folder) => [folder.id, folder]));
      const unpausedAlone = () => syncthingServiceMock.adjustConfigFolders.getCalls()
        .filter((call) => call.args[0] === 'patch' && call.args[1].paused === false).map((call) => call.args[2]);
      const markersAsked = () => syncthingMonitorHelpersMock.ensureStfolderExists.getCalls().map((call) => call.args[0]);
      const scanned = () => syncthingServiceMock.scanFolder.getCalls().filter((call) => call.args.length === 1).map((call) => call.args[0]);
      const heldFor = () => Object.fromEntries(syncthingFolderStateMachineMock.manageFolderSyncState.getCalls().map((call) => [call.args[0].appId, call.args[0].heldFor]));
      const passesCounted = (outcome) => counted.getCalls().filter((call) => call.args[0] === 'syncthing:folderPass' && call.args[2] === outcome).map((call) => call.args[1]);
      // as the record does once the finding is written: held, its index still to be read
      const heldOnceFound = () => appsRuntimeStateMock.recordVolumeLostItsData.callsFake(async (id) => {
        appsRuntimeStateMock.dataHold.withArgs(id).resolves({ ...LOST, indexUnread: true });
        return true;
      });
      // otherapp is paused, as a planned shutdown or a syncthing started paused leaves it,
      // and its index cannot be read: the mount check finds its mount good and no more
      const pass = async (type, flags = 's') => {
        syncthingMonitorHelpersMock.getContainerDataFlags.returns(flags);
        syncthingMonitorHelpersMock.folderNeedsUpdate.returns(true);
        syncthingServiceMock.getConfigFolders.resolves([
          { id: 'heldapp', path: '/apps/heldapp', type: 'sendreceive' }, { id: 'otherapp', path: '/apps/otherapp', type, paused: true },
        ]);
        syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').resolves({ isSafe: true, isMounted: true, undecided: true });
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);
      };
      let counted;

      beforeEach(() => {
        counted = sinon.spy(eventBus, 'count');
        syncthingServiceMock.scanFolder = sinon.stub().resolves({});
        syncthingMonitorHelpersMock.createSyncthingFolderConfig.callsFake((id, label, path, devices) => ({
          id, label, path, devices, paused: false,
        }));
        syncthingMonitorHelpersMock.ensureStfolderExists.resolves('there');
        syncthingFolderStateMachineMock.manageFolderSyncState.callsFake(async ({ syncthingFolder, heldFor: held }) => ({
          syncthingFolder: { ...syncthingFolder, type: held ? 'receiveonly' : 'sendreceive' }, cache: { restarted: !held }, heldFor: held,
        }));
        dockerServiceMock.dockerContainerInspect.resolves({ State: { Running: false } });
      });
      afterEach(() => {
        counted.restore();
        syncthingMonitorHelpersMock.createSyncthingFolderConfig.callsFake((id, label, path, devices) => ({
          id, label, path, devices,
        }));
        syncthingFolderStateMachineMock.manageFolderSyncState.resetBehavior();
        syncthingFolderStateMachineMock.manageFolderSyncState.resolves({ syncthingFolder: { type: 'sendreceive' }, cache: null });
      });

      it('is written as it stands and unpaused when its volume holds data', async () => {
        await pass('sendreceive');

        sinon.assert.calledWithExactly(volumeContentsMock.volumeHoldsData, `${appsFolder}otherapp`);
        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        expect(puts().otherapp).to.include({ type: 'sendreceive', paused: false });
        expect(heldFor()).to.deep.equal({});
      });

      it('whose volume holds no data has its data held first, then its own index read: one that lists data comes back receiving, without that index, and is left to the next pass', async () => {
        volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
        heldOnceFound();
        await pass('sendreceive');

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp', { indexUnread: true });
        sinon.assert.callOrder(
          appsRuntimeStateMock.recordVolumeLostItsData,
          syncthingServiceMock.adjustConfigFolders.withArgs('delete', undefined, 'otherapp'),
          syncthingServiceMock.adjustConfigFolders.withArgs('put'),
        );
        expect(puts().otherapp).to.include({ type: 'receiveonly', paused: false });
        expect(passesCounted('ownIndexDropped')).to.deep.equal(['otherapp']);
        expect(heldFor()).to.deep.equal({});
        sinon.assert.calledWithExactly(appReconcilerMock.enqueue, 'otherapp');
      });

      it('whose own index is not read stays held, out of the pass', async () => {
        volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
        heldOnceFound();
        syncthingServiceMock.getDbStatusInFileBytes.resolves({ state: 'idle' });
        await pass('sendreceive');

        expect(passesCounted('ownIndexUnread')).to.deep.equal(['otherapp']);
        expect(heldFor()).to.deep.equal({});
        sinon.assert.notCalled(appsRuntimeStateMock.releaseDataHold);
        sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'otherapp');
      });

      it('whose volume holds no data and whose own index lists nothing is released, and goes through that pass as the folder it was found as', async () => {
        volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
        heldOnceFound();
        appsRuntimeStateMock.releaseDataHold.callsFake(async (id) => {
          appsRuntimeStateMock.dataHold.withArgs(id).resolves(null);
          return 'volumeLostItsData';
        });
        syncthingServiceMock.getDbStatusInFileBytes.resolves({
          state: 'error', localFileBytes: 0, localFiles: 0, receiveOnlyChangedFiles: 0, receiveOnlyChangedDirectories: 0, receiveOnlyChangedSymlinks: 0, receiveOnlyChangedDeletes: 0,
        });
        await pass('sendreceive');

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.releaseDataHold, 'otherapp');
        sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'otherapp');
        sinon.assert.notCalled(appsRuntimeStateMock.recordOwnIndexRead);
        sinon.assert.calledWith(syncthingServiceMock.adjustConfigFolders, 'patch', sinon.match({ type: 'sendreceive', paused: true, markerName: '.stfolder' }), 'otherapp');
        expect(puts().otherapp).to.include({ type: 'sendreceive', paused: false });
        expect(passesCounted('ownIndexDropped').concat(passesCounted('ownIndexUnread'))).to.deep.equal([]);
      });

      it('found shared with no other holder while its own index is read, and not paused, goes on in the write module and is held out of the pass', async () => {
        syncthingMonitorHelpersMock.getContainerDataFlags.returns('s');
        syncthingMonitorHelpersMock.folderNeedsUpdate.returns(true);
        syncthingServiceMock.getConfigFolders.resolves([
          { id: 'heldapp', path: '/apps/heldapp', type: 'sendreceive' },
          {
            id: 'otherapp', path: `${appsFolder}otherapp`, type: 'receiveonly', paused: false, markerName: '.stfolder/own-index-read/receiveonly',
          },
        ]);
        appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves({ ...LOST, indexUnread: true });
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordOwnIndexRead, 'otherapp');
        sinon.assert.calledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'otherapp');
        expect(passesCounted('ownIndexRead')).to.deep.equal(['otherapp']);
        expect(heldFor()).to.deep.equal({});
      });

      it('whose volume holds no data, its index listing data, is held and comes back receiving whichever way its app syncs', async () => {
        volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
        heldOnceFound();
        await pass('sendreceive', 'g');

        expect(puts().otherapp).to.include({ type: 'receiveonly', paused: false });
        expect(passesCounted('ownIndexDropped')).to.deep.equal(['otherapp']);
      });

      it('stays paused, out of the pass, while docker does not say whether its container runs', async () => {
        dockerServiceMock.dockerContainerInspect.withArgs('otherapp').rejects(new Error('socket hang up'));
        await pass('sendreceive');

        expect(Object.keys(puts())).to.deep.equal(['heldapp']);
        expect(unpausedAlone()).to.deep.equal([]);
        expect(heldFor()).to.deep.equal({});
        expect(passesCounted('pausedNotJudged')).to.deep.equal(['otherapp']);
        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
      });

      it('stays paused, out of the pass, while its volume is not mounted', async () => {
        volumeServiceMock.isPathMounted.callsFake(async (dir) => !dir.endsWith('otherapp'));
        try {
          await pass('sendreceive');
        } finally {
          volumeServiceMock.isPathMounted.resetBehavior();
          volumeServiceMock.isPathMounted.resolves(true);
        }

        expect(Object.keys(puts())).to.deep.equal(['heldapp']);
        expect(unpausedAlone()).to.deep.equal([]);
        expect(passesCounted('pausedNotJudged')).to.deep.equal(['otherapp']);
        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
      });

      it('stays paused, out of the pass, while the hold on its data could not be stored', async () => {
        volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
        appsRuntimeStateMock.recordVolumeLostItsData.resolves(false);
        await pass('sendreceive');

        expect(Object.keys(puts())).to.deep.equal(['heldapp']);
        expect(unpausedAlone()).to.deep.equal([]);
        expect(passesCounted('pausedNotJudged')).to.deep.equal(['otherapp']);
        sinon.assert.neverCalledWith(appReconcilerMock.enqueue, 'otherapp');
      });

      it('whose data is already held is not judged, and is written receiving and unpaused', async () => {
        appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
        await pass('sendreceive');

        // the write that unpauses it asks, and the pass before it does not
        expect(counted.getCalls().filter((call) => call.args[0] === 'syncthing:pausedFolder').map((call) => call.args.slice(1))).to.deep.equal([['otherapp', 'asReceiver']]);
        sinon.assert.notCalled(volumeContentsMock.volumeHoldsData);
        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        sinon.assert.neverCalledWith(appReconcilerMock.enqueue, 'otherapp');
        expect(puts().otherapp).to.include({ type: 'receiveonly', paused: false });
      });

      describe('whose copy is being handed over', () => {
        const HANDING_OVER = { reason: 'handingOver', at: 1, scanned: true };
        beforeEach(() => appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(HANDING_OVER));

        it('is judged as one that is not held, and written sending and unpaused when its volume holds data', async () => {
          await pass('sendreceive');

          sinon.assert.calledWithExactly(volumeContentsMock.volumeHoldsData, `${appsFolder}otherapp`);
          sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
          expect(puts().otherapp).to.include({ type: 'sendreceive', paused: false });
          expect(heldFor().otherapp).to.equal('handingOver');
        });

        it('has its data held for a lost volume, and is written receiving, when its volume holds none', async () => {
          volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
          heldOnceFound();
          await pass('sendreceive');

          sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp', { indexUnread: true });
          expect(puts().otherapp).to.include({ type: 'receiveonly', paused: false });
          expect(passesCounted('ownIndexDropped')).to.deep.equal(['otherapp']);
        });

        it('without syncthing\'s marker stays paused, and is given none, while its volume cannot be read', async () => {
          syncthingMonitorHelpersMock.hasStfolder.callsFake(async (dir) => !dir.endsWith('otherapp'));
          syncthingMonitorHelpersMock.ensureStfolderExists.callsFake(async (dir) => (dir.endsWith('otherapp') ? 'made' : 'there'));
          volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(null);
          await pass('sendreceive');

          expect(markersAsked().some((dir) => dir.endsWith('otherapp')), 'its marker made').to.equal(false);
          expect(Object.keys(puts())).to.deep.equal(['heldapp']);
          expect(unpausedAlone()).to.deep.equal([]);
        });
      });

      describe('of an s: app, found receiving', () => {
        const indexAsked = () => syncthingFolderStateMachineMock.volumeHoldsItsData.getCalls().map((call) => call.args[0]);

        it('sends again and is unpaused when its volume holds data, with no index asked', async () => {
          await pass('receiveonly');

          expect(indexAsked()).to.deep.equal([]);
          expect(puts().otherapp).to.include({ type: 'sendreceive', paused: false });
          sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        });

        it('sends again and is unpaused when its container runs, whatever its volume holds', async () => {
          dockerServiceMock.dockerContainerInspect.withArgs('otherapp').resolves({ State: { Running: true } });
          volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
          await pass('receiveonly');

          expect(indexAsked()).to.deep.equal([]);
          expect(puts().otherapp).to.include({ type: 'sendreceive', paused: false });
          sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        });

        it('has its data held, and is unpaused receiving, when its volume holds none under a stopped container', async () => {
          volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
          heldOnceFound();
          await pass('receiveonly');

          expect(indexAsked()).to.deep.equal([]);
          sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp', { indexUnread: true });
          expect(puts().otherapp).to.include({ type: 'receiveonly', paused: false });
        });

        it('stays paused, as it stands, while its volume cannot be read', async () => {
          volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(null);
          await pass('receiveonly');

          expect(indexAsked()).to.deep.equal([]);
          expect(Object.keys(puts())).to.deep.equal(['heldapp']);
          expect(unpausedAlone()).to.deep.equal([]);
          expect(passesCounted('dataNotEstablished')).to.deep.equal(['otherapp']);
        });

        it('stays paused, as it stands, while its volume is not mounted', async () => {
          volumeServiceMock.isPathMounted.callsFake(async (dir) => !dir.endsWith('otherapp'));
          syncthingMonitorHelpersMock.ensureStfolderExists.callsFake(async (dir) => (dir.endsWith('otherapp') ? false : 'there'));
          try {
            await pass('receiveonly');
          } finally {
            volumeServiceMock.isPathMounted.resetBehavior();
            volumeServiceMock.isPathMounted.resolves(true);
          }

          expect(Object.keys(puts())).to.deep.equal(['heldapp']);
          expect(unpausedAlone()).to.deep.equal([]);
        });

        it('coming back is unpaused as it receives, and asked again by a pass that can read its index', async () => {
          mockState.receiveOnlySyncthingAppsCache.set('otherapp', { numberOfExecutions: 0 });
          syncthingFolderStateMachineMock.manageFolderSyncState.callsFake(async ({ syncthingFolder }) => ({
            syncthingFolder: { ...syncthingFolder, type: 'receiveonly' }, cache: { restarted: false }, heldFor: false,
          }));
          try {
            await pass('receiveonly');
          } finally {
            mockState.receiveOnlySyncthingAppsCache.delete('otherapp');
          }

          expect(puts().otherapp).to.include({ type: 'receiveonly', paused: false });
        });
      });

      describe('without syncthing\'s marker', () => {
        beforeEach(() => {
          syncthingMonitorHelpersMock.hasStfolder.callsFake(async (dir) => !dir.endsWith('otherapp'));
          syncthingMonitorHelpersMock.ensureStfolderExists.callsFake(async (dir) => (dir.endsWith('otherapp') ? 'made' : 'there'));
        });
        const markerMade = () => markersAsked().some((dir) => dir.endsWith('otherapp'));

        it('is given it where it sends and its data is held, and written receiving and unpaused by that pass, unscanned', async () => {
          appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
          await pass('sendreceive');

          expect(markerMade(), 'its marker made').to.equal(true);
          expect(scanned()).to.deep.equal([]);
          expect(puts().otherapp).to.include({ type: 'receiveonly', paused: false });
        });

        it('found with its volume without data comes back receiving and unpaused in that pass, and is given its marker by the next', async () => {
          volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
          heldOnceFound();
          await pass('sendreceive');

          sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp', { indexUnread: true });
          expect(puts().otherapp).to.include({ type: 'receiveonly', paused: false });
          expect(markerMade(), 'its marker made by the pass that read its index').to.equal(false);

          // as syncthing holds it once it has come back, its hold standing with its index read
          syncthingServiceMock.getConfigFolders.resolves([
            { id: 'heldapp', path: '/apps/heldapp', type: 'sendreceive' }, { id: 'otherapp', path: '/apps/otherapp', type: 'receiveonly', paused: false },
          ]);
          appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
          await clock.tickAsync(60000);

          expect(markerMade(), 'its marker made by the next pass').to.equal(true);
        });

        it('is not given it where it sends, is not paused, and its data is held', async () => {
          syncthingMonitorHelpersMock.getContainerDataFlags.returns('s');
          syncthingMonitorHelpersMock.folderNeedsUpdate.returns(true);
          appsRuntimeStateMock.dataHold.withArgs('otherapp').resolves(LOST);
          syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').resolves({ isSafe: true, isMounted: true, undecided: true });
          monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
          await clock.tickAsync(100);

          expect(markerMade(), 'its marker made').to.equal(false);
          expect(Object.keys(puts())).to.deep.equal(['heldapp']);
        });

        it('is given it when its volume holds data, and goes on paused to the pass\'s write, unscanned', async () => {
          await pass('sendreceive');

          expect(markerMade(), 'its marker made').to.equal(true);
          expect(scanned()).to.deep.equal([]);
          expect(unpausedAlone()).to.deep.equal([]);
          expect(puts().otherapp).to.include({ type: 'sendreceive', paused: false });
          expect(passesCounted('markerNotMade')).to.deep.equal([]);
        });

        it('is unpaused without it when its volume holds no data under a container that runs, and nothing else of it is written', async () => {
          dockerServiceMock.dockerContainerInspect.withArgs('otherapp').resolves({ State: { Running: true } });
          volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
          await pass('sendreceive');

          expect(unpausedAlone()).to.deep.equal(['otherapp']);
          expect(markerMade(), 'its marker made').to.equal(false);
          expect(Object.keys(puts())).to.deep.equal(['heldapp']);
          expect(passesCounted('markerNotMade')).to.deep.equal(['otherapp']);
          sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        });

        it('stays paused without it while its volume cannot be read', async () => {
          volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(null);
          await pass('sendreceive');

          expect(unpausedAlone()).to.deep.equal([]);
          expect(markerMade(), 'its marker made').to.equal(false);
          expect(Object.keys(puts())).to.deep.equal(['heldapp']);
          expect(passesCounted('markerNotMade')).to.deep.equal(['otherapp']);
        });

        it('that receives is unpaused without it too when its volume holds no data under a container that runs', async () => {
          dockerServiceMock.dockerContainerInspect.withArgs('otherapp').resolves({ State: { Running: true } });
          volumeContentsMock.volumeHoldsData.withArgs(`${appsFolder}otherapp`).resolves(false);
          await pass('receiveonly');

          expect(unpausedAlone()).to.deep.equal(['otherapp']);
          expect(markerMade(), 'its marker made').to.equal(false);
        });
      });
    });

    describe('a folder that has lost syncthing\'s marker', () => {
      const scanned = () => syncthingServiceMock.scanFolder.getCalls()
        // a scan asked for the marker's sake is asked with no time limit of its own
        .filter((call) => call.args.length === 1).map((call) => call.args[0]);
      const markersAsked = () => syncthingMonitorHelpersMock.ensureStfolderExists.getCalls().map((call) => call.args[0]);
      const folders = (type) => syncthingServiceMock.getConfigFolders.resolves([
        { id: 'heldapp', path: '/apps/heldapp', type: 'sendreceive' }, { id: 'otherapp', path: '/apps/otherapp', type },
      ]);
      // The first pass has judged both; otherapp then loses its marker.
      const loses = async (type) => {
        folders(type);
        syncthingServiceMock.scanFolder = sinon.stub().resolves({});
        syncthingMonitorHelpersMock.ensureStfolderExists.resolves('there');
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);
        forgetCalls();
        syncthingServiceMock.adjustConfigFolders.resetHistory();
        syncthingMonitorHelpersMock.hasStfolder.callsFake(async (dir) => !dir.endsWith('otherapp'));
        syncthingMonitorHelpersMock.ensureStfolderExists.resetHistory();
        syncthingMonitorHelpersMock.ensureStfolderExists.callsFake(async (dir) => (dir.endsWith('otherapp') ? 'made' : 'there'));
      };

      const GONE = { isSafe: false, isMounted: true, reason: 'phantom_index_empty_disk' };
      // as the record does once the finding is written
      const heldOnceFound = () => appsRuntimeStateMock.recordVolumeLostItsData.callsFake(async (id) => {
        appsRuntimeStateMock.dataHold.withArgs(id).resolves({ reason: 'volumeLostItsData', at: 1, scanned: false });
        return true;
      });

      it('is given it back and scanned where it receives, once its data is found', async () => {
        await loses('receiveonly');
        await clock.tickAsync(30000);

        expect(verified()).to.deep.equal(['otherapp']);
        sinon.assert.calledWith(syncthingFolderStateMachineMock.verifySendReceiveFolderSafety, 'otherapp');
        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
        expect(scanned()).to.deep.equal(['otherapp']);
      });

      it('is not given it back where it receives and its data is gone: its data is held first, and the marker comes back only then', async () => {
        await loses('receiveonly');
        heldOnceFound();
        syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').resolves(GONE);
        await clock.tickAsync(30000);

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp');
        expect(markersAsked().some((dir) => dir.endsWith('otherapp')), 'a marker asked for in the pass that found it').to.equal(false);
        expect(scanned()).to.deep.equal([]);

        // Held and receiving: it needs its marker to take the data back, and is not asked again what its volume holds.
        forgetCalls();
        await clock.tickAsync(30000);
        expect(verified(), 'verified again once held').to.deep.equal([]);
        expect(markersAsked().some((dir) => dir.endsWith('otherapp')), 'a marker asked for once held').to.equal(true);
        expect(scanned()).to.deep.equal(['otherapp']);
        sinon.assert.calledOnce(appsRuntimeStateMock.recordVolumeLostItsData);
      });

      it('is left without it where it receives while its data cannot be shown to be there, and is looked at on every pass', async () => {
        await loses('receiveonly');
        syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').resolves({ isSafe: true, isMounted: true, undecided: true });
        await clock.tickAsync(60000);

        expect(verified()).to.deep.equal(['otherapp', 'otherapp']);
        expect(markersAsked().some((dir) => dir.endsWith('otherapp')), 'a marker asked for').to.equal(false);
        expect(scanned()).to.deep.equal([]);
        expect(decided().includes('otherapp'), 'its sync state decided').to.equal(false);
        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
      });

      it('has its mount checked, and is not asked what its volume holds, where it receives and its volume is not mounted', async () => {
        await loses('receiveonly');
        volumeServiceMock.isPathMounted.callsFake(async (dir) => !dir.endsWith('otherapp'));
        volumeServiceMock.readMounts.resolves((dir) => !dir.endsWith('otherapp'));
        syncthingMonitorHelpersMock.ensureStfolderExists.callsFake(async (dir) => (dir.endsWith('otherapp') ? false : 'there'));
        try {
          await clock.tickAsync(30000);
        } finally {
          volumeServiceMock.isPathMounted.resetBehavior();
          volumeServiceMock.isPathMounted.resolves(true);
          volumeServiceMock.readMounts.reset();
          volumeServiceMock.readMounts.resolves(() => true);
        }

        sinon.assert.calledWith(syncthingFolderStateMachineMock.verifyFolderMountSafety, 'otherapp');
        sinon.assert.neverCalledWith(syncthingFolderStateMachineMock.verifySendReceiveFolderSafety, 'otherapp');
        expect(scanned()).to.deep.equal([]);
        sinon.assert.notCalled(appsRuntimeStateMock.recordVolumeLostItsData);
      });

      it('is left as it is where it receives while whether its data is held cannot be read', async () => {
        await loses('receiveonly');
        appsRuntimeStateMock.dataHold.withArgs('otherapp').rejects(new Error('database unavailable'));
        await clock.tickAsync(30000);

        expect(verified()).to.deep.equal([]);
        expect(markersAsked().some((dir) => dir.endsWith('otherapp')), 'a marker asked for').to.equal(false);
        expect(scanned()).to.deep.equal([]);
      });

      it('is given it back and scanned where it sends, once its data is found', async () => {
        await loses('sendreceive');
        await clock.tickAsync(30000);

        expect(verified()).to.deep.equal(['otherapp']);
        sinon.assert.calledWith(syncthingFolderStateMachineMock.verifySendReceiveFolderSafety, 'otherapp');
        expect(scanned()).to.deep.equal(['otherapp']);
        sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'patch', { type: 'receiveonly' }, 'otherapp');
      });

      it('is not given it back where it sends and its data is gone: its data is held, then its own index is dropped', async () => {
        await loses('sendreceive');
        heldOnceFound();
        syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').resolves(GONE);
        syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
        await clock.tickAsync(30000);

        sinon.assert.calledOnceWithExactly(appsRuntimeStateMock.recordVolumeLostItsData, 'otherapp');
        sinon.assert.callOrder(
          appsRuntimeStateMock.recordVolumeLostItsData,
          syncthingServiceMock.adjustConfigFolders.withArgs('delete', undefined, 'otherapp'),
          syncthingServiceMock.adjustConfigFolders.withArgs('put'),
        );
        expect(syncthingServiceMock.adjustConfigFolders.withArgs('put').firstCall.args[1]).to.deep.equal([{ id: 'otherapp', path: '/apps/otherapp', type: 'receiveonly', paused: false }]);
        sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'patch', { type: 'receiveonly' }, 'otherapp');
        sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'otherapp', 'stopped');
        expect(markersAsked().some((dir) => dir.endsWith('otherapp')), 'a marker asked for').to.equal(false);
        expect(scanned()).to.deep.equal([]);

        // It receives from then on, and what it lost comes back.
        folders('receiveonly');
        await clock.tickAsync(30000);
        expect(scanned()).to.deep.equal(['otherapp']);
      });

      it('is left without it where it sends while its data cannot be shown to be there, and is looked at on every pass', async () => {
        await loses('sendreceive');
        syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').resolves({ isSafe: true, isMounted: true, undecided: true });
        await clock.tickAsync(60000);

        expect(verified()).to.deep.equal(['otherapp', 'otherapp']);
        expect(markersAsked().some((dir) => dir.endsWith('otherapp')), 'a marker asked for').to.equal(false);
        expect(scanned()).to.deep.equal([]);
        expect(decided().includes('otherapp'), 'its sync state decided').to.equal(false);
        sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'patch', { type: 'receiveonly' }, 'otherapp');
      });

      it('is left without it by a pass that found the marker there when it looked', async () => {
        await loses('sendreceive');
        let looks = 0;
        syncthingMonitorHelpersMock.hasStfolder.callsFake(async (dir) => {
          if (!dir.endsWith('otherapp')) return true;
          looks += 1;
          return looks === 1;
        });
        await clock.tickAsync(30000);

        expect(verified(), 'the pass that looked too early').to.deep.equal([]);
        expect(scanned()).to.deep.equal([]);

        await clock.tickAsync(30000);
        expect(verified(), 'the next one').to.deep.equal(['otherapp']);
        expect(scanned()).to.deep.equal(['otherapp']);
      });

      it('is not scanned when syncthing does not hold it yet', async () => {
        syncthingServiceMock.scanFolder = sinon.stub().resolves({});
        syncthingMonitorHelpersMock.hasStfolder.resolves(false);
        syncthingMonitorHelpersMock.ensureStfolderExists.resolves('made');
        syncthingServiceMock.getConfigFolders.resolves([]);
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        expect(markersAsked(), 'canary: both markers made').to.have.lengthOf(2);
        expect(scanned()).to.deep.equal([]);
      });
    });

    describe('a folder whose volume is mounted again', () => {
      beforeEach(() => syncthingMonitorHelpersMock.ensureStfolderExists.resolves('there'));

      // a scan of the monitor's own is asked with no time limit
      const scanned = () => syncthingServiceMock.scanFolder.args.filter((args) => args.length === 1).map(([id]) => id);
      const stateOf = (state) => syncthingFolderStateMachineMock.getFolderSyncCompletion.withArgs('otherapp').resolves(state && { state });
      const folders = (type) => syncthingServiceMock.getConfigFolders.resolves([
        { id: 'heldapp', path: '/apps/heldapp', type: 'sendreceive' }, { id: 'otherapp', path: '/apps/otherapp', type },
      ]);
      // The first pass is over, and syncthing has the folder in error when the volume is back.
      const comesBack = async (type, state = 'error') => {
        folders(type);
        syncthingServiceMock.scanFolder = sinon.stub().resolves({});
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);
        expect(mountedAnew.ids(), 'fixture: nothing left from the start').to.deep.equal([]);
        forgetCalls();
        syncthingServiceMock.scanFolder.resetHistory();
        stateOf(state);
        mountedAnew.note('otherapp');
      };

      afterEach(() => {
        delete syncthingServiceMock.scanFolder;
      });

      it('is scanned once where it receives', async () => {
        await comesBack('receiveonly');
        await clock.tickAsync(60000);

        expect(scanned()).to.deep.equal(['otherapp']);
        expect(mountedAnew.ids()).to.deep.equal([]);
      });

      it('is left alone when syncthing does not have it in error', async () => {
        await comesBack('receiveonly', 'idle');
        await clock.tickAsync(30000);

        expect(scanned()).to.deep.equal([]);
        expect(mountedAnew.ids()).to.deep.equal([]);
      });

      it('is scanned where it sends once its data is found', async () => {
        await comesBack('sendreceive');
        await clock.tickAsync(30000);

        expect(verified()).to.deep.equal(['otherapp']);
        expect(scanned()).to.deep.equal(['otherapp']);
      });

      it('is not scanned where it sends while its data is not shown to be there, and is once it is', async () => {
        await comesBack('sendreceive');
        syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').resolves({ isSafe: true, isMounted: true, undecided: true });
        await clock.tickAsync(60000);
        expect(verified(), 'looked at on every pass').to.deep.equal(['otherapp', 'otherapp']);
        expect(scanned()).to.deep.equal([]);

        syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').resolves({ isSafe: true, isMounted: true });
        await clock.tickAsync(30000);
        expect(scanned()).to.deep.equal(['otherapp']);
      });

      it('is not scanned when it was turned to send while its state was read, its data not shown to be there', async () => {
        await comesBack('receiveonly');
        syncthingFolderStateMachineMock.getFolderSyncCompletion.withArgs('otherapp').callsFake(async () => {
          globalStateModule.promotedFolderIds.add('otherapp');
          return { state: 'error' };
        });
        await clock.tickAsync(30000);

        expect(syncthingFolderStateMachineMock.getFolderSyncCompletion.calledWith('otherapp'), 'canary: its state was read').to.equal(true);
        expect(scanned()).to.deep.equal([]);
        expect(mountedAnew.ids()).to.deep.equal(['otherapp']);
      });

      it('is not scanned when it has been brought up alone to have its own index read: it is halted on purpose', async () => {
        await comesBack('receiveonly');
        const usual = await syncthingServiceMock.getConfigFolders();
        syncthingFolderStateMachineMock.getFolderSyncCompletion.withArgs('otherapp').callsFake(async () => {
          syncthingServiceMock.getConfigFolders.resolves(usual.map((folder) => (
            folder.id === 'otherapp' ? { ...folder, markerName: '.stfolder/own-index-read/receiveonly' } : folder)));
          return { state: 'error' };
        });
        await clock.tickAsync(30000);

        expect(syncthingFolderStateMachineMock.getFolderSyncCompletion.calledWith('otherapp'), 'canary: its state was read').to.equal(true);
        expect(scanned()).to.deep.equal([]);
        expect(mountedAnew.ids()).to.deep.equal(['otherapp']);
      });

      it('is not scanned while syncthing does not say how it holds the folder', async () => {
        await comesBack('receiveonly');
        syncthingFolderStateMachineMock.getFolderSyncCompletion.withArgs('otherapp').callsFake(async () => {
          syncthingServiceMock.getConfigFolders.rejects(new Error('socket hang up'));
          return { state: 'error' };
        });
        await clock.tickAsync(30000);

        expect(scanned()).to.deep.equal([]);
        expect(mountedAnew.ids()).to.deep.equal(['otherapp']);
      });

      it('is not scanned where it sends and its data is gone', async () => {
        await comesBack('sendreceive');
        syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.withArgs('otherapp').resolves({ isSafe: false, isMounted: true, reason: 'phantom_index_empty_disk' });
        await clock.tickAsync(30000);

        expect(scanned()).to.deep.equal([]);
        expect(mountedAnew.ids()).to.deep.equal(['otherapp']);
      });

      it('is asked for again on the next pass when syncthing did not answer, and not while it has yet to', async () => {
        await comesBack('receiveonly');
        let fail;
        syncthingServiceMock.scanFolder.withArgs('otherapp').onFirstCall().returns(new Promise((_resolve, reject) => { fail = reject; }));
        syncthingServiceMock.scanFolder.withArgs('otherapp').resolves({});
        await clock.tickAsync(60000);
        expect(scanned(), 'while the first is unanswered').to.deep.equal(['otherapp']);

        fail(new Error('socket hang up'));
        await clock.tickAsync(30000);
        expect(scanned()).to.deep.equal(['otherapp', 'otherapp']);
        expect(mountedAnew.ids()).to.deep.equal([]);
      });

      it('waits for a pass that can read its state, and for the operation that has its app', async () => {
        await comesBack('receiveonly', null);
        await clock.tickAsync(30000);
        expect(mountedAnew.ids(), 'unread').to.deep.equal(['otherapp']);

        stateOf('error');
        const backup = operationRegistry.acquire('otherapp', 'backup', 'test');
        await clock.tickAsync(30000);
        expect(scanned(), 'under an operation').to.deep.equal([]);

        operationRegistry.release('otherapp', backup);
        await clock.tickAsync(30000);
        expect(scanned()).to.deep.equal(['otherapp']);
      });

      it('is looked at after a start of FluxOS too, which hears nothing of what syncthing saw meanwhile', async () => {
        folders('receiveonly');
        syncthingServiceMock.scanFolder = sinon.stub().resolves({});
        stateOf('error');
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        expect(scanned()).to.deep.equal(['otherapp']);
      });

      it('is forgotten when syncthing has no such folder', async () => {
        await comesBack('receiveonly');
        mountedAnew.note('unsyncedapp');
        await clock.tickAsync(30000);

        expect(scanned()).to.deep.equal(['otherapp']);
        expect(mountedAnew.ids()).to.deep.equal([]);
      });
    });

    it('verifies nothing on a later pass once every component has its verdict', async () => {
      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);
      expect(verified()).to.have.members(['heldapp', 'otherapp']);

      forgetCalls();
      await clock.tickAsync(30000);

      expect(verified()).to.deep.equal([]);
    });

    it('owes nothing to an app installed after the first pass', async () => {
      mockInstalledAppsFn.resolves({ status: 'success', data: [other] });
      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      mockInstalledAppsFn.resolves({ status: 'success', data: [held, other] });
      forgetCalls();
      await clock.tickAsync(30000);

      expect(verified()).to.deep.equal([]);
      expect(decided()).to.have.members(['heldapp', 'otherapp']);
    });

    it('owes nothing to an app removed before its check', async () => {
      operationRegistry.acquire('heldapp', 'remove', 'test');
      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);
      expect(mountCheckOwed.owedIds()).to.deep.equal(['heldapp']);

      mockInstalledAppsFn.resolves({ status: 'success', data: [other] });
      await clock.tickAsync(30000);

      expect(mountCheckOwed.owedIds()).to.deep.equal([]);
    });
  });

  describe('holds a busy app out of the config write', () => {
    const syncingApp = { name: 'testapp', version: 3, containerData: 'g:/appdata' };
    // Bound while this file loads, which is when the module under test bound its
    // own. A suite that clears the require cache later makes a run-time require
    // here a DIFFERENT singleton from the one the monitor writes to.
    // eslint-disable-next-line global-require
    const globalState = require('../../ZelBack/src/services/utils/globalState');

    function writesAFolder() {
      syncthingMonitorHelpersMock.buildDeviceConfiguration.callsFake(async () => []);
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingMonitorHelpersMock.folderNeedsUpdate.returns(true);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingServiceMock.getConfigFolders.resolves([]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
    }

    it('does not un-pause a folder whose app went busy after its turn in the loop', async () => {
      // The loop skips an app already busy, but one that STARTS a backup mid-pass
      // was processed as free and its folder - which the pass writes with
      // paused:false - is in the batch. The write re-reads the busy set and holds
      // that folder back, so the pass never un-pauses the hold the backup just took.
      writesAFolder();
      // becomes busy DURING processing, after the loop-skip already let it through
      syncthingMonitorHelpersMock.buildDeviceConfiguration.callsFake(async () => {
        operationRegistry.acquire('testapp', 'backup', 'test');
        return [];
      });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'put', sinon.match.array);
    });

    it('holds back the folder of an app an install takes during the pass', async () => {
      writesAFolder();
      syncthingMonitorHelpersMock.buildDeviceConfiguration.callsFake(async () => {
        operationRegistry.acquire('testapp', 'install', 'test');
        return [];
      });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'put', sinon.match.array);
    });

    it('passes over an app an operation holds, and writes the folders of the others', async () => {
      writesAFolder();
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [syncingApp, { name: 'otherapp', version: 3, containerData: 'g:/appdata' }],
      });
      operationRegistry.acquire('testapp', 'install', 'test');
      const publish = sinon.spy(eventBus, 'publish');

      try {
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);
      } finally {
        publish.restore();
      }

      const put = syncthingServiceMock.adjustConfigFolders.getCalls()
        .find((c) => c.args[0] === 'put' && Array.isArray(c.args[1]));
      expect(put, 'no folder was written while another app was held').to.not.equal(undefined);
      expect(put.args[1].map((f) => f.id)).to.deep.equal(['otherapp']);
      // passed over in the loop, so there is nothing of it for the write to hold back
      const passComplete = publish.getCalls().find((c) => c.args[0] === 'syncthing:passComplete');
      expect(passComplete.args[1].heldForBusy).to.deep.equal([]);
    });

    // The pass decides from what it read when it began. An operation that took the
    // app after that, and has ended, left the reading false.
    it('passes over an app whose operation, running when the pass began, ended during it', async () => {
      writesAFolder();
      const redeploy = operationRegistry.acquire('testapp', 'redeploy', 'test');
      mockInstalledAppsFn.callsFake(async () => {
        operationRegistry.release('testapp', redeploy);
        return { status: 'success', data: [syncingApp, { name: 'otherapp', version: 3, containerData: 'g:/appdata' }] };
      });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      const asked = syncthingFolderStateMachineMock.manageFolderSyncState.getCalls().map((call) => call.args[0].appId);
      expect(asked, 'the folders the pass decided').to.deep.equal(['otherapp']);
    });

    describe('an app an operation took and released after the pass began', () => {
      const redeployedMeanwhile = (apps) => async () => {
        operationRegistry.release('testapp', operationRegistry.acquire('testapp', 'redeploy', 'test'));
        return { status: 'success', data: apps };
      };

      it('is passed over, and the folders of the others are written', async () => {
        writesAFolder();
        mockInstalledAppsFn.callsFake(redeployedMeanwhile([syncingApp, { name: 'otherapp', version: 3, containerData: 'g:/appdata' }]));

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        const asked = syncthingFolderStateMachineMock.manageFolderSyncState.getCalls().map((call) => call.args[0].appId);
        expect(asked, 'the folders the pass decided').to.deep.equal(['otherapp']);
        const put = syncthingServiceMock.adjustConfigFolders.getCalls().find((c) => c.args[0] === 'put' && Array.isArray(c.args[1]));
        expect(put.args[1].map((f) => f.id)).to.deep.equal(['otherapp']);
      });

      it('has its folder told to peers as it was last told, whatever the pass read of it', async () => {
        writesAFolder();
        mockInstalledAppsFn.callsFake(redeployedMeanwhile([syncingApp, { name: 'otherapp', version: 3, containerData: 'g:/appdata' }]));
        syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }, { id: 'otherapp', type: 'sendreceive' }]);
        const savedWritable = globalState.promotedFolderIds;
        globalState.promotedFolderIds = new Set();
        let told;
        syncthingMonitorHelpersMock.buildDeviceConfiguration.callsFake(async () => {
          told = [...globalState.promotedFolderIds];
          return [];
        });

        try {
          monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
          await clock.tickAsync(100);
        } finally {
          globalState.promotedFolderIds = savedWritable;
        }

        expect(told, 'the folders told as sending once the pass had read syncthing').to.deep.equal(['otherapp']);
      });
    });

    it('removes an app whose folder cannot take its data once its work on the app has ended', async () => {
      writesAFolder();
      syncthingFolderStateMachineMock.manageFolderSyncState.resolves({
        syncthingFolder: { type: 'receiveonly' }, cache: { restarted: true }, cannotSync: true,
      });
      // A removal waits for a pass in flight on its app, so one sent from inside the pass would never run.
      let removed;
      appUninstallerMock.removeAppLocally.callsFake(async (appName) => {
        removed = await operationRegistry.submit(appName, 'remove', async () => 'removed');
      });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.calledOnceWithExactly(appUninstallerMock.removeAppLocally, 'testapp', null, true, false, true);
      expect(removed, 'the removal ran').to.equal('removed');
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'put', sinon.match.array);
    });

    it('writes the folder normally when its app is not busy', async () => {
      // The control: the guard drops a busy app's folder and nothing else.
      writesAFolder();

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      const put = syncthingServiceMock.adjustConfigFolders.getCalls()
        .find((c) => c.args[0] === 'put' && Array.isArray(c.args[1]));
      expect(put, 'the folder is written when the app is free').to.not.equal(undefined);
      expect(put.args[1].map((f) => f.id)).to.include('testapp');
    });

    // What a folder holds that the cluster's index does not is a receive-only
    // question. Promotion answers it - everything this node holds is published
    // from here - so the claim stops being true as the write lands, which is
    // where promotedFolderIds is reconciled for the same reason.
    it('withdraws the published holding of a folder it promotes', async () => {
      writesAFolder();
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('r');
      globalState.folderStates.set('testapp', { state: 'measured', bytes: 5821604997, newestModified: 200 });
      globalState.folderStates.set('untouchedapp', { state: 'measured', bytes: 4096, newestModified: 100 });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      const put = syncthingServiceMock.adjustConfigFolders.getCalls()
        .find((c) => c.args[0] === 'put' && Array.isArray(c.args[1]));
      expect(put, 'nothing was written, so this asserts nothing').to.not.equal(undefined);
      expect(put.args[1].find((f) => f.id === 'testapp')?.type).to.equal('sendreceive');

      expect(globalState.folderStates.get('testapp'), 'a promoted folder still claims receive-only holdings').to.deep.equal({ state: 'noClaim' });
      // A folder this pass did not promote keeps its claim: the withdrawal is scoped
      // to what changed, not a clear of everything the node has answered for.
      expect(globalState.folderStates.get('untouchedapp')).to.include({ state: 'measured' });
    });

    // The election reads a folder as ready to start once it is writable, so a
    // harness suite waits on this to know a holder became eligible.
    describe('the folder becoming writable', () => {
      // eslint-disable-next-line global-require
      const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
      let publish;

      beforeEach(() => {
        publish = sinon.stub(fluxEventBus, 'publish');
      });

      afterEach(() => {
        publish.restore();
      });

      const writtenAs = () => syncthingServiceMock.adjustConfigFolders.getCalls()
        .find((c) => c.args[0] === 'put' && Array.isArray(c.args[1]))
        ?.args[1].find((f) => f.id === 'testapp')?.type;

      it('publishes it when the write turns a folder writable', async () => {
        writesAFolder();
        syncthingMonitorHelpersMock.getContainerDataFlags.returns('r');

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        expect(writtenAs(), 'the folder was not written sendreceive, so this asserts nothing').to.equal('sendreceive');
        sinon.assert.calledOnceWithExactly(publish.withArgs('syncthing:folderWritable'), 'syncthing:folderWritable', { folder: 'testapp' });
      });

      it('publishes it once for a folder a write turned writable since the last pass', async () => {
        writesAFolder();
        syncthingMonitorHelpersMock.getContainerDataFlags.returns('r');
        syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
        const savedWritable = globalState.promotedFolderIds;
        globalState.promotedFolderIds = new Set();

        try {
          monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
          await clock.tickAsync(100);
        } finally {
          globalState.promotedFolderIds = savedWritable;
        }

        sinon.assert.calledOnceWithExactly(publish.withArgs('syncthing:folderWritable'), 'syncthing:folderWritable', { folder: 'testapp' });
      });

      it('does not publish it for a folder that was already writable', async () => {
        writesAFolder();
        syncthingMonitorHelpersMock.getContainerDataFlags.returns('r');
        syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        expect(writtenAs(), 'the folder was not rewritten, so this asserts nothing').to.equal('sendreceive');
        sinon.assert.neverCalledWith(publish, 'syncthing:folderWritable');
      });
    });

    // A g: folder's type is its primary role's: the monitor names one only to
    // create the folder, and otherwise changes only the fields it owns.
    // The returning-primary decision tells "no other holder" from "the records
    // could not be read"; the read it is handed must not collapse the two.
    it('hands the state machine a location read that fails when the records cannot be read', async () => {
      writesAFolder();
      // read once for the folder's devices, then unreadable for the state machine
      dbHelperMock.findInDatabase.onFirstCall().resolves([]);
      dbHelperMock.findInDatabase.rejects(new Error('database unavailable'));

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      const params = syncthingFolderStateMachineMock.manageFolderSyncState.firstCall?.args[0];
      expect(params, 'the state machine was not reached, so this asserts nothing').to.not.equal(undefined);
      expect(await params.appLocation('testapp'), 'the tolerant read').to.deep.equal([]);
      let failure = null;
      await params.readAppLocation('testapp').catch((error) => { failure = error; });
      expect(failure?.message).to.equal('database unavailable');
    });

    // The state machine seeds an app's g: folders on one node, so each is told
    // the folders of the app's other g: components; a folder of any other
    // component is told none.
    it('hands each g: folder the folders of the app\'s other g: components', async () => {
      writesAFolder();
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{
          name: 'twin',
          version: 7,
          compose: [
            { name: 'db', containerData: 'g:/data' },
            { name: 'cache', containerData: 'r:/cache' },
            { name: 'web', containerData: 'g:/srv' },
          ],
        }],
      });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      const siblings = Object.fromEntries(syncthingFolderStateMachineMock.manageFolderSyncState.getCalls()
        .map((call) => [call.args[0].appId, call.args[0].electedSiblings]));
      expect(siblings).to.deep.equal({ db_twin: ['web_twin'], cache_twin: [], web_twin: ['db_twin'] });
    });

    describe('the type of a g: folder', () => {
      const folderCalls = () => syncthingServiceMock.adjustConfigFolders.getCalls()
        .filter((c) => c.args[0] === 'put' || c.args[0] === 'patch');

      it('creates the folder receiving', async () => {
        writesAFolder();

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        const [put] = folderCalls();
        expect(put?.args[0], 'the folder was not created, so this asserts nothing').to.equal('put');
        expect(put.args[1].find((f) => f.id === 'testapp').type).to.equal('receiveonly');
      });

      it('changes an existing folder without sending a type, whatever type the pass read', async () => {
        writesAFolder();
        // The pass reads the folder receiving; the role makes it send before the
        // pass writes. Nothing the pass sends may carry the type it read.
        syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'receiveonly' }]);
        syncthingFolderStateMachineMock.manageFolderSyncState.resolves({
          syncthingFolder: { id: 'testapp', devices: [{ deviceID: 'PEER' }], type: 'receiveonly' },
          cache: null,
        });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        const calls = folderCalls();
        expect(calls.map((c) => c.args[0]), 'the folder was not written, so this asserts nothing').to.deep.equal(['patch']);
        const [, fields, folderId] = calls[0].args;
        expect(folderId).to.equal('testapp');
        expect(fields.devices).to.deep.equal([{ deviceID: 'PEER' }]);
        expect(fields).to.not.have.property('type');
      });
    });

    // A type written after the pass read the folder list is what syncthing
    // holds, and what peers are told.
    describe('the folders it tells peers are writable', () => {
      it('counts a folder the role made writable after the pass read it', async () => {
        writesAFolder();
        syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'receiveonly' }]);
        syncthingServiceMock.getConfigFolders.onFirstCall().callsFake(async () => {
          await syncthingFolderWrites.patchFolder('testapp', { type: 'sendreceive' });
          return [{ id: 'testapp', type: 'receiveonly' }];
        });

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        expect(globalState.promotedFolderIds?.has('testapp')).to.equal(true);
      });

      it('publishes what the read shows when nothing was written since', async () => {
        writesAFolder();
        syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        expect([...globalState.promotedFolderIds]).to.deep.equal(['testapp']);
      });
    });

    // A single-writer standby stays receiveonly, so readiness, not the folder
    // type, is when the election first reads it as eligible to take over.
    describe('a holder becoming ready', () => {
      // eslint-disable-next-line global-require
      const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
      let publish;

      beforeEach(() => {
        publish = sinon.stub(fluxEventBus, 'publish');
        sharedVolumesMock.recheckContainersSharing.resetHistory();
      });

      afterEach(() => {
        publish.restore();
      });

      const passReturns = (restarted) => syncthingFolderStateMachineMock.manageFolderSyncState.resolves({
        syncthingFolder: { type: 'receiveonly' },
        cache: { restarted, numberOfExecutions: 1 },
      });

      it('publishes it on the pass that makes the holder ready', async () => {
        writesAFolder();
        passReturns(true);

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        expect(mockState.receiveOnlySyncthingAppsCache.get('testapp')?.restarted, 'the pass never stored the entry').to.equal(true);
        sinon.assert.calledOnceWithExactly(publish.withArgs('syncthing:folderReady'), 'syncthing:folderReady', { folder: 'testapp' });
        // what waits for the volume to catch up starts from here
        sinon.assert.calledOnceWithExactly(sharedVolumesMock.recheckContainersSharing, 'testapp');
      });

      it('does not publish it for a holder that was already ready', async () => {
        writesAFolder();
        mockState.receiveOnlySyncthingAppsCache.set('testapp', { restarted: true, numberOfExecutions: 1 });
        passReturns(true);

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.called(syncthingFolderStateMachineMock.manageFolderSyncState);
        sinon.assert.neverCalledWith(publish, 'syncthing:folderReady');
      });

      it('does not publish it while the holder is not ready', async () => {
        writesAFolder();
        passReturns(false);

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.called(syncthingFolderStateMachineMock.manageFolderSyncState);
        sinon.assert.neverCalledWith(publish, 'syncthing:folderReady');
        sinon.assert.neverCalledWith(publish, 'syncthing:folderNotReady');
        sinon.assert.notCalled(sharedVolumesMock.recheckContainersSharing);
      });

      it('publishes that it is not ready on the pass that takes a ready holder out of ready', async () => {
        writesAFolder();
        mockState.receiveOnlySyncthingAppsCache.set('testapp', { restarted: true, numberOfExecutions: 1 });
        passReturns(false);

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        expect(mockState.receiveOnlySyncthingAppsCache.get('testapp')?.restarted, 'the pass never stored the entry').to.equal(false);
        sinon.assert.calledOnceWithExactly(publish.withArgs('syncthing:folderNotReady'), 'syncthing:folderNotReady', { folder: 'testapp' });
        sinon.assert.neverCalledWith(publish, 'syncthing:folderReady');
      });

      it('does not publish that it is not ready for a holder that stays ready', async () => {
        writesAFolder();
        mockState.receiveOnlySyncthingAppsCache.set('testapp', { restarted: true, numberOfExecutions: 1 });
        passReturns(true);

        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.called(syncthingFolderStateMachineMock.manageFolderSyncState);
        sinon.assert.neverCalledWith(publish, 'syncthing:folderNotReady');
      });
    });
  });

  describe('ignore-policy convergence', () => {
    const syncingApp = { name: 'testapp', version: 3, containerData: 'g:/appdata' };

    it('converges the ignores of every folder it replicates, by folder id, each pass', async () => {
      // syncthing owns .stignore; the converge sets the patterns through its API
      // by folder id. The monitor pass is the one place every replicated folder
      // is visited with its mount verified and its config known.
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.calledWithExactly(syncthingIgnorePolicyMock.ensureStignoreCovers, 'testapp', [], ['appdata']);
    });

    it('carries the ml: directories of the spec it is converging', async () => {
      // The exclusion is derived from the spec here, at the one place that holds both
      // the folder id and the containerData it came from, so every node computes the
      // same patterns from the same message rather than from its own disk.
      const localMountApp = { name: 'testapp', version: 3, containerData: 'g:/appdata|ml:game:/srv/game' };
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      mockInstalledAppsFn.resolves({ status: 'success', data: [localMountApp] });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.calledWithExactly(syncthingIgnorePolicyMock.ensureStignoreCovers, 'testapp', ['game'], ['appdata']);
    });

    it('does not converge a folder syncthing does not yet know, so the API is never asked for an unknown folder', async () => {
      // A fresh install whose folder is not yet configured: the creation-time
      // write already seeded its .stignore, so skipping is correct. Converging
      // via the API would only draw an error.
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingServiceMock.getConfigFolders.resolves([]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.notCalled(syncthingIgnorePolicyMock.ensureStignoreCovers);
    });

    it('does not touch the ignore file of a folder whose volume is not mounted', async () => {
      // The same mount-safety rule as the marker: a write on the bare
      // directory lands on the host filesystem, not in the volume.
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingMonitorHelpersMock.ensureStfolderExists.resolves(false);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.notCalled(syncthingIgnorePolicyMock.ensureStignoreCovers);
    });

    it('counts each pass that skips a folder whose volume is not mounted', async () => {
      const count = sinon.spy(eventBus, 'count');
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingMonitorHelpersMock.ensureStfolderExists.resolves(false);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      try {
        monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
        await clock.tickAsync(100);

        sinon.assert.calledWith(count, 'syncthing:folderPass', 'testapp', 'volumeNotMounted');
      } finally {
        count.restore();
      }
    });
  });

  // A syncthing folder is swept because no installed component owns it - never
  // because a pass failed to reach the component that owns it. Deleting a live
  // folder drops syncthing's whole record of the app: the index, the peer
  // devices and, on the next pass, any mount-safety demotion standing on it.
  describe('a peer no location names any more', () => {
    // The peer's device is configured; `peerInFolder` is whether syncthing's
    // folder still lists it, as it does until a folder write takes it out.
    function folderSharedWithPeer({ peerInFolder = false } = {}) {
      syncthingMonitorHelpersMock.buildDeviceConfiguration.callsFake(async () => [{ deviceID: 'DEVICE-ID' }]);
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      mockInstalledAppsFn.resolves({ status: 'success', data: [{ name: 'testapp', version: 3, containerData: 'g:/appdata' }] });
      syncthingServiceMock.getConfigFolders.resolves([
        { id: 'testapp', type: 'receiveonly', devices: [{ deviceID: 'DEVICE-ID' }, ...(peerInFolder ? [{ deviceID: 'PEER-DEVICE' }] : [])] },
      ]);
      syncthingServiceMock.getConfigDevices.resolves([{ deviceID: 'PEER-DEVICE' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });
      syncthingServiceMock.adjustConfigDevices.resolves({ status: 'success', data: {} });
    }

    afterEach(() => {
      syncthingServiceMock.getDbCompletion.reset();
      syncthingServiceMock.getDbCompletion.resolves({ remoteState: 'notSharing' });
      syncthingServiceMock.getDeviceStats.reset();
      syncthingServiceMock.getDeviceStats.resolves({});
    });

    // A node whose FluxOS has stopped answering stops announcing while its
    // syncthing and its app carry on; once its location expires its writes reach
    // no holder through this one.
    it('removes its device though it is connected, once no folder lists it', async () => {
      folderSharedWithPeer();
      syncthingServiceMock.getDbCompletion.withArgs({ folder: 'testapp', device: 'PEER-DEVICE' }).resolves({ remoteState: 'valid' });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.calledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'PEER-DEVICE');
    });

    // Syncthing drops a deleted device from every folder that lists it, outside
    // the folder's writes, which a revert of a standby's changes holds off.
    it('keeps its device while a folder still lists it', async () => {
      folderSharedWithPeer({ peerInFolder: true });
      syncthingServiceMock.getDbCompletion.withArgs({ folder: 'testapp', device: 'PEER-DEVICE' }).resolves({ remoteState: 'valid' });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.calledOnce(syncthingServiceMock.getDeviceStats);
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'PEER-DEVICE');
    });

    it('keeps its device while a folder this pass deletes still lists it', async () => {
      folderSharedWithPeer();
      syncthingServiceMock.getConfigFolders.resolves([
        { id: 'testapp', type: 'receiveonly', devices: [{ deviceID: 'DEVICE-ID' }] },
        { id: 'goneapp', type: 'receiveonly', devices: [{ deviceID: 'DEVICE-ID' }, { deviceID: 'PEER-DEVICE' }] },
      ]);

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'goneapp');
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'PEER-DEVICE');
    });

    // Its connection record is what proves it gone to a standby that remembers it as
    // the app's primary.
    it('keeps the entry of a device it dropped while syncthing saw it within a day', async () => {
      folderSharedWithPeer();
      syncthingServiceMock.getDeviceStats.resolves({ 'PEER-DEVICE': { lastSeen: new Date(Date.now() - 60 * 60 * 1000).toISOString() } });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'PEER-DEVICE');
    });

    it('removes a device seen within a day when another device holds its name', async () => {
      folderSharedWithPeer();
      syncthingServiceMock.getConfigDevices.resolves([
        { deviceID: 'PEER-DEVICE', name: '10.0.0.2:16127' },
        { deviceID: 'STALE-DEVICE', name: '10.0.0.2:16127' },
      ]);
      const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      syncthingServiceMock.getDeviceStats.resolves({ 'PEER-DEVICE': { lastSeen: recent }, 'STALE-DEVICE': { lastSeen: recent } });

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.calledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'STALE-DEVICE');
    });

    it('removes no device while when each was last seen cannot be read', async () => {
      folderSharedWithPeer();
      syncthingServiceMock.getDeviceStats.rejects(new Error('connect ECONNREFUSED'));

      monitorControl = syncthingMonitor.syncthingApps(mockState, mockInstalledAppsFn, mockGetGlobalStateFn);
      await clock.tickAsync(100);

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'PEER-DEVICE');
    });
  });

  describe('unused-folder cleanup', () => {
    const syncingApp = { name: 'testapp', version: 3, containerData: 'g:/appdata' };

    // the primary mount carries a g: flag, so the component owns its folder
    function primaryMountSyncs() {
      syncthingMonitorHelpersMock.getContainerDataFlags.returns('g');
      syncthingMonitorHelpersMock.requiresSyncing.returns(true);
    }

    async function runOnePass() {
      syncthingServiceMock.getDeviceId.resolves('DEVICE-ID');
      fluxNetworkHelperMock.getLocalSocketAddress.resolves('10.0.0.1:16127');
      monitorControl = syncthingMonitor.syncthingApps(
        mockState,
        mockInstalledAppsFn,
        mockGetGlobalStateFn,
      );
      await clock.tickAsync(100);
    }

    it('keeps the folder of a component skipped for an unmounted volume', async () => {
      // the mount-safety early return in processContainerData leaves the
      // component unprocessed for the cycle - it fires one pass after every
      // successful demotion, and the folder it belongs to is still owned
      primaryMountSyncs();
      syncthingMonitorHelpersMock.ensureStfolderExists.resolves(false);
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      await runOnePass();

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'testapp');
    });

    it('leaves the folder and its peers alone when the app\'s locations cannot be read', async () => {
      // Read as "no locations", the folder would be pushed shared with this node
      // alone and every peer device it had removed - a primary would stop
      // replicating to its standbys for as long as the read failed.
      primaryMountSyncs();
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      dbHelperMock.findInDatabase.rejects(new Error('connection timed out'));
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive', devices: [{ deviceID: 'DEVICE-ID' }, { deviceID: 'PEER-ID' }] }]);
      syncthingServiceMock.getConfigDevices.resolves([{ deviceID: 'PEER-ID', name: '10.0.0.2:16127' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      await runOnePass();

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigDevices, 'delete', undefined, 'PEER-ID');
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'testapp');
      expect(syncthingFolderStateMachineMock.manageFolderSyncState.called, 'the folder was configured without its locations').to.be.false;
    });

    it('keeps the folder of a component the state machine defers on first encounter', async () => {
      // the first-encounter deferral is a "look again next pass", not a verdict
      // that the folder should not exist
      primaryMountSyncs();
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingFolderStateMachineMock.manageFolderSyncState.resolves({
        syncthingFolder: { id: 'testapp', type: 'sendreceive' },
        cache: { firstEncounterSkipped: true },
        skipProcessing: true,
      });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      await runOnePass();

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'testapp');
    });

    it('deletes nothing when an enterprise spec cannot be decrypted', async () => {
      // An app whose spec cannot be read says nothing about which folders it
      // owns, so its folders must not be swept - but the rest of the pass has
      // no reason to stop.
      primaryMountSyncs();
      const entapp = {
        name: 'entapp', version: 8, enterprise: 'ENCRYPTED-BLOB', compose: [],
      };
      appQueryServiceMock.decryptEnterpriseApps.callsFake(async (apps) => ({
        readable: apps.filter((app) => app !== entapp),
        unreadable: apps.filter((app) => app === entapp),
        inPlace: apps,
      }));
      mockInstalledAppsFn.resolves({ status: 'success', data: [entapp] });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'fluxweb_entapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      await runOnePass();

      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete');
    });

    it('sweeps an unowned folder while protecting one whose app could not be decrypted', async () => {
      // one opaque app costs its own folders' sweep and nothing else
      primaryMountSyncs();
      const entapp = {
        name: 'entapp', version: 8, enterprise: 'ENCRYPTED-BLOB', compose: [],
      };
      appQueryServiceMock.decryptEnterpriseApps.callsFake(async (apps) => ({
        readable: apps.filter((app) => app !== entapp),
        unreadable: apps.filter((app) => app === entapp),
        inPlace: apps,
      }));
      mockInstalledAppsFn.resolves({ status: 'success', data: [entapp] });
      syncthingServiceMock.getConfigFolders.resolves([
        { id: 'fluxweb_entapp', type: 'sendreceive' },
        { id: 'fluxweb_goneapp', type: 'sendreceive' },
      ]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      await runOnePass();

      const deletions = syncthingServiceMock.adjustConfigFolders.getCalls()
        .filter((call) => call.args[0] === 'delete')
        .map((call) => call.args[2]);
      expect(deletions).to.include('fluxweb_goneapp');
      expect(deletions).to.not.include('fluxweb_entapp');
    });

    it('raises the designation only after the folder batch is applied', async () => {
      // The state machine records intent; the flag masterSlaveApps starts
      // containers on becomes true when the promotion reaches syncthing, not
      // when it is decided - raised earlier, a primary starts against a
      // folder that is still receiveonly for as long as the apply takes.
      primaryMountSyncs();
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingFolderStateMachineMock.manageFolderSyncState.resolves({
        syncthingFolder: { id: 'testapp', type: 'sendreceive' },
        cache: { designationPending: true },
      });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'receiveonly' }]);
      syncthingMonitorHelpersMock.folderNeedsUpdate.returns(true);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      await runOnePass();

      const cache = mockState.receiveOnlySyncthingAppsCache.get('testapp');
      expect(cache.designatedLeader).to.be.true;
      expect(cache.designationPending).to.not.equal(true);
    });

    it('keeps the designation as intent when the apply fails, so the retry raises it', async () => {
      primaryMountSyncs();
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingFolderStateMachineMock.manageFolderSyncState.resolves({
        syncthingFolder: { id: 'testapp', type: 'sendreceive' },
        cache: { designationPending: true },
      });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'receiveonly' }]);
      syncthingMonitorHelpersMock.folderNeedsUpdate.returns(true);
      syncthingServiceMock.adjustConfigFolders
        .withArgs('put', sinon.match.any).resolves({ status: 'error', data: { message: 'apply failed' } });

      await runOnePass();

      const cache = mockState.receiveOnlySyncthingAppsCache.get('testapp');
      expect(cache.designationPending).to.be.true;
      expect(cache.designatedLeader).to.not.equal(true);
    });

    it('keeps a safety flag standing when its folder belongs to an app it cannot decrypt', async () => {
      // A flag is resolved when no installed app carries its folder - the
      // uninstall already removed whatever it protected. An unreadable app
      // carries nothing either, but for a reason that says nothing about the
      // folder, so resolving there drops a live protection.
      primaryMountSyncs();
      const entapp = {
        name: 'entapp', version: 8, enterprise: 'ENCRYPTED-BLOB', compose: [],
      };
      appQueryServiceMock.decryptEnterpriseApps.callsFake(async (apps) => ({
        readable: apps.filter((app) => app !== entapp),
        unreadable: apps.filter((app) => app === entapp),
        inPlace: apps,
      }));
      mockInstalledAppsFn.resolves({ status: 'success', data: [entapp] });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['fluxweb_entapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'unmounted_with_content' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'error', data: { code: 'ERR_BAD_REQUEST', name: 'AxiosError', message: 'Request failed with status code 404' } });

      await runOnePass();

      sinon.assert.neverCalledWith(syncthingEventsConsumerMock.resolveMountVerify, 'fluxweb_entapp');
    });

    it('holds the container and keeps the flag when syncthing refuses to demote a folder it has', async () => {
      // A 4xx is any refusal, such as a wrong API key: the folder still sends.
      primaryMountSyncs();
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      syncthingFolderStateMachineMock.verifySendReceiveFolderSafety.resolves({ isSafe: false, isMounted: false, reason: 'unmounted_with_content' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'error', data: { code: 'ERR_BAD_REQUEST', name: 'AxiosError', message: 'Request failed with status code 403' } });

      await runOnePass();

      sinon.assert.notCalled(syncthingEventsConsumerMock.resolveMountVerify);
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'testapp', 'stopped');
    });

    it('holds the container and ends the check when syncthing has no folder for a component that syncs', async () => {
      // Nothing of it is sent. The folder is made again, receiving, once the volume mounts.
      primaryMountSyncs();
      syncthingServiceMock.getConfigFolders.resolves([]);
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingEventsConsumerMock.mountVerifyPendingIds.returns(['testapp']);
      syncthingFolderStateMachineMock.verifyFolderMountSafety.resolves({ isSafe: false, isMounted: false, reason: 'unmounted_with_content' });
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'error', data: { code: 'ERR_BAD_REQUEST', name: 'AxiosError', message: 'Request failed with status code 404' } });

      await runOnePass();

      sinon.assert.calledWithExactly(syncthingEventsConsumerMock.resolveMountVerify, 'testapp');
      sinon.assert.calledWith(appReconcilerMock.setControllerDesired, 'testapp', 'stopped');
    });

    it('deletes the folder of an installed component that no longer syncs', async () => {
      // dropping the g:/r:/s: flag from the primary mount is how an operator
      // retires a folder - the stale folder must go
      mockInstalledAppsFn.resolves({
        status: 'success',
        data: [{ name: 'testapp', version: 3, containerData: '/appdata' }],
      });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      await runOnePass();

      sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'testapp');
    });

    it('deletes the folder of an app that is no longer installed', async () => {
      primaryMountSyncs();
      mockInstalledAppsFn.resolves({ status: 'success', data: [] });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'ghostapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      await runOnePass();

      sinon.assert.calledWithExactly(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'ghostapp');
    });

    it('keeps the folder of an app under backup, and of one under restore', async () => {
      // Neither flow deletes a folder - both pause it and resume it,
      // and for a restore the resume IS how the new data reaches the peers.
      // Sweeping it mid-operation takes the index, the peer devices and any
      // standing safety demotion with it, and leaves the resume addressing a
      // folder that is no longer there.
      primaryMountSyncs();
      mockInstalledAppsFn.resolves({ status: 'success', data: [syncingApp] });
      syncthingServiceMock.getConfigFolders.resolves([{ id: 'testapp', type: 'sendreceive' }]);
      syncthingServiceMock.adjustConfigFolders.resolves({ status: 'success', data: {} });

      const backup = operationRegistry.acquire('testapp', 'backup', 'test');
      await runOnePass();
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'testapp');

      operationRegistry.release('testapp', backup);
      operationRegistry.acquire('testapp', 'restore', 'test');
      await runOnePass();
      sinon.assert.neverCalledWith(syncthingServiceMock.adjustConfigFolders, 'delete', undefined, 'testapp');
    });
  });
});
