const { expect } = require('chai');
const sinon = require('sinon');
const axios = require('axios');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const appController = require('../../ZelBack/src/services/appManagement/appController');
const dockerService = require('../../ZelBack/src/services/dockerService');
const appInspector = require('../../ZelBack/src/services/appManagement/appInspector');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const appReconciler = require('../../ZelBack/src/services/appMonitoring/appReconciler');
const primaryRoleChanges = require('../../ZelBack/src/services/appLifecycle/primaryRoleChanges');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const bootGateAtStart = globalState.bootContainerStateSettled;
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const log = require('../../ZelBack/src/lib/log');
const { requireMongo, releaseMongo } = require('./dbTestHelper');
const { SessionCaller } = require('../../ZelBack/src/services/sessionGrants/sessionCaller');

describe('appController tests', () => {
  after(releaseMongo);

  before(requireMongo);


  // The handlers ask what an app is actually MADE OF rather than reading compose
  // off a stored spec, so a fixture has to say what is installed here and what its
  // components are. Ids mirror componentIdsOf for a readable spec.
  function stubInstalledApp(spec) {
    // eslint-disable-next-line global-require
    const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
    const ids = (spec.version >= 4 && Array.isArray(spec.compose))
      ? spec.compose.map((c) => `${c.name}_${spec.name}`)
      : [spec.name];
    if (!appQueryService.installedApps.restore) sinon.stub(appQueryService, 'installedApps');
    appQueryService.installedApps.resolves({ status: 'success', data: [spec] });
    if (!appReconciler.componentIdsOf.restore) sinon.stub(appReconciler, 'componentIdsOf');
    appReconciler.componentIdsOf.resolves(ids);
    return ids;
  }

  function stubNoInstalledApp() {
    // eslint-disable-next-line global-require
    const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
    if (!appQueryService.installedApps.restore) sinon.stub(appQueryService, 'installedApps');
    appQueryService.installedApps.resolves({ status: 'success', data: [] });
  }

  function stubInstalledComponentApp(component, appName) {
    return stubInstalledApp({
      name: appName,
      version: 4,
      compose: [{ name: component }, { name: 'other' }],
    });
  }

  let verificationHelperStub;
  let db;
  // eslint-disable-next-line no-unused-vars
  let database;

  beforeEach(async () => {
    await dbHelper.initiateDB();
    db = dbHelper.databaseConnection();
    database = db.db(config.database.appsglobal.database);

    // Setup common stubs
    // eslint-disable-next-line global-require
    const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
    verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    // no restore left a component half-replaced unless a test says so
    sinon.stub(appsRuntimeState, 'isRestoreUnfinished').resolves(false);
    sinon.stub(appsRuntimeState, 'setRestoreUnfinished').resolves();
  });

  afterEach(() => {
    sinon.restore();
    // globalState is a shared module, so a test that opens the boot gate leaves
    // it open for every test after it in this process - including files mocha
    // runs later. Restored explicitly; sinon does not own it.
    globalState.bootContainerStateSettled = bootGateAtStart;
  });

  describe('appStart tests', () => {
    beforeEach(() => {
      sinon.stub(dockerService, 'appDockerStart').resolves('Flux App TestApp successfully started.');
      sinon.stub(appInspector, 'startAppMonitoring');
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      // Runs the caller's mutate so the intent write stays observable, and
      // reports the pass as run so the outcome below is the probe's answer
      // rather than "no reconcile yet".
      sinon.stub(appReconciler, 'applyIntent').callsFake(async (id, mutate) => {
        await mutate();
        return true;
      });
      sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: true, exists: true, running: true });
    });

    it('clears the record of a restore that did not finish: the owner accepts the data', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({ name: 'TestApp', version: 3 });
      appsRuntimeState.isRestoreUnfinished.resolves(true);

      await appController.appStart({ params: { appname: 'TestApp' }, query: {} }, { json: sinon.fake() });

      sinon.assert.calledOnceWithExactly(appsRuntimeState.setRestoreUnfinished, 'TestApp', false);
    });

    it('leaves no record behind on a start when there was none', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({ name: 'TestApp', version: 3 });

      await appController.appStart({ params: { appname: 'TestApp' }, query: {} }, { json: sinon.fake() });

      sinon.assert.notCalled(appsRuntimeState.setRestoreUnfinished);
    });

    it('should start app and return success message', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({
        name: 'TestApp',
        version: 3,
      });

      const req = {
        params: { appname: 'TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      expect(result.data).to.equal('Application TestApp started');
      // The handler no longer drives the container: whether it may run is the
      // election's decision, and the reconciler is the one that consults it.
      sinon.assert.notCalled(dockerService.appDockerStart);
      sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'TestApp', false);
      // startAppMonitoring wipes statsStore, so a second caller alongside the
      // reconciler's own call would discard the series the charts read.
      sinon.assert.notCalled(appInspector.startAppMonitoring);
    });

    it('should return error if no app name provided', async () => {
      verificationHelperStub.resolves(true);

      const req = {
        params: {},
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.message).to.include('No Flux App specified');
    });

    it('should return unauthorized if user not authorized', async () => {
      verificationHelperStub.resolves(false);

      const req = {
        params: { appname: 'TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.code).to.equal(401);
    });

    it('should handle component start for component names', async () => {
      verificationHelperStub.resolves(true);

      stubInstalledComponentApp('Component', 'TestApp');

      const req = {
        params: { appname: 'Component_TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.notCalled(dockerService.appDockerStart);
      sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'Component_TestApp', false);
    });

    it('should start all components for version 4+ apps', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({
        name: 'ComposedApp',
        version: 4,
        compose: [
          { name: 'Component1' },
          { name: 'Component2' },
        ],
      });

      const req = {
        params: { appname: 'ComposedApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.notCalled(dockerService.appDockerStart);
      // Every component gets the intent, not just the first - a composed app
      // half-started is the failure this covers.
      sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'Component1_ComposedApp', false);
      sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'Component2_ComposedApp', false);
      // Forward, and pinned: a start is the direction a stop is the reverse OF, so
      // reversing both would satisfy the stop test and still be wrong here.
      expect(appsRuntimeState.setOperatorStopped.firstCall.args[0]).to.equal('Component1_ComposedApp');
      expect(appsRuntimeState.setOperatorStopped.secondCall.args[0]).to.equal('Component2_ComposedApp');
    });

    it('should report the election, not a start, for a component held by its decider', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({
        name: 'TestApp',
        version: 3,
      });
      appReconciler.dockerActual.resolves({ reachable: true, exists: true, running: false });
      sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: null, reason: 'awaitingController' });

      const req = {
        params: { appname: 'TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      // A synced component runs on the node the election made the writer, so
      // "not started here" is the correct outcome - and saying which of the two
      // it is stops an operator retrying against a decision that already holds.
      expect(result.data).to.equal('Application TestApp will be started: waiting for the election');
    });

    // The lock is what holds a stopped g: component on this node. Lifted by the
    // start, the component is held by nothing until the election next runs, and a
    // standby can take it in between - so the election lifts it, once it has
    // decided. Every other component's lock lifts at once, as before.
    describe('a start of the component the election decides', () => {
      const gApp = {
        name: 'GApp',
        version: 4,
        compose: [{ name: 'db', containerData: '/data' }, { name: 'game', containerData: 'g:/data' }, { name: 'web', containerData: '/www' }],
      };
      let requestOperatorStart;
      let publish;

      beforeEach(() => {
        verificationHelperStub.resolves(true);
        requestOperatorStart = sinon.stub(appsRuntimeState, 'requestOperatorStart').resolves(true);
        publish = sinon.stub(fluxEventBus, 'publish');
      });

      it('leaves its lock for the election to lift, and lifts every other component\'s', async () => {
        stubInstalledApp(gApp);

        await appController.appStart({ params: { appname: 'GApp' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.calledOnceWithExactly(requestOperatorStart, 'game_GApp');
        expect(appsRuntimeState.setOperatorStopped.args.map((args) => args[0]), 'locks lifted by the start').to.deep.equal(['db_GApp', 'web_GApp']);
        const intents = publish.args.filter(([name]) => name === 'app:operatorIntent').map(([, data]) => [data.identifier, data.awaitsElection]);
        expect(intents).to.deep.equal([['db_GApp', false], ['game_GApp', true], ['web_GApp', false]]);
      });

      it('lifts its lock at once when it holds none, since there is no hold to keep', async () => {
        stubInstalledApp(gApp);
        requestOperatorStart.resolves(false);

        await appController.appStart({ params: { appname: 'game_GApp' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.calledOnceWithExactly(requestOperatorStart, 'game_GApp');
        sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, 'game_GApp', false, { force: false });
      });

      it('leaves the lock of a v1-3 g: app to the election too', async () => {
        stubInstalledApp({ name: 'OldG', version: 3, containerData: 'g:/data' });

        await appController.appStart({ params: { appname: 'OldG' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.calledOnceWithExactly(requestOperatorStart, 'OldG');
        sinon.assert.notCalled(appsRuntimeState.setOperatorStopped);
      });

      it('asks the election about no component of an app it does not decide', async () => {
        stubInstalledApp({ name: 'Plain', version: 4, compose: [{ name: 'web', containerData: '/www' }, { name: 'rep', containerData: 'r:/data' }] });

        await appController.appStart({ params: { appname: 'Plain' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.notCalled(requestOperatorStart);
        expect(appsRuntimeState.setOperatorStopped.args.map((args) => args[0])).to.deep.equal(['web_Plain', 'rep_Plain']);
      });

      it('says the start waits on the election', async () => {
        stubInstalledApp(gApp);
        appReconciler.dockerActual.callsFake(async (id) => ({ reachable: true, exists: true, running: id !== 'game_GApp' }));
        sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: false, reason: 'startAwaitsElection' });

        const res = { json: sinon.fake((param) => param) };
        await appController.appStart({ params: { appname: 'GApp' }, query: {} }, res);

        expect(res.json.firstCall.args[0].data).to.equal('Application GApp will be started: waiting for the election');
      });

      it('still takes the lock when the operator stops it, as the primary\'s when it runs here', async () => {
        stubInstalledApp(gApp);
        sinon.stub(appReconciler, 'clearControllerDesired');

        await appController.appStop({ params: { appname: 'game_GApp' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.notCalled(requestOperatorStart);
        sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, 'game_GApp', true, { force: false, asPrimary: true });
      });

      it('takes the lock as the primary\'s on a node committed to running it whose container is down', async () => {
        stubInstalledApp(gApp);
        sinon.stub(appReconciler, 'clearControllerDesired');
        appReconciler.dockerActual.resolves({ reachable: true, exists: true, running: false });
        sinon.stub(appReconciler, 'committedIdentifiers').returns(['game_GApp']);

        await appController.appStop({ params: { appname: 'game_GApp' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, 'game_GApp', true, { force: false, asPrimary: true });
      });

      it('takes the lock as the primary\'s on a node becoming the primary, before it is committed', async () => {
        stubInstalledApp(gApp);
        sinon.stub(appReconciler, 'clearControllerDesired');
        appReconciler.dockerActual.resolves({ reachable: true, exists: true, running: false });
        sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
        sinon.stub(primaryRoleChanges, 'promotingIdentifiers').returns(['game_GApp']);

        await appController.appStop({ params: { appname: 'game_GApp' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, 'game_GApp', true, { force: false, asPrimary: true });
      });

      it('takes the lock as not the primary\'s on a node that neither runs it nor is committed to', async () => {
        stubInstalledApp(gApp);
        sinon.stub(appReconciler, 'clearControllerDesired');
        appReconciler.dockerActual.resolves({ reachable: true, exists: true, running: false });
        sinon.stub(appReconciler, 'committedIdentifiers').returns([]);

        await appController.appStop({ params: { appname: 'game_GApp' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, 'game_GApp', true, { force: false, asPrimary: false });
      });

      it('records nothing about the primary on the components the election does not decide', async () => {
        stubInstalledApp(gApp);
        sinon.stub(appReconciler, 'clearControllerDesired');

        await appController.appStop({ params: { appname: 'GApp' }, query: {} }, { json: sinon.fake((param) => param) });

        const options = Object.fromEntries(appsRuntimeState.setOperatorStopped.args.map(([id, , opts]) => [id, opts]));
        expect(options).to.deep.equal({
          web_GApp: { force: false }, game_GApp: { force: false, asPrimary: true }, db_GApp: { force: false },
        });
      });
    });

    // An app with more than one g: component is elected as a whole, so its
    // operator commands defer to the election for each of them, and a lock taken
    // on the node running any of them is the primary's.
    describe('an app with more than one g: component', () => {
      const twinApp = {
        name: 'Twin',
        version: 4,
        compose: [{ name: 'db', containerData: 'g:/data' }, { name: 'cache', containerData: '/c' }, { name: 'web', containerData: 'g:/srv' }],
      };
      let requestOperatorStart;

      beforeEach(() => {
        verificationHelperStub.resolves(true);
        requestOperatorStart = sinon.stub(appsRuntimeState, 'requestOperatorStart').resolves(true);
        sinon.stub(fluxEventBus, 'publish');
      });

      it('leaves every g: component\'s lock for the election to lift', async () => {
        stubInstalledApp(twinApp);

        await appController.appStart({ params: { appname: 'Twin' }, query: {} }, { json: sinon.fake((param) => param) });

        expect(requestOperatorStart.args.map(([id]) => id)).to.deep.equal(['db_Twin', 'web_Twin']);
        expect(appsRuntimeState.setOperatorStopped.args.map(([id]) => id)).to.deep.equal(['cache_Twin']);
      });

      it('takes each g: component\'s lock as the primary\'s when only one of them runs here', async () => {
        stubInstalledApp(twinApp);
        sinon.stub(appReconciler, 'clearControllerDesired');
        sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
        appReconciler.dockerActual.callsFake(async (id) => ({ reachable: true, exists: true, running: id === 'web_Twin' }));

        await appController.appStop({ params: { appname: 'Twin' }, query: {} }, { json: sinon.fake((param) => param) });

        const options = Object.fromEntries(appsRuntimeState.setOperatorStopped.args.map(([id, , opts]) => [id, opts]));
        expect(options).to.deep.equal({
          db_Twin: { force: false, asPrimary: true }, cache_Twin: { force: false }, web_Twin: { force: false, asPrimary: true },
        });
      });

      it('takes a single g: component\'s lock as the primary\'s on the node running the other', async () => {
        stubInstalledApp(twinApp);
        sinon.stub(appReconciler, 'clearControllerDesired');
        sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
        appReconciler.dockerActual.callsFake(async (id) => ({ reachable: true, exists: true, running: id === 'db_Twin' }));

        await appController.appStop({ params: { appname: 'web_Twin' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, 'web_Twin', true, { force: false, asPrimary: true });
      });

      // Canary for the test above: on a node holding none of the app the same
      // stop is not the primary's.
      it('takes it as not the primary\'s on a node running none of them', async () => {
        stubInstalledApp(twinApp);
        sinon.stub(appReconciler, 'clearControllerDesired');
        sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
        appReconciler.dockerActual.resolves({ reachable: true, exists: true, running: false });

        await appController.appStop({ params: { appname: 'web_Twin' }, query: {} }, { json: sinon.fake((param) => param) });

        sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, 'web_Twin', true, { force: false, asPrimary: false });
      });
    });

    it('should report an unreachable docker rather than claiming a start', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({
        name: 'TestApp',
        version: 3,
      });
      appReconciler.dockerActual.resolves({ reachable: false, running: false });

      const req = {
        params: { appname: 'TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.data).to.equal('Application TestApp will be started: docker is not reachable');
    });

    it('should handle global start parameter', async () => {
      verificationHelperStub.resolves(true);

      const req = {
        params: { appname: 'TestApp', global: 'true' },
        query: {},
        headers: { zelidauth: 'test-auth' },
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      sinon.stub(appController, 'executeAppGlobalCommand');

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      expect(result.data.message).to.include('global start');
    });

    // appownerorfluxteam admits the app's owner and the flux team, and refuses the node
    // operator - so which of the two is asked for is the whole of the policy. What
    // each admits is pinned in verificationHelperUtils.test.js; this pins the hop.
    // calledOnceWithExactly, so a second and wider check beside it fails too.
    it('gates a start on the privilege that refuses the node operator', async () => {
      verificationHelperStub.resolves(false);

      const req = { params: { appname: 'TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appStart(req, res);

      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'TestApp' });
    });
  });

  describe('appStop tests', () => {
    beforeEach(() => {
      sinon.stub(dockerService, 'appDockerStop').resolves('Flux App TestApp successfully stopped.');
      sinon.stub(appInspector, 'stopAppMonitoring');
    });

    it('should stop app and return success message', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({
        name: 'TestApp',
        version: 3,
      });

      const req = {
        params: { appname: 'TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStop(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      // The handler no longer drives the container. Two writers to one container
      // is what let an operator stop interleave with a reconcile pass.
      sinon.assert.notCalled(dockerService.appDockerStop);
      // Monitoring goes with the container, so the reconciler turns it off when
      // it stops one. Stopping it here turned the sampler off for a container
      // the stop had not reached.
      sinon.assert.notCalled(appInspector.stopAppMonitoring);
    });

    it('should stop all components for version 4+ apps in reverse order', async () => {
      verificationHelperStub.resolves(true);
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      stubInstalledApp({
        name: 'ComposedApp',
        version: 4,
        compose: [
          { name: 'Component1' },
          { name: 'Component2' },
        ],
      });

      const req = {
        params: { appname: 'ComposedApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStop(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.notCalled(dockerService.appDockerStop);
      // Every component gets the intent, not just the first - a composed app
      // half-stopped is the failure this covers.
      sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'Component1_ComposedApp', true);
      sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'Component2_ComposedApp', true);
      // And in reverse, which is the half calledWith cannot see - it holds whether
      // the components are addressed forwards or backwards. The call index is the
      // only thing that pins the order this test is named for.
      expect(appsRuntimeState.setOperatorStopped.firstCall.args[0]).to.equal('Component2_ComposedApp');
      expect(appsRuntimeState.setOperatorStopped.secondCall.args[0]).to.equal('Component1_ComposedApp');
    });

    it('should handle component stop', async () => {
      verificationHelperStub.resolves(true);
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();

      stubInstalledComponentApp('Component', 'TestApp');

      const req = {
        params: { appname: 'Component_TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStop(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.notCalled(dockerService.appDockerStop);
      sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'Component_TestApp', true);
    });

    it('reports pending, not failure, when docker cannot be reached', async () => {
      // The old direct call threw here - AFTER the lock had been written - so an
      // operator was told their stop failed while it was durable and would apply
      // the moment docker returned. They retry against an app that is already
      // stopping. Pending is the true answer.
      verificationHelperStub.resolves(true);
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      // The boot gate holds every enqueue until daemon/DB are ready, and a
      // handler that never got a pass reports pending for that reason instead.
      globalState.bootContainerStateSettled = true;
      sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: false, running: false });

      stubInstalledComponentApp('Component', 'TestApp');

      const req = { params: { appname: 'Component_TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appStop(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      expect(result.data).to.contain('will be stopped');
      expect(result.data).to.contain('docker is not reachable');
    });

    it('reports stopped only once the container is actually down', async () => {
      verificationHelperStub.resolves(true);
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      globalState.bootContainerStateSettled = true;
      sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: true, exists: true, running: false });

      stubInstalledComponentApp('Component', 'TestApp');

      const req = { params: { appname: 'Component_TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appStop(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.data).to.equal('Application Component_TestApp stopped');
    });

    it('writes the intent and leaves the container to the reconciler', async () => {
      // This replaces an ordering assertion - lock before docker stop - whose
      // premise was that the handler stops the container. It does not: the
      // reconciler is the only actuator, so there is no second operation for the
      // lock to be ordered against, and a crash after the write leaves an intent
      // that converges rather than a stopped container that gets restarted.
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();

      stubInstalledComponentApp('Component', 'TestApp');

      const req = { params: { appname: 'Component_TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appStop(req, res);

      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Component_TestApp', true, { force: false });
      sinon.assert.notCalled(dockerService.appDockerStop);
    });

    it('retracts the controller desire so a released lock cannot restart it behind the election', async () => {
      // The lock only suppresses the reconciler while it is held. A g: component
      // carries a controller desire of "running" from the masterSlave primary
      // start; left standing, it is reconciled against the stopped container once
      // the lock lifts and restarts it without an election pass, beside whichever
      // peer took over.
      verificationHelperStub.resolves(true);
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      const clearControllerDesired = sinon.stub(appReconciler, 'clearControllerDesired');

      stubInstalledComponentApp('Component', 'TestApp');

      const req = { params: { appname: 'Component_TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appStop(req, res);

      sinon.assert.calledOnceWithExactly(clearControllerDesired, 'Component_TestApp');
    });

    it('leaves the controller desire alone when the operator STARTS a component', async () => {
      // Only a stop overrides the controller. Clearing on start too would be
      // indistinguishable here but wrong in meaning: start hands the decision back
      // to the decider, it does not express one.
      verificationHelperStub.resolves(true);
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      const clearControllerDesired = sinon.stub(appReconciler, 'clearControllerDesired');

      stubInstalledComponentApp('Component', 'TestApp');

      const req = { params: { appname: 'Component_TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appStart(req, res);

      sinon.assert.notCalled(clearControllerDesired);
    });

    // appownerorfluxteam admits the app's owner and the flux team, and refuses the node
    // operator - so which of the two is asked for is the whole of the policy. What
    // each admits is pinned in verificationHelperUtils.test.js; this pins the hop.
    // calledOnceWithExactly, so a second and wider check beside it fails too.
    it('gates a stop on the privilege that refuses the node operator', async () => {
      verificationHelperStub.resolves(false);

      const req = { params: { appname: 'TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appStop(req, res);

      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'TestApp' });
    });
  });


  describe('an owner action while another operation holds the app', () => {
    beforeEach(() => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({ name: 'TestApp', version: 3 });
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      sinon.stub(appsRuntimeState, 'requestRestart').resolves();
      sinon.stub(appsRuntimeState, 'operatorStoppedOrThrow').resolves(false);
      sinon.stub(appReconciler, 'applyIntent').callsFake(async (id, mutate) => {
        await mutate();
        return true;
      });
      sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: true, exists: true, running: true });
      appsRuntimeState.isRestoreUnfinished.resolves(true);
    });

    afterEach(() => operationRegistry.clear());

    const req = (query = {}) => ({ params: { appname: 'TestApp' }, query });
    const actions = {
      start: (res) => appController.appStart(req(), res),
      stop: (res) => appController.appStop(req(), res),
      restart: (res) => appController.appRestart(req(), res),
      kill: (res) => appController.appKill(req(), res),
      'restart of what runs': (res) => appController.appRestart(req({ unlessstopped: 'true' }), res),
    };

    Object.entries(actions).forEach(([name, act]) => {
      it(`refuses a ${name} while a restore holds the app, changing nothing`, async () => {
        const restore = operationRegistry.acquire('TestApp', 'restore', 'test');
        const res = { json: sinon.fake((param) => param) };

        await act(res);

        expect(JSON.stringify(res.json.firstCall.args[0])).to.include('Refused: a restore of TestApp is in progress');
        sinon.assert.notCalled(appReconciler.applyIntent);
        sinon.assert.notCalled(appsRuntimeState.setRestoreUnfinished);
        operationRegistry.release('TestApp', restore);
      });
    });

    it('a canary: a start of an app nothing holds clears its restore record', async () => {
      await actions.start({ json: sinon.fake((param) => param) });

      sinon.assert.calledOnceWithExactly(appsRuntimeState.setRestoreUnfinished, 'TestApp', false);
    });
  });

  describe('componentStates tests', () => {
    it('refuses a caller who is neither the owner nor the Flux team', async () => {
      verificationHelperStub.resolves(false);
      const res = { json: sinon.fake((param) => param) };

      await appController.componentStates({ params: { appname: 'TestApp' }, query: {} }, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(verificationHelperStub.firstCall.args[0]).to.equal(Privilege.APP_OWNER_OR_FLUX_TEAM);
      expect(verificationHelperStub.firstCall.args[2]).to.deep.equal({ appName: 'TestApp' });
    });

    it('answers, for each component here, whether it runs and why it does not', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({ name: 'TestApp', version: 3 });
      sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: true, exists: true, running: false });
      sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: false, reason: 'restoreUnfinished', force: false });
      const res = { json: sinon.fake((param) => param) };

      await appController.componentStates({ params: { appname: 'TestApp' }, query: {} }, res);

      expect(res.json.firstCall.args[0]).to.deep.equal({
        status: 'success',
        data: [{
          component: 'TestApp', running: false, desired: false, reason: 'restoreUnfinished', exists: true, startedAt: null, health: null,
        }],
      });
    });

    it('answers since when each component runs and its health, from one inspect of its container', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({ name: 'TestApp', version: 3 });
      const actual = {
        reachable: true, exists: true, running: true, exitCode: 0, startedAt: 1764662400000, health: 'healthy',
      };
      sinon.stub(appReconciler, 'dockerActual').resolves(actual);
      sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: true, reason: 'running', force: false });
      const res = { json: sinon.fake((param) => param) };

      await appController.componentStates({ params: { appname: 'TestApp' }, query: {} }, res);

      expect(res.json.firstCall.args[0].data[0]).to.deep.include({ running: true, startedAt: 1764662400000, health: 'healthy' });
      sinon.assert.calledOnce(appReconciler.dockerActual);
      sinon.assert.calledOnceWithExactly(appReconciler.desiredRunState, 'TestApp', actual);
    });

    it('says running is unknown when docker cannot tell', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({ name: 'TestApp', version: 3 });
      sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: false, exists: false, running: false });
      sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: true, reason: 'policy', force: false });
      const res = { json: sinon.fake((param) => param) };

      await appController.componentStates({ params: { appname: 'TestApp' }, query: {} }, res);

      expect(res.json.firstCall.args[0].data[0]).to.deep.include({ running: null, exists: null });
    });

    it('says a component whose container docker does not hold does not exist', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({ name: 'TestApp', version: 3 });
      sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: true, exists: false, running: false, exitCode: null });
      sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: true, reason: 'running', force: false });
      const res = { json: sinon.fake((param) => param) };

      await appController.componentStates({ params: { appname: 'TestApp' }, query: {} }, res);

      expect(res.json.firstCall.args[0].data[0]).to.deep.include({ running: false, exists: false });
    });
  });

  describe('appRestart tests', () => {
    beforeEach(() => {
      sinon.stub(dockerService, 'appDockerRestart').resolves('Flux App TestApp successfully restarted.');
      sinon.stub(appsRuntimeState, 'requestRestart').resolves();
      sinon.stub(appReconciler, 'applyIntent').callsFake(async (id, mutate) => {
        await mutate();
        return true;
      });
      sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: true, exists: true, running: true });
      sinon.stub(appsRuntimeState, 'getState').resolves({ restartGeneration: 1, actuatedRestartGeneration: 1 });
    });

    describe('sent by another instance\'s restore', () => {
      const restoreRestart = (appname) => appController.appRestart(
        { params: { appname }, query: { unlessstopped: 'true' } },
        { json: sinon.fake((param) => param) },
      );

      it('leaves a component its owner stopped stopped, and changes no lock', async () => {
        verificationHelperStub.resolves(true);
        stubInstalledApp({ name: 'TestApp', version: 3 });
        sinon.stub(appsRuntimeState, 'operatorStoppedOrThrow').resolves(true);
        const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();

        await restoreRestart('TestApp');

        sinon.assert.notCalled(setOperatorStopped);
        sinon.assert.notCalled(appsRuntimeState.requestRestart);
        sinon.assert.notCalled(appsRuntimeState.setRestoreUnfinished);
      });

      it('restarts a component its owner did not stop, and changes no lock', async () => {
        verificationHelperStub.resolves(true);
        stubInstalledApp({ name: 'TestApp', version: 3 });
        sinon.stub(appsRuntimeState, 'operatorStoppedOrThrow').resolves(false);
        const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();

        await restoreRestart('TestApp');

        sinon.assert.notCalled(setOperatorStopped);
        sinon.assert.calledOnceWithExactly(appsRuntimeState.requestRestart, 'TestApp');
      });

      it('is refused with global, and restarts nothing', async () => {
        verificationHelperStub.resolves(true);
        stubInstalledApp({ name: 'TestApp', version: 3 });
        sinon.stub(appsRuntimeState, 'operatorStoppedOrThrow').resolves(false);
        const res = { json: sinon.fake((param) => param) };

        await appController.appRestart({ params: { appname: 'TestApp', global: 'true' }, query: { unlessstopped: 'true' } }, res);

        expect(res.json.firstCall.args[0].status).to.equal('error');
        expect(JSON.stringify(res.json.firstCall.args[0])).to.include('cannot be combined with global');
        sinon.assert.notCalled(appsRuntimeState.requestRestart);
        sinon.assert.notCalled(appsRuntimeState.operatorStoppedOrThrow);
      });

      it('does not restart a component whose lock cannot be read', async () => {
        verificationHelperStub.resolves(true);
        stubInstalledApp({ name: 'TestApp', version: 3 });
        sinon.stub(appsRuntimeState, 'operatorStoppedOrThrow').rejects(new Error('database unavailable'));

        await restoreRestart('TestApp');

        sinon.assert.notCalled(appsRuntimeState.requestRestart);
      });
    });

    it('keeps the record of a restore that did not finish: a restart accepts nothing', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({ name: 'TestApp', version: 3 });
      appsRuntimeState.isRestoreUnfinished.resolves(true);

      await appController.appRestart({ params: { appname: 'TestApp' }, query: {} }, { json: sinon.fake() });

      sinon.assert.notCalled(appsRuntimeState.setRestoreUnfinished);
    });

    it('should restart app and return success message', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({
        name: 'TestApp',
        version: 3,
      });

      const req = {
        params: { appname: 'TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      expect(result.data).to.equal('Application TestApp restarted');
      // The bounce is the reconciler's: a restart is a level it converges to, so
      // there is no window between this handler deciding and a pass deciding.
      sinon.assert.notCalled(dockerService.appDockerRestart);
      sinon.assert.calledOnceWithExactly(appsRuntimeState.requestRestart, 'TestApp');
    });

    it('should restart all components for version 4+ apps', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({
        name: 'ComposedApp',
        version: 4,
        compose: [
          { name: 'Component1' },
          { name: 'Component2' },
        ],
      });

      const req = {
        params: { appname: 'ComposedApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.notCalled(dockerService.appDockerRestart);
      sinon.assert.calledWith(appsRuntimeState.requestRestart, 'Component1_ComposedApp');
      sinon.assert.calledWith(appsRuntimeState.requestRestart, 'Component2_ComposedApp');
    });

    it('should return unauthorized if user not authorized', async () => {
      verificationHelperStub.resolves(false);

      const req = {
        params: { appname: 'TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.code).to.equal(401);
    });

    // A restart is an explicit "make it run": it clears the durable operator stop
    // lock with the same scope as appStart. Without it, stop -> restart leaves the
    // lock set and the reconciler silently re-stops the app at its next trigger.
    it('clears the operator stop lock and raises the generation together (v1-3 app)', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      stubInstalledApp({ name: 'TestApp', version: 3 });

      const req = { params: { appname: 'TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'TestApp', false, { force: false });
      // Both land inside one applyIntent slot, so a pass can never read the
      // cleared lock without the raised generation and leave the container alone.
      sinon.assert.callOrder(setOperatorStopped, appsRuntimeState.requestRestart);
      sinon.assert.calledOnce(appReconciler.applyIntent);
    });

    it('clears every component lock before restarting a composed app', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      stubInstalledApp({
        name: 'ComposedApp',
        version: 4,
        compose: [{ name: 'Component1' }, { name: 'Component2' }],
      });

      const req = { params: { appname: 'ComposedApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      sinon.assert.calledWith(setOperatorStopped, 'Component1_ComposedApp', false, { force: false });
      sinon.assert.calledWith(setOperatorStopped, 'Component2_ComposedApp', false, { force: false });
    });

    it('clears only the named component lock on a component restart', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();

      stubInstalledComponentApp('Component1', 'ComposedApp');
      const req = { params: { appname: 'Component1_ComposedApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Component1_ComposedApp', false, { force: false });
    });

    // A synced component the election holds elsewhere still gets its lock lifted -
    // the stop veto is the operator's, the run decision is the election's - but it
    // is reported as held rather than as restarted.
    it('leaves the lock of a stopped g: component for the election to lift, with the restart raised', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      const requestOperatorStart = sinon.stub(appsRuntimeState, 'requestOperatorStart').resolves(true);
      stubInstalledApp({ name: 'GApp', version: 4, compose: [{ name: 'game', containerData: 'g:/data' }] });

      await appController.appRestart({ params: { appname: 'GApp' }, query: {} }, { json: sinon.fake((param) => param) });

      sinon.assert.calledOnceWithExactly(requestOperatorStart, 'game_GApp');
      sinon.assert.notCalled(setOperatorStopped);
      sinon.assert.calledOnceWithExactly(appsRuntimeState.requestRestart, 'game_GApp');
    });

    it('lifts the lock for a synced component the election holds, and says so', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      stubInstalledApp({
        name: 'ComposedApp',
        version: 4,
        compose: [{ name: 'Gcomp', containerData: 'g:/data' }],
      });
      appReconciler.dockerActual.resolves({ reachable: true, exists: true, running: false });
      appsRuntimeState.getState.resolves({ restartGeneration: 1, actuatedRestartGeneration: 0 });
      sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: null, reason: 'awaitingController' });

      stubInstalledComponentApp('Gcomp', 'ComposedApp');

      const req = { params: { appname: 'Gcomp_ComposedApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Gcomp_ComposedApp', false, { force: false });
      const result = res.json.firstCall.args[0];
      expect(result.data).to.equal('Application Gcomp_ComposedApp will be restarted: waiting for the election');
      sinon.assert.notCalled(dockerService.appDockerRestart);
    });

    // The pass that takes no action leaves a running container running exactly as
    // it was, so "running" does not say the restart happened. Only the actuated
    // generation does.
    it('does not report a running container as restarted until the restart is carried out', async () => {
      verificationHelperStub.resolves(true);
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      stubInstalledComponentApp('Gcomp', 'ComposedApp');
      appReconciler.dockerActual.resolves({ reachable: true, exists: true, running: true });
      appsRuntimeState.getState.resolves({ restartGeneration: 2, actuatedRestartGeneration: 1 });
      sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: null, reason: 'awaitingController' });

      const req = { params: { appname: 'Gcomp_ComposedApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      expect(result.data).to.equal('Application Gcomp_ComposedApp will be restarted: waiting for the election');
    });

    it('reports a restart it cannot confirm as pending', async () => {
      verificationHelperStub.resolves(true);
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      stubInstalledApp({ name: 'TestApp', version: 3 });
      appsRuntimeState.getState.resolves(null);

      const req = { params: { appname: 'TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.data).to.equal('Application TestApp will be restarted: its state could not be read');
    });

    // appownerorfluxteam admits the app's owner and the flux team, and refuses the node
    // operator - so which of the two is asked for is the whole of the policy. What
    // each admits is pinned in verificationHelperUtils.test.js; this pins the hop.
    // calledOnceWithExactly, so a second and wider check beside it fails too.
    it('gates a restart on the privilege that refuses the node operator', async () => {
      verificationHelperStub.resolves(false);

      const req = { params: { appname: 'TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'TestApp' });
    });
  });

  describe('appKill tests', () => {
    beforeEach(() => {
      sinon.stub(dockerService, 'appDockerKill').resolves('Flux App TestApp successfully killed.');
      sinon.stub(appReconciler, 'applyIntent').callsFake(async (id, mutate) => {
        await mutate();
        return true;
      });
      sinon.stub(appReconciler, 'dockerActual').resolves({ reachable: true, exists: true, running: false });
    });

    it('records the kill as a forced stop and leaves the signal to the reconciler', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();

      stubInstalledComponentApp('Component', 'TestApp');

      const req = { params: { appname: 'Component_TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appKill(req, res);

      // A kill is the same desired state as a stop carrying a mode, so the choice
      // of signal sits with the reconciler that stops the container rather than
      // in a handler racing it.
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Component_TestApp', true, { force: true });
      sinon.assert.notCalled(dockerService.appDockerKill);
    });

    it('should kill app and return success message', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({
        name: 'TestApp',
        version: 3,
      });

      const req = {
        params: { appname: 'TestApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appKill(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      expect(result.data).to.equal('Application TestApp killed');
      sinon.assert.notCalled(dockerService.appDockerKill);
    });

    it('should kill all components for version 4+ apps', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      stubInstalledApp({
        name: 'ComposedApp',
        version: 4,
        compose: [
          { name: 'Component1' },
          { name: 'Component2' },
        ],
      });

      const req = {
        params: { appname: 'ComposedApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appKill(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      // Force reaches every component: a composed app half-killed and half-drained
      // is the failure this covers.
      sinon.assert.calledWith(setOperatorStopped, 'Component1_ComposedApp', true, { force: true });
      sinon.assert.calledWith(setOperatorStopped, 'Component2_ComposedApp', true, { force: true });
      // A kill goes down in the same reverse order as a stop - it is the same
      // shutdown, without the drain.
      expect(setOperatorStopped.firstCall.args[0]).to.equal('Component2_ComposedApp');
      expect(setOperatorStopped.secondCall.args[0]).to.equal('Component1_ComposedApp');
    });

    it('reports pending rather than killed when docker cannot be reached', async () => {
      verificationHelperStub.resolves(true);
      stubInstalledApp({
        name: 'TestApp',
        version: 3,
      });
      appReconciler.dockerActual.resolves({ reachable: false, running: false });

      const req = { params: { appname: 'TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appKill(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.data).to.equal('Application TestApp will be killed: docker is not reachable');
    });

    // An enterprise spec keeps its component names inside an encrypted blob, so the
    // stored compose is empty. Deriving ids from it addressed NOTHING and then
    // reported success, because zero components all reached stopped.
    it('stops every component of an enterprise app, whose stored compose is empty', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      // eslint-disable-next-line global-require
      const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
      sinon.stub(appQueryService, 'installedApps').resolves({
        status: 'success',
        data: [{ name: 'EntApp', version: 8, enterprise: 'encrypted-blob', compose: [] }],
      });
      sinon.stub(appReconciler, 'componentIdsOf').resolves(['api_EntApp', 'db_EntApp']);

      const res = { json: sinon.fake((param) => param) };
      await appController.appStop({ params: { appname: 'EntApp' }, query: {} }, res);

      expect(setOperatorStopped.callCount, 'both components must be addressed').to.equal(2);
      const addressed = setOperatorStopped.getCalls().map((c) => c.args[0]).sort();
      expect(addressed).to.deep.equal(['api_EntApp', 'db_EntApp']);
    });

    // Runs the REAL componentIdsOf, deliberately. Every other test here stubs it
    // and so states what it returns rather than checking it - which is what let
    // its two branches drift apart. An app whose spec will not decrypt has its
    // components enumerated from docker, which namespaces every name it holds,
    // and operatorTargetIds checks the operator's component name against that
    // list: a `flux`-prefixed entry refused the very component it names.
    it('honours a component command against an app whose spec will not decrypt', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      // eslint-disable-next-line global-require
      const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
      const stored = {
        name: 'EntApp', version: 8, enterprise: 'encrypted-blob', compose: [],
      };
      sinon.stub(appQueryService, 'installedApps').resolves({ status: 'success', data: [stored] });
      sinon.stub(appQueryService, 'decryptEnterpriseApps').resolves({ readable: [], unreadable: [stored], inPlace: [stored] });
      sinon.stub(dockerService, 'dockerListContainers').resolves([
        { Names: ['/fluxapi_EntApp'] },
        { Names: ['/fluxdb_EntApp'] },
      ]);

      const res = { json: sinon.fake((param) => param) };
      await appController.appStop({ params: { appname: 'api_EntApp' }, query: {} }, res);

      const result = res.json.firstCall.args[0];
      expect(result.data, 'the component must not be refused as uninstalled').to.equal('Application api_EntApp stopped');
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'api_EntApp', true, { force: false });
    });

    // An installed app whose parts cannot be worked out - the spec will not
    // decrypt and the docker fallback comes back with nothing - wrote no intent,
    // settled vacuously against an empty list and answered that the app had been
    // stopped. Zero components all reach "stopped" by construction, so every
    // check downstream agreed. It has to be refused, in terms that say nothing
    // happened.
    it('refuses a command it cannot address, rather than reporting it done', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      // eslint-disable-next-line global-require
      const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
      const stored = {
        name: 'EntApp', version: 8, enterprise: 'encrypted-blob', compose: [],
      };
      sinon.stub(appQueryService, 'installedApps').resolves({ status: 'success', data: [stored] });
      sinon.stub(appQueryService, 'decryptEnterpriseApps').resolves({ readable: [], unreadable: [stored], inPlace: [stored] });
      sinon.stub(dockerService, 'dockerListContainers').resolves([]);

      const res = { json: sinon.fake((param) => param) };
      await appController.appStop({ params: { appname: 'EntApp' }, query: {} }, res);

      const result = res.json.firstCall.args[0];
      expect(result.status, 'a command that addressed nothing must not report success').to.equal('error');
      expect(result.data.message).to.match(/cannot determine its components/);
      sinon.assert.notCalled(setOperatorStopped);
    });

    // A component name was taken verbatim, so a typo wrote a durable operator lock
    // under a component that does not exist. Nothing clears one, and it holds the
    // real component down if one is ever created with that name.
    it('refuses a component that is not one of the app\'s, and writes no lock', async () => {
      verificationHelperStub.resolves(true);
      const setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      stubInstalledComponentApp('Real', 'TestApp');

      const res = { json: sinon.fake((param) => param) };
      await appController.appStop({ params: { appname: 'Bogus_TestApp' }, query: {} }, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      sinon.assert.notCalled(setOperatorStopped);
    });

    // "nothing there" settled as "stopped", so a command against a container that
    // does not exist answered that it had been stopped.
    it('does not report a container that is not installed as stopped', async () => {
      verificationHelperStub.resolves(true);
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      appReconciler.dockerActual.resolves({ reachable: true, exists: false, running: false });
      stubInstalledApp({ name: 'TestApp', version: 3 });

      const res = { json: sinon.fake((param) => param) };
      await appController.appStop({ params: { appname: 'TestApp' }, query: {} }, res);

      const message = JSON.stringify(res.json.firstCall.args[0]);
      expect(message, 'must not claim a stop').to.not.match(/TestApp stopped/);
      expect(message).to.match(/not installed on this node/);
    });

    it('should return error if app not found', async () => {
      verificationHelperStub.resolves(true);
      stubNoInstalledApp();

      const req = {
        params: { appname: 'NonExistentApp' },
        query: {},
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appKill(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
    });

    // The same privilege its siblings ask for. It refuses the node
    // operator, and ending someone else's app abruptly is not theirs to order
    // any more than starting or stopping it is.
    it('asks for a privilege that excludes the node operator', async () => {
      verificationHelperStub.resolves(false);

      const req = { params: { appname: 'TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appKill(req, res);

      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'TestApp' });
    });

    it('refuses a caller the narrower privilege rejects', async () => {
      verificationHelperStub.resolves(false);

      const req = { params: { appname: 'TestApp' }, query: {} };
      const res = { json: sinon.fake((param) => param) };
      await appController.appKill(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.code).to.equal(401);
    });
  });

  // Pause and unpause were removed: docker reports a paused container as running, so
  // the reconciler and load balancer keep treating it as healthy while it is frozen.
  // The routes answer with an error so a caller is not told the container stopped.
  describe('deprecated pause control', () => {
    beforeEach(() => {
      verificationHelperStub.resolves(true);
    });

    it('should refuse to pause and name the replacement', async () => {
      const req = { params: { appname: 'TestApp' }, query: {}, headers: {} };
      const res = { json: sinon.fake(param => param) };

      await appController.appPause(req, res);

      const result = res.json.firstCall.args[0];

      expect(result.status).to.equal('error');
      expect(result.data.name).to.equal('Deprecated');
      expect(result.data.message).to.include('appstop');
      // The in-band contract: wire status 200, outcome as `code` in the body -
      // the one field a caller switches on.
      expect(result.data.code).to.equal(410);
    });

    it('should refuse to unpause', async () => {
      const req = { params: { appname: 'TestApp' }, query: {}, headers: {} };
      const res = { json: sinon.fake(param => param) };

      await appController.appUnpause(req, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.code).to.equal(410);
    });

    it('should still refuse an unauthorized caller before saying anything else', async () => {
      verificationHelperStub.resolves(false);

      const req = { params: { appname: 'TestApp' }, query: {}, headers: {} };
      const res = { json: sinon.fake(param => param) };

      await appController.appPause(req, res);

      const result = res.json.firstCall.args[0];

      expect(result.status).to.equal('error');
      // Asserted by identity, not by negation: `not.equal('Deprecated')` is
      // satisfied by any other error name, including one from an unrelated throw
      // that never reached the privilege check at all.
      expect(result.data.name).to.equal('Unauthorized');
      // The route answers 410 whatever the caller, so the privilege decides only
      // which refusal they get. It asks for the same one as every other
      // app-scoped endpoint, so no handler asks for a privilege the operator passes.
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'TestApp' });
    });

    // Express's default extended query parser turns ?appname=a&appname=b into an
    // ARRAY and ?appname[x]=1 into an object. Neither has .split, and the split
    // runs ahead of verifyPrivilege because the app name is what the privilege is
    // scoped to - so this was reachable unauthenticated from the open internet.
    // Unguarded, the rejection was dropped and res was never written: the socket
    // stayed open with nothing left to answer it.
    [
      ['an array', ['a', 'b']],
      ['an object', { x: '1' }],
      ['a number', 7],
    ].forEach(([shape, appname]) => {
      it(`answers when the app name arrives as ${shape}, instead of hanging the socket`, async () => {
        const req = { params: {}, query: { appname }, headers: {} };
        const res = { json: sinon.fake(param => param) };

        await appController.appPause(req, res);

        sinon.assert.calledOnce(res.json);
        const result = res.json.firstCall.args[0];
        expect(result.status).to.equal('error');
        // Named, not merely answered. Without the shape check the split still
        // throws and the catch still answers - but with a raw TypeError about
        // `.split`, which says nothing to the caller and tells them the request
        // was rejected for a reason internal to us rather than for the name they
        // sent.
        expect(result.data.message).to.include('Invalid Flux App name');
      });

      it(`answers appunpause too when the app name arrives as ${shape}`, async () => {
        const req = { params: {}, query: { appname }, headers: {} };
        const res = { json: sinon.fake(param => param) };

        await appController.appUnpause(req, res);

        sinon.assert.calledOnce(res.json);
        expect(res.json.firstCall.args[0].data.message).to.include('Invalid Flux App name');
      });
    });

    it('does not consult the privilege check with a name it could not parse', async () => {
      const req = { params: {}, query: { appname: ['a', 'b'] }, headers: {} };
      const res = { json: sinon.fake(param => param) };

      await appController.appPause(req, res);

      sinon.assert.notCalled(verificationHelperStub);
    });
  });

  describe('stopAllNonFluxRunningApps tests', () => {
    it('should stop all non-Flux apps', async () => {
      const nonFluxApps = [
        { Id: 'container1', Names: ['/testapp1'] },
        { Id: 'container2', Names: ['/testapp2'] },
      ];
      const fluxApps = [
        { Id: 'container3', Names: ['/fluxapp1'] },
        { Id: 'container4', Names: ['/zelapp1'] },
      ];

      sinon.stub(dockerService, 'dockerListContainers').resolves([...nonFluxApps, ...fluxApps]);
      const stopStub = sinon.stub(dockerService, 'appDockerStop').resolves();
      const clock = sinon.useFakeTimers();

      // Start the function (it will call itself recursively)
      appController.stopAllNonFluxRunningApps();

      // Wait for first iteration to complete
      await clock.tickAsync(100);

      // Verify only non-Flux apps were stopped
      sinon.assert.calledTwice(stopStub);
      sinon.assert.calledWith(stopStub.firstCall, 'container1');
      sinon.assert.calledWith(stopStub.secondCall, 'container2');

      clock.restore();
    });

    it('leaves a container FluxOS runs for itself alone', async () => {
      // A file operation's container is created with no name, so docker gives
      // it a random one that no prefix test can tell from a tenant's. This
      // sweep runs every two hours, so before the label check it would stop a
      // long copy out from under the caller who asked for it.
      const executor = { Id: 'container-fileop', Names: ['/adoring_borg'], Labels: { 'runonflux.role': 'fileop' } };
      const foreign = { Id: 'container-foreign', Names: ['/watchtower'] };

      sinon.stub(dockerService, 'dockerListContainers').resolves([executor, foreign]);
      const stopStub = sinon.stub(dockerService, 'appDockerStop').resolves();
      const clock = sinon.useFakeTimers();

      appController.stopAllNonFluxRunningApps();
      await clock.tickAsync(100);

      sinon.assert.calledOnceWithExactly(stopStub, 'container-foreign');

      clock.restore();
    });
  });

  describe('executeAppGlobalCommand tests', () => {
    const thisNode = '192.168.1.3:16127';
    const otherNode = '192.168.1.2:16127';

    beforeEach(() => {
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(thisNode);
      sinon.stub(serviceHelper, 'delay').resolves();
    });

    it('sends the command to every instance that is not this node', async () => {
      sinon.stub(dbHelper, 'findInDatabase').resolves([
        { ip: '192.168.1.1:16127', name: 'TestApp' },
        { ip: otherNode, name: 'TestApp' },
      ]);
      const axiosStub = sinon.stub(axios, 'get').resolves({ status: 200 });

      await appController.executeAppGlobalCommand('TestApp', 'appstart', 'test-auth');

      sinon.assert.calledTwice(axiosStub);
      sinon.assert.calledWith(axiosStub, 'http://192.168.1.1:16127/apps/appstart/TestApp');
      sinon.assert.calledWith(axiosStub, `http://${otherNode}/apps/appstart/TestApp`);
    });

    it('runs the share for this node in process and sends this node no request', async () => {
      sinon.stub(dbHelper, 'findInDatabase').resolves([
        { ip: thisNode, name: 'TestApp' },
        { ip: otherNode, name: 'TestApp' },
      ]);
      const axiosStub = sinon.stub(axios, 'get').resolves({ status: 200 });
      const runHere = sinon.stub().resolves();

      await appController.executeAppGlobalCommand('TestApp', 'redeploy', 'test-auth', true, runHere);

      sinon.assert.calledOnceWithExactly(runHere, 'TestApp', true);
      sinon.assert.calledOnce(axiosStub);
      sinon.assert.calledWith(axiosStub, `http://${otherNode}/apps/redeploy/TestApp/true`);
    });

    it('runs a grant-authenticated caller\'s command here and sends it to no other node', async () => {
      sinon.stub(dbHelper, 'findInDatabase').resolves([
        { ip: thisNode, name: 'TestApp' },
        { ip: otherNode, name: 'TestApp' },
      ]);
      const axiosStub = sinon.stub(axios, 'get').resolves({ status: 200 });
      const runHere = sinon.stub().resolves();
      const caller = new SessionCaller({ fluxid: '1Owner', team: false, scope: 'control' });

      await appController.executeAppGlobalCommand('TestApp', 'apprestart', caller, undefined, runHere);

      sinon.assert.calledOnceWithExactly(runHere, 'TestApp', undefined);
      sinon.assert.notCalled(axiosStub);
    });

    it('leaves this node out when the caller gives no share for it', async () => {
      sinon.stub(dbHelper, 'findInDatabase').resolves([
        { ip: thisNode, name: 'TestApp' },
        { ip: otherNode, name: 'TestApp' },
      ]);
      const axiosStub = sinon.stub(axios, 'get').resolves({ status: 200 });

      await appController.executeAppGlobalCommand('TestApp', 'apprestart', 'test-auth');

      sinon.assert.calledOnce(axiosStub);
      sinon.assert.calledWith(axiosStub, `http://${otherNode}/apps/apprestart/TestApp`);
    });

    it('sends the query it is given to every other instance', async () => {
      sinon.stub(dbHelper, 'findInDatabase').resolves([
        { ip: thisNode, name: 'TestApp' },
        { ip: otherNode, name: 'TestApp' },
      ]);
      const axiosStub = sinon.stub(axios, 'get').resolves({ status: 200 });

      await appController.executeAppGlobalCommand('TestApp', 'apprestart', 'test-auth', undefined, undefined, { query: 'unlessstopped=true' });

      sinon.assert.calledOnce(axiosStub);
      sinon.assert.calledWith(axiosStub, `http://${otherNode}/apps/apprestart/TestApp?unlessstopped=true`);
    });

    it('logs a failure of the share for this node and still sends the others', async () => {
      sinon.stub(dbHelper, 'findInDatabase').resolves([
        { ip: thisNode, name: 'TestApp' },
        { ip: otherNode, name: 'TestApp' },
      ]);
      const axiosStub = sinon.stub(axios, 'get').resolves({ status: 200 });
      const failure = new Error('not installed here');
      const runHere = sinon.stub().rejects(failure);
      const errorStub = sinon.stub(log, 'error');

      await appController.executeAppGlobalCommand('TestApp', 'appstop', 'test-auth', undefined, runHere);

      sinon.assert.calledWith(axiosStub, `http://${otherNode}/apps/appstop/TestApp`);
      sinon.assert.calledWith(errorStub, failure);
    });

    // The route's global branch hands this node's share to the fan-out. With
    // this node listed after another instance, the share has run once its
    // effect lands, by which point the other instance has been sent its request.
    describe('the share each route runs on this node', () => {
      let axiosStub;

      beforeEach(() => {
        sinon.stub(dbHelper, 'findInDatabase').resolves([
          { ip: otherNode, name: 'TestApp' },
          { ip: thisNode, name: 'TestApp' },
        ]);
        axiosStub = sinon.stub(axios, 'get').resolves({ status: 200 });
        verificationHelperStub.resolves(true);
        stubInstalledApp({ name: 'TestApp', version: 3 });
        if (!appReconciler.applyIntent.restore) {
          sinon.stub(appReconciler, 'applyIntent').callsFake(async (id, mutate) => {
            await mutate();
            return true;
          });
        }
        if (!appsRuntimeState.setOperatorStopped.restore) sinon.stub(appsRuntimeState, 'setOperatorStopped');
        if (!appsRuntimeState.requestRestart.restore) sinon.stub(appsRuntimeState, 'requestRestart');
      });

      // Settles when the stub is first called: the last write of the share.
      function reaching(stub) {
        return new Promise((resolve) => {
          stub.callsFake(async () => resolve());
        });
      }

      const globalReq = () => ({ params: { appname: 'TestApp', global: 'true' }, query: {}, headers: { zelidauth: 'test-auth' } });
      const res = () => ({ json: sinon.fake((param) => param) });

      it('a global start clears the operator lock here', async () => {
        const reached = reaching(appsRuntimeState.setOperatorStopped);
        await appController.appStart(globalReq(), res());
        await reached;

        sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'TestApp', false);
        sinon.assert.notCalled(appsRuntimeState.requestRestart);
        sinon.assert.calledOnceWithExactly(axiosStub, `http://${otherNode}/apps/appstart/TestApp`, sinon.match.object);
      });

      it('a global stop takes the operator lock here', async () => {
        const reached = reaching(appsRuntimeState.setOperatorStopped);
        await appController.appStop(globalReq(), res());
        await reached;

        sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'TestApp', true);
        sinon.assert.calledOnceWithExactly(axiosStub, `http://${otherNode}/apps/appstop/TestApp`, sinon.match.object);
      });

      it('a global restart raises the restart generation here', async () => {
        const reached = reaching(appsRuntimeState.requestRestart);
        await appController.appRestart(globalReq(), res());
        await reached;
        sinon.assert.calledWith(appsRuntimeState.setOperatorStopped, 'TestApp', false);
        sinon.assert.calledOnceWithExactly(appsRuntimeState.requestRestart, 'TestApp');
        sinon.assert.calledOnceWithExactly(axiosStub, `http://${otherNode}/apps/apprestart/TestApp`, sinon.match.object);
      });
    });
  });

  describe('deliverGlobalCommand tests', () => {
    afterEach(() => sinon.restore());

    const boot503 = () => ({ response: { status: 503, headers: { 'retry-after': '15' } } });

    it('retries a node that answers 503 while booting, so the command lands', async () => {
      // Without the retry a global command aimed at a node mid-restart is
      // dropped on the first refusal and the app is never actually removed.
      const axiosStub = sinon.stub(axios, 'get');
      axiosStub.onFirstCall().rejects(boot503());
      axiosStub.onSecondCall().resolves({ status: 200 });
      const delayStub = sinon.stub(serviceHelper, 'delay').resolves();

      await appController.deliverGlobalCommand('http://node/apps/appremove/x', {});

      sinon.assert.calledTwice(axiosStub); // refused, then landed
      sinon.assert.calledOnce(delayStub); // waited between the two
    });

    it('gives up after the retry bound and warns rather than dropping silently', async () => {
      sinon.stub(axios, 'get').rejects(boot503());
      sinon.stub(serviceHelper, 'delay').resolves();
      const warnStub = sinon.stub(log, 'warn');

      await appController.deliverGlobalCommand('http://node/apps/appremove/x', {});

      sinon.assert.calledOnce(warnStub);
      expect(warnStub.firstCall.args[0]).to.include('not delivered');
    });

    it('does not retry a failure that is not a boot-gate 503', async () => {
      // A 500, a refused command, a real error - that is the node's answer, not
      // a self-resolving "come back later", so it is taken as final.
      const axiosStub = sinon.stub(axios, 'get').rejects({ response: { status: 500 } });
      const delayStub = sinon.stub(serviceHelper, 'delay').resolves();

      await appController.deliverGlobalCommand('http://node/apps/appremove/x', {});

      sinon.assert.calledOnce(axiosStub);
      sinon.assert.notCalled(delayStub);
    });
  });
});
