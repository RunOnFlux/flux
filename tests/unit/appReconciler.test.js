const { expect } = require('chai');
const { VolumeDecision } = require('../../ZelBack/src/services/appLifecycle/unusableVolume');
const { FilesystemCheck } = require('../../ZelBack/src/services/utils/volumeService');
const nodeDosState = require('../../ZelBack/src/services/nodeDosState');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const sinon = require('sinon');
const { resetGlobalState } = require('./fixtures/globalState');
const proxyquire = require('proxyquire').noCallThru();
// The real classifier: both the reconciler and the boot sweep classify a mount
// fault through this one function, so the mock borrows it rather than restating it.
const { classifyVolumeFault } = require('../../ZelBack/src/services/appTamperingDetectionService');
// The real test of what counts as a database failure, borrowed for the same reason.
const { isDatabaseError } = require('../../ZelBack/src/services/dbHelper');
const { MongoNetworkTimeoutError } = require('mongodb');
const config = require('config');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

describe('appReconciler tests', () => {
  let appReconciler;
  let stubs;
  let localSpec; // the app spec getLocalComponentSpec will resolve

  beforeEach(() => {
    localSpec = {
      name: 'App', version: 4, compose: [{ name: 'www', containerData: '/data' }],
    };

    stubs = {
      log: { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      dbHelper: {
        databaseConnection: () => ({ db: () => ({}) }),
        findOneInDatabase: sinon.stub().callsFake(async () => localSpec),
        isDatabaseError,
      },
      dockerService: {
        dockerContainerInspect: sinon.stub().resolves({ State: { Running: false, Status: 'exited', ExitCode: 1 } }),
        // reachability probe used by dockerActual on an inspect failure; resolves => docker up
        dockerListContainers: sinon.stub().resolves([]),
        // final existence re-check before the remove-on-recreate-failure fallback
        getDockerContainerOnly: sinon.stub().resolves(undefined),
        appDockerStart: sinon.stub().resolves(),
        appDockerStop: sinon.stub().resolves(),
        appDockerKill: sinon.stub().resolves(),
        appDockerRestart: sinon.stub().resolves(),
        appDockerForceRemove: sinon.stub().resolves(),
        getAppIdentifier: (id) => `flux${id}`,
        getAppDockerNameIdentifier: (id) => `/flux${id}`,
        getBaseAppName: (id) => (id.startsWith('flux') ? id.slice(4) : id),
        // on every network it belongs on, unless a test says otherwise
        containerNetworks: sinon.stub().returns({ own: 'fluxDockerNetwork_App', attached: ['fluxDockerNetwork_App'] }),
        missingNetworks: sinon.stub().callsFake(({ own, attached }, linked = []) => [own, ...linked].filter((name) => !attached.includes(name))),
        appDockerConnectNetworks: sinon.stub().resolves(),
        dockerNetworkState: sinon.stub().resolves('exists'),
      },
      // The real module, reset before each test by tests/init.js. Its predicate
      // over the lifecycle flags is the one production runs, rather than a
      // constant this suite could not get wrong.
      globalState: (() => {
        const state = resetGlobalState();
        state.bootContainerStateSettled = true;
        // the syncthing monitor has passed once since FluxOS started
        state.syncthingAppsFirstRun = false;
        state.policyReady = true;
        return state;
      })(),
      appInspector: { startAppMonitoring: sinon.stub(), ensureAppMonitoring: sinon.stub(), stopAppMonitoring: sinon.stub() },
      volumeService: {
        ensureMountPathsExist: sinon.stub().resolves(),
        ensureAppVolumeMounted: sinon.stub().resolves({ mounted: true, alreadyMounted: true }),
        restTopLevelAsSpecified: sinon.stub().resolves(),
        settleFileMounts: sinon.stub().resolves(),
        moveUnclaimedEntries: sinon.stub().resolves([]),
        // the heal will not destroy a container whose volume it cannot verify
        verifyAppVolumeMount: sinon.stub().resolves(true),
        repairVolume: sinon.stub().resolves(FilesystemCheck.REPAIRED),
        FilesystemCheck,
      },
      appsRuntimeState: {
        operatorStopState: sinon.stub().resolves({ stopped: false, force: false }),
        dataHold: sinon.stub().resolves(null),
        operatorStoppedOrThrow: sinon.stub().resolves(false),
        restartWaitMs: sinon.stub().resolves(0),
        recordRestart: sinon.stub().resolves(),
        recordRebuildFailure: sinon.stub().resolves(0),
        recordExit: sinon.stub().resolves(),
        setSuccessfullyStarted: sinon.stub().resolves(),
        // no stop asked of the container by default: an exit is judged as a death
        stopRequestedSince: sinon.stub().resolves(false),
        clearRestartLadder: sinon.stub().resolves(),
        clearRestartLadderForStop: sinon.stub().resolves(),
        requestRestart: sinon.stub().resolves(),
        // no pending restart and no force by default; the tests that exercise
        // either set their own document
        getState: sinon.stub().resolves({}),
        recordRestartGeneration: sinon.stub().resolves(),
        // durable "FluxOS took this container down" record
        isRemovedByFluxOs: sinon.stub().resolves(false),
        recordContainerCreated: sinon.stub().resolves(),
      },
      appQueryService: {
        decryptEnterpriseApps: sinon.stub().callsFake(async (arr) => ({ readable: arr, unreadable: [], inPlace: arr })),
        installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
      },
      containerHealthMonitor: { recreateMissingContainers: sinon.stub().resolves() },
      appNetworkLinker: { joinableApps: sinon.stub().resolves([]), appsLinkedTo: sinon.stub().resolves([]) },
      appUninstaller: { removeAppLocally: sinon.stub().resolves() },
      appTamperingDetectionService: { recordEvent: sinon.stub().resolves(), classifyVolumeFault },
      appInstaller: { ensureAppDockerNetwork: sinon.stub().resolves() },
      // a volume that does not mount decides nothing by default
      unusableVolume: {
        VolumeDecision, decide: sinon.stub().resolves(VolumeDecision.NONE), giveUp: sinon.stub(), mounted: sinon.stub(),
      },
    };

    appReconciler = proxyquire('../../ZelBack/src/services/appMonitoring/appReconciler', {
      '../../lib/log': stubs.log,
      '../dbHelper': stubs.dbHelper,
      '../dockerService': stubs.dockerService,
      '../utils/globalState': stubs.globalState,
      '../appManagement/appInspector': stubs.appInspector,
      '../utils/volumeService': stubs.volumeService,
      '../appManagement/appsRuntimeState': stubs.appsRuntimeState,
      '../appQuery/appQueryService': stubs.appQueryService,
      './containerHealthMonitor': stubs.containerHealthMonitor,
      '../appLifecycle/appInstaller': stubs.appInstaller,
      '../appLifecycle/appUninstaller': stubs.appUninstaller,
      '../appLifecycle/unusableVolume': stubs.unusableVolume,
      '../appLifecycle/appNetworkLinker': stubs.appNetworkLinker,
      '../appTamperingDetectionService': stubs.appTamperingDetectionService,
      '../utils/appConstants': { localAppsInformation: 'zelappsinformation' },
    });
  });

  afterEach(() => { appReconciler.stop(); sinon.restore(); operationRegistry.clear(); });

  // Turns the event loop until a pass started elsewhere has done its work.
  const waitUntil = async (done) => {
    for (let turn = 0; turn < 200 && !done(); turn += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    expect(done(), 'the pass never came').to.equal(true);
  };

  // resolves exactly when its .resolve() is called — lets tests await the real
  // completion signal of an async reconcile instead of guessing with timer ticks
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  };

  describe('policyAllowsRun', () => {
    it('always restarts under the default policy regardless of exit code', () => {
      expect(appReconciler.policyAllowsRun('always', 0)).to.be.true;
      expect(appReconciler.policyAllowsRun('always', 1)).to.be.true;
    });
    it('on-failure restarts only on non-zero exit', () => {
      expect(appReconciler.policyAllowsRun('on-failure', 0)).to.be.false;
      expect(appReconciler.policyAllowsRun('on-failure', 1)).to.be.true;
      expect(appReconciler.policyAllowsRun('on-failure', null)).to.be.true; // never ran -> initial start
    });
    it('no only allows an initial start, never a restart after an exit', () => {
      expect(appReconciler.policyAllowsRun('no', null)).to.be.true;
      expect(appReconciler.policyAllowsRun('no', 0)).to.be.false;
      expect(appReconciler.policyAllowsRun('no', 5)).to.be.false;
    });
    it('defaults to always (the current resolver value)', () => {
      expect(appReconciler.getRestartPolicy({})).to.equal('always');
    });
  });

  describe('reconcile decisions', () => {
    it('does nothing when the app is not installed locally', async () => {
      localSpec = null;
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
    });

    it('fails loud on invalid containerData (sync flag on a non-primary mount): no start/stop, no throw', async () => {
      // '/data|g:/...' puts the sync flag on a non-primary mount -> unparseable per the
      // mount model (real prod shape: roundcube). The reconciler must not attempt a start
      // (volume construction would throw) and must surface it, not silently loop "not ready".
      localSpec = { name: 'App', version: 4, compose: [{ name: 'www', containerData: '/data|g:/var/roundcube/db' }] };
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
      const failedLoud = stubs.log.error.getCalls().some((c) => /invalid containerData/.test(c.args[0]));
      expect(failedLoud, 'should log the invalid-spec error (fail loud), not silently loop').to.equal(true);
    });

    it('defers (does not drop) the reconcile when the local spec read fails transiently', async () => {
      // a momentary DB read failure must not be mistaken for "not installed" - the
      // reconcile defers and retries rather than silently dropping the recovery
      stubs.dbHelper.findOneInDatabase.rejects(new Error('connection reset'));
      await appReconciler.reconcile('www_App'); // must not throw
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
      const deferred = stubs.log.warn.getCalls().some((c) => /spec read failed, deferring/.test(c.args[0]));
      expect(deferred, 'should log the transient defer, not silently no-op as not-installed').to.equal(true);
    });

    it('stops a running container the operator has stopped', async () => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStop.calledOnceWith('www_App')).to.be.true;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    // An operator start the election has yet to decide keeps the lock, so the
    // container stays down until the election lifts it - and is reported as
    // waiting on the election rather than as stopped by the operator.
    it('keeps the container down while an operator start waits on the election, and says why', async () => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, startRequested: true, force: false });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'exited', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(await appReconciler.desiredRunState('www_App')).to.deep.include({ desired: false, reason: 'startAwaitsElection' });
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, startRequested: false, force: false });
      expect(await appReconciler.desiredRunState('www_App')).to.deep.include({ desired: false, reason: 'operatorStopped' });
    });

    it('decides from the container state its caller has just read, without inspecting it again', async () => {
      const verdict = await appReconciler.desiredRunState('www_App', { reachable: true, exists: true, running: true, exitCode: null });

      expect(verdict).to.deep.include({ desired: true, reason: 'running' });
      sinon.assert.notCalled(stubs.dockerService.dockerContainerInspect);
    });

    it("reports docker's health-check verdict, and null for an image without one", async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', Health: { Status: 'starting' } } });
      expect((await appReconciler.dockerActual('www_App')).health).to.equal('starting');

      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running' } });
      expect((await appReconciler.dockerActual('www_App')).health).to.equal(null);
    });

    // The sampler runs on its own interval against a container id. Left on after
    // a stop it inspects a stopped container once a minute, forever, and the only
    // thing that used to stop it was the handler that no longer stops containers.
    it('stops the stats monitor along with the container it stopped', async () => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerStop.calledOnceWith('www_App'), 'the container must actually be stopped, or the assertion below proves nothing').to.be.true;
      expect(stubs.appInspector.stopAppMonitoring.calledOnceWith('www_App', false)).to.be.true;
    });

    // A stop docker never carried out still turned the sampler off, so the
    // container kept running unwatched with no later pass to notice. The
    // reconciler reaches a running container every pass; it is the one place that
    // can put monitoring back.
    // A component has run here once a run of it lasts the proof window.
    describe('the proof that a component has run here', () => {
      const runningSince = (msAgo) => ({
        State: {
          Running: true, Status: 'running', ExitCode: 0, StartedAt: new Date(Date.now() - msAgo).toISOString(),
        },
      });

      it('is recorded for a container up through the window', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(runningSince(config.fluxapps.firstRunProofMs + 1000));

        await appReconciler.reconcile('www_App');

        sinon.assert.calledOnceWithExactly(stubs.appsRuntimeState.setSuccessfullyStarted, 'www_App');
      });

      it('is not recorded for a container up for less', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(runningSince(1000));

        await appReconciler.reconcile('www_App');

        sinon.assert.notCalled(stubs.appsRuntimeState.setSuccessfullyStarted);
      });

      // The window is the component's own: a pass is owed at its end, whatever else
      // the component is waiting for.
      describe('its window', () => {
        let clock;
        const started = () => stubs.dockerService.appDockerStart.callsFake(async () => {
          stubs.dockerService.dockerContainerInspect.resolves(runningSince(config.fluxapps.firstRunProofMs + 1000));
        });
        const passAtItsEnd = async () => {
          clock.tick(config.fluxapps.firstRunProofMs);
          await new Promise(setImmediate);
          await new Promise(setImmediate);
        };

        beforeEach(() => { clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
        afterEach(() => clock.restore());

        it('opens when the reconciler starts a component not recorded, and its end records the run', async () => {
          started();

          await appReconciler.reconcile('www_App');
          sinon.assert.calledOnce(stubs.dockerService.appDockerStart);
          sinon.assert.notCalled(stubs.appsRuntimeState.setSuccessfullyStarted);
          await passAtItsEnd();

          sinon.assert.calledOnceWithExactly(stubs.appsRuntimeState.setSuccessfullyStarted, 'www_App');
        });

        it('opens when the reconciler restarts a running component not recorded', async () => {
          stubs.dockerService.dockerContainerInspect.resolves(runningSince(1000));
          stubs.appsRuntimeState.getState.resolves({ restartGeneration: 1 });

          await appReconciler.reconcile('www_App');

          sinon.assert.calledOnce(stubs.dockerService.appDockerRestart);
          expect(clock.countTimers()).to.equal(1);
        });

        it('does not open for a start or a restart of a component already recorded', async () => {
          stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true });
          await appReconciler.reconcile('www_App');
          sinon.assert.calledOnce(stubs.dockerService.appDockerStart);

          stubs.dockerService.dockerContainerInspect.resolves(runningSince(1000));
          stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true, restartGeneration: 1 });
          await appReconciler.reconcile('www_App');
          sinon.assert.calledOnce(stubs.dockerService.appDockerRestart);

          expect(clock.countTimers()).to.equal(0);
        });

        it('stays open beside a retry booked after it, and leaves that retry booked', async () => {
          stubs.dockerService.dockerContainerInspect.resolves(runningSince(1000));
          await appReconciler.reconcile('www_App');
          expect(clock.countTimers(), 'the window').to.equal(1);

          stubs.dockerService.dockerContainerInspect.rejects(new Error('socket hang up'));
          stubs.dockerService.dockerListContainers.rejects(new Error('socket hang up'));
          await appReconciler.reconcile('www_App');

          expect(clock.countTimers(), 'the window and the retry').to.equal(2);
        });

        it('is one for a component, however many passes find it running', async () => {
          stubs.dockerService.dockerContainerInspect.resolves(runningSince(1000));

          await appReconciler.reconcile('www_App');
          await appReconciler.reconcile('www_App');

          expect(clock.countTimers()).to.equal(1);
        });

        it('opens for what is left when the run began after it opened', async () => {
          stubs.dockerService.dockerContainerInspect.resolves(runningSince(1000));
          await appReconciler.reconcile('www_App');

          await passAtItsEnd();

          sinon.assert.notCalled(stubs.appsRuntimeState.setSuccessfullyStarted);
          expect(clock.countTimers(), 'the window of the run that began since').to.equal(1);
        });
      });

      it('is not recorded again once it is', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(runningSince(config.fluxapps.firstRunProofMs + 1000));
        stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true });

        await appReconciler.reconcile('www_App');

        sinon.assert.notCalled(stubs.appsRuntimeState.setSuccessfullyStarted);
      });

      it('is recorded from docker\'s record of a run that lasted the window and ended', async () => {
        const started = Date.now() - 10 * config.fluxapps.firstRunProofMs;
        stubs.dockerService.dockerContainerInspect.resolves({
          State: {
            Running: false,
            Status: 'exited',
            ExitCode: 1,
            StartedAt: new Date(started).toISOString(),
            FinishedAt: new Date(started + config.fluxapps.firstRunProofMs + 1000).toISOString(),
          },
        });

        await appReconciler.reconcile('www_App');

        sinon.assert.calledOnceWithExactly(stubs.appsRuntimeState.setSuccessfullyStarted, 'www_App');
      });

      it('is not recorded from a run that ended sooner', async () => {
        const started = Date.now() - 10 * config.fluxapps.firstRunProofMs;
        stubs.dockerService.dockerContainerInspect.resolves({
          State: {
            Running: false, Status: 'exited', ExitCode: 1, StartedAt: new Date(started).toISOString(), FinishedAt: new Date(started + 1000).toISOString(),
          },
        });

        await appReconciler.reconcile('www_App');

        sinon.assert.notCalled(stubs.appsRuntimeState.setSuccessfullyStarted);
      });
    });

    it('puts monitoring back for a running container that has none', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      expect(stubs.appInspector.ensureAppMonitoring.calledOnceWith('www_App')).to.be.true;
      // ensure, never start: startAppMonitoring resets statsStore, and this runs
      // on every pass over a healthy container.
      expect(stubs.appInspector.startAppMonitoring.called).to.be.false;
    });

    // An operator kill is a stop carrying a signal. The mode is durable so a
    // crash between the request and the stop cannot quietly downgrade "kill now"
    // into a graceful drain the operator did not ask for.
    it('kills rather than stops when the operator asked for a force stop', async () => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: true });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerKill.calledOnceWith('www_App')).to.be.true;
      expect(stubs.dockerService.appDockerStop.called, 'a forced stop must not also send the graceful one').to.be.false;
    });

    // The inverse, or the assertion above proves only that the flag was readable:
    // a plain stop must stay graceful.
    it('stops gracefully when the operator asked for a plain stop', async () => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerStop.calledOnceWith('www_App')).to.be.true;
      expect(stubs.dockerService.appDockerKill.called).to.be.false;
    });

    // The lock and the mode arrive together from the read that decided the stop,
    // so no later read of the same document can contradict them.
    it('kills even when a later state read comes back empty', async () => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: true });
      stubs.appsRuntimeState.getState.resolves(null);
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      expect(
        stubs.dockerService.appDockerKill.calledOnceWith('www_App'),
        'the operator asked for a kill - a read that came back empty must not quietly downgrade it',
      ).to.be.true;
      expect(stubs.dockerService.appDockerStop.called, 'and it must not also send the graceful stop').to.be.false;
    });

    it('bounces a running container whose restart generation is ahead of the one actuated', async () => {
      stubs.appsRuntimeState.getState.resolves({ restartGeneration: 3, actuatedRestartGeneration: 2 });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerRestart.calledOnceWith('www_App')).to.be.true;
      // Recorded, or the next pass bounces it again - the request is a level, and
      // a level nothing marks as reached is a loop.
      expect(stubs.appsRuntimeState.recordRestartGeneration.calledOnceWith('www_App', 3)).to.be.true;
    });

    it('leaves a running container alone once its restart generation is actuated', async () => {
      stubs.appsRuntimeState.getState.resolves({ restartGeneration: 3, actuatedRestartGeneration: 3 });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerRestart.called).to.be.false;
    });

    // Restarting a stopped container IS starting it, so the start satisfies the
    // request. Left pending, the pass that next finds it running would bounce a
    // container the operator has just watched come up.
    it('treats the start of a stopped container as the restart that was requested', async () => {
      stubs.appsRuntimeState.getState.resolves({ restartGeneration: 4, actuatedRestartGeneration: 1 });

      await appReconciler.reconcile('www_App'); // inspect default: stopped

      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App'), 'the container must actually start, or the assertion below proves nothing').to.be.true;
      expect(stubs.appsRuntimeState.recordRestartGeneration.calledWith('www_App', 4)).to.be.true;
      expect(stubs.dockerService.appDockerRestart.called, 'a stopped container is started, never restarted').to.be.false;
    });

    // The generation write is the only thing that stops the next pass bouncing the
    // container again, so it surfaces rather than being swallowed - swallowed, a
    // node whose reads work and whose writes do not restarted the app every verify
    // interval forever, on the one path exempt from the backoff ladder. It is
    // written LAST for the same reason: the bounce already happened, so a failed
    // record must not also cost the bookkeeping a successful restart is owed.
    it('a failed generation write keeps the bounce its bookkeeping, and fails the pass', async () => {
      stubs.appsRuntimeState.getState.resolves({ restartGeneration: 3, actuatedRestartGeneration: 2 });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      stubs.appsRuntimeState.recordRestartGeneration.rejects(new Error('not enough disk space'));

      let thrown = null;
      await appReconciler.reconcile('www_App').catch((e) => { thrown = e; });

      expect(
        stubs.dockerService.appDockerRestart.calledOnceWith('www_App'),
        'the bounce must have happened, or the assertions below prove nothing',
      ).to.be.true;
      expect(
        thrown,
        'the pass must fail, so the retry paces and bounds it instead of looping every verify interval',
      ).to.be.an('error');
    });

    it('a failed generation write on the start path keeps the start notified, and fails the pass', async () => {
      stubs.appsRuntimeState.getState.resolves({ restartGeneration: 4, actuatedRestartGeneration: 1 });
      stubs.appsRuntimeState.recordRestartGeneration.rejects(new Error('not enough disk space'));

      let thrown = null;
      await appReconciler.reconcile('www_App').catch((e) => { thrown = e; }); // stopped -> start

      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
      expect(thrown).to.be.an('error');
    });

    it('leaves an operator-stopped container alone if already stopped', async () => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
      await appReconciler.reconcile('www_App'); // inspect default: stopped
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    // Docker reports a PAUSED container as Running: true. Reading that as running
    // is how a frozen container became invisible: the reconciler saw a healthy
    // app, the sampler skipped it, and FDM kept routing to something that would
    // never answer. It also disagreed with appStartupManager, which enumerates
    // boot candidates from the LISTING's State - where paused is not 'running' -
    // so boot handed the container over as needing a start and this said it was
    // already up, every boot.
    //
    // Paused is not startable: docker refuses with "cannot start a paused
    // container", and appDockerUnpause went with the rest of pause. Stopping it
    // is what makes it reconcilable - docker stop leaves a paused container
    // exited, and from there every normal branch applies.
    it('stops a paused container so it can be reconciled at all', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({
        State: {
          Running: true, Paused: true, Status: 'paused', ExitCode: 0,
        },
      });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerStop.calledOnceWith('www_App')).to.be.true;
      // NOT started here: docker cannot start a paused container. The stop makes
      // it exited and the next pass starts it on the normal path.
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    // Handled ahead of the desired-state branch, so it is correct in both
    // directions. A paused container the operator has stopped must end up
    // genuinely stopped, not left frozen because 'stop' had nothing to do.
    it('stops a paused container the operator has stopped, rather than leaving it frozen', async () => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
      stubs.dockerService.dockerContainerInspect.resolves({
        State: {
          Running: true, Paused: true, Status: 'paused', ExitCode: 0,
        },
      });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerStop.calledOnceWith('www_App')).to.be.true;
    });

    // Stopping it is only half the job - it has to come back. The stop makes the
    // container exited, and the pass that follows starts it on the normal path,
    // with the backoff pacing and the burst reapplication appDockerStart owns.
    it('starts the container on the pass after it was unpaused', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({
        State: {
          Running: true, Paused: true, Status: 'paused', ExitCode: 0,
        },
      });
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;

      // what the stop above left behind
      stubs.dockerService.dockerContainerInspect.resolves({
        State: {
          Running: false, Paused: false, Status: 'exited', ExitCode: 0,
        },
      });
      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
    });

    it('does not treat a paused container as a healthy running one', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({
        State: {
          Running: true, Paused: true, Status: 'paused', ExitCode: 0,
        },
      });

      await appReconciler.reconcile('www_App');

      // STOP specifically, and never start: a reconciler that reads paused as
      // not-running issues docker start, which docker refuses on a paused
      // container - so the assertion must not accept start as "took action".
      expect(
        stubs.dockerService.appDockerStop.calledWith('www_App'),
        'the reconciler did not stop the paused container',
      ).to.equal(true);
      expect(
        stubs.dockerService.appDockerStart.called,
        'the reconciler tried to START a paused container - docker refuses that',
      ).to.equal(false);
    });

    it('leaves a component alone while its app is departing, removal cleanup included', async () => {
      stubs.globalState.departingApps.enter('App');

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.dockerContainerInspect.called, 'a departing app was reconciled').to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      stubs.globalState.departingApps.leave('App');
    });

    it('leaves a component alone while boot has not confirmed its app is still held here', async () => {
      stubs.globalState.unconfirmedApps.set('App', Symbol('App'));

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.dockerContainerInspect.called, 'an unconfirmed app was reconciled').to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      stubs.globalState.unconfirmedApps.delete('App');
    });

    it('starts nothing when the stop lock cannot be read, and fails the pass for a retry', async () => {
      stubs.appsRuntimeState.operatorStopState.rejects(new Error('connection timed out'));

      const failure = await appReconciler.reconcile('www_App').catch((err) => err);

      expect(failure, 'the pass reported success on an unread lock').to.be.an('error');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('starts nothing when the restart generation cannot be read, and fails the pass for a retry', async () => {
      stubs.appsRuntimeState.getState.rejects(new Error('connection timed out'));

      const failure = await appReconciler.reconcile('www_App').catch((err) => err); // inspect default: stopped

      expect(failure, 'the pass reported success on an unread generation').to.be.an('error');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.appsRuntimeState.recordRestart.called, 'no attempt was made, so none is recorded').to.be.false;
    });

    it('starts a stopped plain component that should run (default always policy)', async () => {
      await appReconciler.reconcile('www_App');
      expect(stubs.appsRuntimeState.recordRestart.calledOnceWith('www_App')).to.be.true;
      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
      expect(stubs.appInspector.startAppMonitoring.calledOnce).to.be.true;
    });

    it('settles a component\'s file mounts once its volume is mounted, whether or not its container runs', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      sinon.assert.calledOnce(stubs.volumeService.settleFileMounts);
      expect(stubs.volumeService.settleFileMounts.firstCall.args).to.deep.equal([localSpec, localSpec.compose[0], 'www_App']);
    });

    it('carries on with a component whose top folder could not be kept as specified, and touches none on a volume that is not mounted', async () => {
      stubs.volumeService.restTopLevelAsSpecified.rejects(new Error('The top folder of fluxwww_App could not be opened'));
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      await appReconciler.reconcile('www_App');
      expect(stubs.log.warn.getCalls().some((c) => /top folder not kept as specified/.test(c.args[0]))).to.equal(true);
      sinon.assert.calledOnce(stubs.volumeService.settleFileMounts);

      stubs.volumeService.restTopLevelAsSpecified.resetHistory();
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_failed: bad superblock' });
      await appReconciler.reconcile('www_App');
      sinon.assert.notCalled(stubs.volumeService.restTopLevelAsSpecified);
    });

    it('moves what nothing names at the top of a mounted volume, and carries on when it cannot', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      await appReconciler.reconcile('www_App');
      sinon.assert.calledOnce(stubs.volumeService.moveUnclaimedEntries);
      expect(stubs.volumeService.moveUnclaimedEntries.firstCall.args[2]).to.equal('www_App');

      stubs.volumeService.moveUnclaimedEntries.rejects(new Error('No operation slot is free'));
      await appReconciler.reconcile('www_App');
      expect(stubs.log.warn.getCalls().some((c) => /unclaimed entries not moved/.test(c.args[0]))).to.equal(true);
    });

    ['g:/data', 'r:/data', 's:/data'].forEach((containerData) => {
      describe(`a replicated volume (${containerData})`, () => {
        beforeEach(() => {
          localSpec = { name: 'App', version: 4, compose: [{ name: 'www', containerData }] };
          stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
        });
        afterEach(() => { stubs.globalState.promotedFolderIds = null; });

        it('has what nothing names at its top moved as any volume has, sending or not', async () => {
          await appReconciler.reconcile('www_App');
          stubs.globalState.promotedFolderIds = new Set(['fluxwww_App']);
          await appReconciler.reconcile('www_App');

          sinon.assert.calledTwice(stubs.volumeService.moveUnclaimedEntries);
        });

        it('has its top folder kept as the specification has it, whichever copy the node holds, before anything is settled in it', async () => {
          await appReconciler.reconcile('www_App');
          stubs.globalState.promotedFolderIds = new Set(['fluxother_App']);
          await appReconciler.reconcile('www_App');
          stubs.globalState.promotedFolderIds = new Set(['fluxwww_App']);
          await appReconciler.reconcile('www_App');

          const { restTopLevelAsSpecified, settleFileMounts } = stubs.volumeService;
          expect(restTopLevelAsSpecified.args).to.deep.equal(Array(3).fill([localSpec, localSpec.compose[0], 'www_App']));
          sinon.assert.calledOnce(settleFileMounts);
          sinon.assert.callOrder(restTopLevelAsSpecified, restTopLevelAsSpecified, restTopLevelAsSpecified, settleFileMounts);
        });

        it('has its file mounts settled on the node whose folder sends', async () => {
          stubs.globalState.promotedFolderIds = new Set(['fluxwww_App']);

          await appReconciler.reconcile('www_App');

          sinon.assert.calledOnce(stubs.volumeService.settleFileMounts);
        });

        it('has nothing added to it on a node whose folder only receives', async () => {
          stubs.globalState.promotedFolderIds = new Set(['fluxother_App']);

          await appReconciler.reconcile('www_App');

          sinon.assert.notCalled(stubs.volumeService.settleFileMounts);
        });

        it('has nothing added to it before the syncthing monitor has said which folders send', async () => {
          stubs.globalState.promotedFolderIds = null;

          await appReconciler.reconcile('www_App');

          sinon.assert.notCalled(stubs.volumeService.settleFileMounts);
        });
      });
    });

    it('settles the file mounts of a volume that does not replicate, whatever folders send', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      stubs.globalState.promotedFolderIds = null;

      await appReconciler.reconcile('www_App');

      sinon.assert.calledOnce(stubs.volumeService.settleFileMounts);
    });

    it('carries on with a component whose file mounts could not be settled, and settles none on a volume that is not mounted', async () => {
      stubs.volumeService.settleFileMounts.rejects(new Error('Refused: settings.json in the volume is not a plain file'));
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      await appReconciler.reconcile('www_App');
      expect(stubs.log.warn.getCalls().some((c) => /file mounts not settled/.test(c.args[0]))).to.equal(true);

      stubs.volumeService.settleFileMounts.resetHistory();
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_failed: bad superblock' });
      await appReconciler.reconcile('www_App');
      sinon.assert.notCalled(stubs.volumeService.settleFileMounts);
    });

    it('defers ALL actuation when the data volume cannot be mounted', async () => {
      // the app dir without its volume is an ordinary host dir: a start there
      // writes to the host filesystem instead of the volume - the reconciler
      // must keep the component inert and retry, never actuate
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_failed: bad superblock' });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
      const deferredLoud = stubs.log.error.getCalls().some((c) => /data volume not mounted/.test(c.args[0]));
      expect(deferredLoud, 'should log the volume defer loudly').to.equal(true);
    });

    describe('a volume that does not mount', () => {
      const unmounted = (reason) => stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason });
      const decided = (decision) => stubs.unusableVolume.decide.resolves(decision);

      beforeEach(() => { localSpec = { name: 'App', version: 8, compose: [{ name: 'db', containerData: 'g:/data' }] }; });

      [['g:/data', true], ['r:/data', true], ['s:/data', true], ['/data', false]].forEach(([containerData, synced]) => {
        it(`is decided as ${synced ? 'synced' : 'unsynced'} data for ${containerData}`, async () => {
          localSpec.compose[0].containerData = containerData;
          unmounted('volume_damaged');
          await appReconciler.reconcile('db_App');
          sinon.assert.calledOnceWithMatch(stubs.unusableVolume.decide, { identifier: 'db_App', synced });
        });
      });

      it('is decided by what the component is and why its volume did not mount', async () => {
        unmounted('volume_file_missing');
        await appReconciler.reconcile('db_App');
        sinon.assert.calledOnceWithExactly(stubs.unusableVolume.decide, {
          identifier: 'db_App', appName: 'App', synced: true, reason: 'volume_file_missing',
        });
        sinon.assert.notCalled(stubs.unusableVolume.giveUp);
        sinon.assert.notCalled(stubs.volumeService.repairVolume);
        sinon.assert.notCalled(stubs.unusableVolume.mounted);
      });

      it('is told to the decision once it is mounted, so nothing of it is asked of the other holders any more', async () => {
        await appReconciler.reconcile('db_App');
        sinon.assert.calledOnceWithExactly(stubs.unusableVolume.mounted, 'db_App');
        sinon.assert.notCalled(stubs.unusableVolume.decide);
      });

      it('has its app given up, and is not repaired', async () => {
        unmounted('volume_file_missing');
        decided(VolumeDecision.GIVE_UP);
        await appReconciler.reconcile('db_App');
        sinon.assert.calledOnceWithExactly(stubs.unusableVolume.giveUp, 'db_App', 'App', 'volume_file_missing');
        sinon.assert.notCalled(stubs.volumeService.repairVolume);
      });

      it('is repaired holding the app, and passed again to mount', async () => {
        const mountedAgain = deferred();
        unmounted('volume_damaged');
        decided(VolumeDecision.REPAIR);
        stubs.volumeService.repairVolume.callsFake(async () => {
          expect(operationRegistry.isHeld('App'), 'a backup could read the volume under repair').to.equal(true);
          stubs.volumeService.ensureAppVolumeMounted.callsFake(async () => { mountedAgain.resolve(); return { mounted: true, alreadyMounted: false }; });
          return FilesystemCheck.REPAIRED;
        });
        await appReconciler.reconcile('db_App');
        await mountedAgain.promise;
        sinon.assert.calledOnceWithExactly(stubs.volumeService.repairVolume, 'db_App', sinon.match.instanceOf(AbortSignal));
        sinon.assert.notCalled(stubs.unusableVolume.giveUp);
      });

      it('has its app given up when the repair does not make it whole', async () => {
        unmounted('volume_damaged');
        decided(VolumeDecision.REPAIR);
        stubs.volumeService.repairVolume.resolves(FilesystemCheck.DAMAGED);
        await appReconciler.reconcile('db_App');
        sinon.assert.calledOnceWithMatch(stubs.unusableVolume.giveUp, 'db_App', 'App');
      });

      it('is left as it is when the repair could not be made', async () => {
        unmounted('volume_damaged');
        decided(VolumeDecision.REPAIR);
        stubs.volumeService.repairVolume.resolves(FilesystemCheck.UNANSWERED);
        await appReconciler.reconcile('db_App');
        sinon.assert.notCalled(stubs.unusableVolume.giveUp);
      });

      describe('whose repair does not finish', () => {
        const waits = config.fluxapps.volumeRepairRetryMs;
        let clock;

        beforeEach(() => {
          clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'hrtime'] });
          unmounted('volume_damaged');
          decided(VolumeDecision.REPAIR);
          stubs.volumeService.repairVolume.resolves(FilesystemCheck.FAILED);
          localSpec = { name: 'App', version: 8, compose: [{ name: 'db', containerData: '/data' }] };
        });

        afterEach(() => clock.restore());

        const triesAfter = async (ms) => {
          await clock.tickAsync(ms);
          await appReconciler.reconcile('db_App');
          return stubs.volumeService.repairVolume.callCount;
        };

        it('is repaired again after each wait, by no pass before it, and has its app given up after the last', async () => {
          expect(waits).to.have.lengthOf(2);
          expect(waits[1], 'the waits grow').to.be.above(waits[0]);
          expect(await triesAfter(0)).to.equal(1);
          expect(await triesAfter(waits[0] - 1000), 'a pass inside the first wait').to.equal(1);
          expect(await triesAfter(1000)).to.equal(2);
          expect(await triesAfter(waits[1] - 1000), 'a pass inside the second wait').to.equal(2);
          sinon.assert.notCalled(stubs.unusableVolume.giveUp);
          expect(await triesAfter(1000)).to.equal(3);
          sinon.assert.called(stubs.unusableVolume.giveUp);
          expect(await triesAfter(0), 'a pass before the app has gone').to.equal(3);
          sinon.assert.alwaysCalledWithExactly(stubs.unusableVolume.giveUp, 'db_App', 'App', 'its repair did not finish in 3 tries');
        });

        // Synced data is repaired only when no other holder has any of it.
        it('is repaired for as long as it takes when it holds the last copy of synced data', async () => {
          const lastCopyWait = config.fluxapps.lastCopyRepairRetryMs;
          localSpec.compose[0].containerData = 'g:/data';
          await triesAfter(0);
          await triesAfter(waits[0]);
          expect(await triesAfter(waits[1])).to.equal(3);
          expect(lastCopyWait, 'the waits grow').to.be.above(waits[1]);
          for (let tries = 4; tries < 8; tries += 1) {
            // eslint-disable-next-line no-await-in-loop
            expect(await triesAfter(lastCopyWait - 1000), 'a pass inside the wait').to.equal(tries - 1);
            // eslint-disable-next-line no-await-in-loop
            expect(await triesAfter(1000)).to.equal(tries);
          }
          sinon.assert.notCalled(stubs.unusableVolume.giveUp);
        });

        it('gives a synced copy up once another holder has the data, whatever tries it had', async () => {
          localSpec.compose[0].containerData = 'g:/data';
          await triesAfter(0);
          decided(VolumeDecision.GIVE_UP);
          expect(await triesAfter(waits[0])).to.equal(1);
          sinon.assert.called(stubs.unusableVolume.giveUp);
        });

        it('keeps its app when a later try makes it whole, and counts from nothing if it is damaged again', async () => {
          await triesAfter(0);
          await triesAfter(waits[0]);
          stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: true });
          await appReconciler.reconcile('db_App');
          unmounted('volume_damaged');
          expect(await triesAfter(0), 'repaired at once').to.equal(3);
          expect(await triesAfter(waits[0])).to.equal(4);
          sinon.assert.notCalled(stubs.unusableVolume.giveUp);
        });

        it('forgets the tries of a component that was removed', async () => {
          await triesAfter(0);
          appReconciler.forgetDesiredState('db_App');
          expect(await triesAfter(0)).to.equal(2);
        });
      });

      it('is no longer repaired once its app is to be removed, which does not wait for the repair', async () => {
        const repairing = deferred();
        unmounted('volume_damaged');
        decided(VolumeDecision.REPAIR);
        stubs.volumeService.repairVolume.callsFake((identifier, signal) => new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(FilesystemCheck.UNANSWERED));
          repairing.resolve();
        }));
        const pass = appReconciler.reconcile('db_App');
        await repairing.promise;
        const removed = sinon.stub().resolves();
        await operationRegistry.submit('App', 'remove', removed, { owner: 'test' });
        sinon.assert.calledOnce(removed);
        await pass;
        sinon.assert.notCalled(stubs.unusableVolume.giveUp);
      });

      it('is not repaired while a backup or restore holds its app', async () => {
        const done = deferred();
        const backup = operationRegistry.submit('App', 'backup', () => done.promise, { owner: 'test' });
        unmounted('volume_damaged');
        decided(VolumeDecision.REPAIR);
        await appReconciler.reconcile('db_App');
        sinon.assert.notCalled(stubs.volumeService.repairVolume);
        sinon.assert.notCalled(stubs.unusableVolume.giveUp);
        done.resolve();
        await backup;
      });
    });

    it('honors a pending stop even when the data volume cannot be mounted (mount-safety hold)', async () => {
      // a stop takes nothing from the app dir; deferring it left the incident's
      // container running over the gutted volume with the hold unenforceable
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      try {
        appReconciler.setControllerDesired('www_App', 'stopped', 'mount safety block: unmounted_with_content');
        // setControllerDesired enqueues its own reconcile; wait for it to land
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        expect(stubs.dockerService.appDockerStop.calledWith('www_App')).to.be.true;
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
      } finally {
        appReconciler.clearControllerDesired('www_App');
      }
    });

    // The volume-unavailable branch runs BEFORE the paused normalisation and
    // returns, so it must honor the stop for a paused container itself: paused
    // reports running=false, and reading only `running` here skips the stop
    // and leaves a frozen container over the missing volume, with nothing left
    // to release it. docker stop works on a paused container.
    it('honors a pending stop for a PAUSED container when the volume cannot be mounted', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Paused: true, Status: 'paused', ExitCode: 0 } });
      try {
        appReconciler.setControllerDesired('www_App', 'stopped', 'mount safety block: unmounted_with_content');
        // setControllerDesired enqueues its own reconcile; wait for it to land
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        expect(stubs.dockerService.appDockerStop.calledWith('www_App')).to.be.true;
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
      } finally {
        appReconciler.clearControllerDesired('www_App');
      }
    });

    // The operator's stop is the one support reaches for when a volume will not
    // mount, and it outranks the controller's everywhere else in the pass. Reading
    // only the controller here left a human's stop inert in exactly the state it
    // exists for, with the container running on over the missing volume.
    it('honors an OPERATOR stop even when the data volume cannot be mounted', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerStop.calledWith('www_App')).to.be.true;
      expect(stubs.dockerService.appDockerKill.called, 'a plain stop is not a kill').to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    // An appkill against an unmounted volume must still be a kill: this branch
    // returns before the main actuation, so dropping the flag here downgrades the
    // operator's hard kill to a graceful stop with nothing to say so.
    it('honors an operator KILL as a kill when the data volume cannot be mounted', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: true });

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerKill.calledWith('www_App')).to.be.true;
      expect(stubs.dockerService.appDockerStop.called, 'a kill is not downgraded to a stop').to.be.false;
    });

    it('mounts an unmounted volume and proceeds with the start', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: false });
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
      sinon.assert.callOrder(stubs.volumeService.ensureAppVolumeMounted, stubs.dockerService.appDockerStart);
    });

    it('records a tampering event once (not per retry) when the backing image is missing', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      await appReconciler.reconcile('www_App');
      await appReconciler.reconcile('www_App');
      const volumeEvents = stubs.appTamperingDetectionService.recordEvent.getCalls()
        .filter((c) => c.args[1] === 'volume_missing');
      expect(volumeEvents).to.have.lengthOf(1);
      expect(volumeEvents[0].args[0]).to.equal('App');
    });

    it('installs a component on the volume FluxOS owes it, recording nothing', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_owed' });
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]);

      await appReconciler.reconcile('www_App');

      sinon.assert.calledOnceWithMatch(stubs.containerHealthMonitor.recreateMissingContainers, 'www_App');
      sinon.assert.notCalled(stubs.appTamperingDetectionService.recordEvent);
    });

    it('installs nothing over a container that is there when a volume is owed', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_owed' });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'exited', ExitCode: 0 } });

      await appReconciler.reconcile('www_App');

      // the canary: the pass reached the volume
      sinon.assert.calledWith(stubs.volumeService.ensureAppVolumeMounted, 'www_App');
      sinon.assert.notCalled(stubs.containerHealthMonitor.recreateMissingContainers);
      sinon.assert.notCalled(stubs.appTamperingDetectionService.recordEvent);
      sinon.assert.notCalled(stubs.dockerService.appDockerStart);
    });

    it('records nothing and starts nothing for an image FluxOS deleted', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_removed_by_fluxos' });
      await appReconciler.reconcile('www_App');
      // the canary: the pass reached the volume
      sinon.assert.calledWith(stubs.volumeService.ensureAppVolumeMounted, 'www_App');
      sinon.assert.notCalled(stubs.appTamperingDetectionService.recordEvent);
      sinon.assert.notCalled(stubs.dockerService.appDockerStart);
    });

    // The stamp exists to catch exactly this, and a substitution found while
    // the volume is unmounted otherwise scored nothing until the node next
    // booted - the boot sweep being the only thing that recorded it.
    it('records a tampering event when the image is not the one this node made', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_image_unrecognised' });
      await appReconciler.reconcile('www_App');
      await appReconciler.reconcile('www_App');
      const volumeEvents = stubs.appTamperingDetectionService.recordEvent.getCalls()
        .filter((c) => c.args[1] === 'volume_image_unrecognised');
      expect(volumeEvents).to.have.lengthOf(1);
      expect(volumeEvents[0].args[0]).to.equal('App');
    });

    // Noting one fault must not swallow the other: they are different events
    // about the same component, and the second is the one that says an image
    // was replaced.
    it('records both volume faults when one follows the other', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      await appReconciler.reconcile('www_App');
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_image_unrecognised' });
      await appReconciler.reconcile('www_App');
      const types = stubs.appTamperingDetectionService.recordEvent.getCalls().map((c) => c.args[1]);
      expect(types).to.include('volume_missing');
      expect(types).to.include('volume_image_unrecognised');
    });

    // The file is there and holds no filesystem the kernel knows, which is an
    // image written over. It went unattributed until the node next restarted,
    // because the boot sweep was the only thing that named it.
    it('records an image that no longer holds a filesystem', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_failed: bad superblock' });

      await appReconciler.reconcile('www_App');

      const events = stubs.appTamperingDetectionService.recordEvent.getCalls()
        .filter((c) => c.args[1] === 'volume_image_unrecognised');
      expect(events).to.have.lengthOf(1);
    });

    // A host fault - a read-only disk, no loop device, a refused mount - had no
    // producer but the boot sweep, so a fault that arose after boot was invisible
    // in the dataset that counts them until the node restarted. The reconciler
    // now records it under the same name mid-run.
    it('records a host fault mid-run, not only at boot', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'host_filesystem_readonly' });

      await appReconciler.reconcile('www_App');

      const events = stubs.appTamperingDetectionService.recordEvent.getCalls()
        .filter((c) => c.args[1] === 'volume_host_fault');
      expect(events).to.have.lengthOf(1);
      expect(events[0].args[0]).to.equal('App');
    });

    // A removed component keeps no failure history. Keyed by identifier, a
    // reinstall under the same name would otherwise have its first fault
    // swallowed as one already recorded - and for the volume maps that fault
    // is the record of somebody writing to the disk.
    it('records a fault again for a component reinstalled under the same name', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      await appReconciler.reconcile('www_App');

      appReconciler.forgetDesiredState('www_App');
      await appReconciler.reconcile('www_App');

      const volumeEvents = stubs.appTamperingDetectionService.recordEvent.getCalls()
        .filter((c) => c.args[1] === 'volume_missing');
      expect(volumeEvents, 'the reinstalled component\'s fault was swallowed').to.have.lengthOf(2);
    });

    // Deleting the image alone records volume_missing. Deleting it and leaving
    // another where the search reaches would otherwise be the quieter of the
    // two, which is the wrong way round.
    it('records an image found somewhere other than where it was recorded', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: false, imageMoved: true });

      await appReconciler.reconcile('www_App');

      const moved = stubs.appTamperingDetectionService.recordEvent.getCalls()
        .filter((c) => c.args[1] === 'volume_image_moved');
      expect(moved).to.have.lengthOf(1);
      expect(moved[0].args[0]).to.equal('App');
    });

    it('records nothing when the image is where the record puts it', async () => {
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: false, imageMoved: false });

      await appReconciler.reconcile('www_App');

      expect(
        stubs.appTamperingDetectionService.recordEvent.getCalls().some((c) => c.args[1] === 'volume_image_moved'),
      ).to.equal(false);
    });

    it('ensures mount paths exist (recreating any syncthing-cleaned source) before starting', async () => {
      await appReconciler.reconcile('www_App');
      expect(stubs.volumeService.ensureMountPathsExist.calledOnce).to.be.true;
      // called with (componentSpec, mainAppName, isComponent, fullAppSpecs)
      const [comp, mainAppName, isComponent, fullAppSpecs] = stubs.volumeService.ensureMountPathsExist.firstCall.args;
      expect(comp).to.deep.equal({ name: 'www', containerData: '/data' });
      expect(mainAppName).to.equal('App');
      expect(isComponent).to.be.true;
      expect(fullAppSpecs).to.deep.equal(localSpec);
      // and the ensure must happen before the docker start, or the start could fail on a missing mount
      sinon.assert.callOrder(stubs.volumeService.ensureMountPathsExist, stubs.dockerService.appDockerStart);
    });

    it('does not start (or record a restart) when ensuring mount paths fails', async () => {
      stubs.volumeService.ensureMountPathsExist.rejects(new Error('mkdir failed'));
      let threw = false;
      try {
        await appReconciler.reconcile('www_App');
      } catch (err) {
        threw = true;
        expect(err.message).to.equal('mkdir failed');
      }
      expect(threw).to.be.true;
      expect(stubs.appsRuntimeState.recordRestart.called).to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('does nothing when the container is already running', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    describe('a missing container while an operation holds its app', () => {
      beforeEach(() => {
        stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
        stubs.dockerService.dockerListContainers.resolves([]);
        stubs.globalState.bootContainerStateSettled = true;
      });

      // The recreate is an operation on the app: nothing else runs on the app while it does.
      it('holds the app while it recreates the container, refusing an owner action meanwhile', async () => {
        let heldDuring = null;
        let ownerAction = null;
        stubs.containerHealthMonitor.recreateMissingContainers.callsFake(async () => {
          heldDuring = operationRegistry.get('App');
          ownerAction = await operationRegistry.submit('App', 'control', async () => 'ran').catch((error) => error);
        });

        await appReconciler.reconcile('www_App');

        expect(heldDuring).to.deep.include({ type: 'rebuild' });
        expect(ownerAction).to.be.instanceOf(operationRegistry.OperationRefusedError);
        expect(operationRegistry.get('App'), 'the app is free once the rebuild ends').to.equal(null);
      });

      it('removes an app that never ran here as a step of the rebuild', async () => {
        stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('boom'));

        await appReconciler.reconcile('www_App');

        const { parent } = stubs.appUninstaller.removeAppLocally.firstCall.args[5];
        expect(parent).to.deep.include({ key: 'App', type: 'rebuild' });
      });

      it('ends a rebuild a removal stopped, recording no failure and removing nothing itself', async () => {
        stubs.containerHealthMonitor.recreateMissingContainers.callsFake(async () => {
          operationRegistry.preempt('App', 'removal');
          throw new operationRegistry.OperationPreemptedError('App', 'removal');
        });

        await appReconciler.reconcile('www_App');

        expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'recreation_failed')).to.be.false;
        sinon.assert.notCalled(stubs.appUninstaller.removeAppLocally);
      });

      it('is not recreated while a backup holds the app, and is once the backup ends', async () => {
        stubs.globalState.waitForBootContainerStateSettled = async () => {};
        await appReconciler.start();
        const token = operationRegistry.acquire('App', 'backup', 'test');
        await appReconciler.reconcile('www_App');
        expect(stubs.containerHealthMonitor.recreateMissingContainers.called, 'recreated under the backup').to.be.false;

        operationRegistry.release('App', token);
        // the pass the release starts, bounded so a pass that never comes fails here
        for (let turn = 0; turn < 50 && !stubs.containerHealthMonitor.recreateMissingContainers.called; turn += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => { setImmediate(resolve); });
        }

        expect(stubs.containerHealthMonitor.recreateMissingContainers.calledOnceWith('www_App')).to.be.true;
      });
    });

    it('recreates a missing container that should run (docker reachable)', async () => {
      // production shape of a genuinely-missing container: getDockerContainerOnly
      // finds nothing -> getDockerContainerByIdOrName throws `Container <name>
      // not found`. The handling below is message-agnostic (it probes the
      // container list), but the fixture should still be what production emits.
      stubs.appsRuntimeState.getState.withArgs('www_App').resolves({ containerCreated: true });
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      await appReconciler.reconcile('www_App');
      expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'container_vanished')).to.be.true;
      expect(stubs.containerHealthMonitor.recreateMissingContainers.calledOnceWith('www_App')).to.be.true;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('creates a component that has had no container here without calling it tampering', async () => {
      stubs.appsRuntimeState.getState.withArgs('www_App').resolves({});
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      await appReconciler.reconcile('www_App');
      expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'container_vanished')).to.be.false;
      expect(stubs.containerHealthMonitor.recreateMissingContainers.calledOnceWith('www_App')).to.be.true;
    });

    // A recreate spans an image pull, during which the desired state can change: the
    // container is created, not started, and the pass the recreate enqueues starts it.
    it('creates a missing container without starting it', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up

      await appReconciler.reconcile('www_App');

      sinon.assert.calledOnceWithExactly(stubs.containerHealthMonitor.recreateMissingContainers, 'www_App', { start: false, signal: sinon.match.instanceOf(AbortSignal) });
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('recreates a container FluxOS removed itself without calling it tampering', async () => {
      // container_vanished is the heaviest tampering signal the node emits and
      // it means one thing: a container went away and FluxOS did not take it.
      // A teardown that fails part way leaves the app's row intact with one
      // container already gone - an absence FluxOS caused, still reconciled -
      // so the mark is what keeps the node from scoring its own removal against
      // the app. The recreate is unaffected; only the accusation is withheld.
      stubs.appsRuntimeState.isRemovedByFluxOs.withArgs('www_App').resolves(true);
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      await appReconciler.reconcile('www_App');
      expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'container_vanished')).to.be.false;
      expect(stubs.containerHealthMonitor.recreateMissingContainers.calledOnceWith('www_App')).to.be.true;
    });

    it('neither accuses nor recreates when it cannot read whether FluxOS removed the container, and retries', async () => {
      stubs.appsRuntimeState.isRemovedByFluxOs.rejects(new MongoNetworkTimeoutError('connection timed out'));
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      await appReconciler.reconcile('www_App');
      expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'container_vanished'), 'an unread record was read as "not FluxOS"').to.be.false;
      sinon.assert.notCalled(stubs.containerHealthMonitor.recreateMissingContainers);
      const deferred = stubs.log.warn.getCalls().some((c) => /cannot read whether FluxOS removed the missing www_App/.test(c.args[0]));
      expect(deferred, 'the pass was not deferred').to.equal(true);
    });

    it('leaves a container docker is still removing, and its removal record, for a later pass', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'removing', ExitCode: 0 } });
      await appReconciler.reconcile('www_App');
      sinon.assert.notCalled(stubs.appsRuntimeState.recordContainerCreated);
      sinon.assert.notCalled(stubs.dockerService.appDockerStart);
      const deferred = stubs.log.info.getCalls().some((c) => /docker is removing www_App/.test(c.args[0]));
      expect(deferred, 'the pass was not deferred').to.equal(true);
    });

    it('records the container once it exists', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'exited', ExitCode: 0 } });
      await appReconciler.reconcile('www_App');
      sinon.assert.calledWith(stubs.appsRuntimeState.recordContainerCreated, 'www_App');
    });

    it('does not remove the app when the recreate fails on a database read, and retries', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new MongoNetworkTimeoutError('connection timed out'));

      await appReconciler.reconcile('www_App');

      expect(stubs.appUninstaller.removeAppLocally.called, 'an app was uninstalled because the database did not answer').to.be.false;
      expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'recreation_failed')).to.be.false;
    });

    it('keeps an app that never ran here when the recreate finds the volume not mounted, and retries', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
        stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
        stubs.containerHealthMonitor.recreateMissingContainers.rejects(Object.assign(new Error('not mounted'), { transient: true }));

        await appReconciler.reconcile('www_App');

        expect(stubs.appUninstaller.removeAppLocally.called).to.be.false;
        expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'recreation_failed')).to.be.false;
        expect(clock.countTimers()).to.equal(1);
      } finally {
        clock.restore();
      }
    });

    it('records the network as pruned when a recreate fails and docker no longer has it, whatever the failure says', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]);
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('boom'));
      stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true });
      stubs.dockerService.dockerNetworkState.resolves('absent');
      await appReconciler.reconcile('www_App');
      expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'network_pruned')).to.be.true;
    });

    it('records no pruned network when a recreate fails and docker has it, whatever the failure says', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]);
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('network fluxDockerNetwork_App not found'));
      stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true });
      await appReconciler.reconcile('www_App');
      expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'network_pruned')).to.be.false;
    });

    it('removes the app when the recreate of a component that never ran here fails', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('boom'));
      await appReconciler.reconcile('www_App');
      expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'recreation_failed')).to.be.true;
      expect(stubs.appUninstaller.removeAppLocally.calledOnceWith('App', null, false, true, true)).to.be.true;
    });

    // A recreate that fails over an image that cannot be pulled, or a bad update,
    // is no reason to delete an app that has run here, with its data.
    it('keeps a component that has run here, down, when its recreate fails, and paces the retry', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('manifest unknown'));
      stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true });
      const publish = sinon.stub(fluxEventBus, 'publish');

      await appReconciler.reconcile('www_App');

      sinon.assert.notCalled(stubs.appUninstaller.removeAppLocally);
      sinon.assert.calledOnceWithExactly(stubs.appsRuntimeState.recordRebuildFailure, 'www_App');
      expect(stubs.appTamperingDetectionService.recordEvent.calledWithMatch('App', 'recreation_failed')).to.be.true;
      sinon.assert.calledWithMatch(publish, 'reconciler:actuated', { identifier: 'www_App', action: 'recreateFailedKept' });
    });

    it('keeps an app another component of which has run here, when a component that never ran fails its recreate', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('manifest unknown'));
      stubs.appQueryService.installedApps.withArgs('App').resolves({
        status: 'success', data: [{ name: 'App', version: 8, compose: [{ name: 'www' }, { name: 'db' }] }],
      });
      stubs.appsRuntimeState.getState.withArgs('www_App').resolves({});
      stubs.appsRuntimeState.getState.withArgs('db_App').resolves({ hasSuccessfullyStarted: true });

      await appReconciler.reconcile('www_App');

      sinon.assert.notCalled(stubs.appUninstaller.removeAppLocally);
      sinon.assert.calledOnceWithExactly(stubs.appsRuntimeState.recordRebuildFailure, 'www_App');
    });

    // A synced component's copy holds the owner's data before the component has run here.
    describe('a synced app no component of which has run here', () => {
      const missing = (compose) => {
        localSpec = { name: 'App', version: 8, compose };
        stubs.appQueryService.installedApps.withArgs('App').resolves({ status: 'success', data: [localSpec] });
        stubs.dockerService.dockerContainerInspect.rejects(new Error('Container not found'));
        stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
        stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('registry unavailable'));
      };
      const passed = async (identifier) => {
        await waitUntil(() => stubs.appsRuntimeState.recordRebuildFailure.called || stubs.appUninstaller.removeAppLocally.called);
        sinon.assert.notCalled(stubs.appUninstaller.removeAppLocally);
        sinon.assert.calledWith(stubs.appsRuntimeState.recordRebuildFailure, identifier);
      };

      [
        ['a g: standby', 'g:/data', 'stopped'],
        ['a g: component the election has not decided', 'g:/data', null],
        ['a g: component just elected', 'g:/data', 'running'],
        ['an r: copy still receiving', 'r:/data', 'stopped'],
        ['an r: copy just synced', 'r:/data', 'running'],
        ['an s: copy', 's:/data', null],
      ].forEach(([what, containerData, verdict]) => {
        it(`is kept when the rebuild of ${what} fails`, async () => {
          missing([{ name: 'db', containerData }]);

          if (verdict) appReconciler.setControllerDesired('db_App', verdict, 'test');
          else await appReconciler.reconcile('db_App');

          await passed('db_App');
        });
      });

      it('is kept when the rebuild of a component of it that does not sync fails', async () => {
        missing([{ name: 'www', containerData: '/data' }, { name: 'db', containerData: 'g:/data' }]);

        await appReconciler.reconcile('www_App');

        await passed('www_App');
      });
    });

    it('keeps an app that never ran here when the component its recreate fails for is stopped by its owner', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('boom'));
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });

      await appReconciler.reconcile('www_App');

      sinon.assert.calledOnce(stubs.containerHealthMonitor.recreateMissingContainers);
      sinon.assert.notCalled(stubs.appUninstaller.removeAppLocally);
      sinon.assert.calledOnceWithExactly(stubs.appsRuntimeState.recordRebuildFailure, 'www_App');
    });

    it('removes nothing when the installed specification cannot be decrypted', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('boom'));
      stubs.appQueryService.installedApps.withArgs('App').callsFake(async () => {
        stubs.appQueryService.decryptEnterpriseApps.callsFake(async (apps) => ({ readable: [], unreadable: apps, inPlace: apps }));
        return { status: 'success', data: [localSpec] };
      });

      await appReconciler.reconcile('www_App');

      sinon.assert.calledWith(stubs.appQueryService.installedApps, 'App');
      sinon.assert.notCalled(stubs.appUninstaller.removeAppLocally);
    });

    // The images this node may not run are named in the network policy.
    describe('before the network policy is confirmed', () => {
      beforeEach(() => {
        stubs.globalState.policyReady = false;
        stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
        stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      });

      it('rebuilds nothing, and counts and records no failure', async () => {
        await appReconciler.reconcile('www_App');

        sinon.assert.notCalled(stubs.containerHealthMonitor.recreateMissingContainers);
        sinon.assert.notCalled(stubs.appTamperingDetectionService.recordEvent);
        sinon.assert.notCalled(stubs.appsRuntimeState.recordRebuildFailure);
      });

      it('rebuilds every component that waited, once it is', async () => {
        localSpec = { name: 'App', version: 8, compose: [{ name: 'www', containerData: '/data' }, { name: 'db', containerData: 'g:/data' }] };
        await appReconciler.reconcile('www_App');
        await appReconciler.reconcile('db_App');

        stubs.globalState.policyReady = true;
        // one app, one rebuild at a time: the second waits for the first to let go
        await appReconciler.start();
        await waitUntil(() => stubs.containerHealthMonitor.recreateMissingContainers.callCount >= 2);

        const rebuilt = stubs.containerHealthMonitor.recreateMissingContainers.getCalls().map((call) => call.args[0]);
        expect(rebuilt).to.include.members(['www_App', 'db_App']);
      });

      it('makes no volume a component is owed', async () => {
        stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_owed' });

        await appReconciler.reconcile('www_App');

        sinon.assert.notCalled(stubs.containerHealthMonitor.recreateMissingContainers);
      });
    });

    it('removes nothing when the installed specification cannot be read', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('boom'));
      stubs.appQueryService.installedApps.withArgs('App').resolves({ status: 'error', data: { message: 'database unavailable' } });

      await appReconciler.reconcile('www_App');

      sinon.assert.notCalled(stubs.appUninstaller.removeAppLocally);
    });

    it('removes nothing when whether the component has run here cannot be read', async () => {
      let recreateFailed = false;
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // probe: docker is up
      stubs.containerHealthMonitor.recreateMissingContainers.callsFake(async () => {
        recreateFailed = true;
        throw new Error('boom');
      });
      stubs.appsRuntimeState.getState.callsFake(async () => {
        if (recreateFailed) throw new Error('connection reset');
        return {};
      });

      await appReconciler.reconcile('www_App');

      sinon.assert.notCalled(stubs.appUninstaller.removeAppLocally);
    });

    // "Vanished" requires docker to CONFIRM absence: the reachability probe
    // already fetched the full container list, and if the container appears in
    // it the inspect failure was transient (one-off timeout, dockerd finishing
    // a restart between the two calls). Acting on it would falsely write a
    // container_vanished tamper event and recreate->409->uninstall a healthy
    // app. Defer instead - the next inspect succeeds.
    it('defers when inspect fails but the container appears in the docker list (transient inspect failure)', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([
        { Names: ['/fluxwww_App'], State: 'running' }, // the "missing" container, alive
        { Names: ['/fluxother_Other'], State: 'running' },
      ]);
      await appReconciler.reconcile('www_App');
      expect(stubs.containerHealthMonitor.recreateMissingContainers.called, 'must not recreate an existing container').to.be.false;
      expect(stubs.appTamperingDetectionService.recordEvent.called, 'must not write tamper events on a transient failure').to.be.false;
      expect(stubs.appUninstaller.removeAppLocally.called).to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
      const deferred = stubs.log.warn.getCalls().some((c) => /deferring/.test(c.args[0]));
      expect(deferred, 'should defer loudly, not silently drop the reconcile').to.equal(true);
    });

    // Removal must be justified by the state of the world at REMOVAL time, not
    // at classification time: between them sits a whole recreate attempt (image
    // pull - seconds to minutes), during which a redeploy can legitimately
    // create the container (isManagedElsewhere is only sampled at entry), or
    // our own recreate can fail AFTER creating it (start/network step failed).
    it('does not remove the app when the container exists by the time recreation fails', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('Container www_App not found'));
      stubs.dockerService.dockerListContainers.resolves([]); // genuinely missing at classification
      stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('409 Conflict: name already in use'));
      stubs.dockerService.getDockerContainerOnly.resolves({ Id: 'abc123' }); // exists at re-check
      await appReconciler.reconcile('www_App');
      expect(stubs.appUninstaller.removeAppLocally.called, 'must not remove - the container exists').to.be.false;
      const recordedFailure = stubs.appTamperingDetectionService.recordEvent.getCalls()
        .some((c) => c.args[1] === 'recreation_failed');
      expect(recordedFailure, 'a moot recreate failure must not pollute the tamper ledger').to.be.false;
    });

    it('defers (never recreates/uninstalls) when docker is unreachable', async () => {
      // dockerd is down (e.g. restarting): inspect throws AND the reachability
      // probe throws too -> must defer, not mistake it for a vanished container.
      const connErr = new Error('connect ENOENT /var/run/docker.sock');
      connErr.code = 'ENOENT';
      stubs.dockerService.dockerContainerInspect.rejects(connErr);
      stubs.dockerService.dockerListContainers.rejects(connErr); // probe: docker is down
      await appReconciler.reconcile('www_App');
      expect(stubs.containerHealthMonitor.recreateMissingContainers.called).to.be.false;
      expect(stubs.appUninstaller.removeAppLocally.called).to.be.false;
      expect(stubs.appTamperingDetectionService.recordEvent.called).to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('does NOT start a g: component until a controller elects it', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      await appReconciler.reconcile('db_App'); // controllerDesired unset
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    // An update requests a restart of every component on every node that holds the
    // app. On a standby that request must not start the g: component: the election
    // decides where it runs. It stays pending, and a start the election later asks
    // for satisfies it.
    it('does not start a stopped g: component for a restart request while no controller has elected it', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.appsRuntimeState.getState.resolves({ restartGeneration: 2, actuatedRestartGeneration: 1 });
      await appReconciler.reconcile('db_App'); // controllerDesired unset, inspect default: stopped
      expect(stubs.dockerService.appDockerStart.called, 'started').to.be.false;
      expect(stubs.dockerService.appDockerRestart.called, 'restarted').to.be.false;
      expect(stubs.appsRuntimeState.recordRestartGeneration.called, 'the request recorded as done').to.be.false;
    });

    it('does not start a stopped g: component for a restart request once a controller stood it down', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'stopped', 'masterSlave standby');
      stubs.globalState.bootContainerStateSettled = true;
      stubs.appsRuntimeState.getState.resolves({ restartGeneration: 2, actuatedRestartGeneration: 1 });
      await appReconciler.reconcile('db_App'); // inspect default: stopped
      expect(stubs.dockerService.appDockerStart.called, 'started').to.be.false;
      expect(stubs.dockerService.appDockerRestart.called, 'restarted').to.be.false;
      expect(stubs.appsRuntimeState.recordRestartGeneration.called, 'the request recorded as done').to.be.false;
    });

    it('starts a g: component once a controller sets it running', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      // set desired without triggering the workqueue (boot gate closed -> enqueue held)
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'running', 'test');
      stubs.globalState.bootContainerStateSettled = true;
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStart.calledOnceWith('db_App')).to.be.true;
    });

    // The controller verdict is sampled at reconcile entry, but the syncthing
    // decider's stop runs OUTSIDE the reconciler's single-flight: it can flip the
    // verdict while this reconcile is awaiting (mount-path recreation, DB reads).
    // The verdict must therefore be re-read at actuation time.
    it('aborts the start when the controller verdict flips to stopped mid-reconcile', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'running', 'test');
      stubs.globalState.bootContainerStateSettled = true;
      // the decider's stop lands during the mount-path await
      stubs.volumeService.ensureMountPathsExist.callsFake(async () => {
        appReconciler.setControllerDesired('db_App', 'stopped', 'decider stop');
      });
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    // What the pass decided from is the opinion as it read it: a decider that wrote
    // in between, even back to 'running', decided after it, and its own enqueue
    // runs the pass that acts on that.
    it('does not start when an opinion was written during the pass, even one that reads running again', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'running', 'test');
      stubs.globalState.bootContainerStateSettled = true;
      stubs.volumeService.ensureMountPathsExist.callsFake(async () => {
        appReconciler.setControllerDesired('db_App', 'stopped', 'mount safety block');
        appReconciler.setControllerDesired('db_App', 'running', 'syncthing synced start');
      });
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    // A start the pass does not make is no attempt: recording one would walk the
    // ladder of a component that never ran.
    it('records no restart attempt when an opinion written during the pass stops it starting', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'running', 'test');
      stubs.globalState.bootContainerStateSettled = true;
      stubs.volumeService.ensureMountPathsExist.callsFake(async () => {
        appReconciler.setControllerDesired('db_App', 'stopped', 'mount safety block');
      });
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStart.called, 'the canary: the pass did not start').to.be.false;
      expect(stubs.appsRuntimeState.recordRestart.called, 'an attempt was recorded for a start never made').to.be.false;
    });

    // The check is the last thing before the start: an opinion written while the
    // attempt is being recorded is one the started container then reads.
    it('records the attempt after the start is made', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'running', 'test');
      stubs.globalState.bootContainerStateSettled = true;
      await appReconciler.reconcile('db_App');
      sinon.assert.callOrder(stubs.dockerService.appDockerStart, stubs.appsRuntimeState.recordRestart);
    });

    it('starts when no opinion was written during the pass', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'running', 'test');
      stubs.globalState.bootContainerStateSettled = true;
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStart.calledOnceWith('db_App')).to.be.true;
    });

    it('aborts the start when the controller verdict is cleared mid-reconcile (uninstall seam)', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'running', 'test');
      stubs.globalState.bootContainerStateSettled = true;
      stubs.volumeService.ensureMountPathsExist.callsFake(async () => {
        appReconciler.clearControllerDesired('db_App');
      });
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('does NOT act on a cleared controller verdict (removal seam wipes it)', async () => {
      // uninstall fires appUninstaller's component-removed seam -> serviceManager
      // wires it to forgetDesiredState: a reinstalled g: component must await a
      // fresh election rather than inherit the pre-uninstall verdict
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'running', 'test');
      stubs.globalState.bootContainerStateSettled = true;
      appReconciler.forgetDesiredState('db_App');
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
    });

    // the actuation half of the masterSlave standby path: the decider sets a running
    // g: component desired-stopped, the reconciler is what actually stops Docker.
    it('stops a running g: component a controller has set stopped (masterSlave standby)', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'stopped', 'masterSlave standby');
      stubs.globalState.bootContainerStateSettled = true;
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStop.calledOnceWith('db_App')).to.be.true;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    describe('a missing container is rebuilt whatever the run decision', () => {
      beforeEach(() => {
        stubs.dockerService.dockerContainerInspect.rejects(new Error('Container db_App not found'));
        stubs.dockerService.dockerListContainers.resolves([]);
      });

      it('rebuilds a g: component no controller has elected, without starting it', async () => {
        localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
        await appReconciler.reconcile('db_App');
        sinon.assert.calledOnceWithExactly(stubs.containerHealthMonitor.recreateMissingContainers, 'db_App', { start: false, signal: sinon.match.instanceOf(AbortSignal) });
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
      });

      it('rebuilds an r: copy no controller has elected, without starting it', async () => {
        localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'r:/data' }] };
        await appReconciler.reconcile('db_App');
        sinon.assert.calledOnceWithExactly(stubs.containerHealthMonitor.recreateMissingContainers, 'db_App', { start: false, signal: sinon.match.instanceOf(AbortSignal) });
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
      });

      it('rebuilds a standby a controller holds stopped, without starting it', async () => {
        localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
        stubs.globalState.bootContainerStateSettled = false;
        appReconciler.setControllerDesired('db_App', 'stopped', 'masterSlave standby');
        stubs.globalState.bootContainerStateSettled = true;
        await appReconciler.reconcile('db_App');
        sinon.assert.calledOnceWithExactly(stubs.containerHealthMonitor.recreateMissingContainers, 'db_App', { start: false, signal: sinon.match.instanceOf(AbortSignal) });
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
      });

      it('rebuilds a component its operator stopped, without starting it', async () => {
        localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: '/data' }] };
        stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
        await appReconciler.reconcile('db_App');
        sinon.assert.calledOnceWithExactly(stubs.containerHealthMonitor.recreateMissingContainers, 'db_App', { start: false, signal: sinon.match.instanceOf(AbortSignal) });
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
      });
    });

    describe('a node held out of service', () => {
      const { DOCKER_USERNS_REMAP, DOCKER_FLOOR } = nodeDosState.StickyDosOwner;
      const missing = () => {
        stubs.dockerService.dockerContainerInspect.rejects(new Error('Container db_App not found'));
        stubs.dockerService.dockerListContainers.resolves([]);
      };

      beforeEach(() => { localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: '/data' }] }; });
      afterEach(() => { [DOCKER_USERNS_REMAP, DOCKER_FLOOR].forEach((owner) => nodeDosState.clearStickyDos(owner)); });

      [DOCKER_USERNS_REMAP, DOCKER_FLOOR].forEach((owner) => {
        it(`rebuilds no missing container, nor calls it vanished, held by ${owner}`, async () => {
          missing();
          nodeDosState.setStickyDos(owner, 'held');
          await appReconciler.reconcile('db_App');
          sinon.assert.notCalled(stubs.containerHealthMonitor.recreateMissingContainers);
          sinon.assert.notCalled(stubs.appTamperingDetectionService.recordEvent);
        });
      });

      it('makes no volume it owes a component', async () => {
        missing();
        stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_owed' });
        nodeDosState.setStickyDos(DOCKER_FLOOR, 'held');
        await appReconciler.reconcile('db_App');
        sinon.assert.notCalled(stubs.containerHealthMonitor.recreateMissingContainers);
      });

      it('leaves a volume that does not mount to the removal of its app', async () => {
        stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
        nodeDosState.setStickyDos(DOCKER_FLOOR, 'held');
        await appReconciler.reconcile('db_App');
        sinon.assert.notCalled(stubs.unusableVolume.decide);
      });

      it('starts no stopped container', async () => {
        stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'exited', ExitCode: 1 } });
        nodeDosState.setStickyDos(DOCKER_FLOOR, 'held');
        await appReconciler.reconcile('db_App');
        sinon.assert.notCalled(stubs.dockerService.appDockerStart);
        expect(await appReconciler.desiredRunState('db_App')).to.deep.equal({ desired: null, reason: 'nodeHeld', force: false });
      });

      it('leaves a running container to the removal of its app', async () => {
        nodeDosState.setStickyDos(DOCKER_FLOOR, 'held');
        await appReconciler.reconcile('db_App');
        sinon.assert.notCalled(stubs.dockerService.appDockerStop);
      });

      it('still stops a component its operator stopped', async () => {
        stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running' } });
        stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
        nodeDosState.setStickyDos(DOCKER_FLOOR, 'held');
        await appReconciler.reconcile('db_App');
        sinon.assert.calledOnce(stubs.dockerService.appDockerStop);
      });

      it('rebuilds what is missing once the hold is lifted', async () => {
        const rebuilt = deferred();
        missing();
        stubs.appQueryService.installedApps.resolves({ status: 'success', data: [localSpec] });
        stubs.containerHealthMonitor.recreateMissingContainers.callsFake(async () => { rebuilt.resolve(); });
        nodeDosState.setStickyDos(DOCKER_FLOOR, 'held');
        await appReconciler.start();
        await appReconciler.reconcile('db_App');
        sinon.assert.notCalled(stubs.containerHealthMonitor.recreateMissingContainers);

        nodeDosState.clearStickyDos(DOCKER_FLOOR);
        await rebuilt.promise;
      });
    });

    // controllerDesired is in-memory, so a FluxOS restart wipes it while the
    // container keeps running (Docker is independent of the FluxOS process). With
    // no controller opinion yet the reconciler must leave a running g:/r: container
    // alone - stopping it here would bounce every running syncthing app on every
    // FluxOS restart. The decider re-derives intent within its next cycle.
    it('leaves a running g: component alone when no controller has spoken yet', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      await appReconciler.reconcile('db_App'); // controllerDesired unset
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('leaves a running r: component alone when no controller has spoken yet (FluxOS-restart case)', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'web', containerData: 'r:/data' }] };
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      await appReconciler.reconcile('web_App'); // controllerDesired unset
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    // the syncthing decider wires its callbacks to the flux-prefixed docker name,
    // while masterSlave/die-events use the bare identifier. The reconciler must
    // canonicalise at its boundary so both forms key the same component: a desired
    // state written under the prefixed id is honoured by a reconcile of the bare id.
    it('canonicalises a flux-prefixed controller id to the bare component', async () => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('fluxdb_App', 'running', 'syncthing synced');
      stubs.globalState.bootContainerStateSettled = true;
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStart.calledOnceWith('db_App')).to.be.true;
    });

    ['install', 'remove', 'redeploy'].forEach((type) => {
      it(`defers while a ${type} of its app owns the container`, async () => {
        operationRegistry.acquire('App', type, 'test');
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
        expect(stubs.dockerService.appDockerStop.called).to.be.false;
      });
    });

    // A removal stops the backup holding the app, and the backup lifts its hold
    // before it releases the app: the pass that lifting causes starts nothing.
    it('defers while a removal of its app waits for the operation it stopped', async () => {
      const token = operationRegistry.acquire('App', 'backup', 'test');
      let finishRemoval;
      const removal = operationRegistry.submit('App', 'remove', () => new Promise((resolve) => { finishRemoval = resolve; }));

      await appReconciler.reconcile('www_App');

      expect(stubs.dockerService.appDockerStart.called, 'started the app its removal waits for').to.be.false;
      operationRegistry.release('App', token);
      await new Promise((resolve) => { setImmediate(resolve); });
      finishRemoval('removed');
      await removal;
    });

    it('acts on its app while another app is installed or redeployed', async () => {
      operationRegistry.acquire('OtherApp', 'redeploy', 'test');
      operationRegistry.acquire('ThirdApp', 'install', 'test');
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
    });

    it('passes a component again only once the app\'s next operation has taken it', async () => {
      stubs.globalState.bootContainerStateSettled = true;
      let finishInstall;
      const install = operationRegistry.submit('App', 'install', () => new Promise((resolve) => { finishInstall = resolve; }));
      await appReconciler.reconcile('www_App');
      let finishRemoval;
      const removal = operationRegistry.submit('App', 'remove', () => new Promise((resolve) => { finishRemoval = resolve; }));

      finishInstall('installed');
      await install;
      for (let turn = 0; turn < 20; turn += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }

      expect(stubs.dockerService.appDockerStart.called, 'started the app the removal holds').to.be.false;
      finishRemoval('removed');
      await removal;
    });

    it('passes a component again once the operation holding its app ends', async () => {
      stubs.globalState.bootContainerStateSettled = true;
      stubs.globalState.waitForBootContainerStateSettled = async () => {};
      await appReconciler.start();
      const token = operationRegistry.acquire('App', 'install', 'test');
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;

      operationRegistry.release('App', token);
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
    });

    describe('the components of an app an operation lets go', () => {
      const operationEnds = async (type = 'redeploy') => {
        const token = operationRegistry.acquire('App', type, 'test');
        stubs.dockerService.dockerContainerInspect.resetHistory();
        operationRegistry.release('App', token);
        for (let turn = 0; turn < 5; turn += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => { setImmediate(resolve); });
        }
      };
      const decide = (identifier, state) => {
        stubs.globalState.bootContainerStateSettled = false;
        appReconciler.setControllerDesired(identifier, state, 'masterSlave');
        stubs.globalState.bootContainerStateSettled = true;
      };
      const installed = (...apps) => {
        stubs.appQueryService.installedApps.callsFake(async (name) => ({ status: 'success', data: apps.filter((app) => app.name === name) }));
      };

      beforeEach(async () => {
        stubs.globalState.waitForBootContainerStateSettled = async () => {};
        await appReconciler.start();
        localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
        installed(localSpec);
        stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'created', ExitCode: 0 } });
      });

      it('starts the primary\'s container a redeploy left created', async () => {
        decide('db_App', 'running');
        await operationEnds();
        expect(stubs.dockerService.appDockerStart.calledOnceWith('db_App')).to.be.true;
      });

      it('leaves the standby\'s container stopped', async () => {
        decide('db_App', 'stopped');
        await operationEnds();
        expect(stubs.dockerService.dockerContainerInspect.called, 'the standby was not passed').to.be.true;
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
      });

      it('connects a component an install left running off its network', async () => {
        localSpec = { name: 'App', version: 4, compose: [{ name: 'www', containerData: '/data' }] };
        installed(localSpec);
        stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
        stubs.dockerService.containerNetworks.returns({ own: 'fluxDockerNetwork_App', attached: [] });
        await operationEnds('install');
        expect(stubs.dockerService.appDockerConnectNetworks.calledOnceWith('www_App', [])).to.be.true;
      });

      it('leaves another app\'s component alone', async () => {
        installed(localSpec, { name: 'OtherApp', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] });
        decide('db_OtherApp', 'running');
        await operationEnds();
        expect(stubs.dockerService.dockerContainerInspect.calledWith('db_OtherApp')).to.be.false;
        expect(stubs.dockerService.appDockerStart.calledWith('db_OtherApp')).to.be.false;
      });

      describe('and the components of an app linked to it', () => {
        const operationOnOtherEnds = async (type) => {
          operationRegistry.release('Other', operationRegistry.acquire('Other', type, 'test'));
          for (let turn = 0; turn < 20; turn += 1) {
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => { setImmediate(resolve); });
          }
        };

        beforeEach(() => {
          localSpec = { name: 'App', version: 4, compose: [{ name: 'www', containerData: '/data' }] };
          installed(localSpec);
          stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
          stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true });
          stubs.appNetworkLinker.joinableApps.resolves(['Other']);
          stubs.appNetworkLinker.appsLinkedTo.withArgs('Other').resolves([localSpec]);
          stubs.dockerService.appDockerConnectNetworks.callsFake(async () => {
            stubs.dockerService.containerNetworks.returns({ own: 'fluxDockerNetwork_App', attached: ['fluxDockerNetwork_App', 'fluxDockerNetwork_Other'] });
          });
        });

        ['install', 'redeploy'].forEach((type) => {
          it(`are connected to its network once ${type === 'install' ? 'an' : 'a'} ${type} lets it go`, async () => {
            await operationOnOtherEnds(type);
            expect(stubs.dockerService.appDockerConnectNetworks.calledOnceWithExactly('www_App', ['fluxDockerNetwork_Other'])).to.be.true;
          });
        });

        it('are left alone when a rebuild lets it go', async () => {
          await operationOnOtherEnds('rebuild');
          expect(stubs.dockerService.dockerContainerInspect.calledWith('www_App')).to.be.false;
        });

        it('are left alone when they cannot be listed', async () => {
          stubs.appNetworkLinker.appsLinkedTo.withArgs('Other').rejects(new Error('database did not answer'));
          await operationOnOtherEnds('redeploy');
          expect(stubs.dockerService.dockerContainerInspect.calledWith('www_App')).to.be.false;
        });
      });

      it('starts a component whose start a rebuild of another one held up, once that ends', async () => {
        localSpec = { name: 'App', version: 4, compose: ['www', 'api'].map((name) => ({ name, containerData: '/data' })) };
        installed(localSpec);
        let token;
        stubs.volumeService.ensureMountPathsExist.callsFake(async () => { token = operationRegistry.acquire('App', 'rebuild', 'test'); });
        await appReconciler.reconcile('www_App');
        expect(token, 'canary: the rebuild took the app during the pass').to.be.a('string');
        expect(stubs.dockerService.appDockerStart.called).to.be.false;

        stubs.volumeService.ensureMountPathsExist.callsFake(async () => {});
        operationRegistry.release('App', token);
        for (let turn = 0; turn < 20; turn += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => { setImmediate(resolve); });
        }
        expect(stubs.dockerService.appDockerStart.getCalls().map((call) => call.args[0])).to.deep.equal(['www_App']);
      });

      ['www', 'www and api'].forEach((missing) => {
        it(`tries a failed recreate of ${missing} once, and leaves the next to its ladder`, async () => {
          const names = missing.split(' and ');
          localSpec = { name: 'App', version: 4, compose: names.map((name) => ({ name, containerData: '/data' })) };
          installed(localSpec);
          stubs.dockerService.dockerContainerInspect.rejects(new Error('no such container'));
          stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true, containerCreated: true });
          stubs.appsRuntimeState.restartWaitMs.resolves(30 * 60 * 1000);
          stubs.containerHealthMonitor.recreateMissingContainers.rejects(new Error('image pull failed'));
          names.forEach((name) => appReconciler.enqueue(`${name}_App`));
          for (let turn = 0; turn < 100; turn += 1) {
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => { setImmediate(resolve); });
          }
          const tried = stubs.containerHealthMonitor.recreateMissingContainers.getCalls().map((call) => call.args[0]);
          expect(tried).to.deep.equal(names.map((name) => `${name}_App`));
        });
      });
    });

    // A backup or restore holds its app's components through holdStopped, and the
    // reconciler keeps acting on them: its claim alone stands nothing aside.
    describe('an operation hold', () => {
      const running = { State: { Running: true, Status: 'running', ExitCode: 0 } };
      const stopped = { State: { Running: false, Status: 'exited', ExitCode: 0 } };
      // the container follows the reconciler's own stop and start
      const followActuation = () => {
        stubs.dockerService.dockerContainerInspect.resolves(running);
        stubs.dockerService.appDockerStop.callsFake(async () => { stubs.dockerService.dockerContainerInspect.resolves(stopped); });
        stubs.dockerService.appDockerStart.callsFake(async () => { stubs.dockerService.dockerContainerInspect.resolves(running); });
      };

      it('is not stood aside for by a backup\'s claim alone', async () => {
        operationRegistry.acquire('App', 'backup', 'test');
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
      });

      it('stops a running component on the pass the hold causes', async () => {
        followActuation();
        const verdict = await appReconciler.holdStopped(['www_App']);
        expect(verdict).to.deep.equal({ stopped: true, refused: [] });
        expect(stubs.dockerService.appDockerStop.calledOnceWith('www_App')).to.be.true;
        expect(appReconciler.isOperationHeld('www_App')).to.be.true;
        expect(stubs.globalState.operationStoppedContainers.has('fluxwww_App')).to.be.true;
      });

      it('keeps a held component stopped through any later pass', async () => {
        followActuation();
        await appReconciler.holdStopped(['www_App']);
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
      });

      it('records only what it took down, not a component that was already stopped', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(stopped);
        await appReconciler.holdStopped(['www_App']);
        expect(stubs.globalState.operationStoppedContainers.has('fluxwww_App')).to.be.false;
      });

      it('lifts the hold, and the next pass starts the component', async () => {
        followActuation();
        await appReconciler.holdStopped(['www_App']);
        await appReconciler.releaseHold(['www_App']);
        expect(appReconciler.isOperationHeld('www_App')).to.be.false;
        expect(stubs.globalState.operationStoppedContainers.has('fluxwww_App')).to.be.false;
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService.appDockerStart.calledWith('www_App')).to.be.true;
      });

      it('leaves an operator-stopped component stopped when lifted', async () => {
        followActuation();
        await appReconciler.holdStopped(['www_App']);
        stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
        await appReconciler.releaseHold(['www_App']);
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
      });

      it('refuses a component docker cannot answer for', async () => {
        stubs.dockerService.dockerContainerInspect.rejects(new Error('connect ENOENT /var/run/docker.sock'));
        stubs.dockerService.dockerListContainers.rejects(new Error('connect ENOENT /var/run/docker.sock'));
        const verdict = await appReconciler.holdStopped(['www_App']);
        expect(verdict).to.deep.equal({ stopped: false, refused: [{ identifier: 'www_App', reason: 'unavailable' }] });
      });

      it('refuses, without waiting, a component whose pass another operation held aside', async () => {
        followActuation();
        stubs.globalState.stoppingContainers.add('fluxwww_App');
        const verdict = await appReconciler.holdStopped(['www_App']);
        expect(verdict).to.deep.equal({ stopped: false, refused: [{ identifier: 'www_App', reason: 'busy' }] });
        expect(stubs.dockerService.appDockerStop.called).to.be.false;
      });

      it('refuses while the node is starting, when no pass can run', async () => {
        followActuation();
        stubs.globalState.bootContainerStateSettled = false;
        const verdict = await appReconciler.holdStopped(['www_App']);
        expect(verdict).to.deep.equal({ stopped: false, refused: [{ identifier: 'www_App', reason: 'nodeStarting' }] });
        expect(stubs.dockerService.appDockerStop.called).to.be.false;
      });

      it('refuses a component whose stop failed', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(running);
        stubs.dockerService.appDockerStop.rejects(new Error('cannot kill container'));
        const verdict = await appReconciler.holdStopped(['www_App']);
        expect(verdict).to.deep.equal({ stopped: false, refused: [{ identifier: 'www_App', reason: 'running' }] });
      });
    });

    // A component whose data is held is kept stopped, across a FluxOS restart, until
    // the hold is released, and its reason is the hold's.
    [['whose restore did not finish', 'restoreUnfinished'], ['whose volume lost its data', 'volumeLostItsData']].forEach(([which, reason]) => {
      it(`keeps a component ${which} stopped`, async () => {
        stubs.appsRuntimeState.dataHold.resolves({ reason, at: 1, scanned: false });
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService.appDockerStart.called).to.be.false;
        const state = await appReconciler.desiredRunState('www_App');
        expect(state.reason).to.equal(reason);
      });
    });

    it('reads an unfinished restore before the operation hold, under the operator lock', async () => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
      stubs.appsRuntimeState.dataHold.resolves({ reason: 'restoreUnfinished', at: 1, scanned: false });
      expect((await appReconciler.desiredRunState('www_App')).reason).to.equal('operatorStopped');
    });

    it('defers while the container is in stoppingContainers (transient stop)', async () => {
      stubs.globalState.stoppingContainers.add('fluxwww_App');
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('backs off instead of restarting when a wait is pending', async () => {
      stubs.appsRuntimeState.restartWaitMs.resolves(30 * 1000);
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.appsRuntimeState.recordRestart.called).to.be.false;
    });

    // No die event fires for a FAILED start (the container never ran), so a start
    // throw that is merely logged leaves the component down until the hourly
    // sweep. The failure must schedule its own retry; pacing is free because a
    // failed start is recorded as an attempt - the retry walks the ladder.
    it('schedules its own retry when the start fails (not the hourly sweep)', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      stubs.dockerService.appDockerStart.rejects(new Error('failed to attach network'));

      await appReconciler.reconcile('www_App'); // must not throw

      expect(stubs.dockerService.appDockerStart.callCount).to.equal(1);
      clock.tick(6000); // past the near-term retry
      await new Promise((resolve) => { setImmediate(() => { setImmediate(resolve); }); });
      expect(stubs.dockerService.appDockerStart.callCount).to.equal(2);
      // each attempt was recorded, so the follow-ups pace via the backoff ladder
      expect(stubs.appsRuntimeState.recordRestart.callCount).to.equal(2);
      clock.restore();
    });

    it('converges after a successful start of a component that has run here: books no later pass', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      try {
        stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true });
        stubs.dockerService.appDockerStart.callsFake(async () => {
          stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
        });

        await appReconciler.reconcile('www_App');

        expect(stubs.dockerService.appDockerStart.callCount).to.equal(1);
        expect(clock.countTimers(), 'a healthy start books no later pass').to.equal(0);
      } finally {
        clock.restore();
      }
    });

    it('hands docker FinishedAt to the backoff decision (true death time even when the die event was missed)', async () => {
      const finishedAt = '2026-06-12T08:00:00.000Z';
      stubs.dockerService.dockerContainerInspect.resolves({
        State: {
          Running: false, Status: 'exited', ExitCode: 1, FinishedAt: finishedAt,
        },
      });
      await appReconciler.reconcile('www_App');
      sinon.assert.calledWithExactly(stubs.appsRuntimeState.restartWaitMs, 'www_App', Date.parse(finishedAt));
    });

    it('passes no death evidence for a container that never ran (docker zero FinishedAt)', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({
        State: {
          Running: false, Status: 'created', ExitCode: 0, FinishedAt: '0001-01-01T00:00:00Z',
        },
      });
      await appReconciler.reconcile('www_App');
      sinon.assert.calledWithExactly(stubs.appsRuntimeState.restartWaitMs, 'www_App', null);
    });

    // The ladder exists to keep a broken container from hammering the node. An
    // operator restarting their own app is not that, and pacing it turns a
    // deliberate restart into what the customer experiences as an outage - so
    // the verdict the reconciler forms here decides whether a stop puts the
    // component on the ladder. exitCode alone cannot carry it: OOMKilled is a
    // fault Docker reports separately, and a never-run container has no death to
    // classify.
    [
      { name: 'a clean exit is not a fault', state: { Running: false, Status: 'exited', ExitCode: 0 }, crashed: false },
      { name: 'a non-zero exit is', state: { Running: false, Status: 'exited', ExitCode: 1 }, crashed: true },
      { name: 'a signal death is', state: { Running: false, Status: 'exited', ExitCode: 139 }, crashed: true },
      { name: 'an OOM kill is, even reported alongside a clean exit code', state: { Running: false, Status: 'exited', ExitCode: 0, OOMKilled: true }, crashed: true },
      { name: 'a container that has never run is not', state: { Running: false, Status: 'created', ExitCode: 0 }, crashed: false },
    ].forEach(({ name, state, crashed }) => {
      it(`classifies the stop for the ladder: ${name}`, async () => {
        stubs.dockerService.dockerContainerInspect.resolves({ State: state });
        await appReconciler.reconcile('www_App');
        // The verdict decides what earns a rung, not whether the wait applies:
        // a component holding rungs is paced whatever its next exit reads.
        sinon.assert.calledWithExactly(stubs.appsRuntimeState.recordRestart, 'www_App', crashed);
      });
    });

    // A stop that outlasts its timeout ends in SIGKILL: exit 137, the same as a kill
    // nobody asked for. Docker's stop event is what tells them apart.
    describe('a run something asked Docker to stop', () => {
      const startedAt = '2026-06-12T08:00:00.000Z';
      const stoppedRun = (extra = {}) => ({
        State: {
          Running: false, Status: 'exited', ExitCode: 137, StartedAt: startedAt, ...extra,
        },
      });

      it('is not a death: the ladder is cleared for that stop before the wait is read, and its start earns no rung', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(stoppedRun());
        stubs.appsRuntimeState.stopRequestedSince.resolves(true);
        await appReconciler.reconcile('www_App');
        sinon.assert.calledWithExactly(stubs.appsRuntimeState.stopRequestedSince, 'www_App', Date.parse(startedAt));
        sinon.assert.calledOnceWithExactly(stubs.appsRuntimeState.clearRestartLadderForStop, 'www_App');
        sinon.assert.notCalled(stubs.appsRuntimeState.clearRestartLadder);
        sinon.assert.callOrder(stubs.appsRuntimeState.clearRestartLadderForStop, stubs.appsRuntimeState.restartWaitMs);
        sinon.assert.calledWithExactly(stubs.appsRuntimeState.recordRestart, 'www_App', false);
        expect(stubs.dockerService.appDockerStart.calledOnce, 'started').to.be.true;
      });

      it('is a death when no stop was asked for', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(stoppedRun());
        await appReconciler.reconcile('www_App');
        sinon.assert.notCalled(stubs.appsRuntimeState.clearRestartLadderForStop);
        sinon.assert.calledWithExactly(stubs.appsRuntimeState.recordRestart, 'www_App', true);
      });

      it('is a death when the kernel killed it for memory, whoever asked for a stop', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(stoppedRun({ OOMKilled: true }));
        stubs.appsRuntimeState.stopRequestedSince.resolves(true);
        await appReconciler.reconcile('www_App');
        sinon.assert.notCalled(stubs.appsRuntimeState.clearRestartLadderForStop);
        sinon.assert.calledWithExactly(stubs.appsRuntimeState.recordRestart, 'www_App', true);
      });
    });

    it('names the burst trip in the log, so support can tell it from a reported fault', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'exited', ExitCode: 0 } });
      stubs.appsRuntimeState.restartWaitMs.resolves(30 * 1000);
      await appReconciler.reconcile('www_App');
      const line = stubs.log.warn.getCalls().map((c) => c.args[0]).find((m) => m.includes('backing off'));
      expect(line).to.include('restarting too fast');
      expect(line, 'a clean exit must not be reported as a fault').to.not.include('exit 0');
    });

    // waitMs is what REMAINS of the rung, and the worker re-enqueues during a
    // wait, so one rung reports several times with a falling number. Support
    // cannot tell how far a component has escalated from that alone. The same
    // value rides the actuation event, which is where suite 54 reads it.
    it('says how far up the ladder the backoff is, not only how long is left', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'exited', ExitCode: 0 } });
      stubs.appsRuntimeState.restartWaitMs.resolves(30 * 1000);
      stubs.appsRuntimeState.getState.resolves({ restartHistory: [1, 2, 3] });

      await appReconciler.reconcile('www_App');

      const line = stubs.log.warn.getCalls().map((c) => c.args[0]).find((m) => m.includes('backing off'));
      expect(line, 'three rungs stand, so this is the third').to.include('rung 3');
    });
  });

  describe('component selection and enterprise decryption', () => {
    // The reconciler is per-component: reconcile(<comp>_<app>) must resolve exactly the
    // matching compose entry out of a multi-entry app, so a partial state (one component
    // crashed while siblings run) is enforced on the right component with the right type.
    it('selects the matching entry from a multi-component compose (partial state)', async () => {
      localSpec = {
        name: 'App',
        version: 4,
        compose: [
          { name: 'www', containerData: '/data' },
          { name: 'db', containerData: 'g:/data' }, // master/slave - needs a controller
          { name: 'cache', containerData: '/cache' }, // plain - always policy
        ],
      };
      // 'cache' is plain -> a stopped one is started (picked 'cache', not 'www' or g: 'db')
      await appReconciler.reconcile('cache_App');
      expect(stubs.dockerService.appDockerStart.calledOnceWith('cache_App')).to.be.true;

      // 'db' is g: -> NOT started without a controller (picked 'db', not plain 'cache'/'www')
      stubs.dockerService.appDockerStart.resetHistory();
      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
    });

    it('acts on the decrypted spec, not the encrypted one, for an enterprise app', async () => {
      // stored (encrypted) spec has no usable containerData; decryption reveals it is g:
      localSpec = {
        name: 'App', version: 8, enterprise: 'CIPHERTEXT', compose: [{ name: 'db', containerData: '' }],
      };
      stubs.appQueryService.decryptEnterpriseApps.callsFake(async () => ({
        readable: [{ name: 'App', version: 8, compose: [{ name: 'db', containerData: 'g:/data' }] }],
        unreadable: [],
        inPlace: [{ name: 'App', version: 8, compose: [{ name: 'db', containerData: 'g:/data' }] }],
      }));
      await appReconciler.reconcile('db_App');
      // treated as g: from the DECRYPTED containerData -> not started without a controller.
      // If it had acted on the encrypted spec (containerData '') it would be a plain start.
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('defers (does not act on encrypted data) when enterprise decryption fails', async () => {
      localSpec = {
        name: 'App', version: 8, enterprise: 'CIPHERTEXT', compose: [{ name: 'db', containerData: '' }],
      };
      // an unreadable spec (e.g. key not loaded at boot) must defer, never act
      stubs.appQueryService.decryptEnterpriseApps.callsFake(async (arr) => ({ readable: [], unreadable: arr, inPlace: arr }));
      await appReconciler.reconcile('db_App'); // must not throw
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
      const deferred = stubs.log.warn.getCalls().some((c) => /spec read failed, deferring/.test(c.args[0]));
      expect(deferred, 'should defer on decrypt failure, never act on still-encrypted data').to.equal(true);
    });

    // The two branches read from different sources - compose for a readable
    // spec, docker's own container names for an unreadable one - and docker
    // namespaces every name it holds. The list must carry one spelling: every
    // consumer up to now canonicalised on ingest and so could not tell them
    // apart, which is what let the divergence stand until one compared the list
    // against a component name an operator typed.
    it('returns the bare component identifier whether or not the spec decrypted', async () => {
      const plain = { name: 'Plain', version: 4, compose: [{ name: 'www', containerData: '/data' }] };
      const encrypted = {
        name: 'EntApp', version: 8, enterprise: 'CIPHERTEXT', compose: [],
      };
      stubs.appQueryService.decryptEnterpriseApps.callsFake(async (arr) => ({
        readable: arr.filter((a) => !a.enterprise),
        unreadable: arr.filter((a) => a.enterprise),
        inPlace: arr,
      }));
      stubs.dockerService.dockerListContainers.resolves([
        { Names: ['/fluxc1_EntApp'] },
        { Names: ['/fluxc2_EntApp'] },
      ]);

      const ids = await appReconciler.componentIdsOf([plain, encrypted]);

      expect(ids, 'docker-derived ids must be namespace-stripped like compose-derived ones')
        .to.have.members(['www_Plain', 'c1_EntApp', 'c2_EntApp']);
    });
  });

  // The sweep contract: enqueueAll must cover EVERY installed component -
  // enterprise apps included. Enterprise specs are stored encrypted
  // (compose: []), so the sweep decrypts (leniently - one failing app must not
  // abort the sweep) to enumerate components; for an app whose decryption
  // fails it falls back to the app's existing docker containers, so reconciles
  // get queued and converge the moment decryption recovers (reconcile itself
  // never acts on encrypted data - it defers). Assertions target the coverage
  // contract (what got swept), not the mechanism.
  describe('enqueueAll sweep coverage', () => {
    // every reconcile chain here is built from immediately-resolving stubs
    // (pure microtasks), so two macrotask turns deterministically drain all
    // reconciles the sweep enqueued (the second covers the workqueue's one
    // setImmediate hop for a coalesced re-run)
    const flush = async () => {
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
    };

    it('sweeps every component of an enterprise app when decryption succeeds', async () => {
      const stored = {
        name: 'EntApp', version: 8, enterprise: 'CIPHERTEXT', hash: 'h1', compose: [],
      };
      const decrypted = { ...stored, compose: [{ name: 'c1', containerData: '/data' }, { name: 'c2', containerData: '/data' }] };
      stubs.appQueryService.installedApps.resolves({ status: 'success', data: [stored] });
      stubs.dbHelper.findOneInDatabase.callsFake(async (db, coll, query) => (query.name === 'EntApp' ? stored : null));
      stubs.appQueryService.decryptEnterpriseApps.callsFake(async (arr) => ({ readable: arr.map((a) => (a.enterprise ? decrypted : a)), unreadable: [], inPlace: arr.map((a) => (a.enterprise ? decrypted : a)) }));

      const started = [];
      stubs.dockerService.appDockerStart.callsFake(async (id) => { started.push(id); });

      await appReconciler.enqueueAll('test');
      await flush();
      expect(started, 'both enterprise components must be swept and reconciled to a start').to.have.members(['c1_EntApp', 'c2_EntApp']);
    });

    // The sweep stands in for the passes and events missed before it.
    describe('one that cannot read the installed apps', () => {
      const RETRY_MS = 5000;
      let clock;
      let started;
      const readable = () => stubs.appQueryService.installedApps.resolves({ status: 'success', data: [localSpec] });
      const sweepErrors = () => stubs.log.error.getCalls().filter((call) => /sweep could not read/.test(call.args[0]));

      beforeEach(() => {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        started = [];
        stubs.dockerService.appDockerStart.callsFake(async (id) => { started.push(id); });
        stubs.appQueryService.installedApps.resolves({ status: 'error', data: { message: 'database unavailable' } });
      });

      it('is made again until it can', async () => {
        await appReconciler.enqueueAll('reconnect');
        await clock.tickAsync(RETRY_MS);
        await flush();
        expect(started).to.deep.equal([]);

        readable();
        await clock.tickAsync(RETRY_MS);
        await flush();

        expect(started).to.deep.equal(['www_App']);
        expect(sweepErrors(), 'said once').to.have.lengthOf(1);
        const reads = stubs.appQueryService.installedApps.callCount;
        await clock.tickAsync(10 * RETRY_MS);
        expect(stubs.appQueryService.installedApps.callCount, 'made, and not again').to.equal(reads);
      });

      it('is made again when the components could not be told', async () => {
        readable();
        stubs.appQueryService.decryptEnterpriseApps.onFirstCall().rejects(new Error('benchmark not answering'));

        await appReconciler.enqueueAll('reconnect');
        await clock.tickAsync(RETRY_MS);
        await flush();

        expect(started).to.deep.equal(['www_App']);
      });

      it('has one retry waiting, however many ask', async () => {
        await appReconciler.enqueueAll('reconnect');
        await appReconciler.enqueueAll('hourly');
        await clock.tickAsync(RETRY_MS);
        sinon.assert.calledThrice(stubs.appQueryService.installedApps);
      });

      it('is not made again once another was made, nor after the reconciler stops', async () => {
        await appReconciler.enqueueAll('reconnect');
        readable();
        await appReconciler.enqueueAll('hourly');
        await clock.tickAsync(10 * RETRY_MS);
        sinon.assert.calledTwice(stubs.appQueryService.installedApps);

        stubs.appQueryService.installedApps.resolves({ status: 'error', data: { message: 'database unavailable' } });
        await appReconciler.enqueueAll('reconnect');
        appReconciler.stop();
        await clock.tickAsync(10 * RETRY_MS);
        sinon.assert.calledThrice(stubs.appQueryService.installedApps);
      });
    });

    it('falls back to the app\'s docker containers when decryption fails - reconciles queue and defer', async () => {
      const stored = {
        name: 'EntApp', version: 8, enterprise: 'CIPHERTEXT', hash: 'h1', compose: [],
      };
      stubs.appQueryService.installedApps.resolves({ status: 'success', data: [stored] });
      stubs.dbHelper.findOneInDatabase.callsFake(async (db, coll, query) => (query.name === 'EntApp' ? stored : null));
      // benchd unavailable: the spec is reported unreadable, never handed back
      // as an app with no components
      stubs.appQueryService.decryptEnterpriseApps.callsFake(async (arr) => ({
        readable: arr.filter((a) => !a.enterprise),
        unreadable: arr.filter((a) => a.enterprise),
        inPlace: arr,
      }));
      // the app's existing containers, plus an unrelated app's container that
      // this fallback must NOT sweep in (it is not part of the failed app)
      stubs.dockerService.dockerListContainers.resolves([
        { Names: ['/fluxc1_EntApp'] },
        { Names: ['/fluxc2_EntApp'] },
        { Names: ['/fluxweb_Other'] },
      ]);

      const defers = [];
      stubs.log.warn.callsFake((msg) => {
        if (/spec read failed, deferring/.test(msg)) defers.push(msg);
      });

      await appReconciler.enqueueAll('test');
      await flush();
      // both components reached reconcile and deferred on the failed decrypt
      expect(defers.some((m) => m.includes('c1_EntApp')), 'c1_EntApp must be swept (docker-derived) and defer').to.be.true;
      expect(defers.some((m) => m.includes('c2_EntApp')), 'c2_EntApp must be swept (docker-derived) and defer').to.be.true;
      expect(defers.some((m) => m.includes('web_Other')), 'unrelated app must not be swept by the fallback').to.be.false;
      // never actuate on encrypted data
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(stubs.dockerService.appDockerStop.called).to.be.false;
    });

    it('an undecryptable app does not abort the sweep for other apps', async () => {
      const ent = {
        name: 'EntApp', version: 8, enterprise: 'CIPHERTEXT', hash: 'h1', compose: [],
      };
      const plain = { name: 'Plain', version: 4, compose: [{ name: 'www', containerData: '/data' }] };
      const byName = { EntApp: ent, Plain: plain };
      // the failing app FIRST: a sweep that dies on it would never reach Plain
      stubs.appQueryService.installedApps.resolves({ status: 'success', data: [ent, plain] });
      stubs.dbHelper.findOneInDatabase.callsFake(async (db, coll, query) => byName[query.name] ?? null);
      stubs.appQueryService.decryptEnterpriseApps.callsFake(async (arr) => ({
        readable: arr.filter((a) => !a.enterprise),
        unreadable: arr.filter((a) => a.enterprise),
        inPlace: arr,
      }));
      stubs.dockerService.dockerListContainers.resolves([{ Names: ['/fluxc1_EntApp'] }]);

      const started = [];
      stubs.dockerService.appDockerStart.callsFake(async (id) => { started.push(id); });
      const defers = [];
      stubs.log.warn.callsFake((msg) => {
        if (/spec read failed, deferring/.test(msg)) defers.push(msg);
      });

      await appReconciler.enqueueAll('test');
      await flush();
      expect(started, 'the plain app must still reconcile and start').to.include('www_Plain');
      expect(defers.some((m) => m.includes('c1_EntApp')), 'the failed app is still covered via its docker container').to.be.true;
    });

    // coverage guard (passes today): the legacy single-spec path must survive the fix
    it('sweeps a legacy (v1-3) app under its app name', async () => {
      const legacy = { name: 'Legacy', version: 3, containerData: '/data' };
      stubs.appQueryService.installedApps.resolves({ status: 'success', data: [legacy] });
      stubs.dbHelper.findOneInDatabase.callsFake(async (db, coll, query) => (query.name === 'Legacy' ? legacy : null));

      const started = [];
      stubs.dockerService.appDockerStart.callsFake(async (id) => { started.push(id); });

      await appReconciler.enqueueAll('test');
      await flush();
      expect(started).to.deep.equal(['Legacy']);
    });
  });

  describe('while the Docker connected is not checked', () => {
    it('acts on nothing and reads nothing, and acts again once it is', async () => {
      stubs.globalState.dockerChecked.close('test');
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.dockerContainerInspect.called).to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;

      stubs.globalState.dockerChecked.open('test');
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.dockerContainerInspect.called).to.be.true;
      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
    });
  });

  describe('workqueue', () => {
    it('enqueue runs a reconcile once the boot gate is open', async () => {
      // startAppMonitoring is the last step of a start-path reconcile
      const done = deferred();
      stubs.appInspector.startAppMonitoring = sinon.stub().callsFake(() => done.resolve());
      appReconciler.enqueue('www_App');
      await done.promise;
      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
    });

    it('does not start a component whose app a removal took over while the pass ran', async () => {
      sinon.stub(fluxEventBus, 'checkpoint').callsFake(async (name) => {
        if (name === fluxEventBus.Checkpoint.RECONCILER_BEFORE_START) stubs.globalState.departingApps.enter('App');
      });
      try {
        await appReconciler.enqueue('www_App');
        sinon.assert.notCalled(stubs.dockerService.appDockerStart);
      } finally {
        stubs.globalState.departingApps.leave('App');
      }
    });

    it('holds enqueues until boot settles, then drains them on start()', async () => {
      let openGate;
      stubs.globalState.bootContainerStateSettled = false;
      stubs.globalState.waitForBootContainerStateSettled = () => new Promise((res) => { openGate = res; });

      appReconciler.enqueue('www_App');
      // enqueue is synchronous while the gate is closed, so this is a real assertion
      expect(stubs.dockerService.dockerContainerInspect.called).to.be.false; // held

      const done = deferred();
      stubs.appInspector.startAppMonitoring = sinon.stub().callsFake(() => done.resolve());
      const startPromise = appReconciler.start();
      stubs.globalState.bootContainerStateSettled = true;
      openGate();
      await startPromise;
      await done.promise; // the drained reconcile actually completed
      expect(stubs.dockerService.dockerContainerInspect.called).to.be.true;
    });

    // A confirmed loss of the local database, its grace run out.
    async function loseTheDatabase() {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        stubs.globalState.localDatabase.setGrace(1000);
        stubs.globalState.localDatabase.close('no answer');
        await clock.tickAsync(1000);
      } finally {
        clock.restore();
      }
    }

    it('holds every pass from a confirmed loss of the local database until the app database is current, then runs them', async () => {
      stubs.globalState.waitForBootContainerStateSettled = async () => {};
      await appReconciler.start();
      stubs.globalState.appDatabaseSynced.open('synced');
      await loseTheDatabase();
      // the app messages held meanwhile were dropped: the app database is synced again
      stubs.globalState.appDatabaseSynced.close('dropped');

      appReconciler.enqueue('www_App');
      stubs.globalState.localDatabase.open('answered');
      appReconciler.enqueue('www_App');
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(stubs.dockerService.dockerContainerInspect.called, 'a pass ran before the app database was current').to.be.false;

      const done = deferred();
      stubs.appInspector.startAppMonitoring = sinon.stub().callsFake(() => done.resolve());
      stubs.globalState.appDatabaseSynced.open('synced');
      await done.promise;
      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
    });

    it('holds every pass from a confirmed loss of the local database until it answers, the app database current throughout', async () => {
      stubs.globalState.waitForBootContainerStateSettled = async () => {};
      await appReconciler.start();
      stubs.globalState.appDatabaseSynced.open('synced');
      await loseTheDatabase();

      appReconciler.enqueue('www_App');
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(stubs.dockerService.dockerContainerInspect.called, 'a pass ran before the database answered').to.be.false;

      const done = deferred();
      stubs.appInspector.startAppMonitoring = sinon.stub().callsFake(() => done.resolve());
      stubs.globalState.localDatabase.open('answered');
      await done.promise;
      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
    });

    it('holds no pass for a call the local database did not answer, its loss not confirmed', async () => {
      stubs.globalState.waitForBootContainerStateSettled = async () => {};
      await appReconciler.start();
      stubs.globalState.localDatabase.close('no answer');
      const done = deferred();
      stubs.appInspector.startAppMonitoring = sinon.stub().callsFake(() => done.resolve());
      appReconciler.enqueue('www_App');
      await done.promise;
      expect(stubs.dockerService.appDockerStart.calledOnceWith('www_App')).to.be.true;
    });

    it('coalesces concurrent enqueues for the same id into a single re-run', async () => {
      const resolvers = [];
      const reachedInspect = [deferred(), deferred()];
      stubs.dockerService.dockerContainerInspect = sinon.stub().callsFake(() => new Promise((res) => {
        resolvers.push(() => res({ State: { Running: true, Status: 'running', ExitCode: 0 } }));
        const d = reachedInspect[resolvers.length - 1];
        if (d) d.resolve();
      }));

      appReconciler.enqueue('www_App'); // reconcile #1 -> blocks at inspect
      await reachedInspect[0].promise;
      expect(resolvers).to.have.lengthOf(1);

      appReconciler.enqueue('www_App'); // in-flight -> mark dirty
      appReconciler.enqueue('www_App'); // still dirty (coalesced, not a separate run)
      resolvers[0](); // finish #1 -> exactly one coalesced re-run
      await reachedInspect[1].promise;
      expect(resolvers).to.have.lengthOf(2); // one re-run, not two
      resolvers[1]();
    });
  });

  // Every failure this file anticipates ends in one of two decisions: pace a retry
  // (transient) or deliberately do not (an invalid spec no retry can fix). A pass
  // that THROWS made neither, and was logged and forgotten - so with the operator's
  // stop actuated by the reconciler rather than inline, a failed stop left the
  // container running until the hourly sweep.
  describe('unhandled pass failures', () => {
    // The stop is the one actuation with no try/catch of its own, so a docker
    // failure there is a genuine unhandled throw rather than a contrived one.
    const operatorStopThatThrows = (message) => {
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      stubs.dockerService.appDockerStop.rejects(new Error(message));
    };
    // A pass is several awaits deep, and a retry lands through a timer callback
    // that starts another one - drain microtasks until it has settled.
    const settle = async () => {
      for (let i = 0; i < 12; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    };

    it('retries a thrown pass instead of leaving the container to the hourly sweep', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      operatorStopThatThrows('docker daemon is not running');

      await appReconciler.enqueue('www_App');
      expect(
        stubs.dockerService.appDockerStop.callCount,
        'the pass must actually have thrown, or the retry below proves nothing',
      ).to.equal(1);

      clock.tick(6000);
      await settle();

      expect(stubs.dockerService.appDockerStop.callCount, 'the failed stop must be retried').to.equal(2);
      clock.restore();
    });

    it('stops after the bound, so a permanent fault is not a five-second loop forever', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      operatorStopThatThrows('permanently broken');

      await appReconciler.enqueue('www_App');
      for (let i = 0; i < 6; i += 1) {
        clock.tick(6000);
        // eslint-disable-next-line no-await-in-loop
        await settle();
      }

      // the first attempt plus UNHANDLED_FAILURE_RETRIES, and nothing after it:
      // six further ticks arm nothing, which is the whole point of the bound
      expect(stubs.dockerService.appDockerStop.callCount).to.equal(4);
      expect(
        stubs.log.error.getCalls().some((c) => /leaving it to the hourly sweep/.test(c.args[0])),
        'the give-up must say so, or an operator cannot tell it from a failure still retrying',
      ).to.be.true;
      clock.restore();
    });

    it('clears the count on a pass that gets through, so a later fault gets the full budget', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      operatorStopThatThrows('transient');

      // exhaust the budget - nothing is armed after this
      await appReconciler.enqueue('www_App');
      for (let i = 0; i < 4; i += 1) {
        clock.tick(6000);
        // eslint-disable-next-line no-await-in-loop
        await settle();
      }
      expect(stubs.dockerService.appDockerStop.callCount).to.equal(4);

      // a pass that completes is the only evidence the fault has cleared
      stubs.dockerService.appDockerStop.resolves();
      await appReconciler.enqueue('www_App');
      expect(stubs.dockerService.appDockerStop.callCount).to.equal(5);

      // and the budget is whole again. Without the clear, this next pass would be
      // the sixth consecutive failure, already past the bound, and arm nothing.
      stubs.dockerService.appDockerStop.rejects(new Error('a new fault, later'));
      await appReconciler.enqueue('www_App');
      expect(stubs.dockerService.appDockerStop.callCount).to.equal(6);
      clock.tick(6000);
      await settle();

      expect(
        stubs.dockerService.appDockerStop.callCount,
        'a fault after a healthy pass must get its own retries, not the exhausted budget',
      ).to.equal(7);
      clock.restore();
    });
  });

  describe('the networks a container belongs on', () => {
    const OWN = 'fluxDockerNetwork_App';
    const running = { State: { Running: true, Status: 'running', ExitCode: 0 } };
    const stopped = { State: { Running: false, Status: 'exited', ExitCode: 0 } };
    const on = (...attached) => stubs.dockerService.containerNetworks.returns({ own: OWN, attached });
    const recorded = (type) => stubs.appTamperingDetectionService.recordEvent.getCalls().filter((c) => c.args[1] === type).length;
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      stubs.dockerService.dockerContainerInspect.resolves(running);
      stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true });
    });

    afterEach(() => clock.restore());

    it('leaves a running container on its networks alone', async () => {
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerConnectNetworks.called).to.be.false;
      expect(recorded('network_detached')).to.equal(0);
      expect(clock.countTimers(), 'books no later look').to.equal(0);
    });

    it('connects a running container that is off its own, without stopping or replacing it', async () => {
      on();
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerConnectNetworks.calledOnceWithExactly('www_App', [])).to.be.true;
      ['appDockerStop', 'appDockerRestart', 'appDockerForceRemove', 'appDockerStart'].forEach((action) => {
        expect(stubs.dockerService[action].called, action).to.be.false;
      });
      expect(stubs.containerHealthMonitor.recreateMissingContainers.called).to.be.false;
      expect(recorded('network_detached')).to.equal(1);
      expect(clock.countTimers()).to.equal(0);
    });

    it('connects an app of specification version 3', async () => {
      localSpec = { name: 'App', version: 3, containerData: '/data' };
      on();
      await appReconciler.reconcile('App');
      expect(stubs.dockerService.appDockerConnectNetworks.calledOnceWithExactly('App', [])).to.be.true;
    });

    it('carries out a restart asked for once the container is connected', async () => {
      on();
      stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true, restartGeneration: 2, actuatedRestartGeneration: 1 });
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerRestart.calledAfter(stubs.dockerService.appDockerConnectNetworks)).to.be.true;
    });

    it('gives a restart the networks of the apps the container is linked to', async () => {
      stubs.appNetworkLinker.joinableApps.resolves(['Other']);
      on(OWN, 'fluxDockerNetwork_Other');
      stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true, restartGeneration: 2, actuatedRestartGeneration: 1 });
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerRestart.calledOnceWithExactly('www_App', ['fluxDockerNetwork_Other'])).to.be.true;
      expect(clock.countTimers(), 'books no later look').to.equal(0);
    });

    it('looks again at a container a restart left off a linked app\'s network', async () => {
      stubs.appNetworkLinker.joinableApps.resolves(['Other']);
      on(OWN, 'fluxDockerNetwork_Other');
      stubs.appsRuntimeState.getState.resolves({ hasSuccessfullyStarted: true, restartGeneration: 2, actuatedRestartGeneration: 1 });
      stubs.dockerService.appDockerRestart.callsFake(async () => { on(OWN); });
      stubs.dockerService.dockerNetworkState.withArgs('fluxDockerNetwork_Other').resolves('exists');
      await appReconciler.reconcile('www_App');
      expect(clock.countTimers()).to.equal(1);
      clock.tick(30 * 1000);
      expect(clock.countTimers()).to.equal(0);
    });

    it('connects a running container that is off a linked app\'s network, which is not tampering with its own', async () => {
      stubs.appNetworkLinker.joinableApps.resolves(['Other']);
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerConnectNetworks.calledOnceWithExactly('www_App', ['fluxDockerNetwork_Other'])).to.be.true;
      expect(recorded('network_detached')).to.equal(0);
    });

    ['install', 'redeploy', 'remove'].forEach((type) => {
      it(`leaves out a linked app under ${type}`, async () => {
        stubs.appNetworkLinker.joinableApps.resolves(['Other']);
        operationRegistry.acquire('Other', type, 'test');
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService.appDockerConnectNetworks.called).to.be.false;
      });
    });

    it('leaves out a linked app whose removal is still cleaning up', async () => {
      stubs.appNetworkLinker.joinableApps.resolves(['Other']);
      stubs.globalState.departingApps.enter('Other');
      try {
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService.appDockerConnectNetworks.called).to.be.false;
      } finally {
        stubs.globalState.departingApps.leave('Other');
      }
    });

    it('starts a stopped container with the networks of the apps it is linked to', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(stopped);
      stubs.appNetworkLinker.joinableApps.resolves(['Other']);
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.calledOnceWithExactly('www_App', ['fluxDockerNetwork_Other'])).to.be.true;
      expect(recorded('network_detached')).to.equal(0);
    });

    [
      { what: 'a running container', state: running, action: 'appDockerConnectNetworks' },
      { what: 'a container it started', state: stopped, action: 'appDockerStart' },
    ].forEach(({ what, state, action }) => {
      [
        { which: 'docker has', network: 'exists', wait: 30 * 1000 },
        { which: 'docker does not have', network: 'absent', wait: 5 * 60 * 1000 },
      ].forEach(({ which, network, wait }) => {
        it(`looks again in ${wait / 1000}s at ${what} that is still off a linked app's network ${which}`, async () => {
          stubs.dockerService.dockerContainerInspect.resolves(state);
          stubs.appNetworkLinker.joinableApps.resolves(['Other']);
          stubs.dockerService.dockerNetworkState.withArgs('fluxDockerNetwork_Other').resolves(network);
          on(OWN);
          await appReconciler.reconcile('www_App');
          expect(stubs.dockerService[action].calledOnceWithExactly('www_App', ['fluxDockerNetwork_Other'])).to.be.true;
          expect(clock.countTimers()).to.equal(1);
          clock.tick(wait - 1);
          expect(clock.countTimers(), 'not before then').to.equal(1);
          clock.tick(1);
          expect(clock.countTimers()).to.equal(0);
          expect(recorded('network_detached') + recorded('network_pruned')).to.equal(0);
        });
      });

      it(`books no later look at ${what} once it is on a linked app's network`, async () => {
        stubs.dockerService.dockerContainerInspect.resolves(state);
        stubs.appNetworkLinker.joinableApps.resolves(['Other']);
        on(OWN);
        stubs.dockerService[action].callsFake(async () => { on(OWN, 'fluxDockerNetwork_Other'); });
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService[action].calledOnce).to.be.true;
        expect(clock.countTimers()).to.equal(0);
      });
    });

    it('leaves a component that is to stay stopped off its networks', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(stopped);
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
      on();
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerConnectNetworks.called).to.be.false;
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
    });

    it('defers the pass when the linked apps cannot be read', async () => {
      stubs.appNetworkLinker.joinableApps.rejects(new Error('db unavailable'));
      stubs.dockerService.dockerContainerInspect.resolves(stopped);
      await appReconciler.reconcile('www_App');
      expect(stubs.dockerService.appDockerStart.called).to.be.false;
      expect(clock.countTimers()).to.equal(1);
    });

    describe('that cannot be connected', () => {
      beforeEach(() => {
        on();
        stubs.dockerService.appDockerConnectNetworks.rejects(new Error('address already in use'));
      });

      it('is tried again, and recorded once however often', async () => {
        await appReconciler.reconcile('www_App');
        await appReconciler.reconcile('www_App');
        expect(stubs.dockerService.appDockerConnectNetworks.callCount).to.equal(2);
        expect(clock.countTimers()).to.equal(1);
        expect(recorded('network_detached')).to.equal(1);
        expect(recorded('network_pruned')).to.equal(0);
      });

      it('is recorded again the next time it is taken off', async () => {
        await appReconciler.reconcile('www_App');
        stubs.dockerService.appDockerConnectNetworks.resolves();
        await appReconciler.reconcile('www_App');
        await appReconciler.reconcile('www_App');
        expect(recorded('network_detached')).to.equal(2);
      });

      it('is not recorded as pruned, and no network is made, when docker cannot say whether it has the network', async () => {
        stubs.dockerService.dockerNetworkState.resolves('unknown');
        await appReconciler.reconcile('www_App');
        expect(recorded('network_pruned')).to.equal(0);
        sinon.assert.notCalled(stubs.appInstaller.ensureAppDockerNetwork);
        expect(clock.countTimers()).to.equal(1);
      });
    });

    // Nothing else on the node makes the network of an app that is installed.
    describe('whose app\'s own network docker no longer has', () => {
      beforeEach(() => stubs.dockerService.dockerNetworkState.withArgs(OWN).resolves('absent'));

      it('has it made again before a running container is connected', async () => {
        on();
        await appReconciler.reconcile('www_App');
        sinon.assert.calledOnceWithExactly(stubs.appInstaller.ensureAppDockerNetwork, 'App');
        sinon.assert.callOrder(stubs.appInstaller.ensureAppDockerNetwork, stubs.dockerService.appDockerConnectNetworks);
        expect(recorded('network_pruned')).to.equal(1);
      });

      it('is recorded as pruned once while the container cannot be connected, however many passes find it gone', async () => {
        on();
        stubs.dockerService.appDockerConnectNetworks.rejects(new Error('address already in use'));
        await appReconciler.reconcile('www_App');
        await appReconciler.reconcile('www_App');
        expect(recorded('network_pruned')).to.equal(1);
      });

      it('has it made again before a stopped container is started', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(stopped);
        await appReconciler.reconcile('www_App');
        sinon.assert.calledOnceWithExactly(stubs.appInstaller.ensureAppDockerNetwork, 'App');
        sinon.assert.callOrder(stubs.appInstaller.ensureAppDockerNetwork, stubs.dockerService.appDockerStart);
        expect(recorded('network_pruned')).to.equal(1);
      });

      it('starts nothing while it cannot be made, and looks again', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(stopped);
        stubs.appInstaller.ensureAppDockerNetwork.rejects(new Error('No free 172.23.x.0/24 subnet available on this node.'));
        const publish = sinon.stub(fluxEventBus, 'publish');
        await appReconciler.reconcile('www_App');
        sinon.assert.notCalled(stubs.dockerService.appDockerStart);
        sinon.assert.calledWithMatch(publish, 'reconciler:actuated', { identifier: 'www_App', action: 'startFailed' });
        expect(clock.countTimers()).to.equal(1);
      });

      describe('and an app is linked to it', () => {
        const guest = { name: 'Guest', version: 4, compose: [{ name: 'web', containerData: '/data' }] };
        const turns = async () => {
          for (let turn = 0; turn < 20; turn += 1) {
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => { setImmediate(resolve); });
          }
        };
        const guestPassed = () => stubs.dockerService.dockerContainerInspect.calledWith('web_Guest');

        beforeEach(async () => {
          stubs.globalState.waitForBootContainerStateSettled = async () => {};
          await appReconciler.start();
          stubs.dockerService.dockerContainerInspect.resolves(stopped);
          stubs.appNetworkLinker.appsLinkedTo.withArgs('App').resolves([guest]);
          stubs.dbHelper.findOneInDatabase.callsFake(async (db, collection, query) => (query.name === 'Guest' ? guest : localSpec));
        });

        it('passes that app\'s components once it is made', async () => {
          stubs.appInstaller.ensureAppDockerNetwork.callsFake(async () => { expect(guestPassed(), 'canary: not before it is made').to.be.false; });
          await appReconciler.reconcile('www_App');
          await turns();
          expect(guestPassed()).to.be.true;
        });

        it('passes none of them while it cannot be made', async () => {
          stubs.appInstaller.ensureAppDockerNetwork.rejects(new Error('No free 172.23.x.0/24 subnet available on this node.'));
          await appReconciler.reconcile('www_App');
          await turns();
          expect(guestPassed()).to.be.false;
        });

        it('starts its own container when the linked apps cannot be listed', async () => {
          stubs.appNetworkLinker.appsLinkedTo.withArgs('App').rejects(new Error('database did not answer'));
          await appReconciler.reconcile('www_App');
          sinon.assert.calledOnce(stubs.dockerService.appDockerStart);
          expect(guestPassed()).to.be.false;
        });
      });

      it('is recorded again when it goes after a start was made on it', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(stopped);
        await appReconciler.reconcile('www_App');
        await appReconciler.reconcile('www_App');
        expect(recorded('network_pruned')).to.equal(2);
      });

      it('makes nothing for a running container that is on it by docker\'s account, or for a linked app\'s network that is gone', async () => {
        stubs.dockerService.dockerNetworkState.withArgs(OWN).resolves('exists');
        stubs.dockerService.dockerNetworkState.withArgs('fluxDockerNetwork_Other').resolves('absent');
        stubs.appNetworkLinker.joinableApps.resolves(['Other']);
        await appReconciler.reconcile('www_App');
        sinon.assert.notCalled(stubs.appInstaller.ensureAppDockerNetwork);
        expect(recorded('network_pruned')).to.equal(0);
      });
    });
  });

  // The reconcile pass's decision table for a synced component, one row per cell.
  describe('decision table for a synced component', () => {
    // lock, opinion, container, restart pending -> what the pass does, and whether
    // the pending request is carried out.
    const cells = [
      { lock: false, opinion: 'unknown', running: true, pending: true, action: 'nothing', carriedOut: false },
      { lock: false, opinion: 'unknown', running: true, pending: false, action: 'nothing', carriedOut: false },
      { lock: false, opinion: 'unknown', running: false, pending: true, action: 'nothing', carriedOut: false },
      { lock: false, opinion: 'unknown', running: false, pending: false, action: 'nothing', carriedOut: false },
      { lock: false, opinion: 'running', running: true, pending: true, action: 'bounce', carriedOut: true },
      { lock: false, opinion: 'running', running: true, pending: false, action: 'nothing', carriedOut: false },
      { lock: false, opinion: 'running', running: false, pending: true, action: 'start', carriedOut: true },
      { lock: false, opinion: 'running', running: false, pending: false, action: 'start', carriedOut: false },
      { lock: false, opinion: 'stopped', running: true, pending: true, action: 'stop', carriedOut: false },
      { lock: false, opinion: 'stopped', running: true, pending: false, action: 'stop', carriedOut: false },
      { lock: false, opinion: 'stopped', running: false, pending: true, action: 'nothing', carriedOut: false },
      { lock: false, opinion: 'stopped', running: false, pending: false, action: 'nothing', carriedOut: false },
      { lock: true, opinion: 'unknown', running: true, pending: true, action: 'stop', carriedOut: false },
      { lock: true, opinion: 'unknown', running: true, pending: false, action: 'stop', carriedOut: false },
      { lock: true, opinion: 'unknown', running: false, pending: true, action: 'nothing', carriedOut: false },
      { lock: true, opinion: 'unknown', running: false, pending: false, action: 'nothing', carriedOut: false },
      { lock: true, opinion: 'running', running: true, pending: true, action: 'stop', carriedOut: false },
      { lock: true, opinion: 'running', running: true, pending: false, action: 'stop', carriedOut: false },
      { lock: true, opinion: 'running', running: false, pending: true, action: 'nothing', carriedOut: false },
      { lock: true, opinion: 'running', running: false, pending: false, action: 'nothing', carriedOut: false },
      { lock: true, opinion: 'stopped', running: true, pending: true, action: 'stop', carriedOut: false },
      { lock: true, opinion: 'stopped', running: true, pending: false, action: 'stop', carriedOut: false },
      { lock: true, opinion: 'stopped', running: false, pending: true, action: 'nothing', carriedOut: false },
      { lock: true, opinion: 'stopped', running: false, pending: false, action: 'nothing', carriedOut: false },
    ];

    cells.forEach((c) => {
      const label = `lock ${c.lock ? 'on' : 'off'}, opinion ${c.opinion}, ${c.running ? 'running' : 'stopped'}, `
        + `${c.pending ? 'restart pending' : 'no restart pending'} -> ${c.action}${c.carriedOut ? ', request carried out' : ''}`;

      it(label, async () => {
        localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
        stubs.appsRuntimeState.operatorStopState.resolves({ stopped: c.lock, force: false });
        stubs.appsRuntimeState.getState.resolves(c.pending
          ? { restartGeneration: 2, actuatedRestartGeneration: 1 }
          : { restartGeneration: 1, actuatedRestartGeneration: 1 });
        stubs.dockerService.dockerContainerInspect.resolves(c.running
          ? { State: { Running: true, Status: 'running', ExitCode: 0 } }
          : { State: { Running: false, Status: 'exited', ExitCode: 0 } });
        if (c.opinion !== 'unknown') {
          stubs.globalState.bootContainerStateSettled = false;
          appReconciler.setControllerDesired('db_App', c.opinion, 'decision table');
          stubs.globalState.bootContainerStateSettled = true;
        }

        try {
          await appReconciler.reconcile('db_App');
        } finally {
          appReconciler.forgetDesiredState('db_App');
        }

        const docker = stubs.dockerService;
        expect(docker.appDockerStop.called, 'stop').to.equal(c.action === 'stop');
        expect(docker.appDockerRestart.called, 'bounce').to.equal(c.action === 'bounce');
        expect(docker.appDockerStart.called, 'start').to.equal(c.action === 'start');
        expect(stubs.appsRuntimeState.recordRestartGeneration.calledWith('db_App', 2), 'request carried out').to.equal(c.carriedOut);
      });
    });
  });

  describe('an s: component', () => {
    const exited = { State: { Running: false, Status: 'exited', ExitCode: 0 } };
    const shared = (opinion) => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 's:/data' }] };
      // the syncthing monitor has passed once since FluxOS started
      stubs.globalState.syncthingAppsFirstRun = false;
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: false, force: false });
      if (opinion) {
        stubs.globalState.bootContainerStateSettled = false;
        appReconciler.setControllerDesired('db_App', opinion, 'mount safety block: unmounted_with_content');
        stubs.globalState.bootContainerStateSettled = true;
      }
    };

    afterEach(() => {
      appReconciler.forgetDesiredState('db_App');
    });

    it('stays stopped while the mount check holds it, and runs once that lets it go', async () => {
      shared('stopped');
      stubs.dockerService.dockerContainerInspect.resolves(exited);

      await appReconciler.reconcile('db_App');
      sinon.assert.notCalled(stubs.dockerService.appDockerStart);

      appReconciler.clearControllerDesired('db_App');
      await appReconciler.reconcile('db_App');
      sinon.assert.calledOnce(stubs.dockerService.appDockerStart);
    });

    it('is stopped when the mount check holds it while it runs', async () => {
      shared('stopped');
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('db_App');

      sinon.assert.calledWith(stubs.dockerService.appDockerStop, 'db_App');
    });

    it('is not started on a hold written during the pass', async () => {
      shared(null);
      stubs.dockerService.dockerContainerInspect.resolves(exited);
      stubs.volumeService.ensureMountPathsExist.callsFake(async () => {
        appReconciler.setControllerDesired('db_App', 'stopped', 'mount safety block');
      });

      await appReconciler.reconcile('db_App');

      sinon.assert.notCalled(stubs.dockerService.appDockerStart);
    });

    it('runs with no opinion at all: it has no decider to wait for', async () => {
      shared(null);
      stubs.dockerService.dockerContainerInspect.resolves(exited);

      await appReconciler.reconcile('db_App');

      sinon.assert.calledOnce(stubs.dockerService.appDockerStart);
    });

    it('is not started before the syncthing monitor has passed once since FluxOS started, and is once it has', async () => {
      shared(null);
      stubs.globalState.syncthingAppsFirstRun = true;
      stubs.dockerService.dockerContainerInspect.resolves(exited);

      await appReconciler.reconcile('db_App');
      sinon.assert.notCalled(stubs.dockerService.appDockerStart);
      expect(await appReconciler.desiredRunState('db_App')).to.deep.include({ desired: null, reason: 'awaitsItsFolderToBeRead' });

      stubs.globalState.syncthingAppsFirstRun = false;
      appReconciler.foldersRead();
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      sinon.assert.calledOnce(stubs.dockerService.appDockerStart);
    });

    it('is left running through a FluxOS start when it runs already', async () => {
      shared(null);
      stubs.globalState.syncthingAppsFirstRun = true;
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

      await appReconciler.reconcile('db_App');

      sinon.assert.notCalled(stubs.dockerService.appDockerStop);
      expect(await appReconciler.desiredRunState('db_App')).to.deep.include({ desired: true });
    });

    describe('whose own folder receives', () => {
      beforeEach(() => {
        shared(null);
        stubs.globalState.receivingFolderIds.add('fluxdb_App');
      });
      afterEach(() => stubs.globalState.receivingFolderIds.clear());

      it('is not started, on no word of anyone\'s, and waits for its folder to send', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(exited);

        await appReconciler.reconcile('db_App');

        sinon.assert.notCalled(stubs.dockerService.appDockerStart);
        expect(await appReconciler.desiredRunState('db_App')).to.deep.include({ desired: null, reason: 'awaitsItsFolderToSend' });
      });

      it('is started once its folder is no longer among those that receive', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(exited);
        await appReconciler.reconcile('db_App');

        stubs.globalState.receivingFolderIds.delete('fluxdb_App');
        await appReconciler.reconcile('db_App');

        sinon.assert.calledOnce(stubs.dockerService.appDockerStart);
      });

      it('is left running when it runs already', async () => {
        stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running', ExitCode: 0 } });

        await appReconciler.reconcile('db_App');

        sinon.assert.notCalled(stubs.dockerService.appDockerStop);
        expect(await appReconciler.desiredRunState('db_App')).to.deep.include({ desired: true });
      });

      it('is started all the same when another component\'s folder is the one that receives', async () => {
        stubs.globalState.receivingFolderIds.clear();
        stubs.globalState.receivingFolderIds.add('fluxother_App');
        stubs.dockerService.dockerContainerInspect.resolves(exited);

        await appReconciler.reconcile('db_App');

        sinon.assert.calledOnce(stubs.dockerService.appDockerStart);
      });
    });
  });

  describe('a component that mounts a replicated volume of another', () => {
    const start = () => stubs.dockerService.appDockerStart;
    const stopped = () => stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'exited', ExitCode: 0 } });

    beforeEach(() => {
      localSpec = {
        name: 'App', version: 4, compose: [{ name: 'db', containerData: 'r:/data' }, { name: 'www', containerData: '/tmp|0:/shared' }],
      };
      stubs.globalState.receiveOnlySyncthingAppsCache.delete('fluxdb_App');
    });

    it('is not started while that volume is catching up, and nothing is made on it', async () => {
      stopped();

      await appReconciler.reconcile('www_App');

      sinon.assert.notCalled(start());
      sinon.assert.notCalled(stubs.volumeService.ensureMountPathsExist);
      expect(await appReconciler.desiredRunState('www_App')).to.deep.include({ desired: null, reason: 'awaitsSharedVolume' });
    });

    it('is started once it has caught up', async () => {
      stopped();
      stubs.globalState.receiveOnlySyncthingAppsCache.set('fluxdb_App', { restarted: true });

      await appReconciler.reconcile('www_App');

      sinon.assert.calledOnceWithExactly(start(), 'www_App', []);
      expect(stubs.volumeService.ensureMountPathsExist.firstCall.args[4], 'the paths a start needs').to.deep.equal({ starting: true });
    });

    it('is left running, and an owner\'s stop still stops it', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Status: 'running' } });

      await appReconciler.reconcile('www_App');

      sinon.assert.notCalled(stubs.dockerService.appDockerStop);
      expect(await appReconciler.desiredRunState('www_App')).to.deep.include({ desired: true });

      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: true, force: false });
      await appReconciler.reconcile('www_App');

      sinon.assert.calledOnce(stubs.dockerService.appDockerStop);
    });

    it('is created when it has no container, and not started', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('no such container'));

      await appReconciler.reconcile('www_App');

      sinon.assert.calledOnceWithMatch(stubs.containerHealthMonitor.recreateMissingContainers, 'www_App', { start: false });
      sinon.assert.notCalled(start());
    });
  });

  describe('a copy being handed back', () => {
    const exited = { State: { Running: false, Status: 'exited', ExitCode: 0 } };
    const running = { State: { Running: true, Status: 'running', ExitCode: 0 } };
    const place = (containerData) => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData }] };
      stubs.appsRuntimeState.operatorStopState.resolves({ stopped: false, force: false });
    };
    const hold = async () => {
      stubs.globalState.bootContainerStateSettled = false;
      await appReconciler.holdLeavingCopy('db_App');
      stubs.globalState.bootContainerStateSettled = true;
    };
    const release = () => {
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.releaseLeavingCopy('db_App');
      stubs.globalState.bootContainerStateSettled = true;
    };

    afterEach(() => {
      appReconciler.forgetDesiredState('db_App');
    });

    ['s:/data', 'r:/data', '/data'].forEach((containerData) => {
      it(`is stopped while held: ${containerData}`, async () => {
        place(containerData);
        if (containerData.startsWith('r:')) {
          stubs.globalState.bootContainerStateSettled = false;
          appReconciler.setControllerDesired('db_App', 'running', 'syncthing synced start');
          stubs.globalState.bootContainerStateSettled = true;
        }
        await hold();
        stubs.dockerService.dockerContainerInspect.resolves(running);

        await appReconciler.reconcile('db_App');

        sinon.assert.calledOnceWithExactly(stubs.dockerService.appDockerStop, 'db_App');
      });
    });

    it('is stopped while held, though its decider has not spoken', async () => {
      place('r:/data');
      await hold();
      stubs.dockerService.dockerContainerInspect.resolves(running);

      await appReconciler.reconcile('db_App');

      sinon.assert.calledOnce(stubs.dockerService.appDockerStop);
    });

    it('stays stopped while held', async () => {
      place('s:/data');
      await hold();
      stubs.dockerService.dockerContainerInspect.resolves(exited);

      await appReconciler.reconcile('db_App');

      sinon.assert.notCalled(stubs.dockerService.appDockerStart);
    });

    it('starts once released', async () => {
      place('s:/data');
      await hold();
      release();
      stubs.dockerService.dockerContainerInspect.resolves(exited);

      await appReconciler.reconcile('db_App');

      sinon.assert.calledOnce(stubs.dockerService.appDockerStart);
    });

    it('stays stopped once released while its decider holds it stopped', async () => {
      place('r:/data');
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'stopped', 'syncthing new app clean install');
      stubs.globalState.bootContainerStateSettled = true;
      await hold();
      release();
      stubs.dockerService.dockerContainerInspect.resolves(exited);

      await appReconciler.reconcile('db_App');

      sinon.assert.notCalled(stubs.dockerService.appDockerStart);
    });

    it('is stopped while held when its volume cannot be mounted', async () => {
      place('s:/data');
      await hold();
      stubs.volumeService.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });
      stubs.dockerService.dockerContainerInspect.resolves(running);

      await appReconciler.reconcile('db_App');

      sinon.assert.calledOnceWithExactly(stubs.dockerService.appDockerStop, 'db_App');
    });

    it('is forgotten with the component', async () => {
      place('s:/data');
      await hold();
      appReconciler.forgetDesiredState('db_App');
      stubs.dockerService.dockerContainerInspect.resolves(exited);

      await appReconciler.reconcile('db_App');

      sinon.assert.calledOnce(stubs.dockerService.appDockerStart);
    });
  });

  describe('setRunningUnlessOperatorStopped and an unfinished restore', () => {
    beforeEach(() => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
    });

    afterEach(() => appReconciler.forgetDesiredState('db_App'));

    [['an unfinished restore holds', 'restoreUnfinished', 'RESTORE_UNFINISHED'],
      ['whose volume lost its data', 'volumeLostItsData', 'VOLUME_LOST_ITS_DATA']].forEach(([which, reason, request]) => {
      it(`writes no running for a component ${which}, and says why`, async () => {
        stubs.appsRuntimeState.dataHold.resolves({ reason, at: 1, scanned: false });

        expect(await appReconciler.setRunningUnlessOperatorStopped('db_App', 'masterSlave primary'))
          .to.equal(appReconciler.RunRequest[request]);
        expect(appReconciler.RunRequest[request]).to.equal(reason);
        expect(appReconciler.hasControllerOpinion('db_App')).to.equal(false);
      });
    });

    // an unread record is not an absent one
    it('throws, writing nothing, while the record cannot be read', async () => {
      stubs.appsRuntimeState.dataHold.rejects(new Error('database unavailable'));

      let error = null;
      await appReconciler.setRunningUnlessOperatorStopped('db_App', 'masterSlave primary').catch((err) => { error = err; });

      expect(error?.message).to.equal('database unavailable');
      expect(appReconciler.hasControllerOpinion('db_App')).to.equal(false);
    });

    it('writes running once the record is cleared', async () => {
      expect(await appReconciler.setRunningUnlessOperatorStopped('db_App', 'masterSlave primary'))
        .to.equal(appReconciler.RunRequest.WRITTEN);
    });
  });

  describe('adoptControllerDesired', () => {
    const running = { State: { Running: true, Status: 'running', ExitCode: 0 } };
    const settle = () => new Promise((resolve) => { setTimeout(resolve, 50); });

    beforeEach(() => {
      localSpec = { name: 'App', version: 4, compose: [{ name: 'db', containerData: 'g:/data' }] };
    });

    afterEach(() => appReconciler.forgetDesiredState('db_App'));

    // The state a FluxOS restart leaves: the primary still running, no opinion in
    // this process, and an operator's restart waiting on one.
    it('says what a decider last declared, and nothing once it is cleared', async () => {
      expect(appReconciler.controllerOpinion('db_App')).to.equal(null);

      appReconciler.setControllerDesired('db_App', 'stopped', 'a decider');
      expect(appReconciler.controllerOpinion('db_App')).to.equal('stopped');
      expect(appReconciler.controllerOpinion('fluxdb_App'), 'asked by its folder').to.equal('stopped');

      appReconciler.setControllerDesired('db_App', 'running', 'a decider');
      expect(appReconciler.controllerOpinion('db_App')).to.equal('running');

      appReconciler.clearControllerDesired('db_App');
      await settle();
      expect(appReconciler.controllerOpinion('db_App')).to.equal(null);
    });

    it('carries out a restart that was held for want of an opinion', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(running);
      stubs.appsRuntimeState.getState.resolves({ restartGeneration: 2, actuatedRestartGeneration: 1 });

      await appReconciler.reconcile('db_App');
      expect(stubs.dockerService.appDockerRestart.called, 'with no opinion the pass must hold, or the adoption below proves nothing').to.equal(false);

      expect(await appReconciler.adoptControllerDesired('db_App', 'running', 'masterSlave primary')).to.equal(true);
      await settle();

      expect(appReconciler.hasControllerOpinion('db_App')).to.equal(true);
      expect(stubs.dockerService.appDockerRestart.calledOnceWith('db_App')).to.equal(true);
    });

    // A restart never runs a component the controller holds stopped: the request
    // waits, and a later start satisfies it.
    it('stops, and does not restart, a component held stopped with a restart pending', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(running);
      stubs.appsRuntimeState.getState.resolves({ restartGeneration: 2, actuatedRestartGeneration: 1 });
      stubs.globalState.bootContainerStateSettled = false;
      appReconciler.setControllerDesired('db_App', 'stopped', 'masterSlave standby');
      stubs.globalState.bootContainerStateSettled = true;

      await appReconciler.reconcile('db_App');

      expect(stubs.dockerService.appDockerStop.calledOnceWith('db_App')).to.equal(true);
      expect(stubs.dockerService.appDockerRestart.called).to.equal(false);
      expect(stubs.appsRuntimeState.recordRestartGeneration.called, 'the request stays pending').to.equal(false);
    });

    it('adopts stopped for a container that is stopped', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'exited', ExitCode: 0 } });

      expect(await appReconciler.adoptControllerDesired('db_App', 'stopped', 'masterSlave standby')).to.equal(true);
      expect((await appReconciler.desiredRunState('db_App')).reason).to.equal('controllerDesired');
    });

    it('never replaces an opinion this process holds', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(running);
      appReconciler.setControllerDesired('db_App', 'stopped', 'masterSlave standby');
      await settle();

      expect(await appReconciler.adoptControllerDesired('db_App', 'running', 'masterSlave primary')).to.equal(false);
      expect((await appReconciler.desiredRunState('db_App')).reason).to.equal('controllerDesired');
    });

    it('adopts nothing for an operator-stopped component', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(running);
      stubs.appsRuntimeState.operatorStoppedOrThrow.resolves(true);

      expect(await appReconciler.adoptControllerDesired('db_App', 'running', 'masterSlave primary')).to.equal(false);
      expect(appReconciler.hasControllerOpinion('db_App')).to.equal(false);
    });

    [['an unfinished restore holds', 'restoreUnfinished'], ['whose volume lost its data', 'volumeLostItsData']].forEach(([which, reason]) => {
      it(`adopts no running for a component ${which}`, async () => {
        stubs.dockerService.dockerContainerInspect.resolves(running);
        stubs.appsRuntimeState.dataHold.resolves({ reason, at: 1, scanned: false });

        expect(await appReconciler.adoptControllerDesired('db_App', 'running', 'masterSlave primary')).to.equal(false);
        expect(appReconciler.hasControllerOpinion('db_App')).to.equal(false);
      });
    });

    it('still adopts stopped for a component an unfinished restore holds', async () => {
      stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: false, Status: 'exited', ExitCode: 0 } });
      stubs.appsRuntimeState.dataHold.resolves({ reason: 'restoreUnfinished', at: 1, scanned: false });

      expect(await appReconciler.adoptControllerDesired('db_App', 'stopped', 'masterSlave standby')).to.equal(true);
    });

    // an unread lock is not an absent one
    it('adopts nothing while the operator lock cannot be read', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(running);
      stubs.appsRuntimeState.operatorStoppedOrThrow.rejects(new Error('lock store unreadable'));

      expect(await appReconciler.adoptControllerDesired('db_App', 'running', 'masterSlave primary')).to.equal(false);
      expect(appReconciler.hasControllerOpinion('db_App')).to.equal(false);
    });

    // An opinion another writer gives while the lock and docker are read decided last.
    it('adopts nothing over a stop written while it read the lock', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(running);
      let read;
      const reading = new Promise((resolve) => { read = resolve; });
      stubs.appsRuntimeState.operatorStoppedOrThrow.callsFake(() => reading);

      const adopting = appReconciler.adoptControllerDesired('db_App', 'running', 'masterSlave primary');
      await new Promise(setImmediate);
      appReconciler.setControllerDesired('db_App', 'stopped', 'mount safety block');
      read(false);

      expect(await adopting).to.equal(false);
      expect((await appReconciler.desiredRunState('db_App')).reason).to.equal('controllerDesired');
    });

    it('adopts nothing over a stop requested while it read docker', async () => {
      let answer;
      // the adoption's own read waits; every later one answers at once
      stubs.dockerService.dockerContainerInspect.resolves(running);
      stubs.dockerService.dockerContainerInspect.onFirstCall().callsFake(() => new Promise((resolve) => { answer = resolve; }));

      const adopting = appReconciler.adoptControllerDesired('db_App', 'running', 'masterSlave primary');
      for (let i = 0; i < 50 && !answer; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise(setImmediate);
      }
      appReconciler.setControllerDesired('db_App', 'stopped', 'syncthing: receives its data before it runs');
      answer(running);

      expect(await adopting).to.equal(false);
      expect(appReconciler.hasControllerOpinion('db_App')).to.equal(true);
      expect((await appReconciler.desiredRunState('db_App')).desired).to.equal(false);
    });

    it('adopts nothing for a component forgotten while it read the lock', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(running);
      let read;
      const reading = new Promise((resolve) => { read = resolve; });
      stubs.appsRuntimeState.operatorStoppedOrThrow.callsFake(() => reading);

      const adopting = appReconciler.adoptControllerDesired('db_App', 'running', 'masterSlave primary');
      await new Promise(setImmediate);
      appReconciler.forgetDesiredState('db_App');
      read(false);

      expect(await adopting).to.equal(false);
      expect(appReconciler.hasControllerOpinion('db_App')).to.equal(false);
    });

    it('adopts nothing the container no longer shows', async () => {
      // default inspect: exited

      expect(await appReconciler.adoptControllerDesired('db_App', 'running', 'masterSlave primary')).to.equal(false);
      expect(appReconciler.hasControllerOpinion('db_App')).to.equal(false);
    });

    it('adopts nothing while docker cannot answer', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('connect ENOENT'));
      stubs.dockerService.dockerListContainers.rejects(new Error('connect ENOENT'));

      // stopped, because an unreachable daemon also reads as not running
      expect(await appReconciler.adoptControllerDesired('db_App', 'stopped', 'masterSlave standby')).to.equal(false);
      expect(appReconciler.hasControllerOpinion('db_App')).to.equal(false);
    });

    it('adopts nothing while the container state cannot be read', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(new Error('inspect timed out'));
      stubs.dockerService.dockerListContainers.resolves([{ Names: ['/fluxdb_App'] }]);

      // stopped, because a container whose inspect failed also reads as not running
      expect(await appReconciler.adoptControllerDesired('db_App', 'stopped', 'masterSlave standby')).to.equal(false);
      expect(appReconciler.hasControllerOpinion('db_App')).to.equal(false);
    });
  });

  describe('applyIntent serialises an intent write against a reconcile pass', () => {
    // The defect this closes: a pass reads the stop lock, then acts on that
    // answer once docker has replied. An operator stop landing in that gap is
    // not seen, so the pass starts a container the operator has just stopped and
    // the next pass stops it again - the flap suite 45 catches.
    function blockDockerInspect() {
      let release;
      stubs.dockerService.dockerContainerInspect = sinon.stub().returns(new Promise((resolve) => {
        release = () => resolve({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      }));
      return () => release();
    }

    it('holds the write until a pass already deciding has finished', async () => {
      const releaseInspect = blockDockerInspect();
      appReconciler.enqueue('www_App');
      await new Promise(setImmediate);

      let written = false;
      const intent = appReconciler.applyIntent('www_App', async () => { written = true; });
      await new Promise(setImmediate);

      // The pass is parked on docker with its desired-state answer already in
      // hand. Writing now is exactly what it would fail to see.
      expect(written, 'the write must not land while a pass is mid-decision').to.equal(false);

      releaseInspect();
      await intent;
      expect(written, 'and must land once that pass is done').to.equal(true);
    });

    it('makes a pass requested during the write wait for it', async () => {
      let releaseWrite;
      const writing = new Promise((resolve) => { releaseWrite = resolve; });
      const intent = appReconciler.applyIntent('www_App', () => writing);
      await new Promise(setImmediate);

      appReconciler.enqueue('www_App');
      await new Promise(setImmediate);

      // Held key: the request is coalesced, not started against the state this
      // write is in the middle of replacing.
      expect(stubs.dockerService.dockerContainerInspect.called,
        'no pass may start against a half-written intent').to.equal(false);

      releaseWrite();
      await intent;
    });

    it('awaitPass holds the caller until the pass has finished', async () => {
      // What the API contract rests on. appStop reports "stopped" rather than
      // "asked to stop", so it must not answer before the reconciler has acted -
      // otherwise it probes a container the pass has not reached yet and reports
      // whatever it happened to find.
      const releaseInspect = blockDockerInspect();
      let settled = false;
      const intent = appReconciler
        .applyIntent('www_App', async () => {}, { awaitPass: true })
        .then((r) => { settled = true; return r; });

      await new Promise(setImmediate);
      expect(settled, 'must not resolve while the pass is still running').to.equal(false);

      releaseInspect();
      expect(await intent, 'and reports that a pass ran').to.equal(true);
    });

    it('runs a pass once the write is durable', async () => {
      // Convergence: the intent is worth nothing if nothing acts on it.
      await appReconciler.applyIntent('www_App', async () => {});
      await new Promise(setImmediate);

      expect(stubs.dockerService.dockerContainerInspect.called).to.equal(true);
    });

    describe('restartRunning', () => {
      const runs = (running) => ({ State: { Running: running, Status: running ? 'running' : 'exited', ExitCode: 0 } });
      const asked = () => stubs.appsRuntimeState.requestRestart.args.map(([identifier]) => identifier);

      it('asks for a restart of each component whose container runs, and answers those', async () => {
        stubs.dockerService.dockerContainerInspect.callsFake(async (identifier) => runs(identifier !== 'db_App'));

        expect(await appReconciler.restartRunning(['www_App', 'db_App', 'cache_App'])).to.deep.equal(['www_App', 'cache_App']);

        expect(asked()).to.deep.equal(['www_App', 'cache_App']);
      });

      // A pass over a component that does not run may be checking a volume before it
      // mounts it, for as long as the check takes.
      it('does not wait for a pass under way on a component whose container does not run', async () => {
        const mounting = deferred();
        stubs.volumeService.ensureAppVolumeMounted.returns(mounting.promise);
        appReconciler.enqueue('www_App');
        await new Promise(setImmediate);

        expect(await appReconciler.restartRunning(['www_App'])).to.deep.equal([]);

        expect(asked()).to.deep.equal([]);
        mounting.resolve({ mounted: true, alreadyMounted: true });
      });

      // A pass stops a paused container, and it starts anew from there.
      it('asks nothing of a component whose container is paused', async () => {
        stubs.dockerService.dockerContainerInspect.resolves({ State: { Running: true, Paused: true, Status: 'paused', ExitCode: 0 } });

        expect(await appReconciler.restartRunning(['www_App'])).to.deep.equal([]);

        expect(asked()).to.deep.equal([]);
      });

      it('asks a component docker does not answer for, and does not answer it as running', async () => {
        stubs.dockerService.dockerContainerInspect.rejects(new Error('socket hang up'));
        stubs.dockerService.dockerListContainers.rejects(new Error('socket hang up'));

        expect(await appReconciler.restartRunning(['www_App'])).to.deep.equal([]);

        expect(asked()).to.deep.equal(['www_App']);
      });

      it('goes on to the next component when one request cannot be written', async () => {
        stubs.dockerService.dockerContainerInspect.resolves(runs(true));
        stubs.appsRuntimeState.requestRestart.onFirstCall().rejects(new Error('not primary'));

        expect(await appReconciler.restartRunning(['www_App', 'db_App'])).to.deep.equal(['db_App']);
      });
    });

    // A stand-down stops the container before its folder stops sending, so it
    // needs the pass the stop causes to have run, not merely to have been asked for.
    it('setControllerDesiredAndWait records the state and returns once its pass has run', async () => {
      const releaseInspect = blockDockerInspect();
      let settled = false;
      const intent = appReconciler.setControllerDesiredAndWait('www_App', 'stopped', 'test')
        .then((r) => { settled = true; return r; });

      await new Promise(setImmediate);
      expect(appReconciler.committedIdentifiers()).to.not.include('www_App');
      expect(settled, 'returned while the pass was still running').to.equal(false);

      releaseInspect();
      expect(await intent).to.equal(true);

      await appReconciler.setControllerDesiredAndWait('www_App', 'running', 'test');
      expect(appReconciler.committedIdentifiers()).to.include('www_App');
    });
  });

  // A desire to run is never written behind the operator's stop lock: written
  // after the stop cleared the desire, it would start the component the moment
  // the lock lifted by any route, with no election pass.
  // A restart still under way starts the container a redeploy is taking down, and
  // the redeploy's removal is refused for a running container.
  describe('an operation that takes an app\'s components down waits for the passes acting on them', () => {
    function blockDockerInspect() {
      let release;
      stubs.dockerService.dockerContainerInspect = sinon.stub().returns(new Promise((resolve) => {
        release = () => resolve({ State: { Running: true, Status: 'running', ExitCode: 0 } });
      }));
      return () => release();
    }
    const settles = (promise) => {
      const state = { settled: false };
      promise.then(() => { state.settled = true; }, () => { state.settled = true; });
      return state;
    };

    it('holds an install, a redeploy and a removal until a pass on the app\'s component ends', async () => {
      const releaseInspect = blockDockerInspect();
      appReconciler.enqueue('www_App');
      await new Promise(setImmediate);

      const waits = ['install', 'redeploy', 'remove'].map((type) => settles(appReconciler.passesActingOn('App', type)));
      await new Promise(setImmediate);
      expect(waits.map((w) => w.settled), 'ran while a pass acts on the component').to.deep.equal([false, false, false]);

      releaseInspect();
      await new Promise(setImmediate);
      await new Promise(setImmediate);
      expect(waits.map((w) => w.settled)).to.deep.equal([true, true, true]);
    });

    it('does not hold an operation that leaves the components up, a rebuild, or another app\'s operation', async () => {
      blockDockerInspect();
      appReconciler.enqueue('www_App');
      await new Promise(setImmediate);

      await appReconciler.passesActingOn('App', 'backup');
      await appReconciler.passesActingOn('App', 'control');
      await appReconciler.passesActingOn('App', 'rebuild');
      await appReconciler.passesActingOn('Other', 'redeploy');
    });

    it('holds a redeploy that takes the app while a pass is in flight, once the reconciler runs', async () => {
      stubs.globalState.waitForBootContainerStateSettled = async () => {};
      await appReconciler.start();
      const releaseInspect = blockDockerInspect();
      appReconciler.enqueue('www_App');
      await new Promise(setImmediate);

      let ran = false;
      const redeploy = operationRegistry.submit('App', 'redeploy', async () => { ran = true; });
      await new Promise(setImmediate);
      expect(operationRegistry.get('App')?.type, 'canary: the redeploy did not take the app').to.equal('redeploy');
      expect(ran, 'the redeploy ran while a pass acts on the component').to.equal(false);

      releaseInspect();
      await redeploy;
      expect(ran).to.equal(true);
    });

    it('lets operations run without waiting once the reconciler is stopped', async () => {
      stubs.globalState.waitForBootContainerStateSettled = async () => {};
      await appReconciler.start();
      appReconciler.stop();
      blockDockerInspect();
      appReconciler.enqueue('www_App');

      let ran = false;
      await operationRegistry.submit('App', 'redeploy', async () => { ran = true; });
      expect(ran).to.equal(true);
    });
  });

  describe('setRunningUnlessOperatorStopped', () => {
    it('commits an unlocked component to running', async () => {
      expect(await appReconciler.setRunningUnlessOperatorStopped('www_App', 'test')).to.equal(appReconciler.RunRequest.WRITTEN);
      expect(appReconciler.committedIdentifiers()).to.include('www_App');
    });

    it('writes nothing for a component its operator has stopped', async () => {
      stubs.appsRuntimeState.operatorStoppedOrThrow.resolves(true);

      expect(await appReconciler.setRunningUnlessOperatorStopped('www_App', 'test')).to.equal(appReconciler.RunRequest.OPERATOR_STOPPED);
      expect(appReconciler.committedIdentifiers()).to.not.include('www_App');
    });

    it('writes nothing when its caller withdraws once the slot is held, asked only then', async () => {
      let asked = 0;
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      const before = appReconciler.applyIntent('www_App', () => held);
      let withdrawn = false;
      const running = appReconciler.setRunningUnlessOperatorStopped('www_App', 'test', {
        unless: () => { asked += 1; return withdrawn; },
      });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(asked, 'asked before the slot was held').to.equal(0);
      withdrawn = true;
      release();
      await before;

      expect(await running).to.equal(appReconciler.RunRequest.STOOD_DOWN);
      expect(asked).to.equal(1);
      expect(appReconciler.committedIdentifiers()).to.not.include('www_App');
    });

    it('throws, writing nothing, when the lock cannot be read', async () => {
      stubs.appsRuntimeState.operatorStoppedOrThrow.rejects(new Error('no primary available'));

      const result = await appReconciler.setRunningUnlessOperatorStopped('www_App', 'test').catch((err) => err);

      expect(result).to.be.an('error');
      expect(appReconciler.committedIdentifiers()).to.not.include('www_App');
    });

    it('reads the lock after a stop already in the slot has written it', async () => {
      let locked = false;
      stubs.appsRuntimeState.operatorStoppedOrThrow.callsFake(async () => locked);
      let land;
      const landed = new Promise((resolve) => { land = resolve; });
      const stop = appReconciler.applyIntent('www_App', async () => {
        await landed;
        locked = true;
      });

      const running = appReconciler.setRunningUnlessOperatorStopped('www_App', 'test');
      await new Promise(setImmediate);
      land();
      await stop;

      expect(await running, 'the desire was written over a stop already in the slot').to.equal(appReconciler.RunRequest.OPERATOR_STOPPED);
      expect(appReconciler.committedIdentifiers()).to.not.include('www_App');
    });

    // An opinion another writer gives while the lock is read decided last.
    it('writes nothing over a stop written while it read the lock', async () => {
      let read;
      const reading = new Promise((resolve) => { read = resolve; });
      stubs.appsRuntimeState.operatorStoppedOrThrow.callsFake(() => reading);

      const running = appReconciler.setRunningUnlessOperatorStopped('www_App', 'test');
      await new Promise(setImmediate);
      appReconciler.setControllerDesired('www_App', 'stopped', 'mount safety block');
      read(false);

      expect(await running).to.equal(appReconciler.RunRequest.SUPERSEDED);
      expect(appReconciler.committedIdentifiers()).to.not.include('www_App');
    });

    it('writes nothing when it is stood down while it read the lock', async () => {
      let read;
      const reading = new Promise((resolve) => { read = resolve; });
      stubs.appsRuntimeState.operatorStoppedOrThrow.callsFake(() => reading);
      let stoodDown = false;

      const running = appReconciler.setRunningUnlessOperatorStopped('www_App', 'test', { unless: () => stoodDown });
      await new Promise(setImmediate);
      stoodDown = true;
      read(false);

      expect(await running).to.equal(appReconciler.RunRequest.STOOD_DOWN);
      expect(appReconciler.committedIdentifiers()).to.not.include('www_App');
    });

    it('writes when nothing else was written while it read the lock', async () => {
      appReconciler.setControllerDesired('www_App', 'stopped', 'masterSlave standby');
      await new Promise((resolve) => { setTimeout(resolve, 20); });

      expect(await appReconciler.setRunningUnlessOperatorStopped('www_App', 'test')).to.equal(appReconciler.RunRequest.WRITTEN);
      expect(appReconciler.committedIdentifiers()).to.include('www_App');
    });
  });

});
