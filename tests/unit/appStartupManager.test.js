const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const { resetGlobalState } = require('./fixtures/globalState');
const proxyquire = require('proxyquire').noCallThru();

describe('appStartupManager tests', () => {
  let appStartupManager;
  let appUtilities;
  let logStub;
  let dbHelperStub;
  let dockerServiceStub;
  let fluxNetworkHelperStub;
  let nodeDosStateStub;
  let bootDeadlineStub;
  let upnpServiceStub;
  let registryManagerStub;
  let advancedWorkflowsStub;
  let appReconcilerStub;
  let appUninstallerStub;
  let globalStateStub;
  let appQueryServiceStub;
  let appPlacementsStub;
  let portManagerStub;
  let upnpdStub;
  let appSliceStub;
  let swapPoolStub;
  let nodeStatusMonitor;
  let confirmationStub;
  let appNetworkLinkerStub;
  let ownLocationLapseStub;
  // Boot's verdict as bootDeadline gives it: once the app database, this node's address
  // and the confirmation are known, or when a test passes the deadline with one.
  let passDeadline;
  // Peers this node holds, as the peer manager counts them.
  let peersHeld;
  // The owners holding the node out of service, and who listens for a new one.
  let stickyHolds;
  let holdListeners;
  const holdNode = (owner, reason) => {
    stickyHolds.set(owner, reason);
    holdListeners.forEach((listener) => listener(owner, reason));
  };

  beforeEach(() => {
    peersHeld = true;
    stickyHolds = new Map();
    holdListeners = [];
    appSliceStub = { stopEmptySlices: sinon.stub().resolves(0) };
    swapPoolStub = { reconcile: sinon.stub().resolves() };
    logStub = {
      info: sinon.stub(),
      warn: sinon.stub(),
      error: sinon.stub(),
    };

    dbHelperStub = {
      databaseConnection: sinon.stub(),
      findInDatabase: sinon.stub(),
    };

    dockerServiceStub = {
      dockerListContainers: sinon.stub(),
    };

    fluxNetworkHelperStub = {
      getLocalSocketAddress: sinon.stub(),
      waitForLocalSocketAddress: sinon.stub().resolves('10.0.0.1:16127'),
      allowAppPorts: sinon.stub().resolves({ failed: [], locked: false }),
    };

    // Boot's apps step ends at the deadline; read where the step starts.
    const deadlinePassed = new Promise((resolve) => { passDeadline = resolve; });
    let verdictGiven = null;
    bootDeadlineStub = {
      LOCAL_DATABASE: 'the local database answering',
      at: sinon.stub().callsFake(() => Date.now() + config.system.bootDeadlineMs),
      msLeft: sinon.stub().returns(config.system.bootDeadlineMs),
      verdict: sinon.stub().callsFake(() => {
        verdictGiven ??= Promise.race([
          Promise.all([
            globalStateStub.appDatabase.wait(),
            fluxNetworkHelperStub.waitForLocalSocketAddress(),
            confirmationStub.waitForConfirmationStatus(),
            !upnpdStub.connection() && upnpServiceStub.isUPNP() ? upnpServiceStub.whenUPNPReady() : null,
          ]).then(() => ({ held: false, unmet: [], appsUndecided: false })),
          deadlinePassed,
        ]);
        return verdictGiven;
      }),
    };
    nodeDosStateStub = {
      isNodeDos: sinon.stub().returns(false),
      isStickyDosHeldBy: sinon.stub().returns(false),
      setStickyDos: sinon.stub().callsFake((owner, reason) => holdNode(owner, reason)),
      clearStickyDos: sinon.stub(),
      StickyDosOwner: { HOST_STALL: 'hostStall', BOOT: 'boot' },
      onStickyDos: (listener) => {
        holdListeners.push(listener);
        stickyHolds.forEach((reason, owner) => listener(owner, reason));
        return () => { holdListeners = holdListeners.filter((other) => other !== listener); };
      },
      getStickyDosMessage: () => (stickyHolds.size ? [...stickyHolds.values()].join('; ') : null),
    };

    upnpServiceStub = {
      isUPNP: sinon.stub().returns(false),
      isUPNPReady: sinon.stub().returns(false),
      whenUPNPReady: sinon.stub().resolves(),
    };

    portManagerStub = {
      appsWithPorts: sinon.stub().resolves({ apps: [], unreadable: [] }),
      declareInstalledAppsPorts: sinon.stub().resolves(),
    };

    upnpdStub = { connection: sinon.stub().returns(null) };
    registryManagerStub = {
      getApplicationGlobalSpecifications: sinon.stub(),
    };

    advancedWorkflowsStub = {};

    // boot reconcile hands each component to the reconciler (the single actuator)
    appReconcilerStub = {
      enqueue: sinon.stub(),
    };

    appUninstallerStub = {
      removeAppLocally: sinon.stub().resolves('removed'),
      finishRemoval: sinon.stub(),
    };

    const mockDb = { db: sinon.stub().returns('mockDatabase') };
    dbHelperStub.databaseConnection.returns(mockDb);

    // The real module, with the three gate waits spied. The gates stay CLOSED -
    // this suite is about a startup that has not finished - and the waits are
    // stubbed to resolve so a test does not sit on a gate nothing here opens.
    // On the module itself those two are the same fact, which is why this has to
    // be sinon over the real object rather than an object asserting both.
    confirmationStub = {
      isConfirmed: sinon.stub().returns(true),
      isConfirmationStatusKnown: sinon.stub().returns(true),
      waitForConfirmed: sinon.stub().resolves(),
      waitForConfirmationStatus: sinon.stub().resolves(),
    };
    globalStateStub = resetGlobalState();
    sinon.stub(globalStateStub.appDatabase, 'wait').resolves();
    sinon.stub(globalStateStub, 'waitForDaemonReady').resolves();
    sinon.stub(globalStateStub, 'waitForBootContainerStateSettled').resolves();

    appPlacementsStub = {
      removeStrayPlacements: sinon.stub().resolves(0),
    };

    appQueryServiceStub = {
      installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
      decryptEnterpriseApps: sinon.stub().callsFake(async (apps) => ({ readable: apps, unreadable: [], inPlace: apps })),
    };

    appUtilities = proxyquire('../../ZelBack/src/services/utils/appUtilities', {
      '../dbHelper': dbHelperStub,
      '../../lib/log': logStub,
    });

    // The real module, fresh per test: its record of removals still running is what
    // boot shares with the monitor.
    nodeStatusMonitor = proxyquire('../../ZelBack/src/services/appMonitoring/nodeStatusMonitor', {});

    appNetworkLinkerStub = { reconcileAllAppNetworkLinks: sinon.stub().resolves() };
    ownLocationLapseStub = {
      outlastsMargin: (expireAt) => expireAt - 15000 > Date.now(),
      bootDecided: sinon.stub(),
    };
    appStartupManager = proxyquire('../../ZelBack/src/services/appLifecycle/appStartupManager', {
      '../../lib/log': logStub,
      '../dbHelper': dbHelperStub,
      '../dockerService': dockerServiceStub,
      '../serviceHelper': { delay: sinon.stub().resolves(), ensureNumber: (value) => Number(value) },
      '../appNetwork/portManager': portManagerStub,
      '../upnpService': upnpServiceStub,
      '../fluxNetworkHelper': fluxNetworkHelperStub,
      '../nodeDosState': nodeDosStateStub,
      '../utils/bootDeadline': bootDeadlineStub,
      '../appDatabase/registryManager': registryManagerStub,
      './advancedWorkflows': advancedWorkflowsStub,
      '../appMonitoring/appReconciler': appReconcilerStub,
      './appUninstaller': appUninstallerStub,
      './appSlice': appSliceStub,
      './appSwapPoolService': swapPoolStub,
      './appNetworkLinker': appNetworkLinkerStub,
      './ownLocationLapse': ownLocationLapseStub,
      '../appMonitoring/nodeStatusMonitor': nodeStatusMonitor,
      '../appManagement/appPlacements': appPlacementsStub,
      '../utils/globalState': globalStateStub,
      '../utils/peerState': { peerManager: { peers: { get ready() { return peersHeld; } } } },
      // runs the step again at once until it succeeds, as the real one does after a wait
      '../utils/untilSucceeds': {
        BOOT_STEP_RETRY_MS: 15000,
        untilSucceeds: async (what, step) => {
          for (;;) {
            try {
              return await step(); // eslint-disable-line no-await-in-loop
            } catch {
              // run it again
            }
          }
        },
      },
      '../appQuery/appQueryService': appQueryServiceStub,
      '../utils/appConstants': { localAppsInformation: 'localAppsInformation', ABSENCE_GRACE_MS: 420000, RUNNING_EXPIRY_MS: 7500000 },
      '../utils/appUtilities': appUtilities,
      '../nodeConfirmationService': confirmationStub,
      '../upnpd': upnpdStub,
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('appLocationLapsesAt', () => {
    it('answers when the record lapses while it is in the future', async () => {
      const expireAt = new Date(Date.now() + (60 * 1000));
      dbHelperStub.findInDatabase.resolves([{ expireAt }]);

      const result = await appUtilities.appLocationLapsesAt('myApp', '10.0.0.1:16127');

      expect(result).to.equal(expireAt.getTime());
    });

    it('answers 0 when no location records exist', async () => {
      dbHelperStub.findInDatabase.resolves([]);

      expect(await appUtilities.appLocationLapsesAt('myApp', '10.0.0.1:16127')).to.equal(0);
    });

    it('answers 0 when the records are null', async () => {
      dbHelperStub.findInDatabase.resolves(null);

      expect(await appUtilities.appLocationLapsesAt('myApp', '10.0.0.1:16127')).to.equal(0);
    });

    it('answers 0 when the record has lapsed', async () => {
      dbHelperStub.findInDatabase.resolves([{ expireAt: new Date(Date.now() - (60 * 1000)) }]);

      expect(await appUtilities.appLocationLapsesAt('myApp', '10.0.0.1:16127')).to.equal(0);
    });

    it('answers the latest expiry among the records, a lapsed one beside it', async () => {
      const validRecord = new Date(Date.now() + (300 * 1000));
      dbHelperStub.findInDatabase.resolves([
        { expireAt: new Date(Date.now() - (60 * 1000)) },
        { expireAt: new Date(Date.now() + (100 * 1000)) },
        { expireAt: validRecord },
      ]);

      expect(await appUtilities.appLocationLapsesAt('myApp', '10.0.0.1:16127')).to.equal(validRecord.getTime());
    });

    it('answers unknown when the records cannot be read, neither valid nor expired', async () => {
      dbHelperStub.findInDatabase.rejects(new Error('DB connection lost'));

      expect(await appUtilities.appLocationLapsesAt('myApp', '10.0.0.1:16127')).to.equal(null);
    });

    it('reads the records of the app at this address, by their expiry alone', async () => {
      dbHelperStub.findInDatabase.resolves([]);

      await appUtilities.appLocationLapsesAt('testApp', '192.168.1.1:16127');

      expect(dbHelperStub.findInDatabase.firstCall.args[2]).to.deep.equal({ name: 'testApp', ip: '192.168.1.1:16127' });
      expect(dbHelperStub.findInDatabase.firstCall.args[3]).to.deep.equal({ _id: 0, expireAt: 1 });
    });

    it('answers 0 when the record carries no expiry', async () => {
      dbHelperStub.findInDatabase.resolves([{ broadcastedAt: new Date() }]);

      expect(await appUtilities.appLocationLapsesAt('myApp', '10.0.0.1:16127')).to.equal(0);
    });
  });

  describe('reconcileAppsOnBoot - location check and removal', () => {
    const stoppedFluxContainers = [
      { Names: ['/fluxAppA'], State: 'exited' },
      { Names: ['/fluxAppB'], State: 'exited' },
      { Names: ['/fluxAppC'], State: 'exited' },
    ];

    const installedApps = [
      { name: 'AppA' },
      { name: 'AppB' },
      { name: 'AppC' },
    ];

    beforeEach(() => {
      // Default: installed apps in local DB
      dbHelperStub.findInDatabase.onFirstCall().resolves(installedApps);

      // Default: stopped containers
      dockerServiceStub.dockerListContainers.resolves(stoppedFluxContainers);

      // Default: no g: syncthing mode
      registryManagerStub.getApplicationGlobalSpecifications.resolves({ version: 3, containerData: '' });

    });

    it('should start app when location record has not expired', async () => {
      // Only one stopped container
      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/fluxAppA'], State: 'exited' },
      ]);
      dbHelperStub.findInDatabase.onFirstCall().resolves([{ name: 'AppA' }]);

      // Valid location record (expireAt in the future)
      const futureExpiry = new Date(Date.now() + (300 * 1000));
      dbHelperStub.findInDatabase.onSecondCall().resolves([{ expireAt: futureExpiry }]);

      const results = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

      expect(results.appsStarted).to.deep.equal(['AppA']);
      expect(results.appsLeaving).to.deep.equal([]);
      expect(appReconcilerStub.enqueue.calledWith('AppA')).to.equal(true);
    });

    it('decides to remove an app whose location record has expired, holding it as departing, and removes nothing itself', async () => {
      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/fluxAppA'], State: 'exited' },
      ]);
      dbHelperStub.findInDatabase.onFirstCall().resolves([{ name: 'AppA' }]);

      // Expired location record (expireAt in the past)
      const pastExpiry = new Date(Date.now() - (60 * 1000));
      dbHelperStub.findInDatabase.onSecondCall().resolves([{ expireAt: pastExpiry }]);

      const results = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

      expect(results.appsLeaving).to.deep.equal(['AppA']);
      expect(results.appsStarted).to.deep.equal([]);
      expect(globalStateStub.departingApps.has('AppA'), 'not held as departing').to.equal(true);
      expect(appUninstallerStub.removeAppLocally.called, 'removed before boot decided').to.equal(false);
      expect(appReconcilerStub.enqueue.called).to.equal(false);
      globalStateStub.departingApps.leave('AppA');
    });

    it('decides to remove an app whose location record is missing', async () => {
      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/fluxAppA'], State: 'exited' },
      ]);
      dbHelperStub.findInDatabase.onFirstCall().resolves([{ name: 'AppA' }]);

      // No location records
      dbHelperStub.findInDatabase.onSecondCall().resolves([]);

      const results = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

      expect(results.appsLeaving).to.deep.equal(['AppA']);
      expect(results.appsStarted).to.deep.equal([]);
      globalStateStub.departingApps.leave('AppA');
    });

    it('should handle mixed apps: start valid, remove expired', async () => {
      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/fluxAppA'], State: 'exited' },
        { Names: ['/fluxAppB'], State: 'exited' },
      ]);
      dbHelperStub.findInDatabase.onFirstCall().resolves([
        { name: 'AppA' },
        { name: 'AppB' },
      ]);

      // AppA has valid location (expireAt in the future)
      const futureExpiry = new Date(Date.now() + (300 * 1000));
      dbHelperStub.findInDatabase.onSecondCall().resolves([{ expireAt: futureExpiry }]);

      // AppB has expired location (expireAt in the past)
      const pastExpiry = new Date(Date.now() - (60 * 1000));
      dbHelperStub.findInDatabase.onThirdCall().resolves([{ expireAt: pastExpiry }]);

      const results = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

      expect(results.appsStarted).to.deep.equal(['AppA']);
      expect(results.appsLeaving).to.deep.equal(['AppB']);
      globalStateStub.departingApps.leave('AppB');
    });

    describe('an app whose location record cannot be read', () => {
      const futureExpiry = () => new Date(Date.now() + (300 * 1000));
      // lets the reconcile run up to the read it waits on
      const settle = () => new Promise((resolve) => { setImmediate(resolve); });

      beforeEach(() => {
        dockerServiceStub.dockerListContainers.resolves([
          { Names: ['/fluxAppA'], State: 'exited' },
        ]);
        dbHelperStub.findInDatabase.onFirstCall().resolves([{ name: 'AppA' }]);
        dbHelperStub.findInDatabase.onSecondCall().rejects(new Error('DB error'));
      });

      it('is held, neither started nor removed, and boot waits for it', async () => {
        // the record answers only once the test has looked
        let answer;
        dbHelperStub.findInDatabase.onThirdCall().returns(new Promise((resolve) => { answer = resolve; }));

        let returned = false;
        const reconciling = appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127').then((results) => { returned = true; return results; });
        await settle();

        expect(returned, 'boot decided its apps with one still held').to.equal(false);
        expect(globalStateStub.unconfirmedApps.has('AppA'), 'the app was not held').to.equal(true);
        expect(appUninstallerStub.removeAppLocally.called, 'an app whose location is unknown was removed').to.equal(false);
        expect(appUninstallerStub.finishRemoval.called, 'an app whose location is unknown was handed to be removed').to.equal(false);
        expect(appReconcilerStub.enqueue.called, 'an app whose location is unknown was started').to.equal(false);

        answer([{ expireAt: futureExpiry() }]);
        expect((await reconciling).appsUnconfirmed).to.deep.equal(['AppA']);
      });

      it('is started and released once its record reads valid', async () => {
        const expireAt = futureExpiry();
        dbHelperStub.findInDatabase.onThirdCall().resolves([{ expireAt }]);

        await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

        sinon.assert.calledOnceWithExactly(appReconcilerStub.enqueue, 'AppA');
        expect(globalStateStub.unconfirmedApps.has('AppA'), 'a confirmed app is still held').to.equal(false);
        expect(appUninstallerStub.removeAppLocally.called).to.equal(false);
      });

      it('has its record read again until it answers', async () => {
        dbHelperStub.findInDatabase.onThirdCall().rejects(new Error('DB error'));
        dbHelperStub.findInDatabase.onCall(3).rejects(new Error('DB error'));
        dbHelperStub.findInDatabase.onCall(4).resolves([{ expireAt: futureExpiry() }]);

        await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

        expect(dbHelperStub.findInDatabase.callCount, 'the record was not read until it answered').to.equal(5);
        sinon.assert.calledOnceWithExactly(appReconcilerStub.enqueue, 'AppA');
      });

      it('ends boot\'s app step when its record has not answered by the deadline, deciding nothing', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['Date'] });
        try {
          // every later read fails, and each failure is a retry's wait gone by
          dbHelperStub.findInDatabase.callsFake(async () => {
            clock.tick(15000);
            throw new Error('DB error');
          });

          const outcome = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127').then(() => null, (error) => error);

          expect(outcome?.message).to.match(/did not decide its apps by its deadline/);
          expect(appReconcilerStub.enqueue.called, 'an app whose location is unknown was started').to.equal(false);
          expect(appUninstallerStub.removeAppLocally.called, 'an app whose location is unknown was removed').to.equal(false);
        } finally {
          clock.restore();
        }
      });

      it('is decided for removal once its record reads as lapsing too soon to announce it, never started', async () => {
        dbHelperStub.findInDatabase.onThirdCall().resolves([{ expireAt: new Date(Date.now() + 10000) }]);

        const results = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

        expect(results.appsLeaving).to.deep.equal(['AppA']);
        expect(globalStateStub.departingApps.has('AppA'), 'not held as departing').to.equal(true);
        expect(appReconcilerStub.enqueue.called, 'an app whose record lapses within the margin was started').to.equal(false);
        globalStateStub.departingApps.leave('AppA');
      });

      it('is decided for removal once its record reads expired: held as departing in place of its hold', async () => {
        dbHelperStub.findInDatabase.onThirdCall().resolves([]);

        const results = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

        expect(results.appsLeaving).to.deep.equal(['AppA']);
        expect(globalStateStub.departingApps.has('AppA'), 'not held as departing').to.equal(true);
        expect(globalStateStub.unconfirmedApps.has('AppA')).to.equal(false);
        expect(appUninstallerStub.removeAppLocally.called, 'removed before boot decided').to.equal(false);
        expect(appReconcilerStub.enqueue.called, 'an app whose location expired was started').to.equal(false);
        globalStateStub.departingApps.leave('AppA');
      });

      describe('whose hold ends before its record is read', () => {
        // The record answers only when the test says, after it has ended the hold.
        const recordAnswersLater = () => {
          let answer;
          dbHelperStub.findInDatabase.onThirdCall().returns(new Promise((resolve) => { answer = resolve; }));
          return (records) => answer(records);
        };

        it('is not removed when it was uninstalled meanwhile and its record reads expired', async () => {
          const answer = recordAnswersLater();
          const reconciling = appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');
          await settle();

          globalStateStub.unconfirmedApps.delete('AppA');
          answer([]);
          const results = await reconciling;

          expect(results.appsLeaving, 'decided the removal of an app installed again after its uninstall').to.deep.equal([]);
          expect(globalStateStub.departingApps.has('AppA')).to.equal(false);
          expect(appReconcilerStub.enqueue.called).to.equal(false);
        });

        it('is not started when it was uninstalled meanwhile and its record reads valid', async () => {
          const answer = recordAnswersLater();
          const reconciling = appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');
          await settle();

          globalStateStub.unconfirmedApps.delete('AppA');
          answer([{ expireAt: futureExpiry() }]);
          const results = await reconciling;

          expect(appReconcilerStub.enqueue.called, 'started an app on the word of a hold that had ended').to.equal(false);
          expect(results.appsLeaving).to.deep.equal([]);
        });

        it('decides nothing for a later hold under the same name, and leaves that hold in place', async () => {
          const answer = recordAnswersLater();
          const reconciling = appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');
          await settle();

          const later = Symbol('AppA');
          globalStateStub.unconfirmedApps.set('AppA', later);
          answer([]);
          const results = await reconciling;

          expect(results.appsLeaving, 'decided an app another hold now covers').to.deep.equal([]);
          expect(globalStateStub.departingApps.has('AppA')).to.equal(false);
          expect(globalStateStub.unconfirmedApps.get('AppA'), 'released a hold that was not its own').to.equal(later);
        });
      });

      it('has only the components boot starts started, when its g: components are left to the election', async () => {
        dockerServiceStub.dockerListContainers.resolves([
          { Names: ['/fluxweb_MixedApp'], State: 'exited' },
          { Names: ['/fluxdb_MixedApp'], State: 'exited' },
        ]);
        dbHelperStub.findInDatabase.onFirstCall().resolves([{ name: 'MixedApp' }]);
        registryManagerStub.getApplicationGlobalSpecifications.withArgs('MixedApp').resolves({
          version: 8,
          name: 'MixedApp',
          compose: [
            { name: 'web', containerData: '' },
            { name: 'db', containerData: 'g:/data' },
          ],
        });
        dbHelperStub.findInDatabase.onThirdCall().resolves([{ expireAt: futureExpiry() }]);

        await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

        sinon.assert.calledOnceWithExactly(appReconcilerStub.enqueue, 'web_MixedApp');
      });
    });

    it('should check location after g: syncthing check', async () => {
      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/fluxSyncApp'], State: 'exited' },
        { Names: ['/fluxNormalApp'], State: 'exited' },
      ]);
      dbHelperStub.findInDatabase.onFirstCall().resolves([
        { name: 'SyncApp' },
        { name: 'NormalApp' },
      ]);

      // SyncApp uses g: syncthing mode
      registryManagerStub.getApplicationGlobalSpecifications.withArgs('SyncApp').resolves({
        version: 3,
        containerData: 'g:/data',
      });
      // NormalApp does not
      registryManagerStub.getApplicationGlobalSpecifications.withArgs('NormalApp').resolves({
        version: 3,
        containerData: '',
      });

      // NormalApp has expired location
      dbHelperStub.findInDatabase.onSecondCall().resolves([]);

      const results = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

      // SyncApp skipped by g: mode check (before location check)
      expect(results.appsSkippedGMode).to.deep.equal(['SyncApp']);
      // NormalApp removed because location expired
      expect(results.appsLeaving).to.deep.equal(['NormalApp']);
      expect(results.appsStarted).to.deep.equal([]);
      globalStateStub.departingApps.leave('NormalApp');
    });

    it('should partially start mixed compose: non-g components only, g: component left for masterSlaveApps', async () => {
      // Mixed compose app: web (no g:) + db (g:) — both stopped at boot
      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/fluxweb_MixedApp'], State: 'exited' },
        { Names: ['/fluxdb_MixedApp'], State: 'exited' },
      ]);
      dbHelperStub.findInDatabase.onFirstCall().resolves([{ name: 'MixedApp' }]);

      registryManagerStub.getApplicationGlobalSpecifications.withArgs('MixedApp').resolves({
        version: 8,
        name: 'MixedApp',
        compose: [
          { name: 'web', containerData: '' },
          { name: 'db', containerData: 'g:/data' },
        ],
      });

      // Valid location
      const futureExpiry = new Date(Date.now() + (300 * 1000));
      dbHelperStub.findInDatabase.onSecondCall().resolves([{ expireAt: futureExpiry }]);

      const results = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

      expect(results.appsPartiallyStarted).to.deep.equal(['MixedApp']);
      expect(results.appsStarted).to.deep.equal([]);
      expect(results.appsSkippedGMode).to.deep.equal([]);
      // Non-g component enqueued for the reconciler
      expect(appReconcilerStub.enqueue.calledWith('web_MixedApp')).to.equal(true);
      // g: component NOT enqueued here (left for masterSlaveApps)
      expect(appReconcilerStub.enqueue.calledWith('db_MixedApp')).to.equal(false);
    });

    it('should skip a compose app where every component is g:', async () => {
      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/fluxa_AllGApp'], State: 'exited' },
        { Names: ['/fluxb_AllGApp'], State: 'exited' },
      ]);
      dbHelperStub.findInDatabase.onFirstCall().resolves([{ name: 'AllGApp' }]);

      registryManagerStub.getApplicationGlobalSpecifications.withArgs('AllGApp').resolves({
        version: 8,
        name: 'AllGApp',
        compose: [
          { name: 'a', containerData: 'g:/x' },
          { name: 'b', containerData: 'g:/y' },
        ],
      });

      const results = await appStartupManager.reconcileAppsOnBoot('10.0.0.1:16127');

      expect(results.appsSkippedGMode).to.deep.equal(['AllGApp']);
      expect(results.appsStarted).to.deep.equal([]);
      expect(results.appsPartiallyStarted).to.deep.equal([]);
      expect(appReconcilerStub.enqueue.called).to.equal(false);
    });
  });

  describe('getNonGComponentIdentifiers', () => {
    it('should return empty array when appSpec is null', () => {
      expect(appUtilities.getNonGComponentIdentifiers(null, 'AppA')).to.deep.equal([]);
    });

    it('should return [appName] for a v<=3 app with no g:', () => {
      const spec = { version: 3, containerData: '' };
      expect(appUtilities.getNonGComponentIdentifiers(spec, 'AppA')).to.deep.equal(['AppA']);
    });

    it('should return [] for a v<=3 app with g:', () => {
      const spec = { version: 3, containerData: 'g:/data' };
      expect(appUtilities.getNonGComponentIdentifiers(spec, 'AppA')).to.deep.equal([]);
    });

    it('should return all component identifiers for a compose app with no g:', () => {
      const spec = {
        version: 8,
        name: 'AppA',
        compose: [
          { name: 'web', containerData: '' },
          { name: 'cache', containerData: 'r:/data' },
        ],
      };
      expect(appUtilities.getNonGComponentIdentifiers(spec, 'AppA'))
        .to.deep.equal(['web_AppA', 'cache_AppA']);
    });

    it('should return [] for a compose app where every component is g:', () => {
      const spec = {
        version: 8,
        name: 'AppA',
        compose: [
          { name: 'a', containerData: 'g:/x' },
          { name: 'b', containerData: 'g:/y' },
        ],
      };
      expect(appUtilities.getNonGComponentIdentifiers(spec, 'AppA')).to.deep.equal([]);
    });

    it('should return only the non-g identifiers for a mixed compose app', () => {
      const spec = {
        version: 8,
        name: 'AppA',
        compose: [
          { name: 'web', containerData: '' },
          { name: 'db', containerData: 'g:/data' },
          { name: 'worker', containerData: 'r:/q' },
        ],
      };
      expect(appUtilities.getNonGComponentIdentifiers(spec, 'AppA'))
        .to.deep.equal(['web_AppA', 'worker_AppA']);
    });

    it('should fall back to the supplied appName when appSpec.name is missing', () => {
      const spec = {
        version: 8,
        compose: [{ name: 'web', containerData: '' }],
      };
      expect(appUtilities.getNonGComponentIdentifiers(spec, 'AppA'))
        .to.deep.equal(['web_AppA']);
    });
  });

  describe('manageAppsOnBoot', () => {
    // lets the removals boot started in the background run as far as they can
    const removalsRun = () => new Promise((resolve) => { setImmediate(resolve); });
    describe('on a node that maps through UPnP', () => {
      const KEEP = { machineRebooted: false, downtimeMs: 1000, cleanShutdown: true };

      beforeEach(() => {
        upnpServiceStub.isUPNP.returns(true);
        dockerServiceStub.dockerListContainers.resolves([]);
        dbHelperStub.findInDatabase.resolves([]);
      });

      it('reconciles its apps only once the router has taken its ports', async () => {
        let mapped;
        upnpServiceStub.whenUPNPReady.returns(new Promise((resolve) => { mapped = resolve; }));

        const booting = appStartupManager.manageAppsOnBoot(KEEP);
        await new Promise((resolve) => { setImmediate(resolve); });
        expect(globalStateStub.bootContainerStateSettled, 'decided before the router took its ports').to.not.equal(true);
        mapped();

        expect(await booting).to.equal('reconciled');
        sinon.assert.notCalled(nodeDosStateStub.setStickyDos);
      });

      it('waits for the router until boot\'s deadline holds the node out, and leaves its apps to the hold\'s removal', async () => {
        upnpServiceStub.whenUPNPReady.returns(new Promise(() => {}));
        appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });

        const booting = appStartupManager.manageAppsOnBoot(KEEP);
        await new Promise((resolve) => { setImmediate(resolve); });
        nodeDosStateStub.setStickyDos('boot', 'boot did not meet the router taking this node\'s ports within 300s of FluxOS\'s start');

        expect(await booting).to.equal('outOfService');
        sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
        expect(globalStateStub.bootContainerStateSettled).to.equal(true);
      });

      it('waits on nothing of flux-upnpd where it maps the node\'s ports, and never holds the node out for it', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          upnpdStub.connection.returns('/run/flux-upnpd/api.sock');
          upnpServiceStub.whenUPNPReady.returns(new Promise(() => {}));

          expect(await appStartupManager.manageAppsOnBoot(KEEP)).to.equal('reconciled');

          sinon.assert.notCalled(upnpServiceStub.whenUPNPReady);
          sinon.assert.notCalled(nodeDosStateStub.setStickyDos);
        } finally {
          clock.restore();
        }
      });

    });

    describe('boot\'s deadline', () => {
      const KEEP = { machineRebooted: false, downtimeMs: 1000, cleanShutdown: true };
      const EXPIRED = { machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false };

      it('is met once boot keeps its apps, while it re-links their networks', async () => {
        dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxAppA'], State: 'exited' }]);
        registryManagerStub.getApplicationGlobalSpecifications.resolves({ version: 3, containerData: '' });
        const futureExpiry = new Date(Date.now() + (300 * 1000));
        dbHelperStub.findInDatabase.callsFake(async (database, collection, query) => (query && query.ip ? [{ expireAt: futureExpiry }] : [{ name: 'AppA' }]));
        const linking = new Promise((resolve) => {
          appNetworkLinkerStub.reconcileAllAppNetworkLinks.callsFake(() => { resolve(); return new Promise(() => {}); });
        });

        appStartupManager.manageAppsOnBoot(KEEP);
        await linking;

        sinon.assert.calledOnceWithExactly(appReconcilerStub.enqueue, 'AppA');
        expect(globalStateStub.bootAppsDecided, 'boot\'s deadline still waits on the network links').to.equal(true);
        expect(globalStateStub.bootContainerStateSettled).to.not.equal(true);
      });

      it('is met, and boot settles, once boot decides to remove every app, each held until its removal ends', async () => {
        appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });
        let removed;
        const removing = new Promise((resolve) => {
          appUninstallerStub.removeAppLocally.callsFake(() => { resolve(); return new Promise((done) => { removed = done; }); });
        });

        expect(await appStartupManager.manageAppsOnBoot(EXPIRED)).to.equal('locationsExpired');
        await removing;

        expect(globalStateStub.bootContainerStateSettled, 'boot waited on the removals').to.equal(true);
        expect(globalStateStub.departingApps.has('app1'), 'not held while it is removed').to.equal(true);
        removed('removed');
        await removalsRun();
        expect(globalStateStub.departingApps.has('app1')).to.equal(false);
      });

      [
        ['its locations expired', () => EXPIRED],
        ['it is not confirmed', () => { confirmationStub.isConfirmed.returns(false); return KEEP; }],
        ['it is in DOS', () => { nodeDosStateStub.isNodeDos.returns(true); return KEEP; }],
      ].forEach(([why, arrange]) => {
        it(`holds every app as departing before it decides to remove them all because ${why}, and releases each once removed`, async () => {
          const context = arrange();
          appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });
          let departingWhenDecided = null;
          globalStateStub.waitForBootAppsDecided().then(() => { departingWhenDecided = globalStateStub.departingApps.has('app1'); });

          await appStartupManager.manageAppsOnBoot(context);
          await removalsRun();

          expect(departingWhenDecided, 'the decision was known before the app was held').to.equal(true);
          sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'app1');
          expect(globalStateStub.departingApps.has('app1')).to.equal(false);
        });
      });

      describe('an app with no valid location record', () => {
        const arrangeLapsed = () => {
          dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxAppA'], State: 'exited' }]);
          registryManagerStub.getApplicationGlobalSpecifications.resolves({ version: 3, containerData: '' });
          dbHelperStub.findInDatabase.callsFake(async (database, collection, query) => (query && query.ip ? [] : [{ name: 'AppA' }]));
        };

        it('is removed once boot has settled, held as departing until its removal ends, telling the network nothing', async () => {
          arrangeLapsed();
          let removed;
          const removing = new Promise((resolve) => {
            appUninstallerStub.removeAppLocally.callsFake(() => { resolve(); return new Promise((done) => { removed = done; }); });
          });

          expect(await appStartupManager.manageAppsOnBoot(KEEP)).to.equal('reconciled');
          await removing;

          expect(globalStateStub.bootContainerStateSettled, 'boot waited on the removal').to.equal(true);
          expect(globalStateStub.departingApps.has('AppA'), 'not held as departing while it is removed').to.equal(true);
          removed('removed');
          await removalsRun();
          sinon.assert.calledOnceWithExactly(appUninstallerStub.removeAppLocally, 'AppA', null, true, true, false);
          expect(globalStateStub.departingApps.has('AppA')).to.equal(false);
          expect(appReconcilerStub.enqueue.called, 'an app with no valid location was started').to.equal(false);
        });

        it('is removed, never started, when its record lapses too soon to announce it', async () => {
          dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxAppA'], State: 'exited' }]);
          registryManagerStub.getApplicationGlobalSpecifications.resolves({ version: 3, containerData: '' });
          dbHelperStub.findInDatabase.callsFake(async (database, collection, query) => (query && query.ip ? [{ expireAt: new Date(Date.now() + 10000) }] : [{ name: 'AppA' }]));

          expect(await appStartupManager.manageAppsOnBoot(KEEP)).to.equal('reconciled');
          await removalsRun();

          sinon.assert.calledOnceWithExactly(appUninstallerStub.removeAppLocally, 'AppA', null, true, true, false);
          expect(appReconcilerStub.enqueue.called, 'an app whose record lapses within the margin was started').to.equal(false);
        });

        it('stays held as departing while its removal runs past the removal deadline, until the removal ends', async () => {
          const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          try {
            arrangeLapsed();
            let removed;
            appUninstallerStub.removeAppLocally.callsFake(() => new Promise((done) => { removed = done; }));

            await appStartupManager.manageAppsOnBoot(KEEP);
            await clock.tickAsync(config.fluxapps.appRemovalDeadlineMs + 1);

            expect(globalStateStub.departingApps.has('AppA'), 'released while its removal still runs').to.equal(true);
            removed('removed');
            await clock.tickAsync(0);
            expect(globalStateStub.departingApps.has('AppA')).to.equal(false);
          } finally {
            clock.restore();
          }
        });

        it('is handed to be finished, never started, when its removal does not finish', async () => {
          arrangeLapsed();
          appUninstallerStub.removeAppLocally.resolves('failed');

          expect(await appStartupManager.manageAppsOnBoot(KEEP)).to.equal('reconciled');
          await removalsRun();

          sinon.assert.calledOnceWithExactly(appUninstallerStub.finishRemoval, 'AppA', true, false);
          expect(appReconcilerStub.enqueue.called, 'an app boot could not remove was started').to.equal(false);
        });

        it('is left held by nothing of boot\'s own when boot then misses its deadline and removes every app', async () => {
          const clock = sinon.useFakeTimers({ toFake: ['Date'] });
          try {
            dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxAppA'], State: 'exited' }, { Names: ['/fluxAppB'], State: 'exited' }]);
            registryManagerStub.getApplicationGlobalSpecifications.resolves({ version: 3, containerData: '' });
            dbHelperStub.findInDatabase.callsFake(async (database, collection, query) => {
              if (!query?.ip) return [{ name: 'AppA' }, { name: 'AppB' }];
              if (query.name === 'AppA') return [];
              clock.tick(15000);
              throw new Error('DB error');
            });
            appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'AppA' }, { name: 'AppB' }] });

            expect(await appStartupManager.manageAppsOnBoot(KEEP)).to.equal('appsUndecided');
            await removalsRun();

            sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'AppA');
            expect(globalStateStub.departingApps.has('AppA'), 'still held as departing once removed').to.equal(false);
          } finally {
            clock.restore();
          }
        });
      });

      it('checks each place against the address boot waited for, and keeps each app until its place lapses', async () => {
        let addressKnown;
        fluxNetworkHelperStub.waitForLocalSocketAddress.returns(new Promise((resolve) => { addressKnown = resolve; }));
        dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxAppA'], State: 'exited' }]);
        registryManagerStub.getApplicationGlobalSpecifications.resolves({ version: 3, containerData: '' });
        const lapsesAt = new Date(Date.now() + (300 * 1000));
        dbHelperStub.findInDatabase.callsFake(async (database, collection, query) => (query && query.ip ? [{ expireAt: lapsesAt }] : [{ name: 'AppA' }]));

        const boot = appStartupManager.manageAppsOnBoot(KEEP);
        await new Promise((resolve) => { setImmediate(resolve); });
        expect(dbHelperStub.findInDatabase.calledWithMatch(sinon.match.any, sinon.match.any, { ip: sinon.match.string }), 'a place was read before the address was known').to.equal(false);
        addressKnown('25.1.0.7:16127');
        expect(await boot).to.equal('reconciled');

        sinon.assert.calledWithMatch(dbHelperStub.findInDatabase, sinon.match.any, sinon.match.any, { name: 'AppA', ip: '25.1.0.7:16127' });
        sinon.assert.calledOnceWithExactly(appReconcilerStub.enqueue, 'AppA');
        sinon.assert.called(ownLocationLapseStub.bootDecided);
      });
    });

    describe('the ports flux-upnpd is given', () => {
      const KEEP = { machineRebooted: false, downtimeMs: 1000, cleanShutdown: true };
      const EXPIRED = { machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false };
      const reconciled = () => logStub.info.getCalls().find((call) => /Starting boot reconciliation/.test(call.args[0]));

      beforeEach(() => {
        upnpServiceStub.isUPNP.returns(true);
        dockerServiceStub.dockerListContainers.resolves([]);
        dbHelperStub.findInDatabase.resolves([]);
      });

      it('are declared before the reconcile where FluxOS maps through the router itself', async () => {
        await appStartupManager.manageAppsOnBoot(KEEP);

        sinon.assert.calledOnce(portManagerStub.declareInstalledAppsPorts);
        expect(portManagerStub.declareInstalledAppsPorts.firstCall.calledBefore(reconciled())).to.equal(true);
      });

      it('are the installed apps\' once boot has reconciled them, where flux-upnpd maps the node\'s ports', async () => {
        upnpdStub.connection.returns('/run/flux-upnpd/api.sock');

        await appStartupManager.manageAppsOnBoot(KEEP);

        sinon.assert.calledOnce(portManagerStub.declareInstalledAppsPorts);
        expect(portManagerStub.declareInstalledAppsPorts.firstCall.calledAfter(reconciled())).to.equal(true);
      });

      it('wait on boot having decided the apps, and boot\'s deadline does not wait on them', async () => {
        upnpdStub.connection.returns('/run/flux-upnpd/api.sock');
        const declaring = new Promise((resolve) => {
          portManagerStub.declareInstalledAppsPorts.callsFake(() => { resolve(); return new Promise(() => {}); });
        });

        appStartupManager.manageAppsOnBoot(KEEP);
        await declaring;

        expect(globalStateStub.bootAppsDecided, 'boot\'s deadline still waits on flux-upnpd').to.equal(true);
        expect(globalStateStub.bootContainerStateSettled).to.not.equal(true);
      });

      it('are declared once boot decides to remove them all, with every app held as departing', async () => {
        upnpdStub.connection.returns('/run/flux-upnpd/api.sock');
        appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });
        let removed;
        appUninstallerStub.removeAppLocally.returns(new Promise((done) => { removed = done; }));
        let departingWhenDeclared = null;
        portManagerStub.declareInstalledAppsPorts.callsFake(async () => { departingWhenDeclared = globalStateStub.departingApps.has('app1'); });

        await appStartupManager.manageAppsOnBoot(EXPIRED);
        await removalsRun();

        sinon.assert.calledOnce(portManagerStub.declareInstalledAppsPorts);
        expect(departingWhenDeclared, 'declared with an app being removed not held').to.equal(true);
        removed('removed');
        await removalsRun();
      });

      it('are the installed apps\' when boot leaves them to an out-of-service hold', async () => {
        upnpdStub.connection.returns('/run/flux-upnpd/api.sock');
        holdNode('insightExplorer', 'fluxd is running without insightexplorer=1');

        await appStartupManager.manageAppsOnBoot(KEEP);

        sinon.assert.calledOnce(portManagerStub.declareInstalledAppsPorts);
        sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
      });
    });

    describe('a node held out of service', () => {
      const never = () => new Promise(() => {});
      const VALID = { machineRebooted: false, downtimeMs: 1000, cleanShutdown: true };
      const EXPIRED = { machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false };

      beforeEach(() => {
        appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });
      });

      // Each wait is held until the node is held, so what boot does next is what the hold decided.
      const holdDuring = async (bootContext, wait) => {
        let reached;
        const waiting = new Promise((resolve) => { reached = resolve; });
        wait.callsFake(() => { reached(); return never(); });
        const boot = appStartupManager.manageAppsOnBoot(bootContext);
        await waiting;
        holdNode('insightExplorer', 'fluxd is running without insightexplorer=1');
        await boot;
      };

      const leftToTheHold = () => {
        sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
        sinon.assert.notCalled(appReconcilerStub.enqueue);
        sinon.assert.calledWithMatch(logStub.error, /out of service \(fluxd is running without insightexplorer=1\); its removal unloads the apps/);
        expect(globalStateStub.bootContainerStateSettled).to.equal(true);
      };

      it('is left to the hold\'s removal when it is held before boot decides, even with its locations expired', async () => {
        holdNode('insightExplorer', 'fluxd is running without insightexplorer=1');

        expect(await appStartupManager.manageAppsOnBoot(EXPIRED)).to.equal('outOfService');

        leftToTheHold();
        sinon.assert.notCalled(globalStateStub.waitForDaemonReady);
      });

      it('is left to the hold\'s removal when it is held while boot waits for fluxd', async () => {
        await holdDuring(VALID, globalStateStub.waitForDaemonReady);

        leftToTheHold();
        sinon.assert.notCalled(confirmationStub.waitForConfirmationStatus);
      });

      it('is left to the hold\'s removal when it is held while boot waits for confirmation, confirmed or not', async () => {
        confirmationStub.isConfirmed.returns(false);

        await holdDuring(VALID, confirmationStub.waitForConfirmationStatus);

        leftToTheHold();
      });

      it('is left to the hold\'s removal when it is held while boot waits for the app database', async () => {
        await holdDuring(VALID, globalStateStub.appDatabase.wait);

        leftToTheHold();
      });

      it('goes on waiting when a hold is released while boot waits, and decides once the wait ends', async () => {
        let daemonReady;
        globalStateStub.waitForDaemonReady.returns(new Promise((resolve) => { daemonReady = resolve; }));
        const boot = appStartupManager.manageAppsOnBoot(VALID);
        await new Promise((resolve) => { setImmediate(resolve); });
        holdNode('ipChanges', 'IP changes over the limit allowed, one in 20 hours');
        stickyHolds.delete('ipChanges');
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.notCalled(confirmationStub.waitForConfirmationStatus);

        daemonReady();
        await boot;

        sinon.assert.called(confirmationStub.waitForConfirmationStatus);
        sinon.assert.neverCalledWithMatch(logStub.error, /out of service/);
      });

      it('stops listening for a hold once boot has settled', async () => {
        await appStartupManager.manageAppsOnBoot(VALID);

        expect(holdListeners).to.have.length(0);
      });
    });

    it('removes every app, and settles, when boot has not decided its apps by the deadline', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['Date'] });
      try {
        dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxAppA'], State: 'exited' }]);
        registryManagerStub.getApplicationGlobalSpecifications.resolves({ version: 3, containerData: '' });
        // a location read fails, and each failure is a retry's wait gone by
        dbHelperStub.findInDatabase.callsFake(async (database, collection, query) => {
          if (!query?.ip) return [{ name: 'AppA' }];
          clock.tick(15000);
          throw new Error('DB error');
        });
        appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'AppA' }] });

        expect(await appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true })).to.equal('appsUndecided');

        sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'AppA');
        sinon.assert.calledWithMatch(logStub.warn, /REMOVAL REASON: Apps not decided at boot - removing AppA/);
        expect(appReconcilerStub.enqueue.called, 'an undecided app was started').to.equal(false);
        expect(globalStateStub.bootContainerStateSettled).to.equal(true);
      } finally {
        clock.restore();
      }
    });

    [
      ['fluxd is not ready', () => globalStateStub.waitForDaemonReady.returns(new Promise(() => {}))],
      ['this node\'s address is not known', () => fluxNetworkHelperStub.waitForLocalSocketAddress.returns(new Promise(() => {}))],
    ].forEach(([what, arrange]) => {
      it(`waits while ${what} until boot's deadline holds the node out, and leaves its apps to the hold's removal`, async () => {
        arrange();
        appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });

        const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
        await new Promise((resolve) => { setImmediate(resolve); });
        expect(globalStateStub.bootContainerStateSettled, 'settled before the deadline').to.not.equal(true);
        nodeDosStateStub.setStickyDos('boot', 'boot did not meet fluxd ready within 300s of FluxOS\'s start');

        expect(await boot).to.equal('outOfService');
        sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
        expect(globalStateStub.bootContainerStateSettled).to.equal(true);
      });
    });

    it('removes every app when its app database is not ready by boot\'s deadline, holding nothing', async () => {
      globalStateStub.appDatabase.wait.returns(new Promise(() => {}));
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });

      const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(globalStateStub.bootContainerStateSettled, 'settled before the deadline').to.not.equal(true);
      passDeadline({ held: false, unmet: ['the app database ready'], appsUndecided: true });

      expect(await boot).to.equal('appsUndecided');
      await removalsRun();
      sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'app1');
      expect(nodeDosStateStub.getStickyDosMessage(), 'the node is held out of service').to.equal(null);
      expect(globalStateStub.bootContainerStateSettled).to.equal(true);
    });

    it('removes nothing with the local database not answering at the deadline, and decides its apps once the app database is current', async () => {
      let current;
      globalStateStub.appDatabase.wait.returns(new Promise((resolve) => { current = resolve; }));
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);
      globalStateStub.localDatabase.close('no answer');

      const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
      await new Promise((resolve) => { setImmediate(resolve); });
      passDeadline({ held: false, unmet: ['the app database ready'], appsUndecided: true });
      await removalsRun();
      sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
      sinon.assert.called(ownLocationLapseStub.bootDecided);

      globalStateStub.localDatabase.open('answered');
      current();

      expect(await boot).to.equal('reconciled');
      sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    });

    it('removes nothing when its deadline passed with the local database not answering, though it answers by the time boot reads the verdict', async () => {
      let current;
      globalStateStub.appDatabase.wait.returns(new Promise((resolve) => { current = resolve; }));
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);

      const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
      await new Promise((resolve) => { setImmediate(resolve); });
      passDeadline({ held: false, unmet: ['the local database answering', 'fluxd ready'], appsUndecided: true });
      await removalsRun();
      sinon.assert.notCalled(appUninstallerStub.removeAppLocally);

      current();
      expect(await boot).to.equal('reconciled');
      sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    });

    describe('with the network not held at boot\'s deadline: below the peer threshold, no peer included', () => {
      let bringDb;

      beforeEach(() => {
        peersHeld = false;
        globalStateStub.appDatabase.wait.returns(new Promise((resolve) => { bringDb = resolve; }));
        appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });
        dockerServiceStub.dockerListContainers.resolves([]);
        dbHelperStub.findInDatabase.resolves([]);
      });

      it('removes nothing, hands its apps to their lapses, and reconciles them once peers have brought the app database', async () => {
        const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
        await new Promise((resolve) => { setImmediate(resolve); });
        passDeadline({ held: false, unmet: ['the app database ready'], appsUndecided: true });
        await removalsRun();
        sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
        expect(globalStateStub.bootContainerStateSettled, 'decided without the network').to.not.equal(true);
        sinon.assert.called(ownLocationLapseStub.bootDecided);

        bringDb();

        expect(await boot).to.equal('reconciled');
        sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
      });

      it('removes every app once a peer has brought the app database and the node is not confirmed', async () => {
        const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
        await new Promise((resolve) => { setImmediate(resolve); });
        passDeadline({ held: false, unmet: ['the app database ready'], appsUndecided: true });
        await removalsRun();
        confirmationStub.isConfirmed.returns(false);

        bringDb();

        expect(await boot).to.equal('notConfirmed');
        await removalsRun();
        sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'app1');
      });

      it('removes every app at the deadline when fluxd has not confirmed it, which has no peer by design', async () => {
        confirmationStub.isConfirmationStatusKnown.returns(false);
        confirmationStub.isConfirmed.returns(null);

        const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
        await new Promise((resolve) => { setImmediate(resolve); });
        passDeadline({ held: false, unmet: ['whether the chain confirms this node', 'the app database ready'], appsUndecided: true });

        expect(await boot).to.equal('appsUndecided');
        await removalsRun();
        sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'app1');
      });

      it('starts a stopped app whose record is valid once a peer has brought the app database, past boot\'s deadline', async () => {
        bootDeadlineStub.at.returns(Date.now() - 1);
        dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxAppA'], State: 'exited' }]);
        registryManagerStub.getApplicationGlobalSpecifications.resolves({ version: 3, containerData: '' });
        dbHelperStub.findInDatabase.callsFake(async (database, collection, query) => (query && query.ip
          ? [{ name: 'AppA', ip: '10.0.0.1:16127', expireAt: new Date(Date.now() + 3600000) }]
          : [{ name: 'AppA' }]));

        const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
        await new Promise((resolve) => { setImmediate(resolve); });
        passDeadline({ held: false, unmet: ['the app database ready'], appsUndecided: true });
        await removalsRun();
        bringDb();

        expect(await boot).to.equal('reconciled');
        expect(appReconcilerStub.enqueue.calledWith('AppA'), 'the app was started').to.equal(true);
        sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
      });

      it('leaves its apps to the hold\'s removal when the node is held while it waits', async () => {
        const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
        await new Promise((resolve) => { setImmediate(resolve); });
        passDeadline({ held: false, unmet: ['the app database ready'], appsUndecided: true });
        await removalsRun();

        nodeDosStateStub.setStickyDos('hostStall', 'the host stalled');

        expect(await boot).to.equal('outOfService');
        sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
      });
    });

    it('removes every app when whether the node is confirmed is not known by boot\'s deadline, holding nothing', async () => {
      confirmationStub.waitForConfirmationStatus.returns(new Promise(() => {}));
      confirmationStub.isConfirmationStatusKnown.returns(false);
      confirmationStub.isConfirmed.returns(null);
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });

      const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(globalStateStub.bootContainerStateSettled, 'settled before the deadline').to.not.equal(true);
      passDeadline({ held: false, unmet: ['whether the chain confirms this node'], appsUndecided: true });

      expect(await boot).to.equal('appsUndecided');
      await removalsRun();
      sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'app1');
      expect(nodeDosStateStub.getStickyDosMessage(), 'the node is held out of service').to.equal(null);
      expect(globalStateStub.bootContainerStateSettled).to.equal(true);
    });

    it('leaves its apps to the hold\'s removal when the node is held as the deadline passes, whether it is confirmed not known', async () => {
      confirmationStub.waitForConfirmationStatus.returns(new Promise(() => {}));
      confirmationStub.isConfirmationStatusKnown.returns(false);
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });

      const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
      await new Promise((resolve) => { setImmediate(resolve); });
      nodeDosStateStub.setStickyDos('boot', 'boot did not meet this node\'s address within 300s of FluxOS\'s start');
      passDeadline({ held: true, unmet: ['this node\'s address', 'whether the chain confirms this node'], appsUndecided: false });

      expect(await boot).to.equal('outOfService');
      sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    });

    it('decides its apps at the address it holds once known again, an address lost after boot began holding nothing', async () => {
      let addressBack;
      fluxNetworkHelperStub.waitForLocalSocketAddress.onSecondCall().returns(new Promise((resolve) => { addressBack = resolve; }));
      const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(globalStateStub.bootContainerStateSettled, 'decided without an address').to.not.equal(true);

      addressBack('25.1.0.9:16127');

      expect(await boot).to.equal('reconciled');
      sinon.assert.notCalled(nodeDosStateStub.setStickyDos);
    });

    it('removes every app when the address it lost is not known again by boot\'s deadline, holding nothing', async () => {
      bootDeadlineStub.msLeft.returns(0);
      fluxNetworkHelperStub.waitForLocalSocketAddress.onSecondCall().returns(new Promise(() => {}));
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });

      expect(await appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true })).to.equal('appsUndecided');
      await removalsRun();

      sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'app1');
      expect(nodeDosStateStub.getStickyDosMessage(), 'the node is held out of service').to.equal(null);
    });

    it('removes every app when the node is not confirmed at boot, without waiting for the app database', async () => {
      confirmationStub.isConfirmed.returns(false);
      globalStateStub.appDatabase.wait.returns(new Promise(() => {}));
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });

      expect(await appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true })).to.equal('notConfirmed');
      await removalsRun();

      sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'app1');
    });

    it('removes every app of a node in DOS that no owner holds, without waiting for the app database', async () => {
      nodeDosStateStub.isNodeDos.returns(true);
      globalStateStub.appDatabase.wait.returns(new Promise(() => {}));
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });

      expect(await appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true })).to.equal('nodeDos');
      await removalsRun();

      sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'app1');
      sinon.assert.calledWithMatch(logStub.warn, /REMOVAL REASON: Node DOS - removing app1/);
    });

    it('settles at once, and moves past an app whose removal does not return within the deadline, the app held while it runs', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'stuck' }, { name: 'next' }] });
        appUninstallerStub.removeAppLocally.withArgs('stuck').returns(new Promise(() => {}));

        await appStartupManager.manageAppsOnBoot({ machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false });
        expect(globalStateStub.bootContainerStateSettled).to.equal(true);
        await clock.tickAsync(config.fluxapps.appRemovalDeadlineMs - 1);
        sinon.assert.neverCalledWith(appUninstallerStub.removeAppLocally, 'next');
        await clock.tickAsync(1);

        sinon.assert.calledWith(appUninstallerStub.removeAppLocally, 'next');
        expect(globalStateStub.departingApps.has('stuck'), 'released while its removal still runs').to.equal(true);
      } finally {
        clock.restore();
      }
    });

    it('leaves a removal it stopped waiting for to run, and the monitor does not start it again', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'stuck' }] });
        appUninstallerStub.removeAppLocally.withArgs('stuck').returns(new Promise(() => {}));

        const boot = appStartupManager.manageAppsOnBoot({ machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false });
        await clock.tickAsync(config.fluxapps.appRemovalDeadlineMs);
        await boot;
        expect(globalStateStub.bootContainerStateSettled, 'fixture: boot moved past the removal').to.equal(true);

        const outcome = await nodeStatusMonitor.removeWithinDeadline(appUninstallerStub.removeAppLocally, 'stuck');
        expect(outcome).to.equal(nodeStatusMonitor.STILL_REMOVING);
        sinon.assert.calledOnce(appUninstallerStub.removeAppLocally);
      } finally {
        clock.restore();
      }
    });

    it('stops every empty app slice before it removes any app', async () => {
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });

      await appStartupManager.manageAppsOnBoot({ machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false });
      await removalsRun();

      sinon.assert.calledOnce(appSliceStub.stopEmptySlices);
      sinon.assert.callOrder(appSliceStub.stopEmptySlices, appUninstallerStub.removeAppLocally);
    });

    it('stops every empty app slice before it reconciles the apps', async () => {
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);

      await appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });

      sinon.assert.calledOnce(appSliceStub.stopEmptySlices);
      sinon.assert.callOrder(appSliceStub.stopEmptySlices, globalStateStub.appDatabase.wait);
    });

    it('reconciles the swap pool after the empty slices are stopped and before any app is touched', async () => {
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);

      await appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });

      sinon.assert.calledOnce(swapPoolStub.reconcile);
      sinon.assert.callOrder(appSliceStub.stopEmptySlices, swapPoolStub.reconcile, globalStateStub.appDatabase.wait);
    });

    it('should reconcile on FluxOS-only restart (no stopped containers)', async () => {
      const bootContext = {
        machineRebooted: false, downtimeMs: 1000, cleanShutdown: true,
      };
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);

      await appStartupManager.manageAppsOnBoot(bootContext);

      expect(globalStateStub.appDatabase.wait.calledOnce).to.be.true;
      expect(appUninstallerStub.removeAppLocally.called).to.be.false;
    });

    it('removes nothing wholesale when the boot context could not be read', async () => {
      const bootContext = {
        unreadable: true, machineRebooted: true, downtimeMs: null, cleanShutdown: false, firstBoot: false,
      };
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'app1' }] });
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);

      await appStartupManager.manageAppsOnBoot(bootContext);

      expect(appUninstallerStub.removeAppLocally.called, 'every app was removed on an unread downtime').to.be.false;
      expect(globalStateStub.appDatabase.wait.calledOnce, 'the apps are reconciled one by one instead').to.be.true;
    });

    it('decides each app by its record after a clean shutdown down past the absence grace and short of the running expiry', async () => {
      const bootContext = {
        machineRebooted: true, downtimeMs: 500000, cleanShutdown: true,
      };
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);

      expect(await appStartupManager.manageAppsOnBoot(bootContext)).to.equal('reconciled');

      expect(appUninstallerStub.removeAppLocally.called, 'every app removed by the downtime alone').to.be.false;
      expect(globalStateStub.appDatabase.wait.calledOnce, 'the apps are reconciled one by one').to.be.true;
    });

    it('should remove all apps when downtime > RUNNING_EXPIRY regardless of shutdown reason', async () => {
      const bootContext = {
        machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false,
      };
      appQueryServiceStub.installedApps.resolves({
        status: 'success',
        data: [{ name: 'app1' }],
      });

      expect(await appStartupManager.manageAppsOnBoot(bootContext)).to.equal('locationsExpired');
      await removalsRun();

      expect(appUninstallerStub.removeAppLocally.calledOnce).to.be.true;
    });

    it('should wait for the app database then start apps when machine rebooted with valid locations', async () => {
      const bootContext = {
        machineRebooted: true, downtimeMs: 60000, cleanShutdown: false,
      };
      // No stopped containers = reconcileAppsOnBoot does nothing
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);

      expect(await appStartupManager.manageAppsOnBoot(bootContext)).to.equal('reconciled');

      expect(globalStateStub.appDatabase.wait.calledOnce).to.be.true;
    });

    it('should not remove apps on clean shutdown with short downtime', async () => {
      const bootContext = {
        machineRebooted: true, downtimeMs: 120000, cleanShutdown: true,
      };
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);

      await appStartupManager.manageAppsOnBoot(bootContext);

      expect(appUninstallerStub.removeAppLocally.called).to.be.false;
      expect(globalStateStub.appDatabase.wait.calledOnce).to.be.true;
    });

    it('should not remove apps on first boot (no heartbeat history)', async () => {
      const bootContext = {
        machineRebooted: true, downtimeMs: Infinity, cleanShutdown: false, firstBoot: true,
      };
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);

      await appStartupManager.manageAppsOnBoot(bootContext);

      expect(appUninstallerStub.removeAppLocally.called).to.be.false;
      expect(globalStateStub.appDatabase.wait.calledOnce).to.be.true;
      expect(logStub.info.calledWithMatch(/First boot/)).to.be.true;
    });

    it('should set bootContainerStateSettled on every exit path', async () => {
      // FluxOS restart path (still reconciles, no stopped containers)
      globalStateStub.bootContainerStateSettled = false;
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([]);
      await appStartupManager.manageAppsOnBoot({ machineRebooted: false, downtimeMs: 1000, cleanShutdown: true });
      expect(globalStateStub.bootContainerStateSettled).to.be.true;

      // Expired locations path
      globalStateStub.bootContainerStateSettled = false;
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [] });
      await appStartupManager.manageAppsOnBoot({
        machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false,
      });
      expect(globalStateStub.bootContainerStateSettled).to.be.true;
    });
  });

  describe('opening installed apps\' ports at boot', () => {
    const KEEP = { machineRebooted: false, downtimeMs: 1000, cleanShutdown: true };
    const SPECS = [{ name: 'web' }, { name: 'db' }];

    beforeEach(() => {
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves(SPECS);
      portManagerStub.appsWithPorts.resolves({ apps: [{ name: 'web', ports: [31000, '31001'] }, { name: 'db', ports: [32000] }], unreadable: [] });
    });

    it('opens every installed app\'s ports in one batch, before the apps are reconciled', async () => {
      await appStartupManager.manageAppsOnBoot(KEEP);

      sinon.assert.calledOnceWithExactly(portManagerStub.appsWithPorts, SPECS);
      sinon.assert.calledOnceWithExactly(fluxNetworkHelperStub.allowAppPorts, [31000, 31001, 32000]);
      const reconcileStart = logStub.info.getCalls().find((call) => /Starting boot reconciliation/.test(call.args[0]));
      expect(fluxNetworkHelperStub.allowAppPorts.firstCall.calledBefore(reconcileStart), 'opened before the reconcile began').to.equal(true);
    });

    it('opens nothing when no installed app has a port', async () => {
      portManagerStub.appsWithPorts.resolves({ apps: [{ name: 'worker', ports: [] }], unreadable: [] });

      await appStartupManager.manageAppsOnBoot(KEEP);

      sinon.assert.notCalled(fluxNetworkHelperStub.allowAppPorts);
    });

    it('opens the ports it can read, and says how many apps it could not', async () => {
      portManagerStub.appsWithPorts.resolves({ apps: [{ name: 'web', ports: [31000] }], unreadable: [{ name: 'sealed' }] });

      await appStartupManager.manageAppsOnBoot(KEEP);

      sinon.assert.calledOnceWithExactly(fluxNetworkHelperStub.allowAppPorts, [31000]);
      expect(logStub.warn.calledWithMatch(/1 installed app\(s\) not opened in the firewall: specification unreadable/)).to.equal(true);
    });

    it('logs each rule ufw refused, and a held lock, and still reconciles the apps', async () => {
      fluxNetworkHelperStub.allowAppPorts.resolves({ failed: [{ rule: 'allow 31000', error: 'ERROR: Bad port' }], locked: false });
      await appStartupManager.manageAppsOnBoot(KEEP);
      expect(logStub.warn.calledWithMatch(/ufw allow 31000: ERROR: Bad port/)).to.equal(true);

      fluxNetworkHelperStub.allowAppPorts.resolves({ failed: [], locked: true });
      await appStartupManager.manageAppsOnBoot(KEEP);
      expect(logStub.warn.calledWithMatch(/ufw is locked/)).to.equal(true);
      expect(logStub.info.calledWithMatch(/node confirmed, reconciling/)).to.equal(true);
    });

    it('logs a failure and still reconciles the apps', async () => {
      fluxNetworkHelperStub.allowAppPorts.rejects(new Error('helper crashed'));

      await appStartupManager.manageAppsOnBoot(KEEP);

      expect(logStub.error.calledWithMatch(/not opened in the firewall: helper crashed/)).to.equal(true);
      // once for tidying the placement records, twice for the reconcile
      expect(dbHelperStub.findInDatabase.callCount, 'the reconcile read the installed apps').to.equal(3);
    });

    it('removes stray records first, against the installed apps', async () => {
      await appStartupManager.manageAppsOnBoot(KEEP);

      sinon.assert.calledOnceWithExactly(appPlacementsStub.removeStrayPlacements, ['web', 'db']);
      sinon.assert.callOrder(appPlacementsStub.removeStrayPlacements, portManagerStub.appsWithPorts);
    });

    // A boot that stops before it reconciles the apps still clears stray records.
    it('removes stray records on a boot that stops early', async () => {
      nodeDosStateStub.isNodeDos.returns(true);

      await appStartupManager.manageAppsOnBoot(KEEP);

      sinon.assert.calledOnce(appPlacementsStub.removeStrayPlacements);
    });

    it('removes stray records again until it succeeds, before it goes on', async () => {
      appPlacementsStub.removeStrayPlacements.onFirstCall().rejects(new Error('mongo went away'));

      await appStartupManager.manageAppsOnBoot(KEEP);

      sinon.assert.calledTwice(appPlacementsStub.removeStrayPlacements);
      sinon.assert.callOrder(appPlacementsStub.removeStrayPlacements, portManagerStub.appsWithPorts);
    });

    it('opens nothing when the apps are all being removed', async () => {
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'web' }] });
      await appStartupManager.manageAppsOnBoot({ machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false });

      nodeDosStateStub.isNodeDos.returns(true);
      await appStartupManager.manageAppsOnBoot(KEEP);

      sinon.assert.notCalled(fluxNetworkHelperStub.allowAppPorts);
    });
  });

  describe('mapping installed apps\' ports at boot', () => {
    const KEEP = { machineRebooted: false, downtimeMs: 1000, cleanShutdown: true };

    beforeEach(() => {
      dockerServiceStub.dockerListContainers.resolves([]);
      dbHelperStub.findInDatabase.resolves([{ name: 'web' }]);
      portManagerStub.appsWithPorts.resolves({ apps: [{ name: 'web', ports: [31000] }], unreadable: [] });
    });

    it('wants the apps\' ports once their firewall ports are open, before the apps are reconciled', async () => {
      await appStartupManager.manageAppsOnBoot(KEEP);

      sinon.assert.calledOnceWithExactly(portManagerStub.declareInstalledAppsPorts);
      const reconcileStart = logStub.info.getCalls().find((call) => /Starting boot reconciliation/.test(call.args[0]));
      expect(fluxNetworkHelperStub.allowAppPorts.firstCall.calledBefore(portManagerStub.declareInstalledAppsPorts.firstCall), 'after the firewall').to.equal(true);
      expect(portManagerStub.declareInstalledAppsPorts.firstCall.calledBefore(reconcileStart), 'before the reconcile').to.equal(true);
    });

    it('reconciles the apps only once their ports are wanted', async () => {
      let declared;
      portManagerStub.declareInstalledAppsPorts.returns(new Promise((resolve) => { declared = resolve; }));

      const booting = appStartupManager.manageAppsOnBoot(KEEP);
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(logStub.info.calledWithMatch(/Starting boot reconciliation/), 'not before the ports are wanted').to.equal(false);
      declared();
      await booting;

      expect(logStub.info.calledWithMatch(/Starting boot reconciliation/), 'reconciled').to.equal(true);
    });

    it('maps nothing when the apps are all being removed', async () => {
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [{ name: 'web' }] });
      await appStartupManager.manageAppsOnBoot({ machineRebooted: true, downtimeMs: 8000000, cleanShutdown: false });

      nodeDosStateStub.isNodeDos.returns(true);
      await appStartupManager.manageAppsOnBoot(KEEP);

      sinon.assert.notCalled(portManagerStub.declareInstalledAppsPorts);
    });
  });
});

