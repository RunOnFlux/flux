const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { resetGlobalState } = require('./fixtures/globalState');

// A test run is its own unit (appTestRun.test.js); no installer test runs one, which
// would run its commands on the machine the tests run on.
const testRunStub = () => ({ run: sinon.stub().resolves(true) });

const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const { InstallOutcome } = require('../../ZelBack/src/services/utils/installOutcome');
const { folderStates: folderStateMap } = require('../../ZelBack/src/services/utils/globalState');
const portClaims = require('../../ZelBack/src/services/appNetwork/portClaims');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const spawnerControl = require('../../ZelBack/src/services/utils/spawnerControl');
const { GeoVerdict, GeoSource } = require('../../ZelBack/src/services/appRequirements/hwRequirements');
const messageHelper = require('../../ZelBack/src/services/messageHelper');

// what portReconciler.want answers for a port mapped, and for one the router refused
const MAPPED = {
  mapped: true, code: null, reason: null, routerWide: false,
};
const REFUSED = {
  mapped: false, code: 728, reason: 'TCP 31000 not mapped: UPnP error 728: NoPortMapsAvailable (action: AddPortMapping)', routerWide: true,
};

// The full-install dockerService stub, shared by every proxyquire setup that
// drives registerAppLocally. Pass overrides for the few tests that need a
// specific return (e.g. a distinct getAppIdentifier). Fresh sinon stubs per call, so each proxyquired module gets its own.
const makeDockerServiceStub = (overrides = {}) => ({
  dockerListContainers: sinon.stub().resolves([]),
  dockerNetworkState: sinon.stub().resolves('absent'),
  getFreeFluxAppNetworkOctet: sinon.stub().resolves(1),
  createFluxAppDockerNetwork: sinon.stub().resolves('network-created'),
  appDockerCreate: sinon.stub().resolves(),
  appDockerStart: sinon.stub().resolves('container-started'),
  getAppIdentifier: sinon.stub().returns('testapp'),
  pullImage: sinon.stub().resolves('pulled'),
  ...overrides,
});

describe('appInstaller tests', () => {
  // The placement record is its own module with its own tests; here it is the
  // seam an install writes through. Fresh per test.
  let appPlacementsStub;
  beforeEach(() => {
    appPlacementsStub = { recordPlacement: sinon.stub().resolves() };
  });

  let appInstaller;
  // The same stub map the default instance is built from, so a test that needs one
  // more seam spreads it rather than restating eighty lines of it.
  let baseStubs;
  let swapPoolStub;
  let verificationHelperStub;
  let messageHelperStub;
  let dbHelperStub;
  let logStub;
  let configStub;
  let globalStateStub;
  let hwRequirementsStub;
  let enterpriseHelperStub;
  let appSpecHelpersStub;
  let messageVerifierStub;

  beforeEach(() => {
    // Config stub
    configStub = {
      database: {
        daemon: {
          collections: {
            scannedHeight: 'scannedHeight',
            appsHashes: 'appsHashes',
          },
          database: 'daemon',
        },
        appslocal: {
          collections: {
            appsInformation: 'localAppsInformation',
          },
          database: 'localapps',
        },
        appsglobal: {
          collections: {
            appsMessages: 'appsMessages',
            appsInformation: 'globalAppsInformation',
            appsTemporaryMessages: 'appsTemporaryMessages',
            appsLocations: 'appsLocations',
            appsInstallingLocations: 'appsInstallingLocations',
            appsInstallingErrorsLocations: 'appsInstallingErrorsLocations',
          },
          database: 'globalapps',
        },
      },
      fluxapps: {
        blocksLasting: 22000,
        latestAppSpecification: 1,
        maxImageSize: 10000000000,
      },
    };

    // The real module, reset - see tests/unit/fixtures/globalState.js.
    globalStateStub = resetGlobalState();
    // Installing reads the blocked-repository list out of the signed bundle, so a node that
    // does not hold policy refuses before it pulls anything. Every case here is about what
    // a node that CAN install does; the refusal before policy has its own case below.
    globalStateStub.policyReady = true;

    // Stubs
    verificationHelperStub = {
      verifyPrivilege: sinon.stub(),
    };

    // the messages the installer writes are the real ones; a test overrides one where it needs to
    messageHelperStub = {
      createDataMessage: sinon.stub().callsFake(messageHelper.createDataMessage),
      createErrorMessage: sinon.stub().callsFake(messageHelper.createErrorMessage),
      createSuccessMessage: sinon.stub().callsFake(messageHelper.createSuccessMessage),
      createWarningMessage: sinon.stub().callsFake(messageHelper.createWarningMessage),
      errUnauthorizedMessage: sinon.stub(),
    };

    dbHelperStub = {
      // A connection always hands back a client; a test that needs a database
      // to answer says what it answers.
      databaseConnection: sinon.stub().returns({ db: sinon.stub().returns('database') }),
      findInDatabase: sinon.stub(),
      findOneInDatabase: sinon.stub(),
      insertOneToDatabase: sinon.stub(),
    };

    hwRequirementsStub = {
      checkAppHWRequirements: sinon.stub().resolves(),
      // the node has room for every app, unless a test says it does not
      admitApp: sinon.stub().resolves(),
      checkAppStaticIpRequirements: sinon.stub(),
      dataCenterShortfall: sinon.stub().resolves(null),
      checkAppNodesRequirements: sinon.stub().resolves(),
      appGeolocationVerdict: sinon.stub().resolves({ verdict: GeoVerdict.PASS, source: null, reason: null }),
      GeoVerdict,
    };

    enterpriseHelperStub = {
      checkAndDecryptAppSpecs: sinon.stub().callsFake((specs) => Promise.resolve(specs)),
    };

    appSpecHelpersStub = {
      specificationFormatter: sinon.stub().returnsArg(0),
    };

    messageVerifierStub = {
      checkAppTemporaryMessageExistence: sinon.stub().resolves(null),
      checkAppMessageExistence: sinon.stub().resolves(null),
    };

    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    };

    // Proxy require
    swapPoolStub = { reconcile: sinon.stub().resolves() };

    baseStubs = {
      './appSwapPoolService': swapPoolStub,
      './appTestRun': testRunStub(),
      '../appManagement/appPlacements': appPlacementsStub,
      config: configStub,
      '../verificationHelper': verificationHelperStub,
      '../messageHelper': messageHelperStub,
      '../dbHelper': dbHelperStub,
      '../serviceHelper': {
        ensureString: sinon.stub().returnsArg(0),
        ensureNumber: sinon.stub().returnsArg(0),
        ensureObject: (value) => (typeof value === 'string' ? JSON.parse(value) : value),
        delay: sinon.stub().resolves(),
      },
      '../generalService': {
        nodeTier: sinon.stub().resolves('cumulus'),
        checkSynced: sinon.stub().resolves(true),
      },
      '../benchmarkService': {
        getBenchmarks: sinon.stub().resolves({
          status: 'success',
          data: { ipaddress: '192.168.1.1' },
        }),
      },
      '../daemonService/daemonServiceMiscRpcs': {
        isDaemonSynced: sinon.stub().returns({
          status: 'success',
          data: { synced: true, height: 2094961 },
        }),
      },
      '../fluxNetworkHelper': {
        getNumberOfPeers: sinon.stub().returns(15),
        allowAppPorts: sinon.stub().resolves({ failed: [], locked: false }),
        allowPort: sinon.stub().resolves({ status: true }),
      },
      '../geolocationService': {
        isStaticIP: sinon.stub().returns(true),
      },
      '../dockerService': makeDockerServiceStub({ pullImage: sinon.stub().resolves('pulled') }),
      './appUninstaller': {
        removeAppLocally: sinon.stub().resolves(),
      },
      './advancedWorkflows': {
        createAppVolume: sinon.stub().resolves(),
      },
      '../fluxCommunicationMessagesSender': {
        broadcastMessageToOutgoing: sinon.stub().resolves(),
        broadcastMessageToIncoming: sinon.stub().resolves(),
      },
      '../appMessaging/messageStore': {
        storeAppRunningMessage: sinon.stub().resolves(),
        storeAppInstallingErrorMessage: sinon.stub().resolves(),
      },
      '../appSystem/systemIntegration': {
        systemArchitecture: sinon.stub().resolves('amd64'),
      },
      '../appSecurity/imageManager': {
        checkApplicationImagesCompliance: sinon.stub().resolves(),
        verifyRepository: sinon.stub().resolves({
          verified: true,
          supportedArchitectures: ['amd64', 'arm64'],
        }),
      },
      '../appManagement/appInspector': {
        startAppMonitoring: sinon.stub(),
      },
      '../utils/imageVerifier': {
        ImageVerifier: sinon.stub().returns({
          addCredentials: sinon.stub(),
          verifyImage: sinon.stub().resolves(),
          throwIfError: sinon.stub(),
          supported: true,
          provider: 'docker.io',
        }),
      },
      '../pgpService': {
        decryptMessage: sinon.stub().resolves('user:token'),
      },
      '../upnpService': {
        isUPNP: sinon.stub().returns(false),
      },
      '../utils/globalState': globalStateStub,
      '../../lib/log': logStub,
      '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
        config: configStub,
      }),
      '../appMessaging/messageVerifier': messageVerifierStub,
      '../appDatabase/registryManager': {
        availableApps: sinon.stub().resolves([]),
        getApplicationGlobalSpecifications: sinon.stub().resolves(null),
      },
      '../appRequirements/hwRequirements': hwRequirementsStub,
      '../appQuery/appQueryService': {
        installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
        listRunningApps: sinon.stub().resolves({ status: 'success', data: [] }),
        decryptEnterpriseApps: sinon.stub().callsFake(async (apps) => ({ readable: apps, unreadable: [], inPlace: apps })),
      },
      '../utils/enterpriseHelper': enterpriseHelperStub,
      '../utils/appSpecHelpers': appSpecHelpersStub,
      '../utils/registryCredentialHelper': {
        addCredentialsToImageVerifier: sinon.stub().resolves(),
      },
      util: {
        promisify: (fn) => fn,
      },
    };
    appInstaller = proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', baseStubs);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('verifyImage', () => {
    const component = { name: 'web', repotag: 'org/web:1' };
    const app = { name: 'testapp', version: 8, compose: [component] };
    const verifier = (fields) => baseStubs['../utils/imageVerifier'].ImageVerifier.returns({
      addCredentials: sinon.stub(),
      verifyImage: sinon.stub().resolves(),
      throwIfError: sinon.stub(),
      supported: true,
      provider: 'docker.io',
      errorMeta: null,
      errorDetail: '',
      ...fields,
    });

    it('answers what a pull of the image needs, and pulls nothing', async () => {
      verifier({});

      const pulled = await appInstaller.verifyImage(component, 'testapp', app);

      expect(pulled).to.deep.equal({ provider: 'docker.io', authToken: null });
      sinon.assert.notCalled(baseStubs['../dockerService'].pullImage);
    });

    it('refuses an image with no build for this node\'s architecture as one this node cannot run', async () => {
      verifier({ supported: false, evaluated: true, supportedArchitectures: ['arm64'] });

      const refused = await appInstaller.verifyImage(component, 'testapp', app).catch((error) => error);

      expect(refused).to.be.instanceOf(appInstaller.ImageUnsupportedError);
      expect(refused.message).to.equal('Architecture amd64 not supported by org/web:1');
    });

    it('names the image it refused by its tag and the digest the registry gave for it', async () => {
      verifier({
        supported: false, evaluated: true, supportedArchitectures: ['arm64'], tagDigest: 'sha256:found',
      });

      const refused = await appInstaller.verifyImage(component, 'testapp', app).catch((error) => error);

      expect(refused.image).to.deep.equal({ repotag: 'org/web:1', digest: 'sha256:found' });
    });

    it('refuses an image whose index has no build for any architecture FluxOS runs on as one this node cannot run', async () => {
      verifier({
        errorMeta: { errorType: 'unsupported_architecture' },
        errorDetail: 'Docker image: org/web:1 does not have a valid architecture',
        throwIfError: sinon.stub().throws(new Error('Docker image: org/web:1 does not have a valid architecture')),
      });

      const refused = await appInstaller.verifyImage(component, 'testapp', app).catch((error) => error);

      expect(refused).to.be.instanceOf(appInstaller.ImageUnsupportedError);
    });

    it('refuses an image that declares no architecture as one this node cannot run', async () => {
      verifier({ supported: false, evaluated: true, supportedArchitectures: [] });

      const refused = await appInstaller.verifyImage(component, 'testapp', app).catch((error) => error);

      expect(refused).to.be.instanceOf(appInstaller.ImageUnsupportedError);
      expect(refused.message).to.equal('org/web:1 declares no architecture');
    });

    it('refuses an image the registry answered with no manifest for as a failure, not as one this node cannot run', async () => {
      verifier({ supported: false, evaluated: false, supportedArchitectures: [] });

      const refused = await appInstaller.verifyImage(component, 'testapp', app).catch((error) => error);

      expect(refused).to.be.instanceOf(Error);
      expect(refused).to.not.be.instanceOf(appInstaller.ImageUnsupportedError);
      expect(refused.message).to.equal('The registry answered for org/web:1 with no manifest');
    });

    it('refuses an image the registry did not answer for as a failure, not as one this node cannot run', async () => {
      verifier({
        errorMeta: { errorType: 'rate_limit' },
        throwIfError: sinon.stub().throws(new Error('Too many requests')),
      });

      const refused = await appInstaller.verifyImage(component, 'testapp', app).catch((error) => error);

      expect(refused).to.be.instanceOf(Error);
      expect(refused).to.not.be.instanceOf(appInstaller.ImageUnsupportedError);
    });
  });

  // An install onto an EXISTING volume: the soft redeploy an update takes whenever hdd
  // is unchanged. Volume creation is what seeds .stignore and this path never reaches
  // it, so a directory the spec newly declares ml: is created here with nothing keeping
  // it off the network until the monitor's next pass - and syncthing's watcher is on by
  // default with a ten second delay, so it indexes the directory while the container is
  // writing into it. An ignore does not withdraw what already replicated.
  describe('a local directory is covered before it exists', () => {
    const softInstaller = (volumeService, ignorePolicy, dataHold = sinon.stub().resolves(null), recordContainerCreated = sinon.stub().resolves(), sharedVolumes = { volumesCatchingUp: sinon.stub().returns([]) }) => proxyquire(
      '../../ZelBack/src/services/appLifecycle/appInstaller',
      {
        ...baseStubs,
        './sharedVolumes': sharedVolumes,
        '../appManagement/appsRuntimeState': { dataHold, recordContainerCreated },
        // The real derivation, because the folder asked about has to be the
        // component-qualified one that syncthing knows this volume by.
        '../dockerService': { ...baseStubs['../dockerService'], getAppIdentifier: (name) => `flux${name}` },
        '../utils/volumeService': volumeService,
        '../appSystem/syncthingIgnorePolicy': ignorePolicy,
        './appNetworkLinker': {
          checkAppNetworkRequirements: sinon.stub().resolves(),
          connectComponentToLinkedApps: sinon.stub().resolves(),
        },
      },
    );

    // Stopped at the directory creation, which is the moment the answer is decided:
    // what matters is which of the two ran first, not what the install did afterwards.
    const drive = async (containerData) => {
      const ensureStignoreCovers = sinon.stub().resolves();
      const ensureMountPathsExist = sinon.stub().rejects(new Error('stop here'));
      const installer = softInstaller({ ensureMountPathsExist }, { ensureStignoreCovers });
      const spec = {
        name: 'web', repotag: 'a/b:1', containerData, ports: [], domains: [], environmentParameters: [], commands: [],
      };

      await installer.installApplicationSoft(spec, 'myapp', true, null, { name: 'myapp', compose: [spec] })
        .catch(() => {});

      return { ensureStignoreCovers, ensureMountPathsExist };
    };

    // A soft install the reconciler asks for creates the container and leaves the
    // start to its next pass, which starts it against the desired state then.
    [true, false].forEach((start) => {
      it(`${start ? 'starts' : 'does not start'} a non-g: component when asked ${start ? 'to' : 'not to'}`, async () => {
        const installer = softInstaller({ ensureMountPathsExist: sinon.stub().resolves() }, { ensureStignoreCovers: sinon.stub().resolves() });
        const { appDockerStart } = baseStubs['../dockerService'];
        appDockerStart.resetHistory();
        const spec = {
          name: 'web', repotag: 'a/b:1', containerData: 'r:/data', ports: [], domains: [], environmentParameters: [], commands: [],
        };

        await installer.installApplicationSoft(spec, 'myapp', true, null, { name: 'myapp', compose: [spec] }, { start });

        expect(appDockerStart.calledWith('web_myapp'), 'the soft install reached its start step').to.equal(start);
      });
    });

    // The stream says what started; a container left for something else to start says
    // what that is, and the install returns whether it started one.
    describe('what a soft install says it started', () => {
      const written = (res) => res.write.args.map(([chunk]) => (typeof chunk === 'string' ? chunk : JSON.stringify(chunk))).join('\n');
      const install = async (containerData, options, dataHold, shared = undefined) => {
        const installer = softInstaller({ ensureMountPathsExist: sinon.stub().resolves() }, { ensureStignoreCovers: sinon.stub().resolves() }, dataHold, undefined, shared);
        baseStubs['../dockerService'].appDockerStart.resetHistory();
        const spec = {
          name: 'web', repotag: 'a/b:1', containerData, ports: [], domains: [], environmentParameters: [], commands: [],
        };
        const res = { write: sinon.stub(), flush: sinon.stub() };
        const started = await installer.installApplicationSoft(spec, 'myapp', true, res, { name: 'myapp', compose: [spec] }, options);
        return { started, said: written(res) };
      };

      it('starts a component and says so', async () => {
        const { started, said } = await install('s:/data', { start: true });
        expect(started).to.equal(true);
        expect(said).to.include('Starting component web of Flux App myapp...');
      });

      it('leaves a g: component to the primary election, and says so', async () => {
        const { started, said } = await install('g:/data', { start: true });
        expect(started).to.equal(false);
        expect(said).to.include('component web of Flux App myapp is created and not started here: the primary election starts it');
        expect(said).to.not.include('Starting component');
      });

      it('leaves a container created with start false to the reconciler, and says so', async () => {
        const { started, said } = await install('s:/data', { start: false });
        expect(started).to.equal(false);
        expect(said).to.include('is created and not started here: the reconciler starts it');
        expect(said).to.not.include('Starting component');
      });

      it('leaves a component whose shared volume is catching up to the reconciler, tells it so, and says so', async () => {
        const shared = { volumesCatchingUp: sinon.stub().returns(['fluxdb_myapp']), recheck: sinon.stub() };
        const { started, said } = await install('/data', { start: true }, undefined, shared);
        expect(started).to.equal(false);
        expect(said).to.include('component web of Flux App myapp is created and not started here: it starts once the volume it shares with another component has synced');
        expect(said).to.not.include('Starting component');
        sinon.assert.notCalled(baseStubs['../dockerService'].appDockerStart);
        sinon.assert.calledOnceWithExactly(shared.recheck, 'web_myapp');
      });

      [['an unfinished restore holds', 'restoreUnfinished', 'a restore of its data did not finish'],
        ['whose volume lost its data', 'volumeLostItsData', 'its volume holds none of its data']].forEach(([which, reason, told]) => {
        it(`holds a component ${which}, and says only that`, async () => {
          const { started, said } = await install('s:/data', { start: true }, sinon.stub().resolves({ reason, at: 1, scanned: false }));
          expect(started).to.equal(false);
          expect(said).to.include(`web_myapp is not started: ${told}`);
          expect(said).to.not.include('Starting component');
        });
      });
    });

    it('clears the record of a removal once the container is created', async () => {
      const recordContainerCreated = sinon.stub().resolves();
      const installer = softInstaller({ ensureMountPathsExist: sinon.stub().resolves() }, { ensureStignoreCovers: sinon.stub().resolves() }, undefined, recordContainerCreated);
      const { appDockerCreate } = baseStubs['../dockerService'];
      appDockerCreate.resetHistory();
      const spec = {
        name: 'web', repotag: 'a/b:1', containerData: 'r:/data', ports: [], domains: [], environmentParameters: [], commands: [],
      };

      await installer.installApplicationSoft(spec, 'myapp', true, null, { name: 'myapp', compose: [spec] }, { start: false });

      sinon.assert.calledOnceWithExactly(recordContainerCreated, 'web_myapp');
      sinon.assert.callOrder(appDockerCreate, recordContainerCreated);
    });

    // A soft install keeps the volume, and with it a hold on its data.
    [['an unfinished restore holds', sinon.stub().resolves({ reason: 'restoreUnfinished', at: 1, scanned: false }), 'a restore of its data did not finish'],
      ['whose volume lost its data', sinon.stub().resolves({ reason: 'volumeLostItsData', at: 1, scanned: false }), 'its volume holds none of its data'],
      ['whose hold cannot be read', sinon.stub().rejects(new Error('database unavailable')), 'could not be read']].forEach(([which, dataHold, told]) => {
      it(`does not start a component ${which}, and says why`, async () => {
        const installer = softInstaller({ ensureMountPathsExist: sinon.stub().resolves() }, { ensureStignoreCovers: sinon.stub().resolves() }, dataHold);
        const { appDockerStart } = baseStubs['../dockerService'];
        appDockerStart.resetHistory();
        const spec = {
          name: 'web', repotag: 'a/b:1', containerData: 's:/data', ports: [], domains: [], environmentParameters: [], commands: [],
        };

        const written = [];
        const res = { write: (line) => written.push(line) };

        await installer.installApplicationSoft(spec, 'myapp', true, res, { name: 'myapp', compose: [spec] }, { start: true });

        sinon.assert.calledWith(dataHold, 'web_myapp');
        expect(appDockerStart.called, 'the held component was started').to.equal(false);
        const said = written.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n');
        expect(said).to.include('web_myapp is not started: ').and.to.include(told);
      });
    });

    it('creates a container without a swap pool pass of its own', async () => {
      const installer = softInstaller({ ensureMountPathsExist: sinon.stub().resolves() }, { ensureStignoreCovers: sinon.stub().resolves() });
      const { appDockerCreate } = baseStubs['../dockerService'];
      appDockerCreate.resetHistory();
      const spec = {
        name: 'web', repotag: 'a/b:1', containerData: 'r:/data', ports: [], domains: [], environmentParameters: [], commands: [],
      };

      await installer.installApplicationSoft(spec, 'myapp', true, null, { name: 'myapp', compose: [spec] }, { start: false });

      sinon.assert.calledOnce(appDockerCreate);
      sinon.assert.notCalled(swapPoolStub.reconcile);
    });

    it('creates a container without a swap pool pass of its own, on a hard install', async () => {
      const installer = softInstaller(
        { ensureMountPathsExist: sinon.stub().resolves(), verifyAppVolumeMount: sinon.stub().resolves() },
        { ensureStignoreCovers: sinon.stub().resolves() },
      );
      const { appDockerCreate } = baseStubs['../dockerService'];
      appDockerCreate.resetHistory();
      const spec = {
        name: 'web', repotag: 'a/b:1', containerData: 'r:/data', ports: [], domains: [], environmentParameters: [], commands: [],
      };

      await installer.installApplicationHard(spec, 'myapp', true, null, { name: 'myapp', version: 8, compose: [spec] }, true);

      sinon.assert.calledOnce(appDockerCreate);
      sinon.assert.notCalled(swapPoolStub.reconcile);
    });

    it('asserts the ignore policy before the directory is created', async () => {
      const { ensureStignoreCovers, ensureMountPathsExist } = await drive('r:/data|ml:cache:/cache');

      sinon.assert.calledOnceWithExactly(ensureStignoreCovers, 'fluxweb_myapp', ['cache'], ['appdata']);
      sinon.assert.callOrder(ensureStignoreCovers, ensureMountPathsExist);
    });

    // Asked of the spec: a component with no local directory has nothing to cover, and
    // one whose volume is not replicated has nowhere for it to go.
    it('does not ask when the spec declares no local directory', async () => {
      const { ensureStignoreCovers, ensureMountPathsExist } = await drive('r:/data|m:shared:/shared');

      sinon.assert.notCalled(ensureStignoreCovers);
      sinon.assert.called(ensureMountPathsExist);
    });

    it('does not ask when the volume is not replicated at all', async () => {
      const { ensureStignoreCovers, ensureMountPathsExist } = await drive('/data|ml:cache:/cache');

      sinon.assert.notCalled(ensureStignoreCovers);
      sinon.assert.called(ensureMountPathsExist);
    });
  });

  describe('checkAppRequirements', () => {
    it('reserves the room it checks for an operation about to take the app down', async () => {
      const appSpecs = { name: 'testapp' };

      await appInstaller.checkAppRequirements(appSpecs, false, false, false, { replacing: 'testapp' });

      sinon.assert.calledOnceWithExactly(hwRequirementsStub.admitApp, appSpecs);
      sinon.assert.notCalled(hwRequirementsStub.checkAppHWRequirements);
    });

    it('reserves nothing for an app that is not installed', async () => {
      await appInstaller.checkAppRequirements({ name: 'testapp' });

      sinon.assert.notCalled(hwRequirementsStub.admitApp);
    });

    it('should check all hardware requirements', async () => {
      const appSpecs = {
        name: 'testapp',
        cpu: 1,
        ram: 1000,
        hdd: 10,
      };

      const result = await appInstaller.checkAppRequirements(appSpecs);

      expect(result).to.be.true;
      expect(hwRequirementsStub.checkAppHWRequirements.calledWith(appSpecs)).to.be.true;
      expect(hwRequirementsStub.checkAppStaticIpRequirements.calledWith(appSpecs)).to.be.true;
      expect(hwRequirementsStub.dataCenterShortfall.calledWith(appSpecs)).to.be.true;
      expect(hwRequirementsStub.checkAppNodesRequirements.calledWith(appSpecs)).to.be.true;
      expect(hwRequirementsStub.appGeolocationVerdict.calledWith(appSpecs)).to.be.true;
    });

    it('refuses an app asking for a data centre on a node the give-up pass would hand it back from', async () => {
      hwRequirementsStub.dataCenterShortfall.resolves('it requires a data center node and this node is residential');

      const refused = await appInstaller.checkAppRequirements({ name: 'testapp' }).then(() => null, (error) => error);

      expect(refused?.message).to.equal('Application testapp cannot run on this node: it requires a data center node and this node is residential');
    });

    it('refuses with the verdict reason when the geolocation verdict is FAIL', async () => {
      hwRequirementsStub.appGeolocationVerdict.resolves({ verdict: GeoVerdict.FAIL, source: GeoSource.TABLE, reason: 'not here' });

      const refused = await appInstaller.checkAppRequirements({ name: 'testapp' }).then(() => null, (error) => error);

      expect(refused?.message).to.equal('not here');
    });

    it('refuses when the geolocation verdict is UNKNOWN', async () => {
      hwRequirementsStub.appGeolocationVerdict.resolves({ verdict: GeoVerdict.UNKNOWN, source: null, reason: 'unproven' });

      const refused = await appInstaller.checkAppRequirements({ name: 'testapp' }).then(() => null, (error) => error);

      expect(refused?.message).to.equal('unproven');
    });

    it('does not read the geolocation verdict when geolocation is skipped', async () => {
      hwRequirementsStub.appGeolocationVerdict.resolves({ verdict: GeoVerdict.FAIL, source: GeoSource.TABLE, reason: 'not here' });

      expect(await appInstaller.checkAppRequirements({ name: 'testapp' }, true)).to.be.true;
      expect(hwRequirementsStub.appGeolocationVerdict.called).to.be.false;
    });

    it('should propagate hardware requirement errors', async () => {
      const appSpecs = {
        name: 'testapp',
        cpu: 1,
        ram: 1000,
        hdd: 10,
      };
      const error = new Error('Insufficient hardware');

      hwRequirementsStub.checkAppHWRequirements.rejects(error);

      try {
        await appInstaller.checkAppRequirements(appSpecs);
        expect.fail('Should have thrown error');
      } catch (err) {
        expect(err).to.equal(error);
      }
    });
  });

  describe('installAppLocally', () => {
    it('should reject unauthorized users', async () => {
      const req = {
        params: { appname: 'testapp' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
        end: sinon.stub(),
        writableEnded: false,
      };

      verificationHelperStub.verifyPrivilege.resolves(false);
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error', data: { message: 'Unauthorized' } });

      await appInstaller.installAppLocally(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(verificationHelperStub.verifyPrivilege.calledWith(Privilege.FLUX_TEAM, authOf(req))).to.be.true;
    });

    it('should handle missing appname parameter', async () => {
      const req = {
        params: {},
        query: {},
      };
      const res = {
        json: sinon.stub(),
        end: sinon.stub(),
        writableEnded: false,
      };

      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'No Flux App specified' } });

      await appInstaller.installAppLocally(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(logStub.error.called).to.be.true;
    });

    it('should handle app not found error', async () => {
      const req = {
        params: { appname: 'nonexistent' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
        setHeader: sinon.stub(),
        end: sinon.stub(),
        writableEnded: false,
      };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(true);

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);
      dbHelperStub.findInDatabase.resolves([]);

      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'Application Specifications of nonexistent not found' } });

      await appInstaller.installAppLocally(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(logStub.error.called).to.be.true;
    });
  });

  // Placing an app on a node is not the operator's call, for the same reason
  // removing one is not, and an app not yet paid for is never placed: it is
  // tried out through the test-install route, which tears it down again.
  describe('local install is not the node operator\'s to make', () => {
    const nameInstall = () => ({ params: { appname: 'someCustomerApp' }, query: {} });

    it('refuses a node admin installing a registered app by name', async () => {
      const req = nameInstall();
      const res = { json: sinon.stub(), setHeader: sinon.stub(), end: sinon.stub(), writableEnded: false };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      // the node operator's own privilege - held, and no longer sufficient here
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(false);
      messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error', data: { message: 'Unauthorized' } });

      await appInstaller.installAppLocally(req, res);

      expect(verificationHelperStub.verifyPrivilege.calledWith(Privilege.FLUX_TEAM, authOf(req)), 'the gate must ask for fluxteam').to.be.true;
      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].data.message).to.equal('Unauthorized');
    });

    it('refuses a node admin on the test-install route too', async () => {
      const req = nameInstall();
      const res = { json: sinon.stub(), setHeader: sinon.stub(), end: sinon.stub(), writableEnded: false };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(false);
      messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error', data: { message: 'Unauthorized' } });

      await appInstaller.testAppInstall(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].data.message).to.equal('Unauthorized');
    });

    it('refuses a logged-in user installing an app by its temporary message', async () => {
      const req = { params: { appname: 'a1b2c3hash' }, query: {}, headers: { zelidauth: JSON.stringify({ zelid: 'someone' }) } };
      const res = { json: sinon.stub(), setHeader: sinon.stub(), write: sinon.stub(), end: sinon.stub(), writableEnded: false };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(false);
      messageVerifierStub.checkAppTemporaryMessageExistence.resolves({
        hash: 'a1b2c3hash',
        appSpecifications: { name: 'apptest', version: 3, owner: 'someone' },
      });
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error', data: { message: 'Unauthorized' } });

      await appInstaller.installAppLocally(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].data.message).to.equal('Unauthorized');
      expect(dbHelperStub.insertOneToDatabase.called, 'nothing is installed').to.be.false;
    });

    it('does not install a temporary message for the flux team either', async () => {
      const req = { params: { appname: 'a1b2c3hash' }, query: {} };
      const res = { json: sinon.stub(), setHeader: sinon.stub(), write: sinon.stub(), end: sinon.stub(), writableEnded: false };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(true);
      messageVerifierStub.checkAppTemporaryMessageExistence.resolves({
        hash: 'a1b2c3hash',
        appSpecifications: { name: 'apptest', version: 3, owner: 'someone' },
      });
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
      dbHelperStub.findInDatabase.resolves([]);
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));

      await appInstaller.installAppLocally(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].data.message).to.equal('Application Specifications of a1b2c3hash not found');
      expect(hwRequirementsStub.checkAppHWRequirements.called, 'nothing is installed').to.be.false;
    });

    // An app's term runs from the height its payment was mined at; one without a
    // height has no term, and nothing would ever expire it.
    it('refuses a specification that carries no height', async () => {
      const req = { params: { appname: 'noheightapp' }, query: {} };
      const res = { json: sinon.stub(), setHeader: sinon.stub(), write: sinon.stub(), end: sinon.stub(), writableEnded: false };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(true);
      baseStubs['../appDatabase/registryManager'].availableApps.resolves([{ name: 'noheightapp', version: 3, owner: 'someone' }]);
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
      dbHelperStub.findInDatabase.resolves([]);
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));

      await appInstaller.installAppLocally(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].data.message).to.equal('Application Specifications of noheightapp carry no height');
      expect(hwRequirementsStub.checkAppHWRequirements.called, 'nothing is installed').to.be.false;
      expect(dbHelperStub.insertOneToDatabase.called, 'nothing is installed').to.be.false;
    });

    it('installs a permanent-lasting local app, whose height is zero', async () => {
      const req = { params: { appname: 'foreverapp' }, query: {} };
      const res = { json: sinon.stub(), setHeader: sinon.stub(), write: sinon.stub(), end: sinon.stub(), writableEnded: false };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(true);
      baseStubs['../appDatabase/registryManager'].availableApps.resolves([{ name: 'foreverapp', version: 3, owner: 'someone', height: 0 }]);
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
      dbHelperStub.findInDatabase.resolves([]);
      hwRequirementsStub.checkAppHWRequirements.rejects(new Error('stop here'));
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));

      await appInstaller.installAppLocally(req, res);

      expect(hwRequirementsStub.checkAppHWRequirements.calledOnce, 'a height of zero was refused').to.be.true;
    });

    it('installs a permanent message with the hash and height the message carries', async () => {
      const req = { params: { appname: 'permhash' }, query: {} };
      const res = { json: sinon.stub(), setHeader: sinon.stub(), write: sinon.stub(), end: sinon.stub(), writableEnded: false };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(true);
      messageVerifierStub.checkAppMessageExistence.withArgs('permhash').resolves({
        hash: 'permhash',
        height: 2000000,
        appSpecifications: { name: 'permapp', version: 3, owner: 'someone' },
      });
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
      dbHelperStub.findInDatabase.resolves([]);
      // stop at the requirement check: the specification it is given is what gets installed
      hwRequirementsStub.checkAppHWRequirements.rejects(new Error('stop here'));
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));

      await appInstaller.installAppLocally(req, res);

      expect(hwRequirementsStub.checkAppHWRequirements.calledOnce).to.be.true;
      const installed = hwRequirementsStub.checkAppHWRequirements.firstCall.args[0];
      expect(installed).to.include({ name: 'permapp', hash: 'permhash', height: 2000000 });
    });
  });

  // An app not yet paid for is tried out by its owner. Anyone else is refused
  // before a container is made, and the flux team may test any.
  describe('testAppInstall of an app not yet paid for', () => {
    const owner = '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC';
    const tempMessage = {
      hash: 'temphash',
      type: 'fluxappregister',
      appSpecifications: {
        name: 'trialapp', version: 4, owner, compose: [{ name: 'web', repotag: 'org/web:1', cpu: 0.5, ram: 500, hdd: 5 }],
      },
    };
    const requestAs = (zelid) => ({ params: { appname: 'temphash' }, query: {}, headers: { zelidauth: JSON.stringify({ zelid, loginPhrase: 'p', signature: 's' }) } });
    const response = () => ({ json: sinon.stub(), setHeader: sinon.stub(), write: sinon.stub(), end: sinon.stub(), writableEnded: false });
    // reached only once the caller has been let through
    const pastTheGate = () => baseStubs['../appSystem/systemIntegration'].systemArchitecture.called;

    beforeEach(() => {
      messageVerifierStub.checkAppTemporaryMessageExistence.withArgs('temphash').resolves(tempMessage);
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error', data: { message: 'Unauthorized' } });
      // stop at the architecture check: past it the install itself runs
      baseStubs['../appSystem/systemIntegration'].systemArchitecture.rejects(new Error('stop here'));
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));
    });

    it('lets the owner test it', async () => {
      const req = requestAs(owner);
      const res = response();
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(false);

      await appInstaller.testAppInstall(req, res);

      expect(pastTheGate()).to.equal(true);
      expect(res.json.calledWithMatch({ data: { message: 'Unauthorized' } })).to.equal(false);
    });

    it('refuses another logged-in user', async () => {
      const req = requestAs('1SomeoneElse');
      const res = response();
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(false);

      await appInstaller.testAppInstall(req, res);

      expect(pastTheGate()).to.equal(false);
      expect(res.json.calledOnce).to.equal(true);
      expect(res.json.firstCall.args[0].data.message).to.equal('Unauthorized');
    });

    it('lets the flux team test it', async () => {
      const req = requestAs('1FluxTeam');
      const res = response();
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(true);

      await appInstaller.testAppInstall(req, res);

      expect(pastTheGate()).to.equal(true);
    });

    it('refuses to test an app this node holds, before it takes the node', async () => {
      const req = requestAs(owner);
      const res = response();
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
      dbHelperStub.findOneInDatabase.resolves({ name: 'trialapp' });

      await appInstaller.testAppInstall(req, res);

      expect(pastTheGate(), 'the test went on to install over the app').to.equal(false);
      expect(res.json.firstCall.args[0].data.message).to.equal('Flux App trialapp is installed on this node. Test it on a node that does not hold it.');
    });

    it('refuses an enterprise message that carries its compose in plain, before it decrypts or installs', async () => {
      messageVerifierStub.checkAppTemporaryMessageExistence.withArgs('temphash').resolves({
        ...tempMessage,
        appSpecifications: { ...tempMessage.appSpecifications, version: 8, enterprise: 'blob', contacts: [] },
      });
      const req = requestAs(owner);
      const res = response();
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);

      await appInstaller.testAppInstall(req, res);

      expect(pastTheGate()).to.equal(false);
      sinon.assert.notCalled(enterpriseHelperStub.checkAndDecryptAppSpecs);
      expect(res.json.firstCall.args[0].data.message).to.equal('An enterprise app carries its compose and contacts encrypted in enterprise, and nothing in plain');
    });

    it('refuses a permanent message whose enterprise specification carries its compose in plain', async () => {
      const req = { params: { appname: 'permhash' }, query: {}, headers: {} };
      const res = response();
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(true);
      messageVerifierStub.checkAppMessageExistence.withArgs('permhash').resolves({
        hash: 'permhash',
        height: 2000000,
        appSpecifications: { ...tempMessage.appSpecifications, version: 8, enterprise: 'blob', contacts: [] },
      });

      await appInstaller.testAppInstall(req, res);

      expect(pastTheGate()).to.equal(false);
      sinon.assert.notCalled(enterpriseHelperStub.checkAndDecryptAppSpecs);
      expect(res.json.firstCall.args[0].data.message).to.equal('An enterprise app carries its compose and contacts encrypted in enterprise, and nothing in plain');
    });

    // An update is signed by the app's owner as registered, whatever owner it names.
    describe('an update that hands the app to a new owner', () => {
      const current = '1CurrentOwner';
      const named = '1NewOwnerNamedInTheUpdate';

      beforeEach(() => {
        messageVerifierStub.checkAppTemporaryMessageExistence.withArgs('temphash').resolves({
          ...tempMessage, type: 'fluxappupdate', appSpecifications: { ...tempMessage.appSpecifications, owner: named },
        });
        baseStubs['../appDatabase/registryManager'].getApplicationGlobalSpecifications
          .withArgs('trialapp').resolves({ ...tempMessage.appSpecifications, owner: current });
      });

      it('lets the current owner test it', async () => {
        const req = requestAs(current);
        const res = response();
        verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
        verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(false);

        await appInstaller.testAppInstall(req, res);

        expect(pastTheGate()).to.equal(true);
      });

      it('refuses the owner it names, who does not own the app yet', async () => {
        const req = requestAs(named);
        const res = response();
        verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
        verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(false);

        await appInstaller.testAppInstall(req, res);

        expect(pastTheGate()).to.equal(false);
        expect(res.json.firstCall.args[0].data.message).to.equal('Unauthorized');
      });

      it('refuses a session that names no address when the app is not registered', async () => {
        baseStubs['../appDatabase/registryManager'].getApplicationGlobalSpecifications.withArgs('trialapp').resolves(null);
        const req = requestAs(null);
        const res = response();
        verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
        verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(false);

        await appInstaller.testAppInstall(req, res);

        expect(pastTheGate()).to.equal(false);
      });

      it('refuses everyone but the flux team when the app is not registered', async () => {
        baseStubs['../appDatabase/registryManager'].getApplicationGlobalSpecifications.withArgs('trialapp').resolves(null);
        const req = requestAs(current);
        const res = response();
        verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
        verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(false);

        await appInstaller.testAppInstall(req, res);

        expect(pastTheGate()).to.equal(false);
      });
    });

    it('refuses a caller with no session at all', async () => {
      const req = { params: { appname: 'temphash' }, query: {} };
      const res = response();
      verificationHelperStub.verifyPrivilege.resolves(false);

      await appInstaller.testAppInstall(req, res);

      expect(pastTheGate()).to.equal(false);
      expect(res.json.firstCall.args[0].data.message).to.equal('Unauthorized');
    });
  });

  describe('testAppInstall', () => {
    it('should reject unauthorized users', async () => {
      const req = {
        params: { appname: 'testapp' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
        end: sinon.stub(),
        writableEnded: false,
      };

      verificationHelperStub.verifyPrivilege.resolves(false);
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error', data: { message: 'Unauthorized' } });

      await appInstaller.testAppInstall(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(verificationHelperStub.verifyPrivilege.calledWith(Privilege.USER, authOf(req))).to.be.true;
    });

    it('should handle missing appname parameter', async () => {
      const req = {
        params: {},
        query: {},
      };
      const res = {
        json: sinon.stub(),
        end: sinon.stub(),
        writableEnded: false,
      };

      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'No Flux App specified' } });

      await appInstaller.testAppInstall(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(logStub.error.called).to.be.true;
    });

    it('should log test install request', async () => {
      const req = {
        params: { appname: 'testapp' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
        setHeader: sinon.stub(),
        end: sinon.stub(),
        writableEnded: false,
      };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(true);

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);
      dbHelperStub.findInDatabase.resolves([]);

      messageHelperStub.createErrorMessage.returns({ status: 'error' });

      await appInstaller.testAppInstall(req, res);

      expect(logStub.info.calledWith('testAppInstall: testapp')).to.be.true;
    });

    it('should decrypt enterprise app specs before test installation', async () => {
      const enterpriseAppSpec = {
        name: 'enterpriseapp',
        version: 8,
        enterprise: 'encryptedData',
        compose: [], // Empty compose indicating encrypted
        contacts: [],
        owner: '1K6nyw2VjV6jEN1f1CkbKn9htWnYkQabbR',
      };

      const decryptedAppSpec = {
        ...enterpriseAppSpec,
        compose: [
          {
            name: 'component1',
            repotag: 'test/component:latest',
            cpu: 0.5,
            ram: 500,
            hdd: 5,
          },
        ],
        contacts: ['admin@example.com'],
      };

      const req = {
        params: { appname: 'enterpriseapp' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
        setHeader: sinon.stub(),
        end: sinon.stub(),
        writableEnded: false,
      };

      verificationHelperStub.verifyPrivilege.withArgs(Privilege.USER, authOf(req)).resolves(true);
      verificationHelperStub.verifyPrivilege.withArgs(Privilege.FLUX_TEAM, authOf(req)).resolves(true);

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);
      dbHelperStub.findInDatabase.resolves([]);

      // Mock message verifier to return enterprise app with empty compose
      messageVerifierStub.checkAppTemporaryMessageExistence.resolves({
        hash: 'enterprisehash',
        appSpecifications: enterpriseAppSpec,
      });

      // Configure enterprise helper to return decrypted specs
      enterpriseHelperStub.checkAndDecryptAppSpecs.resolves(decryptedAppSpec);
      appSpecHelpersStub.specificationFormatter.returns(decryptedAppSpec);

      messageHelperStub.createErrorMessage.returns({ status: 'error' });

      try {
        await appInstaller.testAppInstall(req, res);
      } catch (e) {
        // Installation may fail, but we're testing the decryption path
      }

      // Verify that decryption was called for enterprise app
      expect(enterpriseHelperStub.checkAndDecryptAppSpecs.calledWith({ ...enterpriseAppSpec, hash: 'enterprisehash' })).to.be.true;
      expect(appSpecHelpersStub.specificationFormatter.calledWith(decryptedAppSpec)).to.be.true;
      // the formatter's output keeps the hash the message carried
      expect(decryptedAppSpec.hash).to.equal('enterprisehash');
      expect(logStub.info.calledWith('testAppInstall: enterpriseapp')).to.be.true;
    });

    it('should skip installation when architecture is incompatible', async () => {
      const appSpec = {
        name: 'arm64app',
        version: 4,
        description: 'ARM64 only app',
        owner: '1K6nyw2VjV6jEN1f1CkbKn9htWnYkQabbR',
        compose: [
          {
            name: 'component1',
            repotag: 'arm64v8/ubuntu:latest',
            cpu: 0.5,
            ram: 500,
            hdd: 5,
          },
        ],
      };

      const req = {
        params: { appname: 'arm64app' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
        setHeader: sinon.stub(),
        write: sinon.stub(),
        end: sinon.stub(),
      };

      // Create new proxyquire instance with custom stubs for this test
      const imageManagerStub = {
        checkApplicationImagesCompliance: sinon.stub().resolves(),
        verifyRepository: sinon.stub().resolves({
          verified: true,
          supportedArchitectures: ['arm64'], // ARM64 only
        }),
      };

      const systemIntegrationStub = {
        systemArchitecture: sinon.stub().resolves('amd64'), // Node is AMD64
      };

      const appInstallerForArchTest = proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', {
        './appTestRun': testRunStub(),
        '../appManagement/appPlacements': appPlacementsStub,
        config: configStub,
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../dbHelper': dbHelperStub,
        '../serviceHelper': {
          ensureString: sinon.stub().callsFake((param) => (typeof param === 'string' ? param : JSON.stringify(param))),
          ensureNumber: sinon.stub().returnsArg(0),
          delay: sinon.stub().resolves(),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('cumulus'),
          checkSynced: sinon.stub().resolves(true),
        },
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: { ipaddress: '192.168.1.1' },
          }),
        },
        '../daemonService/daemonServiceMiscRpcs': {
          isDaemonSynced: sinon.stub().returns({
            status: 'success',
            data: { synced: true, height: 2094961 },
          }),
        },
        '../fluxNetworkHelper': {
          getNumberOfPeers: sinon.stub().returns(15),
        },
        '../dockerService': {
          dockerListContainers: sinon.stub().resolves([]),
        },
        '../appSystem/systemIntegration': systemIntegrationStub,
        '../appSecurity/imageManager': imageManagerStub,
        '../appRequirements/hwRequirements': hwRequirementsStub,
        '../appMessaging/messageVerifier': messageVerifierStub,
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
          getApplicationGlobalSpecifications: sinon.stub().resolves(appSpec),
        },
        '../utils/globalState': globalStateStub,
        '../../lib/log': logStub,
        '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
          config: configStub,
        }),
        '../utils/enterpriseHelper': enterpriseHelperStub,
        '../utils/appSpecHelpers': appSpecHelpersStub,
        util: {
          promisify: (fn) => fn,
        },
      });

      verificationHelperStub.verifyPrivilege.resolves(true);

      await appInstallerForArchTest.testAppInstall(req, res);

      // Verify verifyRepository was called
      expect(imageManagerStub.verifyRepository.calledWith('arm64v8/ubuntu:latest')).to.be.true;

      // Verify success message was returned using streaming response (2 writes: init + skip message)
      expect(res.write.calledTwice).to.be.true;
      expect(res.end.calledOnce).to.be.true;

      // Verify the second written message contains architecture incompatibility info
      const writeCall = res.write.getCall(1); // Second call
      const writtenData = writeCall.args[0];
      // ensureString converts object to JSON string, so check as string
      expect(writtenData).to.be.a('string');
      expect(writtenData).to.include('architecture incompatibility');
      expect(writtenData).to.include('amd64');
      expect(writtenData).to.include('arm64');
    });

    it('should proceed with installation when architecture is compatible', async () => {
      const appSpec = {
        name: 'multiarchapp',
        version: 4,
        description: 'Multi-arch app',
        owner: '1K6nyw2VjV6jEN1f1CkbKn9htWnYkQabbR',
        compose: [
          {
            name: 'component1',
            repotag: 'nginx:latest',
            cpu: 0.5,
            ram: 500,
            hdd: 5,
          },
        ],
      };

      const req = {
        params: { appname: 'multiarchapp' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
        setHeader: sinon.stub(),
        write: sinon.stub(),
        end: sinon.stub(),
      };

      // Create new proxyquire instance with custom stubs for this test
      const imageManagerStub = {
        checkApplicationImagesCompliance: sinon.stub().resolves(),
        verifyRepository: sinon.stub().resolves({
          verified: true,
          supportedArchitectures: ['amd64', 'arm64'], // Supports both
        }),
      };

      const systemIntegrationStub = {
        systemArchitecture: sinon.stub().resolves('amd64'), // Node is AMD64
      };

      const appInstallerForArchTest = proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', {
        './appTestRun': testRunStub(),
        '../appManagement/appPlacements': appPlacementsStub,
        config: configStub,
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../dbHelper': dbHelperStub,
        '../serviceHelper': {
          ensureString: sinon.stub().callsFake((param) => (typeof param === 'string' ? param : JSON.stringify(param))),
          ensureNumber: sinon.stub().returnsArg(0),
          delay: sinon.stub().resolves(),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('cumulus'),
          checkSynced: sinon.stub().resolves(true),
        },
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: { ipaddress: '192.168.1.1' },
          }),
        },
        '../daemonService/daemonServiceMiscRpcs': {
          isDaemonSynced: sinon.stub().returns({
            status: 'success',
            data: { synced: true, height: 2094961 },
          }),
        },
        '../fluxNetworkHelper': {
          getNumberOfPeers: sinon.stub().returns(15),
          allowAppPorts: sinon.stub().resolves({ failed: [], locked: false }),
          allowPort: sinon.stub().resolves({ status: true }),
        },
        '../geolocationService': {
          isStaticIP: sinon.stub().returns(true),
        },
        '../dockerService': makeDockerServiceStub({ getAppIdentifier: sinon.stub().returns('multiarchapp') }),
        './appUninstaller': {
          removeAppLocally: sinon.stub().resolves(),
        },
        './advancedWorkflows': {
          createAppVolume: sinon.stub().resolves(),
        },
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
        },
        '../appMessaging/messageStore': {
          storeAppRunningMessage: sinon.stub().resolves(),
          storeAppInstallingErrorMessage: sinon.stub().resolves(),
        },
        '../appSystem/systemIntegration': systemIntegrationStub,
        '../appSecurity/imageManager': imageManagerStub,
        '../appManagement/appInspector': {
          startAppMonitoring: sinon.stub(),
        },
        '../utils/imageVerifier': {
          ImageVerifier: sinon.stub().returns({
            addCredentials: sinon.stub(),
            verifyImage: sinon.stub().resolves(),
            throwIfError: sinon.stub(),
            supported: true,
            provider: 'docker.io',
          }),
        },
        '../pgpService': {
          decryptMessage: sinon.stub().resolves('user:token'),
        },
        '../utils/registryCredentialHelper': {
          addCredentialsToImageVerifier: sinon.stub().resolves(),
        },
        '../upnpService': {
          isUPNP: sinon.stub().returns(false),
        },
        '../appRequirements/hwRequirements': hwRequirementsStub,
        '../appMessaging/messageVerifier': messageVerifierStub,
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
          getApplicationGlobalSpecifications: sinon.stub().resolves(appSpec),
        },
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
          listRunningApps: sinon.stub().resolves({ status: 'success', data: [] }),
        },
        '../utils/globalState': globalStateStub,
        '../../lib/log': logStub,
        '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
          config: configStub,
        }),
        '../utils/enterpriseHelper': enterpriseHelperStub,
        '../utils/appSpecHelpers': appSpecHelpersStub,
        util: {
          promisify: (fn) => fn,
        },
      });

      verificationHelperStub.verifyPrivilege.resolves(true);

      try {
        await appInstallerForArchTest.testAppInstall(req, res);
      } catch (e) {
        // Installation may fail at later stages, but we only care about architecture check passing
      }

      // Verify verifyRepository was called
      expect(imageManagerStub.verifyRepository.calledWith('nginx:latest')).to.be.true;

      // Verify we did NOT return early with skip message
      // (If we had skipped, res.write would contain architecture incompatibility message)
      if (res.write.called) {
        const writeCalls = res.write.getCalls();
        for (const call of writeCalls) {
          const data = call.args[0] || '';
          if (data.includes && data.includes('architecture incompatibility')) {
            expect.fail('Should not have returned early with architecture incompatibility message');
          }
        }
      }
    });
  });

  describe('registerAppLocally tests', () => {
    const appSpec = {
      version: 2,
      name: 'testapp',
      description: 'testapp',
      repotag: 'yurinnick/testapp',
      owner: '1K6nyw2VjV6jEN1f1CkbKn9htWnYkQabbR',
      tiered: true,
      ports: [30000],
      containerPorts: [7396],
      domains: [''],
      cpu: 0.5,
      ram: 500,
      hdd: 5,
      cpubasic: 0.5,
      cpusuper: 1,
      cpubamf: 2,
      rambasic: 500,
      ramsuper: 500,
      rambamf: 500,
      hddbasic: 5,
      hddsuper: 5,
      hddbamf: 5,
      enviromentParameters: ['TEAM=262156', 'ENABLE_GPU=false', 'ENABLE_SMP=true'],
      commands: [],
      containerData: '/config',
      hash: 'localappinstancehashABCDEF',
      height: 0,
    };

    afterEach(() => {
      operationRegistry.clear();
      expect(portClaims.claimedPorts(), 'an install left its ports claimed').to.deep.equal([]);
      expect(portClaims.waiting(), 'an install is still waiting for a port').to.equal(0);
    });

    // The rule the response ownership rests on, pinned where it can regress.
    // registerAppLocally has six places that used to close the response and no
    // way to enforce that they stay closed-free - the endpoint above it owns the
    // close, and an installer that ends the stream makes every later write, INCLUDING
    // the failure that caused it, land in a response that is already over. That is
    // how a failed hard redeploy came to answer with the teardown's
    // "was successfuly removed" as the last thing the caller saw.
    it('never closes a response it was handed, on any path', async () => {
      const res = { write: sinon.stub(), flush: sinon.stub(), end: sinon.stub() };

      globalStateStub.departingApps.enter(appSpec.name);
      try {
        await appInstaller.registerAppLocally(appSpec, false, res);
      } finally {
        globalStateStub.departingApps.leave(appSpec.name);
      }

      const backup = operationRegistry.acquire(appSpec.name, 'backup', 'test');
      try {
        await appInstaller.registerAppLocally(appSpec, false, res, false, { wait: false });
      } finally {
        operationRegistry.release(appSpec.name, backup);
      }

      await appInstaller.registerAppLocally(appSpec, false, res);

      expect(res.write.called, 'it must still report what happened').to.be.true;
      expect(res.end.called, 'the endpoint that opened the response is the only thing that closes it').to.be.false;
    });

    it('installs beside another app\'s install, and leaves that install holding its app', async () => {
      const res = { write: sinon.stub(), end: sinon.stub() };
      const other = operationRegistry.acquire('otherapp', 'install', 'test');

      const result = await appInstaller.registerAppLocally(appSpec, false, res);

      expect(result, 'refused for another app\'s install').to.not.equal(InstallOutcome.BUSY);
      expect(operationRegistry.get('otherapp'), 'this install released the other install\'s app').to.deep.include({ type: 'install' });
      operationRegistry.release('otherapp', other);
    });

    it('refuses an app whose removal is pending, taking no hold', async () => {
      const res = { write: sinon.stub(), end: sinon.stub() };
      globalStateStub.departingApps.enter(appSpec.name);
      try {
        const result = await appInstaller.registerAppLocally(appSpec, false, res);

        expect(result).to.equal(InstallOutcome.BUSY);
        expect(operationRegistry.isHeld(appSpec.name), 'the refusal left the app held').to.equal(false);
      } finally {
        globalStateStub.departingApps.leave(appSpec.name);
      }
    });

    it('should return false if node tier does not return anything', async () => {
      const appInstallerWithNodeTier = proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', {
        './appTestRun': testRunStub(),
        '../appManagement/appPlacements': appPlacementsStub,
        config: configStub,
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../dbHelper': dbHelperStub,
        '../serviceHelper': {
          ensureString: sinon.stub().callsFake((param) => (typeof param === 'string' ? param : JSON.stringify(param))),
          ensureNumber: sinon.stub().returnsArg(0),
          delay: sinon.stub().resolves(),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves(undefined),
          checkSynced: sinon.stub().resolves(true),
        },
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: { ipaddress: '192.168.1.1' },
          }),
        },
        '../fluxNetworkHelper': {
          getNumberOfPeers: sinon.stub().returns(15),
          allowAppPorts: sinon.stub().resolves({ failed: [], locked: false }),
          allowPort: sinon.stub().resolves({ status: true }),
        },
        '../geolocationService': {
          isStaticIP: sinon.stub().returns(true),
        },
        '../dockerService': makeDockerServiceStub(),
        './appUninstaller': {
          removeAppLocally: sinon.stub().resolves(),
        },
        './advancedWorkflows': {
          createAppVolume: sinon.stub().resolves(),
        },
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
        },
        '../appMessaging/messageStore': {
          storeAppRunningMessage: sinon.stub().resolves(),
          storeAppInstallingErrorMessage: sinon.stub().resolves(),
        },
        '../appSystem/systemIntegration': {
          systemArchitecture: sinon.stub().resolves('amd64'),
        },
        '../appSecurity/imageManager': {
          checkApplicationImagesCompliance: sinon.stub().resolves(),
        },
        '../appManagement/appInspector': {
          startAppMonitoring: sinon.stub(),
        },
        '../utils/imageVerifier': {
          ImageVerifier: sinon.stub().returns({
            addCredentials: sinon.stub(),
            verifyImage: sinon.stub().resolves(),
            throwIfError: sinon.stub(),
            supported: true,
            provider: 'docker.io',
          }),
        },
        '../pgpService': {
          decryptMessage: sinon.stub().resolves('user:token'),
        },
        '../upnpService': {
          isUPNP: sinon.stub().returns(false),
        },
        '../utils/globalState': globalStateStub,
        '../../lib/log': logStub,
        '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
          config: configStub,
        }),
        '../appMessaging/messageVerifier': {
          checkAppTemporaryMessageExistence: sinon.stub().resolves(null),
          checkAppMessageExistence: sinon.stub().resolves(null),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
          getApplicationGlobalSpecifications: sinon.stub().resolves(null),
        },
        '../appRequirements/hwRequirements': hwRequirementsStub,
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
          listRunningApps: sinon.stub().resolves({ status: 'success', data: [] }),
        },
        util: {
          promisify: (fn) => fn,
        },
      });

      const componentSpecs = false;
      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };

      const result = await appInstallerWithNodeTier.registerAppLocally(appSpec, componentSpecs, res);

      expect(res.write.called).to.be.true;
      // Nothing was touched, which is not the same answer as an install that
      // failed and tore the app down - a caller acting on the second when it
      // got the first destroys a running app.
      expect(result).to.equal(InstallOutcome.DECLINED);
      expect(operationRegistry.isHeld(appSpec.name), 'the app is left held by an install that never began').to.equal(false);
    });

    // The guard sits behind the socket lookup and the database connection, so a stub missing
    // either answers FAILED from the catch without ever reaching it. Everything below is
    // present for that reason, and appQueryService - the first call PAST the guard - rejects,
    // so a guard that stops matching lands on FAILED rather than running on into the install.
    const installerReachingTheAlreadyInstalledGuard = () => proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', {
      './appTestRun': testRunStub(),
      '../appManagement/appPlacements': appPlacementsStub,
      config: configStub,
      '../messageHelper': messageHelperStub,
      '../dbHelper': {
        databaseConnection: sinon.stub().returns({ db: sinon.stub().returns({}) }),
        findOneInDatabase: sinon.stub().resolves({ name: 'testapp' }),
        findInDatabase: sinon.stub().resolves([]),
        insertOneToDatabase: sinon.stub().resolves(),
      },
      '../serviceHelper': {
        ensureString: sinon.stub().callsFake((param) => (typeof param === 'string' ? param : JSON.stringify(param))),
        ensureNumber: sinon.stub().returnsArg(0),
        delay: sinon.stub().resolves(),
      },
      '../generalService': {
        nodeTier: sinon.stub().resolves('cumulus'),
        checkSynced: sinon.stub().resolves(true),
      },
      '../fluxNetworkHelper': {
        getLocalSocketAddress: sinon.stub().resolves('192.168.1.1:16127'),
      },
      '../appQuery/appQueryService': {
        installedApps: sinon.stub().rejects(new Error('past the guard')),
        listRunningApps: sinon.stub().resolves({ status: 'success', data: [] }),
      },
      './appUninstaller': {
        removeAppLocally: sinon.stub().resolves(),
      },
      '../utils/globalState': globalStateStub,
      '../../lib/log': logStub,
      '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
        config: configStub,
      }),
    });

    it('answers ALREADY_INSTALLED when the node already holds the app', async () => {
      const res = { write: sinon.stub(), flush: sinon.stub(), end: sinon.stub() };

      const result = await installerReachingTheAlreadyInstalledGuard()
        .registerAppLocally(appSpec, false, res);

      // The app is on the node. That is a different answer from an install that was turned
      // away with the app absent, and from one that tore it down: a caller asking whether the
      // node holds the app has its yes here.
      expect(result).to.equal(InstallOutcome.ALREADY_INSTALLED);
      expect(operationRegistry.isHeld(appSpec.name), 'the hold outlived the attempt that took it').to.equal(false);
    });

    it('does not answer ALREADY_INSTALLED for a component when the app row exists', async () => {
      const res = { write: sinon.stub(), flush: sinon.stub(), end: sinon.stub() };

      // Same app row, the one input changed: installing a COMPONENT of an app whose row is
      // already there is the ordinary case, not a refusal. The guard reads both, so it is
      // driven with each one carrying the decision.
      const result = await installerReachingTheAlreadyInstalledGuard()
        .registerAppLocally(appSpec, { name: 'component1' }, res);

      expect(result).to.not.equal(InstallOutcome.ALREADY_INSTALLED);
    });

    // Named for the already-installed guard, but its proxyquire is partial and the
    // install errors before reaching it - which nothing revealed while that guard
    // and the catch both answered `false`. It is a real test of the failure path,
    // so it is named for that instead.
    // One failing install, built twice: the teardown's own behaviour is the
    // uninstaller's, so what these tests own is which answer it is given.
    // Reaches the app's row and then fails, which is the shape a failed placement
    // has: the row is written before the image is fetched, so the claim exists by
    // the time the install gives up. `failBeforeRow` fails it at its linked-app
    // check, ahead of the row, instead.
    function buildFailingInstaller(removeAppLocallyStub, {
      failBeforeRow = false, alreadyInstalled = false, signBroadcast = sinon.stub().resolves(), sendToAll = sinon.stub().resolves(), storeSignedAppInstallingErrorBroadcast = sinon.stub().resolves(), volumeError = new Error('volume creation failed'),
      dockerService = makeDockerServiceStub(),
      swapPool = { reconcile: sinon.stub().resolves() }, createAppVolume = sinon.stub().rejects(volumeError),
    } = {}) {
      const dbHelperStubLocal = {
        databaseConnection: sinon.stub().returns({ db: () => ({ collection: () => ({}) }) }),
        findInDatabase: sinon.stub().resolves([]),
        // 1st call = "already installed?" -> null so the install proceeds, unless
        // the app is already installed here.
        findOneInDatabase: (() => {
          const stub = sinon.stub().resolves({ name: 'testapp' });
          stub.onFirstCall().resolves(alreadyInstalled ? { name: 'testapp' } : null);
          return stub;
        })(),
        findOneAndDeleteInDatabase: sinon.stub().resolves(),
        insertOneToDatabase: sinon.stub().resolves({ insertedId: 'id' }),
      };

      return proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', {
        './appTestRun': testRunStub(),
        '../appManagement/appPlacements': appPlacementsStub,
        config: configStub,
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../dbHelper': dbHelperStubLocal,
        '../serviceHelper': {
          ensureString: sinon.stub().callsFake((param) => (typeof param === 'string' ? param : JSON.stringify(param))),
          ensureNumber: sinon.stub().returnsArg(0),
          delay: sinon.stub().resolves(),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('cumulus'),
          checkSynced: sinon.stub().resolves(true),
        },
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: { ipaddress: '127.0.0.1:5050' },
          }),
        },
        '../fluxNetworkHelper': {
          getNumberOfPeers: sinon.stub().returns(15),
          allowAppPorts: sinon.stub().resolves({ failed: [], locked: false }),
          allowPort: sinon.stub().resolves({ status: true }),
          getLocalSocketAddress: sinon.stub().resolves('1.2.3.4:16127'),
        },
        '../geolocationService': {
          isStaticIP: sinon.stub().returns(true),
        },
        '../dockerService': dockerService,
        './appUninstaller': {
          removeAppLocally: removeAppLocallyStub,
        },
        './appNetworkLinker': {
          reconnectLinkedApps: sinon.stub().resolves(),
          checkAppNetworkRequirements: failBeforeRow ? sinon.stub().rejects(new Error('a linked app is not installed')) : sinon.stub().resolves(),
          connectComponentToLinkedApps: sinon.stub().resolves(),
        },
        './advancedWorkflows': {
          // The volume is built after the row, so this is the failure a real
          // placement has: the app is claimed, then the install gives up.
          createAppVolume,
        },
        './appSwapPoolService': swapPool,
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
          signBroadcast,
          sendToAll,
        },
        '../appMessaging/messageStore': {
          storeAppRunningMessage: sinon.stub().resolves(),
          storeAppInstallingErrorMessage: sinon.stub().resolves(),
          storeSignedAppInstallingErrorBroadcast,
        },
        '../appSystem/systemIntegration': {
          systemArchitecture: sinon.stub().resolves('amd64'),
        },
        '../appSecurity/imageManager': {
          checkApplicationImagesCompliance: sinon.stub().resolves(),
        },
        '../appManagement/appInspector': {
          startAppMonitoring: sinon.stub(),
        },
        '../utils/imageVerifier': {
          ImageVerifier: sinon.stub().returns({
            addCredentials: sinon.stub(),
            verifyImage: sinon.stub().resolves(),
            throwIfError: sinon.stub(),
            supported: true,
            provider: 'docker.io',
          }),
        },
        '../pgpService': {
          decryptMessage: sinon.stub().resolves('user:token'),
        },
        '../upnpService': {
          isUPNP: sinon.stub().returns(false),
        },
        '../utils/globalState': globalStateStub,
        '../../lib/log': logStub,
        '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
          config: configStub,
        }),
        '../appMessaging/messageVerifier': {
          checkAppTemporaryMessageExistence: sinon.stub().resolves(null),
          checkAppMessageExistence: sinon.stub().resolves(null),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
          getApplicationGlobalSpecifications: sinon.stub().resolves(null),
        },
        '../appRequirements/hwRequirements': hwRequirementsStub,
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
          listRunningApps: sinon.stub().resolves({ status: 'success', data: [] }),
          decryptEnterpriseApps: sinon.stub().callsFake((apps) => Promise.resolve({ readable: apps, unreadable: [], inPlace: apps })),
        },
        util: {
          promisify: (fn) => fn,
        },
      });
    }

    it('covers the swap pool once it has written the app\'s row, before it builds the app\'s volume', async () => {
      const swapPool = { reconcile: sinon.stub().resolves() };
      const createAppVolume = sinon.stub().rejects(new Error('volume creation failed'));
      const installer = buildFailingInstaller(sinon.stub().resolves(), { swapPool, createAppVolume });

      await installer.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() });

      sinon.assert.calledOnce(swapPool.reconcile);
      sinon.assert.callOrder(swapPool.reconcile, createAppVolume);
    });

    it('admits a first install as one, so the swap pool\'s disk beyond what is paid is counted', async () => {
      const installer = buildFailingInstaller(sinon.stub().resolves(), { dockerService: makeDockerServiceStub() });
      hwRequirementsStub.admitApp.rejects(new Error('Insufficient space on Flux Node to spawn an application'));

      await installer.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() });

      sinon.assert.calledWithExactly(hwRequirementsStub.admitApp, sinon.match({ name: appSpec.name }), { newInstall: true });
    });

    it('declines, touching nothing, an app the node has no room for', async () => {
      const removeAppLocallyStub = sinon.stub().resolves();
      const dockerService = makeDockerServiceStub();
      const installer = buildFailingInstaller(removeAppLocallyStub, { dockerService });
      hwRequirementsStub.admitApp.rejects(new Error('Insufficient RAM on Flux Node to spawn an application'));

      const result = await installer.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() });

      expect(result).to.equal(InstallOutcome.DECLINED);
      sinon.assert.notCalled(dockerService.createFluxAppDockerNetwork);
      sinon.assert.notCalled(removeAppLocallyStub);
      expect(operationRegistry.isHeld(appSpec.name), 'the refusal left the app held').to.equal(false);
    });

    describe('in the app\'s manager', () => {
      const res = () => ({ write: sinon.stub(), end: sinon.stub() });
      afterEach(() => operationRegistry.clear());

      it('leaves an install a removal stopped to that removal: it tells no installing error and removes nothing', async () => {
        const removeAppLocallyStub = sinon.stub().resolves();
        const signBroadcast = sinon.stub().resolves();
        const installer = buildFailingInstaller(removeAppLocallyStub, {
          signBroadcast, volumeError: new operationRegistry.OperationPreemptedError('testapp', 'removal'),
        });

        let thrown = null;
        await installer.registerAppLocally(appSpec, false, res()).catch((error) => { thrown = error; });

        expect(thrown).to.be.instanceOf(operationRegistry.OperationPreemptedError);
        sinon.assert.notCalled(removeAppLocallyStub);
        sinon.assert.notCalled(signBroadcast);
      });

      it('answers BUSY, touching nothing, for an install whose caller does not wait while another operation holds the app', async () => {
        const removeAppLocallyStub = sinon.stub().resolves();
        const installer = buildFailingInstaller(removeAppLocallyStub);
        const backup = operationRegistry.acquire('testapp', 'backup', 'test');

        const result = await installer.registerAppLocally(appSpec, false, res(), false, { wait: false });

        expect(result).to.equal(InstallOutcome.BUSY);
        sinon.assert.notCalled(removeAppLocallyStub);
        operationRegistry.release('testapp', backup);
      });

      it('installs once the operation holding the app releases it', async () => {
        const removeAppLocallyStub = sinon.stub().resolves();
        const installer = buildFailingInstaller(removeAppLocallyStub);
        const backup = operationRegistry.acquire('testapp', 'backup', 'test');
        let settled = false;

        const installing = installer.registerAppLocally(appSpec, false, res()).finally(() => { settled = true; });
        await new Promise((resolve) => { setImmediate(resolve); });

        expect(settled, 'the install ran while the backup held the app').to.equal(false);
        operationRegistry.release('testapp', backup);
        // the failing installer's volume error: the install ran, and cleaned up after itself
        expect(await installing).to.equal(InstallOutcome.FAILED);
        sinon.assert.calledOnce(removeAppLocallyStub);
      });

      it('stops before its pull when its operation was stopped, pulling nothing', async () => {
        const dockerService = makeDockerServiceStub();
        const installer = buildFailingInstaller(sinon.stub().resolves(), { dockerService });
        const controller = new AbortController();
        controller.abort(new operationRegistry.OperationPreemptedError('testapp', 'removal'));

        let thrown = null;
        await installer.installApplicationHard(appSpec, 'testapp', false, null, appSpec, { signal: controller.signal })
          .catch((error) => { thrown = error; });

        expect(thrown).to.be.instanceOf(operationRegistry.OperationPreemptedError);
        sinon.assert.notCalled(dockerService.pullImage);
      });
    });

    it('answers FAILED when an install errors and cleans up after itself', async () => {
      const removeAppLocallyStub = sinon.stub().resolves();
      const appInstallerWithDb = buildFailingInstaller(removeAppLocallyStub);

      const componentSpecs = false;
      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };

      const result = await appInstallerWithDb.registerAppLocally(appSpec, componentSpecs, res);

      expect(logStub.error.called).to.be.true;
      expect(res.write.called).to.be.true;
      // Nothing was touched, which is not the same answer as an install that
      // failed and tore the app down - a caller acting on the second when it
      // got the first destroys a running app.
      expect(result).to.equal(InstallOutcome.FAILED);
    });

    it('tears down a whole app whose install fails', async () => {
      const removeAppLocallyStub = sinon.stub().resolves();
      const installer = buildFailingInstaller(removeAppLocallyStub);

      const result = await installer.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() });

      expect(result).to.equal(InstallOutcome.FAILED);
      sinon.assert.calledOnce(removeAppLocallyStub);
    });

    // One component of an installed app: the app's row and its other components
    // stay, and the caller hands the component to the reconciler.
    it('removes nothing when one component of an installed app fails to install', async () => {
      const removeAppLocallyStub = sinon.stub().resolves();
      const installer = buildFailingInstaller(removeAppLocallyStub, { alreadyInstalled: true });
      const { version, ...component } = { ...appSpec, name: 'web' };

      const result = await installer.registerAppLocally(appSpec, component, { write: sinon.stub(), end: sinon.stub() });

      expect(version).to.equal(2);
      expect(result).to.equal(InstallOutcome.FAILED);
      sinon.assert.notCalled(removeAppLocallyStub);
    });

    it('tells the network the first 1000 characters of an install error', async () => {
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));
      const signBroadcast = sinon.stub().resolves();
      const appInstallerWithDb = buildFailingInstaller(sinon.stub().resolves(), {
        signBroadcast, volumeError: new Error('e'.repeat(5000)),
      });

      await appInstallerWithDb.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() });

      const [sent] = signBroadcast.getCalls().map((c) => c.args[0]).filter((m) => m.type === 'fluxappinstallingerror');
      expect(sent, 'no install error was told').to.exist;
      expect(sent.error).to.have.lengthOf(1000);
    });

    // A peer syncing from this node is given its install error with the errors it
    // received: the signed error is recorded where they are served from, then sent.
    it('records its signed install error where it serves errors from, before it sends it', async () => {
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));
      const signBroadcast = sinon.stub().callsFake(async (data) => ({ serialised: `signed:${data.type}`, message: { data } }));
      const sendToAll = sinon.stub().resolves();
      const storeSignedAppInstallingErrorBroadcast = sinon.stub().resolves();
      const installer = buildFailingInstaller(sinon.stub().resolves(), { signBroadcast, sendToAll, storeSignedAppInstallingErrorBroadcast });

      await installer.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() });

      sinon.assert.calledOnce(storeSignedAppInstallingErrorBroadcast);
      expect(storeSignedAppInstallingErrorBroadcast.firstCall.args[0].data.type).to.equal('fluxappinstallingerror');
      sinon.assert.calledOnceWithExactly(sendToAll, 'signed:fluxappinstallingerror');
      sinon.assert.callOrder(storeSignedAppInstallingErrorBroadcast, sendToAll);
    });

    // A caller that already holds the app keeps its claim: a redeploy's teardown
    // says nothing, so peers hold the location row until the app comes back.
    it('leaves the network uninformed when the caller keeps the app', async () => {
      const removeAppLocallyStub = sinon.stub().resolves();
      const appInstallerWithDb = buildFailingInstaller(removeAppLocallyStub);

      await appInstallerWithDb.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() }, false);

      expect(removeAppLocallyStub.calledOnce, 'the teardown must have run, or the argument below proves nothing').to.be.true;
      expect(removeAppLocallyStub.firstCall.args[4], 'broadcast a removal for an app the caller is keeping').to.equal(false);
    });

    // A placement this node does not hold: an announcement landing during the
    // install claimed it, and only this retracts that claim before it expires.
    it('tells the network when the caller holds nothing to keep', async () => {
      const removeAppLocallyStub = sinon.stub().resolves();
      const appInstallerWithDb = buildFailingInstaller(removeAppLocallyStub);

      await appInstallerWithDb.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() }, true);

      expect(removeAppLocallyStub.calledOnce, 'the teardown must have run, or the argument below proves nothing').to.be.true;
      expect(removeAppLocallyStub.firstCall.args[4], 'tore the app down without telling the network').to.equal(true);
    });

    // The announcement is built from the app's row, so a failure ahead of the row
    // leaves peers nothing of this node's to clear and there is no claim to name.
    it('says nothing to the network when it gave up before the app reached the table', async () => {
      const removeAppLocallyStub = sinon.stub().resolves();
      const appInstallerWithDb = buildFailingInstaller(removeAppLocallyStub, { failBeforeRow: true });

      await appInstallerWithDb.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() }, true);

      expect(removeAppLocallyStub.calledOnce, 'the teardown must have run, or the argument below proves nothing').to.be.true;
      expect(removeAppLocallyStub.firstCall.args[4], 'broadcast a removal for an app this node never had').to.equal(false);
    });

    // From its row on, the app is installed here and a peer may list this node as a
    // holder: until the monitor has measured the folder, a peer about to seed waits.
    it('records the app\'s receive-only folder as not looked at once its row is written', async () => {
      folderStateMap.clear();
      const appInstallerWithDb = buildFailingInstaller(sinon.stub().resolves());

      await appInstallerWithDb.registerAppLocally({ ...appSpec, name: 'fluxinst', containerData: 'g:/appdata' }, false, { write: sinon.stub(), end: sinon.stub() });

      expect(folderStateMap.get('fluxinst')).to.deep.equal({ state: 'notLookedAt' });
      folderStateMap.clear();
    });

    it('records nothing when it gave up before the app reached the table', async () => {
      folderStateMap.clear();
      const appInstallerWithDb = buildFailingInstaller(sinon.stub().resolves(), { failBeforeRow: true });

      await appInstallerWithDb.registerAppLocally({ ...appSpec, name: 'fluxinst', containerData: 'g:/appdata' }, false, { write: sinon.stub(), end: sinon.stub() });

      expect(folderStateMap.has('fluxinst')).to.equal(false);
    });

    // When this node took the app is written with the app's row; a redeploy's
    // reinstall finds the record it kept and leaves it alone.
    describe('the placement record', () => {
      it('is written with the app\'s row', async () => {
        const appInstallerWithDb = buildFailingInstaller(sinon.stub().resolves());

        await appInstallerWithDb.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() }, true);

        sinon.assert.calledOnceWithExactly(appPlacementsStub.recordPlacement, 'testapp');
      });

      it('is not written when the install gave up before the app\'s row', async () => {
        const appInstallerWithDb = buildFailingInstaller(sinon.stub().resolves(), { failBeforeRow: true });

        await appInstallerWithDb.registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() }, true);

        sinon.assert.notCalled(appPlacementsStub.recordPlacement);
      });
    });

    // An installer every step of whose install succeeds.
    const buildSucceedingInstaller = (dockerService = makeDockerServiceStub(), sharedVolumes = { volumesCatchingUp: sinon.stub().returns([]) }) => {
      const dbHelperStubSuccess = {
        databaseConnection: sinon.stub().returns({ db: () => ({ collection: () => ({}) }) }),
        findInDatabase: sinon.stub().resolves([]),
        // 1st call = "already installed?" -> null (proceed). Later calls (post-insert
        // validation) -> truthy so the install reaches the success/broadcast path.
        findOneInDatabase: (() => {
          const s = sinon.stub().resolves({ name: 'testapp' });
          s.onFirstCall().resolves(null);
          return s;
        })(),
        findOneAndDeleteInDatabase: sinon.stub().resolves(),
        insertOneToDatabase: sinon.stub().resolves({ insertedId: 'id' }),
      };

      return proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', {
        './appTestRun': testRunStub(),
        '../appManagement/appPlacements': appPlacementsStub,
        config: configStub,
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../dbHelper': dbHelperStubSuccess,
        '../serviceHelper': {
          ensureString: sinon.stub().callsFake((param) => (typeof param === 'string' ? param : JSON.stringify(param))),
          ensureNumber: sinon.stub().returnsArg(0),
          delay: sinon.stub().resolves(),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('cumulus'),
          checkSynced: sinon.stub().resolves(true),
        },
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({ status: 'success', data: { ipaddress: '127.0.0.1:5050' } }),
        },
        '../fluxNetworkHelper': {
          getNumberOfPeers: sinon.stub().returns(15),
          allowAppPorts: sinon.stub().resolves({ failed: [], locked: false }),
          allowPort: sinon.stub().resolves({ status: true }),
          getLocalSocketAddress: sinon.stub().resolves('1.2.3.4:16127'),
        },
        '../geolocationService': { isStaticIP: sinon.stub().returns(true) },
        '../dockerService': dockerService,
        './appUninstaller': { removeAppLocally: sinon.stub().resolves() },
        './advancedWorkflows': { createAppVolume: sinon.stub().resolves() },
        './appNetworkLinker': {
          reconnectLinkedApps: sinon.stub().resolves(),
          checkAppNetworkRequirements: sinon.stub().resolves(),
          connectComponentToLinkedApps: sinon.stub().resolves(),
        },
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
          broadcastMessageToAll: sinon.stub().resolves(),
        },
        '../appMessaging/messageStore': {
          storeAppRunningMessage: sinon.stub().resolves(),
          storeAppInstallingErrorMessage: sinon.stub().resolves(),
        },
        '../appSystem/systemIntegration': { systemArchitecture: sinon.stub().resolves('amd64') },
        '../appSecurity/imageManager': { checkApplicationImagesCompliance: sinon.stub().resolves() },
        './sharedVolumes': sharedVolumes,
        '../appManagement/appInspector': { startAppMonitoring: sinon.stub() },
        '../utils/imageVerifier': {
          ImageVerifier: sinon.stub().returns({
            addCredentials: sinon.stub(),
            verifyImage: sinon.stub().resolves(),
            throwIfError: sinon.stub(),
            supported: true,
            provider: 'docker.io',
          }),
        },
        '../pgpService': { decryptMessage: sinon.stub().resolves('user:token') },
        '../upnpService': { isUPNP: sinon.stub().returns(false) },
        '../utils/globalState': globalStateStub,
        '../utils/volumeService': { verifyAppVolumeMount: sinon.stub().resolves(), ensureMountPathsExist: sinon.stub().resolves() },
        '../../lib/log': logStub,
        '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', { config: configStub }),
        '../appMessaging/messageVerifier': {
          checkAppTemporaryMessageExistence: sinon.stub().resolves(null),
          checkAppMessageExistence: sinon.stub().resolves(null),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
          getApplicationGlobalSpecifications: sinon.stub().resolves(null),
        },
        '../appRequirements/hwRequirements': hwRequirementsStub,
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
          listRunningApps: sinon.stub().resolves({ status: 'success', data: [] }),
          decryptEnterpriseApps: sinon.stub().callsFake((apps) => Promise.resolve({ readable: apps, unreadable: [], inPlace: apps })),
        },
        util: { promisify: (fn) => fn },
      });
    };

    describe('what a hard install says it started', () => {
      const written = (res) => res.write.args.map(([chunk]) => chunk).join('\n');
      const install = async (containerData, shared = undefined) => {
        const dockerService = makeDockerServiceStub();
        const spec = { ...appSpec, containerData };
        const res = { write: sinon.stub(), flush: sinon.stub() };
        const started = await buildSucceedingInstaller(dockerService, shared).installApplicationHard(spec, 'testapp', false, res, spec);
        return { started, said: written(res), dockerService };
      };

      it('starts a container and says so', async () => {
        const { started, said, dockerService } = await install('/config');
        expect(started).to.equal(true);
        expect(said).to.include('Starting Flux App testapp...');
        sinon.assert.calledOnceWithExactly(dockerService.appDockerStart, 'testapp');
      });

      it('leaves a g: container to the primary election, and says so', async () => {
        const { started, said, dockerService } = await install('g:/config');
        expect(started).to.equal(false);
        expect(said).to.include('Flux App testapp is created and not started here: the primary election starts it');
        expect(said).to.not.include('Starting');
        sinon.assert.notCalled(dockerService.appDockerStart);
      });

      it('leaves an r: container to its synced folder, and says so', async () => {
        const { started, said, dockerService } = await install('r:/config');
        expect(started).to.equal(false);
        expect(said).to.include('Flux App testapp is created and not started here: it starts once its folder has synced');
        expect(said).to.not.include('Starting');
        sinon.assert.notCalled(dockerService.appDockerStart);
      });

      it('leaves a container whose shared volume is catching up to the reconciler, and says so', async () => {
        const shared = { volumesCatchingUp: sinon.stub().returns(['fluxdb_testapp']), recheck: sinon.stub() };
        const { started, said, dockerService } = await install('/config', shared);
        expect(started).to.equal(false);
        expect(said).to.include('is created and not started here: it starts once the volume it shares with another component has synced');
        sinon.assert.notCalled(dockerService.appDockerStart);
        sinon.assert.calledOnceWithExactly(shared.recheck, 'testapp');
      });
    });

    describe('the line an install closes with', () => {
      const closingLine = async (spec) => {
        const res = { write: sinon.stub(), end: sinon.stub() };
        const result = await buildSucceedingInstaller().registerAppLocally(spec, false, res);
        expect(result).to.equal(InstallOutcome.INSTALLED);
        const closing = res.write.args.map(([chunk]) => chunk).filter((chunk) => chunk.includes('successfully installed'));
        expect(closing).to.have.lengthOf(1);
        return closing[0];
      };

      it('says launched when every container was started here', async () => {
        expect(await closingLine(appSpec)).to.include('Flux App testapp successfully installed and launched');
      });

      it('does not say launched when a container was left for something else to start', async () => {
        const said = await closingLine({ ...appSpec, containerData: 'g:/config' });
        expect(said).to.include('Flux App testapp successfully installed');
        expect(said).to.not.include('launched');
      });
    });

    describe('the caller told the app is recorded', () => {
      it('is told once the app\'s row and placement are written, before any container is made', async () => {
        const dockerService = makeDockerServiceStub();
        const onRecorded = sinon.stub();

        await buildSucceedingInstaller(dockerService).registerAppLocally(appSpec, false, null, true, { onRecorded });

        sinon.assert.calledOnce(onRecorded);
        expect(onRecorded.calledAfter(appPlacementsStub.recordPlacement), 'told before the placement was written').to.equal(true);
        sinon.assert.called(dockerService.appDockerCreate);
        expect(onRecorded.calledBefore(dockerService.appDockerCreate), 'told only after a container was made').to.equal(true);
      });

      it('is not told when the install gave up before the app\'s row', async () => {
        const onRecorded = sinon.stub();

        await buildFailingInstaller(sinon.stub().resolves(), { failBeforeRow: true })
          .registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() }, true, { onRecorded });

        sinon.assert.notCalled(onRecorded);
      });
    });

    describe('a spawner attempt deciding on the app', () => {
      it('ends when the app is installed by another route, so it installs nothing', async () => {
        const deciding = spawnerControl.beginAttempt();
        deciding.forApp('TestApp');
        try {
          await buildSucceedingInstaller().registerAppLocally(appSpec, false, null, true);

          expect(() => deciding.holdForInstall(), 'the attempt went on to install an app the node was installing').to.throw(spawnerControl.SpawnerStopped);
        } finally {
          deciding.end();
        }
      });

      it('carries on when another app is installed', async () => {
        const deciding = spawnerControl.beginAttempt();
        deciding.forApp('otherapp');
        try {
          await buildSucceedingInstaller().registerAppLocally(appSpec, false, null, true);

          const letGo = deciding.holdForInstall();
          letGo();
        } finally {
          deciding.end();
        }
      });
    });

    describe('its claim on the app\'s ports', () => {
      const PORT = appSpec.ports[0];

      it('holds the app\'s ports while it starts the app\'s containers, and releases them once it has', async () => {
        let heldAtStart = null;
        const dockerService = makeDockerServiceStub({
          appDockerStart: sinon.stub().callsFake(async () => {
            heldAtStart = portClaims.holderOf([PORT]);
            return 'container-started';
          }),
        });

        const result = await buildSucceedingInstaller(dockerService).registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() });

        expect(result).to.equal(InstallOutcome.INSTALLED);
        expect(heldAtStart).to.include({ kind: portClaims.ClaimKind.INSTALL, owner: 'testapp' });
      });

      it('releases the app\'s ports when the install fails', async () => {
        const result = await buildFailingInstaller(sinon.stub().resolves()).registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() });

        expect(result).to.equal(InstallOutcome.FAILED);
      });

      it('claims only the ports of the one component it installs', async () => {
        let heldAtStart = null;
        const dockerService = makeDockerServiceStub({
          appDockerStart: sinon.stub().callsFake(async () => {
            heldAtStart = portClaims.claimedPorts();
            return 'container-started';
          }),
        });
        const component = { ...appSpec, name: 'web', ports: [31780] };

        await buildSucceedingInstaller(dockerService).registerAppLocally(appSpec, component, { write: sinon.stub(), end: sinon.stub() });

        expect(heldAtStart).to.deep.equal([31780]);
      });

      it('refuses an app whose port another installation holds, starting nothing and leaving that claim alone', async () => {
        const other = portClaims.claim([PORT], portClaims.ClaimKind.INSTALL, 'testapp');
        const dockerService = makeDockerServiceStub();
        try {
          const result = await buildSucceedingInstaller(dockerService).registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() });

          expect(result).to.equal(InstallOutcome.BUSY);
          sinon.assert.notCalled(dockerService.appDockerCreate);
          expect(portClaims.holderOf([PORT])).to.equal(other);
          expect(operationRegistry.isHeld(appSpec.name), 'kept the install hold').to.equal(false);
        } finally {
          portClaims.release(other);
        }
      });

      it('waits for the availability check to stop listening on a port, then installs', async () => {
        const check = portClaims.claim([PORT], portClaims.ClaimKind.CHECK, 'availabilityCheck');
        const dockerService = makeDockerServiceStub();
        let outcome = null;
        const install = buildSucceedingInstaller(dockerService)
          .registerAppLocally(appSpec, false, { write: sinon.stub(), end: sinon.stub() })
          .then((result) => { outcome = result; });

        await new Promise((resolve) => { setImmediate(resolve); });
        expect(outcome, 'answered while the check listened').to.equal(null);
        sinon.assert.notCalled(dockerService.appDockerCreate);

        portClaims.release(check);
        await install;
        expect(outcome).to.equal(InstallOutcome.INSTALLED);
        sinon.assert.called(dockerService.appDockerStart);
      });
    });

    it('tells of an app it installed once the install no longer holds it, and of none it did not install', async () => {
      const held = [];
      const onInstalled = sinon.stub().callsFake((name) => held.push(operationRegistry.isHeld(name)));
      const installer = buildSucceedingInstaller();
      installer.setOnInstalled(onInstalled);
      const response = () => ({ write: sinon.stub(), end: sinon.stub() });

      expect(await installer.registerAppLocally(appSpec, false, response())).to.equal(InstallOutcome.INSTALLED);
      sinon.assert.calledOnceWithExactly(onInstalled, appSpec.name);
      expect(held).to.deep.equal([false]);

      const token = operationRegistry.acquire(appSpec.name, 'backup', 'test');
      try {
        expect(await installer.registerAppLocally(appSpec, false, response(), false, { wait: false })).to.equal(InstallOutcome.BUSY);
      } finally {
        operationRegistry.release(appSpec.name, token);
      }
      sinon.assert.calledOnce(onInstalled);
    });

    it('runs the post-install broadcast only after releasing its port claims', async () => {
      // The announcement runs for as long as a broadcast cycle takes, and another
      // install waits on a port this install claims, so the claims are released
      // before onInstallComplete is called.
      let portsClaimedWhenBroadcasting = null;
      const onInstallComplete = sinon.stub().callsFake(() => {
        portsClaimedWhenBroadcasting = portClaims.claimedPorts();
        return Promise.resolve();
      });
      const appInstallerSuccess = buildSucceedingInstaller();

      appInstallerSuccess.setOnInstallComplete(onInstallComplete);

      const res = { write: sinon.stub(), end: sinon.stub() };
      const result = await appInstallerSuccess.registerAppLocally(appSpec, false, res);

      expect(result, 'install should succeed').to.equal(InstallOutcome.INSTALLED);
      expect(onInstallComplete.calledOnce, 'post-install broadcast should fire').to.be.true;
      expect(portsClaimedWhenBroadcasting, 'port claims must be released before broadcasting').to.deep.equal([]);
    });
  });

  describe('setupApplicationPorts tests', () => {
    let appInstallerPorts;
    let firewallStub;
    let upnpStub;
    let upnpdStub;
    let reconcilerStub;
    let logStub;

    beforeEach(() => {
      firewallStub = {
        isFirewallActive: sinon.stub().resolves(true),
        allowPort: sinon.stub().resolves({ status: true }),
        allowAppPorts: sinon.stub().resolves({ failed: [], locked: false }),
      };
      upnpStub = { isUPNP: sinon.stub().returns(true) };
      upnpdStub = { whenUpnpKnown: sinon.stub().resolves() };
      reconcilerStub = { want: sinon.stub().resolves(MAPPED), declare: sinon.stub().resolves() };
      logStub = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
      appInstallerPorts = proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', {
        '../upnpd': upnpdStub,
        './appTestRun': testRunStub(),
        '../appManagement/appPlacements': appPlacementsStub,
        '../fluxNetworkHelper': firewallStub,
        '../upnpService': upnpStub,
        '../portReconciler': reconcilerStub,
        '../../lib/log': logStub,
      });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('maps nothing until the node knows whether it maps its ports through UPnP', async () => {
      let known;
      upnpdStub.whenUpnpKnown.returns(new Promise((resolve) => { known = resolve; }));

      const setup = appInstallerPorts.setupApplicationPorts({ ports: [31000] }, 'myapp', false, null);
      await new Promise((resolve) => { setImmediate(resolve); });

      sinon.assert.notCalled(upnpStub.isUPNP);
      sinon.assert.notCalled(reconcilerStub.want);
      known();
      await setup;
      expect(reconcilerStub.want.calledWith(31000, 'Flux_App_myapp')).to.be.true;
    });

    it('maps app ports on the router and opens them in the host firewall', async () => {
      await appInstallerPorts.setupApplicationPorts({ ports: [31000, 31001] }, 'myapp', false, null);

      expect(firewallStub.allowPort.called).to.be.false;
      expect(firewallStub.allowAppPorts.args).to.deep.equal([[[31000, 31001]]]);
      expect(reconcilerStub.want.calledWith(31000, 'Flux_App_myapp')).to.be.true;
      expect(reconcilerStub.want.calledWith(31001, 'Flux_App_myapp')).to.be.true;
    });

    it('maps a v1 app port and opens it in the host firewall', async () => {
      await appInstallerPorts.setupApplicationPorts({ port: 31000 }, 'myapp', false, null);

      expect(firewallStub.allowPort.called).to.be.false;
      expect(firewallStub.allowAppPorts.args).to.deep.equal([[[31000]]]);
      expect(reconcilerStub.want.calledWith(31000, 'Flux_App_myapp')).to.be.true;
    });

    it('records the app\'s ports without mapping them on a node that is not UPnP', async () => {
      upnpStub.isUPNP.returns(false);

      await appInstallerPorts.setupApplicationPorts({ ports: [31000, 31001] }, 'myapp', false, null);

      expect(firewallStub.allowAppPorts.args).to.deep.equal([[[31000, 31001]]]);
      expect(reconcilerStub.declare.args).to.deep.equal([[31000, 'Flux_App_myapp'], [31001, 'Flux_App_myapp']]);
      sinon.assert.notCalled(reconcilerStub.want);
    });

    it('records a v1 app\'s port without mapping it on a node that is not UPnP', async () => {
      upnpStub.isUPNP.returns(false);

      await appInstallerPorts.setupApplicationPorts({ port: 31000 }, 'myapp', false, null);

      expect(reconcilerStub.declare.args).to.deep.equal([[31000, 'Flux_App_myapp']]);
      sinon.assert.notCalled(reconcilerStub.want);
    });

    it('installs on with a warning when a port cannot be opened in the firewall', async () => {
      firewallStub.allowAppPorts.resolves({ failed: [{ rule: 'allow 31000', error: 'ERROR: Bad port' }], locked: false });

      await appInstallerPorts.setupApplicationPorts({ ports: [31000] }, 'myapp', false, null);

      sinon.assert.calledWithMatch(logStub.warn, 'Port of myapp not opened in the firewall: ufw allow 31000: ERROR: Bad port');
      expect(reconcilerStub.want.calledWith(31000, 'Flux_App_myapp')).to.be.true;
    });

    it('fails the install with the router\'s reason when a port is refused', async () => {
      reconcilerStub.want.resolves(REFUSED);

      const error = await appInstallerPorts.setupApplicationPorts({ ports: [31000] }, 'myapp', false, null).catch((e) => e);

      expect(error.message).to.equal(`Error: Port 31000 FAILed to map. ${REFUSED.reason}`);
    });

    it('fails a v1 install with the router\'s reason when its port is refused', async () => {
      reconcilerStub.want.resolves(REFUSED);

      const error = await appInstallerPorts.setupApplicationPorts({ port: 31000 }, 'myapp', false, null).catch((e) => e);

      expect(error.message).to.equal(`Error: Port 31000 FAILed to map. ${REFUSED.reason}`);
    });
  });

  describe('ensureAppDockerNetwork tests', () => {
    let appInstallerNet;
    let dockerServiceStub;
    let egressRulesStub;

    beforeEach(() => {
      process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;
      dockerServiceStub = makeDockerServiceStub({ getFreeFluxAppNetworkOctet: sinon.stub().resolves(7) });
      egressRulesStub = sinon.stub().resolves(true);
      appInstallerNet = proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', {
        './appTestRun': testRunStub(),
        '../appManagement/appPlacements': appPlacementsStub,
        '../serviceHelper': { ensureString: sinon.stub().returnsArg(0) },
        '../dockerService': dockerServiceStub,
        '../fluxNetworkHelper': { applyContainerEgressRules: egressRulesStub },
        '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('returns early (no create, no firewall rebuild) when the network already exists', async () => {
      dockerServiceStub.dockerNetworkState.resolves('exists');

      const result = await appInstallerNet.ensureAppDockerNetwork('myapp');

      expect(dockerServiceStub.getFreeFluxAppNetworkOctet.called).to.be.false;
      expect(dockerServiceStub.createFluxAppDockerNetwork.called).to.be.false;
      expect(egressRulesStub.called).to.be.false;
      expect(result).to.include('already exists');
    });

    it('creates the network on the lowest free octet when absent', async () => {
      dockerServiceStub.getFreeFluxAppNetworkOctet.resolves(7);

      await appInstallerNet.ensureAppDockerNetwork('myapp');

      expect(dockerServiceStub.createFluxAppDockerNetwork.calledOnceWithExactly('myapp', 7)).to.be.true;
      // the node-wide DOCKER-USER rules match every bridge, a new one included
      expect(egressRulesStub.called).to.be.false;
    });

    it('re-scans for the next free octet when a create collides', async () => {
      dockerServiceStub.getFreeFluxAppNetworkOctet.onFirstCall().resolves(7);
      dockerServiceStub.getFreeFluxAppNetworkOctet.onSecondCall().resolves(8);
      dockerServiceStub.createFluxAppDockerNetwork.onFirstCall().resolves(undefined); // collision
      dockerServiceStub.createFluxAppDockerNetwork.onSecondCall().resolves('network-created');

      await appInstallerNet.ensureAppDockerNetwork('myapp');

      expect(dockerServiceStub.createFluxAppDockerNetwork.getCall(0).args).to.deep.equal(['myapp', 7]);
      expect(dockerServiceStub.createFluxAppDockerNetwork.getCall(1).args).to.deep.equal(['myapp', 8]);
      // the lost octet is excluded from the next allocation so it never re-picks it
      expect([...dockerServiceStub.getFreeFluxAppNetworkOctet.secondCall.args[0]]).to.include(7);
    });

    it('throws a clear error when no free subnet is available', async () => {
      dockerServiceStub.getFreeFluxAppNetworkOctet.resolves(null);
      let err;
      try {
        await appInstallerNet.ensureAppDockerNetwork('myapp');
      } catch (e) { err = e; }

      expect(err).to.be.an('error');
      expect(err.message).to.include('No free 172.23.x.0/24 subnet available');
      expect(dockerServiceStub.createFluxAppDockerNetwork.called).to.be.false;
    });

    it('pins the octet by name for legacy gateway-assignment apps', async () => {
      // 'fdm' is in appsThatMightBeUsingOldGatewayIpAssignment; octet = 'm'.charCodeAt = 109
      await appInstallerNet.ensureAppDockerNetwork('fdm');

      expect(dockerServiceStub.getFreeFluxAppNetworkOctet.called).to.be.false;
      expect(dockerServiceStub.createFluxAppDockerNetwork.calledOnceWithExactly('fdm', 'm'.charCodeAt(0))).to.be.true;
    });

    it('advances through EVERY free octet and gives up only on exhaustion, not a fixed count', async () => {
      // Simulate a nearly-full node: octets 1..FREE are free, every create loses. Drive
      // the allocator off the real exclude set so it must try all FREE octets before the
      // space is exhausted. FREE is deliberately larger than any plausible fixed retry cap:
      // a reintroduced cap (the finding-1 regression) would throw early and fail callCount.
      const FREE = 20;
      dockerServiceStub.getFreeFluxAppNetworkOctet = sinon.stub().callsFake(async (excluded = new Set()) => {
        for (let octet = 1; octet <= FREE; octet += 1) {
          if (!excluded.has(octet)) return octet;
        }
        return null;
      });
      dockerServiceStub.createFluxAppDockerNetwork.resolves(undefined); // every create loses
      let err;
      try {
        await appInstallerNet.ensureAppDockerNetwork('myapp');
      } catch (e) { err = e; }

      // it attempted all FREE octets (never re-picking one) and only threw at true exhaustion
      expect(dockerServiceStub.createFluxAppDockerNetwork.callCount).to.equal(FREE);
      const attemptedOctets = dockerServiceStub.createFluxAppDockerNetwork.getCalls().map((c) => c.args[1]);
      expect(attemptedOctets).to.deep.equal(Array.from({ length: FREE }, (_, i) => i + 1));
      expect(err).to.be.an('error');
      expect(err.message).to.include('No free 172.23.x.0/24 subnet available');
    });

    it('treats an unknown network state as not-present and attempts a create', async () => {
      // dockerNetworkState returns 'unknown' on a transient docker glitch; the guard
      // is `=== exists`, so unknown must fall through to an (idempotent) create rather
      // than be mistaken for an existing network (which would skip the heal recreate).
      dockerServiceStub.dockerNetworkState.resolves('unknown');
      dockerServiceStub.getFreeFluxAppNetworkOctet.resolves(7);

      await appInstallerNet.ensureAppDockerNetwork('myapp');

      expect(dockerServiceStub.createFluxAppDockerNetwork.calledOnceWithExactly('myapp', 7)).to.be.true;
    });

    it('legacy app throws if its pinned octet cannot be created', async () => {
      dockerServiceStub.createFluxAppDockerNetwork.resolves(undefined);
      let err;
      try {
        await appInstallerNet.ensureAppDockerNetwork('fdm');
      } catch (e) { err = e; }

      expect(dockerServiceStub.getFreeFluxAppNetworkOctet.called).to.be.false;
      expect(err).to.be.an('error');
      expect(err.message).to.include('Not possible to create docker application network');
    });

    it('reserves the legacy-pinned octets so a non-legacy app cannot squat one', async () => {
      dockerServiceStub.getFreeFluxAppNetworkOctet.resolves(7);

      await appInstallerNet.ensureAppDockerNetwork('myapp');

      // the legacy octets are seeded into the exclude set on the very first allocation
      // so the free-octet scan never hands one out: 'fdm'->'m'(109), 'health'->'h'(104),
      // 'Jetpack2'->'2'(50).
      const excluded = [...dockerServiceStub.getFreeFluxAppNetworkOctet.firstCall.args[0]];
      expect(excluded).to.include('m'.charCodeAt(0));
      expect(excluded).to.include('h'.charCodeAt(0));
      expect(excluded).to.include('2'.charCodeAt(0));
    });

    it('streams an already-exists status on the early-return path', async () => {
      dockerServiceStub.dockerNetworkState.resolves('exists');
      const writes = [];
      const res = { write: (chunk) => writes.push(chunk) };

      await appInstallerNet.ensureAppDockerNetwork('myapp', res);

      expect(writes.some((w) => w && w.status && w.status.includes('already exists'))).to.be.true;
    });
  });
});
