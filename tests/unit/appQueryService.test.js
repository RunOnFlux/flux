const { expect } = require('chai');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const runnableHere = require('../../ZelBack/src/services/appLifecycle/runnableHere');
const appReconciler = require('../../ZelBack/src/services/appMonitoring/appReconciler');
const primaryRoleChanges = require('../../ZelBack/src/services/appLifecycle/primaryRoleChanges');

describe('appQueryService tests', () => {
  let appQueryService;
  let verificationHelperStub;
  let fluxNetworkHelperStub;
  let fluxCommunicationUtilsStub;
  let networkStateServiceStub;
  let dbHelperStub;
  let messageHelperStub;
  let peerIdentityServiceStub;
  let syncthingServiceStub;
  let dockerServiceStub;
  let registryManagerStub;
  let enterpriseHelperStub;
  let appSpecHelpersStub;
  let cacheManagerStub;
  let logStub;
  let configStub;
  let stateMachineStub;
  let volumeLooksStub;
  let peerFolderLivenessStub;
  let fileMountsStub;

  beforeEach(() => {
    // Config stub
    configStub = {
      database: {
        daemon: {
          collections: {
            scannedHeight: 'scannedHeight',
            appsHashes: 'appsHashes',
          },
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
        latestAppSpecification: 1,
      },
    };

    // Stubs
    dbHelperStub = {
      databaseConnection: sinon.stub(),
      findInDatabase: sinon.stub(),
      findOneInDatabase: sinon.stub(),
    };

    messageHelperStub = {
      createDataMessage: sinon.stub(),
      createErrorMessage: sinon.stub(),
      errUnauthorizedMessage: sinon.stub(),
    };

    // The answer as it goes out unsigned; a case about the signing says otherwise.
    peerIdentityServiceStub = {
      AnswerPurpose: { HELD_COMPONENTS: 'held', PROMOTED_FOLDERS: 'promoted' },
      answerSealer: sinon.stub().returns(async (fields) => fields),
    };

    dockerServiceStub = {
      dockerListContainers: sinon.stub(),
      // Mirrors the real predicate rather than returning a constant: these
      // tests assert which containers survive the filter, so a stub that
      // waved everything through would stop testing anything. The real one
      // is pinned by its own cases in dockerService.test.js.
      isAppContainer: (container) => {
        const role = container.Labels && container.Labels['runonflux.role'];
        if (role) return role === 'app';
        const [name = ''] = container.Names || [];
        return name.slice(1, 4) === 'zel' || name.slice(1, 5) === 'flux';
      },
      // Namespacing, for the same reason: heldComponents is compared against a
      // docker name by the peer that reads it, so an identity stub would hide a
      // missing prefix and pass on an answer no caller could match.
      getAppIdentifier: (appName) => (appName.startsWith('zel') || appName.startsWith('flux') ? appName : `flux${appName}`),
      getBaseAppName: (id) => id.replace(/^(flux|zel)/, ''),
    };

    registryManagerStub = {
      appLocation: sinon.stub(),
      appInstallingLocation: sinon.stub(),
      appsListedAt: sinon.stub().resolves([]),
    };

    enterpriseHelperStub = {
      checkAndDecryptAppSpecs: sinon.stub().returnsArg(0), // Return app as-is by default
      withoutEnterpriseSecrets: require('../../ZelBack/src/services/utils/enterpriseHelper').withoutEnterpriseSecrets,
    };

    appSpecHelpersStub = {
      specificationFormatter: sinon.stub().returnsArg(0), // Return app as-is by default
    };

    cacheManagerStub = {
      default: {
        enterpriseAppDecryptionCache: {
          get: sinon.stub().returns(null), // By default, cache misses
          set: sinon.stub(),
        },
      },
    };

    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    };

    // Proxy require
    verificationHelperStub = { verifyPrivilege: sinon.stub().resolves(false) };
    fluxNetworkHelperStub = {
      getLocalSocketAddress: sinon.stub().resolves('10.0.0.9:16127'),
      verifySignedFluxnodeMessage: sinon.stub().resolves(false),
    };
    fluxCommunicationUtilsStub = {
      verifyTimestampInFluxBroadcast: sinon.stub().returns(true),
      BROADCAST_CLOCK_SKEW_MS: 120_000,
    };
    networkStateServiceStub = { isReady: sinon.stub().returns(true) };
    syncthingServiceStub = { getConfigFolders: sinon.stub().resolves([]), getDbFile: sinon.stub(), getDbCompletion: sinon.stub() };
    // what the answer to a named folder is read from
    stateMachineStub = { probeFolderSyncCompletion: sinon.stub(), volumeHoldsItsData: sinon.stub() };
    volumeLooksStub = { askedBy: sinon.stub().returns(null) };
    peerFolderLivenessStub = { peerDeviceId: sinon.stub().resolves(null) };
    fileMountsStub = { emptyFilesIndexed: sinon.stub().resolves(null) };
    appQueryService = proxyquire('../../ZelBack/src/services/appQuery/appQueryService', {
      '../appMonitoring/syncthingFolderStateMachine': stateMachineStub,
      '../appMonitoring/volumeLooks': volumeLooksStub,
      '../appMonitoring/peerFolderLiveness': peerFolderLivenessStub,
      '../appSystem/fileMounts': fileMountsStub,
      config: configStub,
      '../dbHelper': dbHelperStub,
      '../messageHelper': messageHelperStub,
      '../dockerService': dockerServiceStub,
      '../appDatabase/registryManager': registryManagerStub,
      '../utils/enterpriseHelper': enterpriseHelperStub,
      '../utils/appSpecHelpers': appSpecHelpersStub,
      '../utils/cacheManager': cacheManagerStub,
      '../../lib/log': logStub,
      '../verificationHelper': verificationHelperStub,
      '../fluxNetworkHelper': fluxNetworkHelperStub,
      '../fluxCommunicationUtils': fluxCommunicationUtilsStub,
      '../networkStateService': networkStateServiceStub,
      '../peerIdentityService': peerIdentityServiceStub,
      '../syncthingService': syncthingServiceStub,
      '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
        config: configStub,
      }),
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('decryptEnterpriseApps', () => {
    const enterpriseApp = {
      name: 'entApp', version: 8, enterprise: 'CIPHERTEXT', hash: 'h1',
    };

    it('returns non-enterprise apps unchanged without decrypting', async () => {
      const apps = [{ name: 'plain', version: 4 }];
      const result = await appQueryService.decryptEnterpriseApps(apps, { formatSpecs: false });
      expect(result.readable).to.deep.equal(apps);
      expect(result.unreadable).to.deep.equal([]);
      expect(enterpriseHelperStub.checkAndDecryptAppSpecs.called).to.be.false;
    });

    // A spec that did not decrypt has no components, and an app with no
    // components is not a valid app. Reporting it separately is what stops a
    // caller reading "owns no folders" / "has no images" and acting on it.
    it('reports a spec it could not decrypt instead of returning it as an app', async () => {
      // resetBehavior first: a stub's returnsArg(0) (set in beforeEach) otherwise wins over rejects()
      enterpriseHelperStub.checkAndDecryptAppSpecs.resetBehavior();
      enterpriseHelperStub.checkAndDecryptAppSpecs.rejects(new Error('enterpriseKey is mandatory'));

      const result = await appQueryService.decryptEnterpriseApps([enterpriseApp], { formatSpecs: false });

      expect(result.readable).to.deep.equal([]);
      expect(result.unreadable).to.deep.equal([enterpriseApp]);
    });

    it('keeps the readable apps when one of several cannot be decrypted', async () => {
      const plain = { name: 'plain', version: 4 };
      enterpriseHelperStub.checkAndDecryptAppSpecs.resetBehavior();
      enterpriseHelperStub.checkAndDecryptAppSpecs.rejects(new Error('enterpriseKey is mandatory'));

      const result = await appQueryService.decryptEnterpriseApps([plain, enterpriseApp], { formatSpecs: false });

      expect(result.readable).to.deep.equal([plain]);
      expect(result.unreadable).to.deep.equal([enterpriseApp]);
    });

    // listing callers want the app to still appear, in the position it was in
    it('puts an undecryptable spec back in place for listing', async () => {
      const first = { name: 'first', version: 4 };
      const last = { name: 'last', version: 4 };
      enterpriseHelperStub.checkAndDecryptAppSpecs.resetBehavior();
      enterpriseHelperStub.checkAndDecryptAppSpecs.rejects(new Error('enterpriseKey is mandatory'));

      const { inPlace, readable, unreadable } = await appQueryService.decryptEnterpriseApps(
        [first, enterpriseApp, last], { formatSpecs: false },
      );

      // inPlace keeps the caller's order with the unreadable spec where it was;
      // readable is the same list minus it, so an acting caller cannot be handed
      // a spec whose components are still inside the blob
      expect(inPlace).to.deep.equal([first, enterpriseApp, last]);
      expect(readable).to.deep.equal([first, last]);
      expect(unreadable).to.deep.equal([enterpriseApp]);
    });

    // Call-volume contract: with many components in defer loops, benchd must
    // not be hammered. Concurrent decrypts of the same spec share one in-flight
    // attempt, and a failure is remembered briefly so retries inside the window
    // are answered from the failure cache (lenient callers get the encrypted
    // spec back, strict callers get the rethrow) - one benchd attempt per app
    // per window, regardless of component count. Successes are unaffected.
    describe('benchd call volume under failure', () => {
      it('shares one in-flight decryption across concurrent callers of the same spec', async () => {
        const decrypted = { ...enterpriseApp, compose: [{ name: 'c1' }] };
        let release;
        const gate = new Promise((res) => { release = res; });
        enterpriseHelperStub.checkAndDecryptAppSpecs.resetBehavior();
        enterpriseHelperStub.checkAndDecryptAppSpecs.callsFake(async () => {
          await gate;
          return decrypted;
        });

        const p1 = appQueryService.decryptEnterpriseApps([enterpriseApp], { formatSpecs: false });
        const p2 = appQueryService.decryptEnterpriseApps([enterpriseApp], { formatSpecs: false });
        release();
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(enterpriseHelperStub.checkAndDecryptAppSpecs.callCount, 'concurrent callers must share one benchd attempt').to.equal(1);
        expect(r1.readable[0].compose).to.have.lengthOf(1);
        expect(r2.readable[0].compose).to.have.lengthOf(1);
      });

      it('remembers a decryption failure briefly - retries inside the window skip benchd', async () => {
        enterpriseHelperStub.checkAndDecryptAppSpecs.resetBehavior();
        enterpriseHelperStub.checkAndDecryptAppSpecs.rejects(new Error('benchd unavailable'));
        const clock = sinon.useFakeTimers();
        try {
          await appQueryService.decryptEnterpriseApps([enterpriseApp], { formatSpecs: false });
          await appQueryService.decryptEnterpriseApps([enterpriseApp], { formatSpecs: false });
          expect(enterpriseHelperStub.checkAndDecryptAppSpecs.callCount, 'second call inside the window must not hit benchd').to.equal(1);

          clock.tick(61 * 1000); // past the failure window - benchd may have recovered
          await appQueryService.decryptEnterpriseApps([enterpriseApp], { formatSpecs: false });
          expect(enterpriseHelperStub.checkAndDecryptAppSpecs.callCount, 'after the window the decrypt is retried').to.equal(2);
        } finally {
          clock.restore();
        }
      });

      it('a remembered failure answers the next caller without another benchd call', async () => {
        enterpriseHelperStub.checkAndDecryptAppSpecs.resetBehavior();
        enterpriseHelperStub.checkAndDecryptAppSpecs.rejects(new Error('benchd unavailable'));

        await appQueryService.decryptEnterpriseApps([enterpriseApp], { formatSpecs: false }); // seeds the failure window
        const again = await appQueryService.decryptEnterpriseApps([enterpriseApp], { formatSpecs: false });

        expect(again.unreadable, 'the spec is still reported unreadable').to.deep.equal([enterpriseApp]);
        expect(enterpriseHelperStub.checkAndDecryptAppSpecs.callCount, 'the cached failure answers without re-hitting benchd').to.equal(1);
      });
    });
  });

  describe('replicates', () => {
    const installed = (...apps) => {
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('appsDatabase') });
      dbHelperStub.findInDatabase.callsFake(async (database, collection, query) => apps.filter((app) => query.name.$in.includes(app.name)));
    };

    it('says of each component whether its specification has syncthing replicate its volume', async () => {
      installed({
        name: 'shop',
        version: 8,
        compose: [{ name: 'db', containerData: 'r:/data' }, { name: 'files', containerData: 's:/data' }, { name: 'game', containerData: 'g:/data' }, { name: 'web', containerData: '/www' }],
      }, { name: 'old', version: 3, containerData: 's:/data' });
      expect(await Promise.all(['fluxdb_shop', 'fluxfiles_shop', 'fluxgame_shop', 'fluxold', 'fluxweb_shop'].map((id) => appQueryService.replicates(id))))
        .to.deep.equal([true, true, true, true, false]);
    });

    it('answers null for a component none installed has, one whose specification does not decrypt, and a table that cannot be read', async () => {
      installed({ name: 'shop', version: 8, enterprise: 'CIPHERTEXT', hash: 'replicates1', compose: [] });
      expect(await appQueryService.replicates('fluxdb_other')).to.equal(null);
      expect(await appQueryService.replicates('fluxdb_shop')).to.equal(null);
      dbHelperStub.findInDatabase.rejects(new Error('database down'));
      expect(await appQueryService.replicates('fluxdb_shop')).to.equal(null);
    });
  });

  describe('fileMountNames', () => {
    const component = (name, containerData) => ({ name, containerData });
    // The table, read as the filter asks.
    const installed = (...apps) => {
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('appsDatabase') });
      dbHelperStub.findInDatabase.callsFake(async (database, collection, query) => apps.filter((app) => query.name.$in.includes(app.name)));
    };

    it('names a component\'s own file mounts and the files other components mount from it', async () => {
      installed({
        name: 'shop',
        version: 8,
        compose: [
          component('db', 'r:/data|f:my.cnf:/etc/my.cnf|m:logs:/logs'),
          component('web', '/www|f:nginx.conf:/etc/nginx.conf|cf:0:shared.key:/run/key'),
          component('job', '/job'),
        ],
      });

      expect(await appQueryService.fileMountNames('fluxdb_shop')).to.have.members(['my.cnf', 'shared.key']);
      expect(await appQueryService.fileMountNames('fluxweb_shop')).to.deep.equal(['nginx.conf']);
      expect(await appQueryService.fileMountNames('fluxjob_shop')).to.deep.equal([]);
    });

    it('names the file mounts of an app without components', async () => {
      installed({ name: 'old', version: 3, containerData: 'r:/data|f:a.conf:/a' });
      expect(await appQueryService.fileMountNames('fluxold')).to.deep.equal(['a.conf']);
    });

    it('names the file mounts of an app whose own name begins as the prefix does', async () => {
      installed({ name: 'fluxold', version: 8, compose: [component('web', '/www|f:a.conf:/a')] }, { name: 'zelold', version: 3, containerData: '/data|f:b.conf:/b' });
      expect(await appQueryService.fileMountNames('fluxweb_fluxold')).to.deep.equal(['a.conf']);
      expect(await appQueryService.fileMountNames('zelold')).to.deep.equal(['b.conf']);
    });

    it('answers null for a component none installed has', async () => {
      installed({ name: 'shop', version: 8, compose: [component('web', '/www')] });

      expect(await appQueryService.fileMountNames('fluxdb_shop')).to.equal(null);
      expect(await appQueryService.fileMountNames('fluxweb_other')).to.equal(null);
    });

    it('answers null when the specification does not decrypt, or the table cannot be read', async () => {
      installed({ name: 'shop', version: 8, enterprise: 'CIPHERTEXT', hash: 'names1', compose: [] });
      enterpriseHelperStub.checkAndDecryptAppSpecs.resetBehavior();
      enterpriseHelperStub.checkAndDecryptAppSpecs.rejects(new Error('fluxbenchd did not answer'));
      expect(await appQueryService.fileMountNames('fluxweb_shop')).to.equal(null);

      dbHelperStub.findInDatabase.rejects(new Error('db down'));
      expect(await appQueryService.fileMountNames('fluxweb_shop')).to.equal(null);
    });
  });

  describe('installedAppsListedAt', () => {
    const installed = (apps) => {
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('appsDatabase') });
      dbHelperStub.findInDatabase.resolves(apps);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: apps });
    };

    it('names the installed apps the network lists at the address, and no others', async () => {
      installed([{ name: 'kept' }, { name: 'elsewhere' }]);
      registryManagerStub.appsListedAt.withArgs('198.51.100.1:16127').resolves(['kept', 'notinstalled']);

      expect(await appQueryService.installedAppsListedAt('198.51.100.1:16127')).to.deep.equal(['kept']);
    });

    it('rejects when the installed apps cannot be read', async () => {
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('appsDatabase') });
      dbHelperStub.findInDatabase.rejects(new Error('db down'));
      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'db down' } });
      registryManagerStub.appsListedAt.resolves(['kept']);

      const error = await appQueryService.installedAppsListedAt('198.51.100.1:16127').catch((caught) => caught);

      expect(error).to.be.an('error');
      expect(error.message).to.include('db down');
      sinon.assert.notCalled(registryManagerStub.appsListedAt);
    });
  });

  describe('installedApps', () => {
    it('should return installed apps from database', async () => {
      const mockApps = [
        { name: 'app1', version: 4 },
        { name: 'app2', version: 3 },
      ];
      const mockDb = {
        db: sinon.stub().returns('appsDatabase'),
      };

      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findInDatabase.resolves(mockApps);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: mockApps });

      const result = await appQueryService.installedApps();

      expect(result).to.deep.equal({ status: 'success', data: mockApps });
      expect(dbHelperStub.findInDatabase.calledOnce).to.be.true;
      expect(messageHelperStub.createDataMessage.calledWith(mockApps)).to.be.true;
    });

    it('should return installed apps with specific appname from query', async () => {
      const mockApp = { name: 'app1', version: 4 };
      const mockDb = {
        db: sinon.stub().returns('appsDatabase'),
      };
      const req = {
        params: { appname: 'app1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findInDatabase.resolves([mockApp]);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: [mockApp] });

      await appQueryService.installedApps(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(dbHelperStub.findInDatabase.calledOnce).to.be.true;
    });

    it('should handle string parameter for appname', async () => {
      const mockApp = [{ name: 'app1', version: 4 }];
      const mockDb = {
        db: sinon.stub().returns('appsDatabase'),
      };

      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findInDatabase.resolves(mockApp);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: mockApp });

      const result = await appQueryService.installedApps('app1');

      expect(result).to.deep.equal({ status: 'success', data: mockApp });
      expect(dbHelperStub.findInDatabase.calledOnce).to.be.true;
    });

    it('should return error message on database failure', async () => {
      const mockDb = {
        db: sinon.stub().returns('appsDatabase'),
      };
      const error = new Error('Database error');

      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findInDatabase.rejects(error);
      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'Database error' } });

      const result = await appQueryService.installedApps();

      expect(result.status).to.equal('error');
      expect(messageHelperStub.createErrorMessage.calledOnce).to.be.true;
      expect(logStub.error.calledWith(error)).to.be.true;
    });

    it('should answer a listing without an enterprise app\'s compose and contacts', async () => {
      const mockApps = [
        {
          name: 'ent', version: 8, enterprise: 'blob', compose: [{ name: 'web' }], contacts: ['a@b.c'],
        },
        { name: 'plain', version: 4, compose: [{ name: 'web' }] },
      ];
      const res = { json: sinon.stub() };
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('appsDatabase') });
      dbHelperStub.findInDatabase.resolves(mockApps);
      messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));

      await appQueryService.installedApps({ params: {}, query: {} }, res);

      const { data } = res.json.firstCall.args[0];
      expect(data[0].compose).to.eql([]);
      expect(data[0].contacts).to.eql([]);
      expect(data[1].compose).to.eql([{ name: 'web' }]);
    });

    it('should return apps data with response passed', async () => {
      const mockApps = [
        { name: 'app1', version: 4 },
        { name: 'app2', version: 3 },
      ];
      const mockDb = {
        db: sinon.stub().returns('appsDatabase'),
      };
      const res = {
        json: sinon.stub(),
      };
      const req = {
        params: { appname: 'appName' },
        query: {},
      };

      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findInDatabase.resolves(mockApps);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: mockApps });

      await appQueryService.installedApps(req, res);

      expect(res.json.calledOnceWith({ status: 'success', data: mockApps })).to.be.true;
    });

    it('should return error with response passed on database failure', async () => {
      const mockDb = {
        db: sinon.stub().returns('appsDatabase'),
      };
      const error = new Error('Database error');
      const res = {
        json: sinon.stub(),
      };
      const req = 'appName';

      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findInDatabase.rejects(error);
      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'Database error' } });

      await appQueryService.installedApps(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(logStub.error.calledWith(error)).to.be.true;
    });
  });

  describe('listRunningApps', () => {
    it('should return running flux apps', async () => {
      const mockContainers = [
        {
          Names: ['/flux_app1'], HostConfig: {}, NetworkSettings: {}, Mounts: [],
        },
        {
          Names: ['/zel_app2'], HostConfig: {}, NetworkSettings: {}, Mounts: [],
        },
        {
          Names: ['/other_app'], HostConfig: {}, NetworkSettings: {}, Mounts: [],
        },
      ];
      const expectedApps = [
        { Names: ['/flux_app1'] },
        { Names: ['/zel_app2'] },
      ];

      dockerServiceStub.dockerListContainers.resolves(mockContainers);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: expectedApps });

      const result = await appQueryService.listRunningApps();

      expect(result).to.deep.equal({ status: 'success', data: expectedApps });
      expect(dockerServiceStub.dockerListContainers.calledWith(false)).to.be.true;
    });

    it('should return empty array when no flux apps are running', async () => {
      dockerServiceStub.dockerListContainers.resolves([]);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: [] });

      const result = await appQueryService.listRunningApps();

      expect(result).to.deep.equal({ status: 'success', data: [] });
    });

    it('should handle docker service errors', async () => {
      const error = new Error('Docker error');

      dockerServiceStub.dockerListContainers.rejects(error);
      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'Docker error' } });

      const result = await appQueryService.listRunningApps();

      expect(result.status).to.equal('error');
      expect(logStub.error.calledWith(error)).to.be.true;
    });

    // An app under backup or restore stays routed to: each container the
    // operation took down is listed as running. One that was already stopped is
    // not - a standby's g: component, an operator-stopped one, a crashed one.
    describe('during a backup or restore', () => {
      // eslint-disable-next-line global-require
      const globalState = require('../../ZelBack/src/services/utils/globalState');
      const exited = (name) => ({
        Names: [`/${name}`], State: 'exited', HostConfig: {}, NetworkSettings: {}, Mounts: [],
      });

      beforeEach(() => {
        dockerServiceStub.dockerListContainers.withArgs(false).resolves([]); // nothing running
        dockerServiceStub.dockerListContainers.withArgs(true).resolves([exited('fluxwww_App'), exited('fluxdb_App')]);
        messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));
      });
      afterEach(() => { globalState.operationStoppedContainers.clear(); });

      it('lists a container the operation took down as running', async () => {
        globalState.operationStoppedContainers.add('fluxwww_App');

        const result = await appQueryService.listRunningApps();

        expect(result.data.map((app) => app.Names[0])).to.deep.equal(['/fluxwww_App']);
      });

      it('does not list a stopped container of the same app the operation did not take down', async () => {
        operationRegistry.acquire('App', 'backup', 'test');
        try {
          globalState.operationStoppedContainers.add('fluxwww_App');

          const result = await appQueryService.listRunningApps();

          expect(result.data.map((app) => app.Names[0])).to.not.include('/fluxdb_App');
        } finally {
          operationRegistry.clear();
        }
      });
    });
  });

  // A container docker reports in full, so every assertion below is about what
  // reaches the caller rather than about what the stub was told to return.
  const dockerContainer = {
    Id: '9f2c1b0e4d3a',
    Names: ['/fluxwww_App'],
    Image: 'someregistry.example/private:1.2.3',
    ImageID: 'sha256:0123456789abcdef',
    Command: '/entrypoint.sh --serve',
    Created: 1700000000,
    Ports: [{ PrivatePort: 8080, PublicPort: 31000, Type: 'tcp' }],
    Labels: { 'org.opencontainers.image.revision': 'a1b2c3d4' },
    State: 'running',
    Status: 'Up 2 hours',
    HostConfig: {},
    NetworkSettings: {},
    Mounts: [],
  };

  describe('publicContainerView', () => {
    // The whole key set, not a list of fields that must be absent: a view built
    // from three names cannot grow a fourth, and this is the assertion that says
    // so. A field docker adds in a future version fails here rather than being
    // published until someone reads a listing and notices.
    it('carries three fields and nothing else', () => {
      const [view] = appQueryService.publicContainerView([dockerContainer]);

      expect(Object.keys(view).sort()).to.deep.equal(['Names', 'State', 'Status']);
    });

    it('reports nothing of the image, its entrypoint, its ports or its build', () => {
      const [view] = appQueryService.publicContainerView([dockerContainer]);

      ['Id', 'Image', 'ImageID', 'Command', 'Ports', 'Labels', 'Created'].forEach((field) => {
        expect(view, field).to.not.have.property(field);
      });
    });

    // FDM builds /flux{component}_{app} and matches Names[0] exactly, failing
    // closed when it does not - a bare name, or one with the prefix stripped,
    // takes every g: app out of routing.
    it("keeps Names as docker's array, verbatim", () => {
      const [view] = appQueryService.publicContainerView([dockerContainer]);

      expect(view.Names).to.deep.equal(['/fluxwww_App']);
      expect(view.State).to.equal('running');
      expect(view.Status).to.equal('Up 2 hours');
    });

    it('leaves the container it was given untouched', () => {
      const container = { ...dockerContainer };

      appQueryService.publicContainerView([container]);

      expect(container).to.deep.equal(dockerContainer);
    });

    it('answers an empty listing with an empty view', () => {
      expect(appQueryService.publicContainerView([])).to.deep.equal([]);
    });
  });

  describe('listRunningAppsApi', () => {
    it('answers with the public view rather than the container object', async () => {
      dockerServiceStub.dockerListContainers.resolves([dockerContainer]);
      messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));
      const res = { json: sinon.stub() };

      await appQueryService.listRunningAppsApi({}, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0]).to.deep.equal({
        status: 'success',
        data: [{ Names: ['/fluxwww_App'], State: 'running', Status: 'Up 2 hours' }],
      });
    });

    // The route is cached, and apicache keys on the request URL alone, so an
    // answer given to one caller is the answer every later caller gets. Two
    // different callers therefore have to be handed the same thing.
    it('answers the same whoever is asking', async () => {
      dockerServiceStub.dockerListContainers.resolves([dockerContainer]);
      messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));
      const anonymous = { json: sinon.stub() };
      const authenticated = { json: sinon.stub() };

      await appQueryService.listRunningAppsApi({ headers: {} }, anonymous);
      await appQueryService.listRunningAppsApi({ headers: { zelidauth: 'zelid=x&signature=y' } }, authenticated);

      expect(authenticated.json.firstCall.args[0]).to.deep.equal(anonymous.json.firstCall.args[0]);
    });

    it('hands an error envelope back as it is', async () => {
      dockerServiceStub.dockerListContainers.rejects(new Error('Docker error'));
      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'Docker error' } });
      const res = { json: sinon.stub() };

      await appQueryService.listRunningAppsApi({}, res);

      expect(res.json.calledOnceWith({ status: 'error', data: { message: 'Docker error' } })).to.be.true;
    });
  });

  // The apps installed on this node, as the local database answers them.
  const installedAppsAre = (apps) => {
    dbHelperStub.databaseConnection.returns({ db: () => ({}) });
    dbHelperStub.findInDatabase.resolves(apps);
  };
  // Two g: components and one that runs on every instance; the anchor is db.
  const twoElected = {
    name: 'App',
    version: 7,
    compose: [
      { name: 'cache', containerData: '/cache' },
      { name: 'db', containerData: 'g:/data' },
      { name: 'web', containerData: 'g:/srv' },
    ],
  };
  const oneElected = { name: 'Solo', version: 7, compose: [{ name: 'game', containerData: 'g:/data' }, { name: 'web', containerData: '/www' }] };

  describe('heldComponents', () => {
    // What a peer mid-election is told this node owns. Answering short here is not
    // a stale reading - it is a second container started on a volume this node is
    // already writing, which corrupts it.

    beforeEach(() => {
      installedAppsAre([]);
    });

    // A primary back from a stop: its folder still sends, paused, and nothing runs
    // or is committed while it decides whether another holder took over.
    it('reports a component whose folder sends here, with nothing running, committed or stopped', async () => {
      syncthingServiceStub.getConfigFolders.resolves([{ id: 'fluxwww_App', type: 'sendreceive' }]);

      const result = await held();

      expect(result).to.deep.equal(['fluxwww_App']);
    });

    it('reports a folder that sends while syncthing is paused, and not one that receives', async () => {
      syncthingServiceStub.getConfigFolders.resolves([
        { id: 'fluxwww_App', type: 'sendreceive', paused: true },
        { id: 'fluxdb_App', type: 'receiveonly', paused: true },
      ]);

      const result = await held();

      expect(result).to.deep.equal(['fluxwww_App']);
    });

    it('answers that it cannot say yet while syncthing cannot say which folders send', async () => {
      syncthingServiceStub.getConfigFolders.rejects(new Error('connect ECONNREFUSED'));
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));

      const result = await held({ running: ['fluxdb_App'] });

      expect(result.status).to.equal('error');
      expect(result.data.message).to.equal('Which folders send here is not known yet');
    });
    // The three sources, each independently switchable, because the point of every
    // case below is which one carried the answer.
    const held = async ({
      running = [], committed = [], stopped = [], promoting = [],
    } = {}) => {
      dockerServiceStub.dockerListContainers.resolves(running.map((name) => ({ Names: [`/${name}`] })));
      sinon.stub(appReconciler, 'committedIdentifiers').returns(committed);
      sinon.stub(primaryRoleChanges, 'promotingIdentifiers').returns(promoting);
      sinon.stub(appsRuntimeState, 'operatorHeldIdentifiers').resolves(stopped);
      messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));
      const answer = await appQueryService.heldComponents();
      return answer?.status === 'success' ? answer.data : answer;
    };

    // A node becoming the primary has committed before its folder sends and long
    // before its container runs. A peer asking in that window must hear held.
    it('reports a component this node is becoming the primary of, before anything runs', async () => {
      const result = await held({ promoting: ['www_App'] });

      expect(result).to.deep.equal(['fluxwww_App']);
    });

    it('reports a component the operator stopped, with no container and nothing committed', async () => {
      // The regression. `appstop` is durable and node-local: the election skips
      // this node and the reconciler leaves the container down. Before this, none
      // of that reached a peer - it saw no container, no commitment, and elected a
      // new primary over an owner who had stopped theirs to work on it.
      const result = await held({ stopped: ['www_App'] });

      expect(result).to.deep.equal(['fluxwww_App']);
    });

    it('namespaces a stopped identifier the way the caller asks about it', async () => {
      // The lock store is keyed on the bare identifier and the election compares
      // against the docker name, so an unprefixed entry would never match and the
      // hold would silently do nothing.
      const result = await held({ stopped: ['www_App', 'zelKadena'] });

      expect(result).to.deep.equal(['fluxwww_App', 'zelKadena']);
    });

    it('unions the three sources and reports each component once', async () => {
      const result = await held({
        running: ['fluxwww_App'],
        committed: ['www_App'],
        stopped: ['www_App'],
      });

      expect(result).to.deep.equal(['fluxwww_App']);
    });

    // Each source is the SOLE carrier of one name. Feeding all three the same
    // identifier pins the dedup but says nothing about the sources themselves:
    // a dropped source loses nothing there, and the pre-start window committed
    // exists for - installed, not yet running, invisible to a peer - would be
    // lost with no test able to see it.
    it('reports a component that only one source carries, for each source', async () => {
      const result = await held({
        running: ['fluxa_App'],
        committed: ['b_App'],
        stopped: ['c_App'],
      });

      expect(result).to.deep.equal(['fluxa_App', 'fluxb_App', 'fluxc_App']);
    });

    it('still reports a running container that carries no lock and no commitment', async () => {
      const result = await held({ running: ['fluxapi_App'] });

      expect(result).to.deep.equal(['fluxapi_App']);
    });

    it('holds nothing when the node holds nothing', async () => {
      expect(await held()).to.deep.equal([]);
    });

    it('fails the request when the lock store cannot be read, rather than answering short', async () => {
      // A peer reads a short answer as "free". Both failure directions have to land
      // in the error path so the caller sees a node that could not answer, not a
      // node that answered nothing.
      dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxwww_App'] }]);
      sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
      sinon.stub(appsRuntimeState, 'operatorHeldIdentifiers').rejects(new Error('no primary available'));
      messageHelperStub.createErrorMessage.returns({ status: 'error' });

      const result = await appQueryService.heldComponents();

      expect(result).to.deep.equal({ status: 'error' });
      expect(messageHelperStub.createDataMessage.called, 'answered with a list built from a failed read').to.be.false;
    });

    // A release that elects one g: component asks a peer only about the app's
    // anchor. To it a node holding another of the app's g: components holds
    // nothing, and it starts the app beside that node.
    describe('an app with more than one g: component', () => {
      beforeEach(() => {
        installedAppsAre([twoElected, oneElected]);
      });

      it('reports the anchor of an app it runs a later g: component of', async () => {
        const result = await held({ running: ['fluxweb_App'] });

        expect(result).to.have.members(['fluxweb_App', 'fluxdb_App']);
      });

      it('reports the anchor of an app whose later g: component\'s folder alone sends here', async () => {
        syncthingServiceStub.getConfigFolders.resolves([{ id: 'fluxweb_App', type: 'sendreceive' }]);

        const result = await held();

        expect(result).to.have.members(['fluxweb_App', 'fluxdb_App']);
      });

      it('reports the anchor of an app it is becoming the primary of', async () => {
        const result = await held({ promoting: ['web_App'] });

        expect(result).to.have.members(['fluxweb_App', 'fluxdb_App']);
      });

      // The non-elected component runs on every instance: holding it is not
      // holding the app.
      it('adds nothing for a component that is not elected', async () => {
        const result = await held({ running: ['fluxcache_App'] });

        expect(result).to.deep.equal(['fluxcache_App']);
      });

      it('adds nothing for an app with one g: component', async () => {
        const result = await held({ running: ['fluxweb_Solo'] });

        expect(result).to.deep.equal(['fluxweb_Solo']);
      });

      it('adds nothing when it holds none of the app', async () => {
        expect(await held()).to.deep.equal([]);
      });
    });

    it('fails the request when the installed apps cannot be read, rather than answering without the anchors', async () => {
      dbHelperStub.findInDatabase.rejects(new Error('no primary available'));
      messageHelperStub.createErrorMessage.returns({ status: 'error' });

      const result = await held({ running: ['fluxweb_App'] });

      expect(result).to.deep.equal({ status: 'error' });
    });
  });

  // The same account as a peer asks it: sealed - signed over the caller's
  // challenge, by the route - and read at most once a second.
  describe('heldComponentsAnswer', () => {
    // A clock this suite moves: every case starts well past the last case's read.
    let nowNs = 10n ** 15n;
    const res = () => ({ json: sinon.stub().returnsArg(0) });
    const sealWith = (seal) => peerIdentityServiceStub.answerSealer.returns(seal);
    let cannotRun;

    beforeEach(() => {
      installedAppsAre([]);
      nowNs += 10n ** 10n;
      sinon.stub(process.hrtime, 'bigint').callsFake(() => nowNs);
      dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxwww_App'] }]);
      sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
      sinon.stub(appsRuntimeState, 'operatorHeldIdentifiers').resolves([]);
      sinon.stub(appsRuntimeState, 'operatorStoppedIdentifiers').resolves([]);
      cannotRun = [];
      sinon.stub(runnableHere, 'readCannotRunHere').callsFake(async () => (app) => cannotRun.filter((identifier) => identifier.endsWith(`_${app.name}`)));
      messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));
      sealWith((fields) => Promise.resolve({ ...fields, sealed: true }));
    });

    it('answers what this node holds, as `held` and `decided`, signed as held components over the request', async () => {
      const req = { body: { challenge: 'c'.repeat(32) } };

      const answer = await appQueryService.heldComponentsAnswer(req, res());

      expect(answer).to.deep.equal({
        status: 'success',
        data: {
          held: ['fluxwww_App'], decided: ['fluxwww_App'], startable: {}, sealed: true,
        },
      });
      sinon.assert.calledOnceWithExactly(peerIdentityServiceStub.answerSealer, 'held', req.body);
    });

    // A peer asking whether this node has DECIDED it holds the app reads the
    // anchor there too, and only where a g: component of the app is decided.
    it('carries the anchor in each list only where that list holds the app', async () => {
      installedAppsAre([twoElected]);
      dockerServiceStub.dockerListContainers.resolves([]);
      syncthingServiceStub.getConfigFolders.resolves([{ id: 'fluxweb_App', type: 'sendreceive' }]);

      const answer = await appQueryService.heldComponentsAnswer({ body: {} }, res());

      expect(answer.data.held).to.have.members(['fluxweb_App', 'fluxdb_App']);
      expect(answer.data.decided).to.deep.equal([]);
    });

    it('carries the anchor as decided when a later g: component is decided here', async () => {
      installedAppsAre([twoElected]);
      dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxweb_App'] }]);

      const answer = await appQueryService.heldComponentsAnswer({ body: {} }, res());

      expect(answer.data.decided).to.have.members(['fluxweb_App', 'fluxdb_App']);
    });

    it('holds a component whose folder alone sends here without having decided it', async () => {
      syncthingServiceStub.getConfigFolders.resolves([{ id: 'fluxgame_App', type: 'sendreceive' }]);

      const answer = await appQueryService.heldComponentsAnswer({}, res());

      expect(answer.data.held).to.have.members(['fluxwww_App', 'fluxgame_App']);
      expect(answer.data.decided).to.deep.equal(['fluxwww_App']);
    });

    describe('what it could start', () => {
      // Containers here, up or down, and the ones that are up.
      const containers = (all, up = []) => {
        const listed = (names) => names.map((name) => ({ Names: [`/${name}`] }));
        dockerServiceStub.dockerListContainers.callsFake(async (every) => listed(every ? all : up));
      };
      const startable = async () => (await appQueryService.heldComponentsAnswer({}, res())).data.startable;

      // Each copy as syncthing gives it, whole unless a case says otherwise.
      let copies;
      let held;

      beforeEach(() => {
        installedAppsAre([twoElected, oneElected]);
        nowNs += 10n ** 10n;
        copies = {};
        held = {};
        sinon.stub(appsRuntimeState, 'dataHold').callsFake(async (name) => held[name] ?? null);
        stateMachineStub.getFolderSyncCompletion = sinon.stub().callsFake(async (folder) => ({
          state: 'idle', needTotalItems: 0, globalBytes: 7, ownedEmptyFiles: 0, ...copies[folder],
        }));
      });

      it('names each g: component whose container is here and down, and no other component', async () => {
        containers(['fluxcache_App', 'fluxdb_App', 'fluxweb_App', 'fluxweb_Solo']);

        expect(await startable()).to.deep.equal({ fluxdb_App: true, fluxweb_App: true });
      });

      it('leaves out one it holds', async () => {
        containers(['fluxdb_App', 'fluxweb_App', 'fluxgame_Solo'], ['fluxgame_Solo']);

        expect(await startable()).to.deep.equal({ fluxdb_App: true, fluxweb_App: true });
      });

      it('leaves out one whose data is held, and says nothing of them while a hold cannot be read', async () => {
        containers(['fluxdb_App', 'fluxweb_App']);
        held.fluxweb_App = { reason: 'volumeLostItsData', at: 1, scanned: false };

        expect(await startable()).to.deep.equal({ fluxdb_App: true });

        nowNs += 10n ** 10n;
        appsRuntimeState.dataHold.rejects(new Error('database down'));
        expect(await startable()).to.equal(undefined);
      });

      it('leaves out one its operator stopped', async () => {
        containers(['fluxdb_App', 'fluxweb_App']);
        appsRuntimeState.operatorStoppedIdentifiers.resolves(['web_App']);

        expect(await startable()).to.deep.equal({ fluxdb_App: true });
      });

      it('says whether each whole copy holds data, and leaves out one that is not whole', async () => {
        containers(['fluxdb_App', 'fluxweb_App', 'fluxgame_Solo']);
        copies.fluxdb_App = { globalBytes: 0 };
        copies.fluxweb_App = { needTotalItems: 1 };
        copies.fluxgame_Solo = { state: 'syncing' };

        expect(await startable()).to.deep.equal({ fluxdb_App: false });
      });

      // As syncthing 2.1.7 gives it once such a folder is scanned: idle, and in need of nothing.
      it('leaves out a copy whose files are gone from its disk while it receives', async () => {
        containers(['fluxdb_App', 'fluxweb_App']);
        copies.fluxweb_App = { globalBytes: 5000, localBytes: 0, receiveOnlyChangedDeletes: 1 };

        expect(await startable()).to.deep.equal({ fluxdb_App: true });
      });

      it('takes the owner\'s empty files for data, and leaves out a copy whose empty files cannot be told apart', async () => {
        containers(['fluxdb_App', 'fluxweb_App']);
        copies.fluxdb_App = { globalBytes: 0, ownedEmptyFiles: 2 };
        copies.fluxweb_App = { globalBytes: 0, ownedEmptyFiles: null };

        expect(await startable()).to.deep.equal({ fluxdb_App: true });
      });

      it('leaves out a copy syncthing cannot answer for', async () => {
        containers(['fluxgame_Solo']);
        stateMachineStub.getFolderSyncCompletion.resolves(null);

        expect(await startable()).to.deep.equal({});
      });

      it('asks syncthing for a copy once in five seconds, however often it is asked', async () => {
        containers(['fluxgame_Solo']);
        await startable();
        nowNs += 4n * 10n ** 9n;
        await startable();
        sinon.assert.calledOnce(stateMachineStub.getFolderSyncCompletion);

        nowNs += 10n ** 9n;
        await startable();
        sinon.assert.calledTwice(stateMachineStub.getFolderSyncCompletion);
      });

      it('leaves out every g: component of an app a component of which cannot run here', async () => {
        containers(['fluxdb_App', 'fluxweb_App', 'fluxgame_Solo']);
        cannotRun = ['cache_App'];

        expect(await startable()).to.deep.equal({ fluxgame_Solo: true });
      });

      it('says nothing of it while what cannot run here cannot be read', async () => {
        containers(['fluxgame_Solo']);
        runnableHere.readCannotRunHere.rejects(new Error('no primary available'));

        expect(await startable()).to.equal(undefined);
      });

      it('says nothing of it, and still what it holds, while the stops cannot be read', async () => {
        containers(['fluxgame_Solo'], ['fluxgame_Solo']);
        appsRuntimeState.operatorStoppedIdentifiers.rejects(new Error('no primary available'));

        const answer = await appQueryService.heldComponentsAnswer({}, res());

        expect(answer.data.startable).to.equal(undefined);
        expect(answer.data.decided).to.deep.equal(['fluxgame_Solo']);
      });
    });

    it('answers that it cannot say yet, unsigned, while syncthing cannot say which folders send here', async () => {
      syncthingServiceStub.getConfigFolders.rejects(new Error('connect ECONNREFUSED'));
      const seal = sinon.spy((fields) => Promise.resolve(fields));
      sealWith(seal);

      const answer = await appQueryService.heldComponentsAnswer({}, res());

      expect(answer.status).to.equal('error');
      expect(answer.data.message).to.equal('Which folders send here is not known yet');
      sinon.assert.notCalled(seal);
    });

    it('reads the account at most once a second however often it is asked', async () => {
      await appQueryService.heldComponentsAnswer({}, res());
      nowNs += 999n * 10n ** 6n;
      await appQueryService.heldComponentsAnswer({}, res());
      expect(syncthingServiceStub.getConfigFolders.callCount).to.equal(1);
      const { callCount } = dockerServiceStub.dockerListContainers;

      nowNs += 10n ** 6n;
      await appQueryService.heldComponentsAnswer({}, res());
      expect(dockerServiceStub.dockerListContainers.callCount).to.equal(2 * callCount);
      expect(syncthingServiceStub.getConfigFolders.callCount).to.equal(2);
    });

    it('signs each answer for its own call, even when the account is reused', async () => {
      peerIdentityServiceStub.answerSealer.callsFake((purpose, body) => (fields) => Promise.resolve({ ...fields, challenge: body.challenge }));

      const first = await appQueryService.heldComponentsAnswer({ body: { challenge: 'one' } }, res());
      const second = await appQueryService.heldComponentsAnswer({ body: { challenge: 'two' } }, res());

      expect(first.data.challenge).to.equal('one');
      expect(second.data.challenge).to.equal('two');
    });

    it('passes a failed account on as the error it is, unsigned and not remembered', async () => {
      appsRuntimeState.operatorHeldIdentifiers.rejects(new Error('no primary available'));
      const seal = sinon.spy((fields) => Promise.resolve(fields));
      sealWith(seal);

      const answer = await appQueryService.heldComponentsAnswer({}, res());
      appsRuntimeState.operatorHeldIdentifiers.resolves([]);
      const next = await appQueryService.heldComponentsAnswer({}, res());

      expect(answer.status).to.equal('error');
      expect(seal.calledOnce, 'only the good account was signed').to.equal(true);
      expect(next.data.held).to.deep.equal(['fluxwww_App']);
    });

    it('answers an error when the answer cannot be signed, rather than send it unsigned', async () => {
      sealWith(() => Promise.reject(new Error('This node cannot sign as itself')));

      const answer = await appQueryService.heldComponentsAnswer({}, res());

      expect(answer).to.deep.equal({ status: 'error', data: { message: 'This node cannot sign as itself' } });
    });
  });

  // The same account, asked by this node of itself: a primary its owner stopped
  // to work on is still the primary, and its folder must stay writable.
  describe('holdsComponent', () => {
    const account = ({ running = [], stopped = [] } = {}) => {
      dockerServiceStub.dockerListContainers.resolves(running.map((name) => ({ Names: [`/${name}`] })));
      sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
      sinon.stub(appsRuntimeState, 'operatorHeldIdentifiers').resolves(stopped);
      messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));
    };

    it('holds a component its owner stopped here, with no container running', async () => {
      account({ stopped: ['probe_gsyncprobe'] });

      expect(await appQueryService.holdsComponent('fluxprobe_gsyncprobe')).to.equal(true);
    });

    it('does not count a folder that sends here: that is what it asks about', async () => {
      syncthingServiceStub.getConfigFolders.resolves([{ id: 'fluxprobe_gsyncprobe', type: 'sendreceive' }]);
      account();

      expect(await appQueryService.holdsComponent('fluxprobe_gsyncprobe')).to.equal(false);
    });

    it('does not hold a component that is neither running, committed nor stopped here', async () => {
      account({ running: ['fluxother_App'] });

      expect(await appQueryService.holdsComponent('fluxprobe_gsyncprobe')).to.equal(false);
    });

    it('answers null when the account cannot be read', async () => {
      dockerServiceStub.dockerListContainers.rejects(new Error('docker down'));
      messageHelperStub.createErrorMessage.returns({ status: 'error' });

      expect(await appQueryService.holdsComponent('fluxprobe_gsyncprobe')).to.equal(null);
    });
  });

  describe('promotedFolders', () => {
    // eslint-disable-next-line global-require
    const globalState = require('../../ZelBack/src/services/utils/globalState');

    afterEach(() => {
      globalState.promotedFolderIds = new Set();
    });

    it('reports the folders this node holds writable, from the monitor set', async () => {
      globalState.promotedFolderIds = new Set(['fluxa_a', 'fluxb_b']);
      messageHelperStub.createDataMessage.returnsArg(0);

      const result = await appQueryService.promotedFolders();

      expect(result).to.deep.equal({ ready: true, folders: ['fluxa_a', 'fluxb_b'] });
    });

    it('answers not-ready before the monitor has ever read the folder config', async () => {
      // The state that made this necessary: holding nothing and not having looked
      // are the same empty set but opposite answers, and a booting node that IS
      // holding a folder would otherwise read as free and be promoted alongside.
      globalState.promotedFolderIds = null;
      messageHelperStub.createDataMessage.returnsArg(0);

      const result = await appQueryService.promotedFolders();

      expect(result).to.deep.equal({ ready: false, folders: [] });
    });

    it('distinguishes holding nothing from not having looked', async () => {
      globalState.promotedFolderIds = new Set();
      messageHelperStub.createDataMessage.returnsArg(0);

      const result = await appQueryService.promotedFolders();

      expect(result.folders).to.deep.equal([]);
      expect(result.ready, 'an empty set after a real read is a genuine answer').to.equal(true);
    });

    it('touches no backend, so an anonymous caller cannot amplify into syncthing', async () => {
      // The route is unauthenticated and the API has no rate limiting, so this
      // must answer from memory rather than reading syncthing per request.
      globalState.promotedFolderIds = new Set(['fluxa_a']);
      messageHelperStub.createDataMessage.returnsArg(0);

      await appQueryService.promotedFolders();

      expect(dockerServiceStub.dockerListContainers.called).to.be.false;
    });

    describe('folderRecords', () => {
      const FROM = '10.0.0.5:16127';
      const body = (over = {}) => ({
        target: '10.0.0.9:16127', timestamp: Date.now(), pubKey: 'PUB', signature: 'SIG', folder: 'fluxweb_a', items: ['x.sav'], from: FROM, ...over,
      });
      const request = (over = {}, remoteAddress = '::ffff:10.0.0.5') => ({ body: body(over), socket: { remoteAddress } });
      const holder = () => {
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('appsDatabase') });
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);
        registryManagerStub.appsListedAt.withArgs(FROM).resolves(['a']);
        dbHelperStub.findInDatabase.resolves([{ name: 'a', version: 7, compose: [{ name: 'web' }, { name: 'db' }] }]);
        syncthingServiceStub.getDbFile.resolves({ local: { deleted: true, version: ['LSS:773'], size: 0 } });
      };

      beforeEach(() => {
        messageHelperStub.createDataMessage.returnsArg(0);
        messageHelperStub.createErrorMessage.returnsArg(0);
        messageHelperStub.errUnauthorizedMessage.returns('UNAUTHORIZED');
      });

      it('answers a node that holds the folder\'s app with this node\'s record of each item', async () => {
        holder();

        const result = await appQueryService.folderRecords(request());

        expect(result.records).to.deep.equal({ 'x.sav': { deleted: true, version: ['LSS:773'] } });
        expect(result.folder).to.equal('fluxweb_a');
      });

      it('requires the signing key to own the node at the address the request names', async () => {
        holder();

        await appQueryService.folderRecords(request());

        sinon.assert.calledWithExactly(fluxNetworkHelperStub.verifySignedFluxnodeMessage, sinon.match({ from: FROM }), { socketAddress: FROM, addressed: true });
      });

      // A version 2 request's `from` is its signer's collateral: its address is `asker`.
      it('reads a version 2 request\'s address from `asker`, and requires the request to be for this node', async () => {
        holder();
        const collateral = `${'c1'.repeat(32)}:0`;

        const answer = await appQueryService.folderRecords(request({
          version: 2, pubKey: undefined, from: collateral, cert: 'a-certificate', asker: FROM,
        }));

        expect(answer.folder).to.equal('fluxweb_a');
        sinon.assert.calledWithExactly(fluxNetworkHelperStub.verifySignedFluxnodeMessage, sinon.match({ from: collateral, asker: FROM }), { socketAddress: FROM, addressed: true });
      });

      it('has its answer name the node that asked, once that node\'s signature is checked, and nobody for a caller with privilege', async () => {
        holder();
        const collateral = `${'c1'.repeat(32)}:0`;
        const signed = {
          version: 2, pubKey: undefined, from: collateral, cert: 'a-certificate', asker: FROM,
        };

        await appQueryService.folderRecords(request(signed));
        expect(peerIdentityServiceStub.answerSealer.lastCall.args[2]).to.equal(collateral);

        verificationHelperStub.verifyPrivilege.resolves(true);
        await appQueryService.folderRecords(request(signed));
        expect(peerIdentityServiceStub.answerSealer.lastCall.args[2]).to.equal(undefined);

        verificationHelperStub.verifyPrivilege.resolves(false);
        await appQueryService.folderRecords(request());
        expect(peerIdentityServiceStub.answerSealer.lastCall.args[2]).to.equal(undefined);
      });

      it('leaves out an item this node has no record of', async () => {
        holder();
        syncthingServiceStub.getDbFile.resolves({});

        expect((await appQueryService.folderRecords(request())).records).to.deep.equal({});
      });

      [
        ['a caller that is not a node', () => fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(false), request],
        ['a request naming no address', () => {}, () => request({ from: undefined })],
        ['a request from another IP than the address it names', () => {}, () => request({}, '::ffff:10.0.0.6')],
        ['a request from no known IP', () => {}, () => request({}, null)],
        ['a key that does not own the node at the address it names', () => fluxNetworkHelperStub.verifySignedFluxnodeMessage.withArgs(sinon.match.any, { socketAddress: FROM, addressed: true }).resolves(false), request],
        ['a caller the network lists holding no app installed here', () => registryManagerStub.appsListedAt.withArgs(FROM).resolves([]), request],
        ['a folder of no component of the apps the caller holds', () => {}, () => request({ folder: 'fluxweb_b' })],
        ['a folder of an app whose specification cannot be read', () => dbHelperStub.findInDatabase.resolves([]), request],
      ].forEach(([name, arrange, build]) => {
        it(`refuses ${name}, asking syncthing nothing`, async () => {
          holder();
          arrange();

          const result = await appQueryService.folderRecords(build());

          expect(result).to.equal('UNAUTHORIZED');
          sinon.assert.notCalled(syncthingServiceStub.getDbFile);
        });
      });

      it('answers the Flux team without an address', async () => {
        holder();
        verificationHelperStub.verifyPrivilege.resolves(true);

        const result = await appQueryService.folderRecords({ body: body({ from: undefined }) });

        expect(result.folder).to.equal('fluxweb_a');
      });

      it('answers one request from a node at a time', async () => {
        holder();
        messageHelperStub.createErrorMessage.resetBehavior();
        messageHelperStub.createErrorMessage.callsFake((message, name, code) => ({ message, name, code }));
        let finish;
        syncthingServiceStub.getDbFile.onFirstCall().returns(new Promise((resolve) => { finish = resolve; }));

        const first = appQueryService.folderRecords(request());
        await new Promise((resolve) => { setImmediate(resolve); });
        const second = await appQueryService.folderRecords(request());
        finish({ local: { deleted: true, version: ['LSS:773'] } });
        await first;
        const third = await appQueryService.folderRecords(request());

        expect(second).to.include({ name: 'TooManyRequests' });
        sinon.assert.calledTwice(syncthingServiceStub.getDbFile);
        expect(third.folder).to.equal('fluxweb_a');
      });

      it('takes a request from a node whose earlier one failed', async () => {
        holder();
        syncthingServiceStub.getDbFile.onFirstCall().rejects(new Error('syncthing down'));

        await appQueryService.folderRecords(request());
        const result = await appQueryService.folderRecords(request());

        expect(result.folder).to.equal('fluxweb_a');
      });

      it('asks syncthing about a bounded number of items', async () => {
        holder();

        await appQueryService.folderRecords(request({ items: Array.from({ length: 102 }, (_v, i) => `f${i}`) }));

        sinon.assert.notCalled(syncthingServiceStub.getDbFile);
      });

      it('refuses a body without items', async () => {
        holder();

        await appQueryService.folderRecords(request({ items: [] }));

        sinon.assert.notCalled(syncthingServiceStub.getDbFile);
      });
    });

    // A holder of an app names a folder of it in its question, and is answered for that
    // folder from this node's syncthing and volume as the question is answered.
    describe('the folders a question names', () => {
      const FROM = '10.0.0.5:16127';
      const FOLDER = 'fluxweb_a';
      const body = (over = {}) => ({
        target: '10.0.0.9:16127', timestamp: Date.now(), pubKey: 'PUB', signature: 'SIG', from: FROM, asked: { [FOLDER]: 5000 }, ...over,
      });
      const request = (over = {}, remoteAddress = '::ffff:10.0.0.5') => ({ body: body(over), socket: { remoteAddress } });
      // a whole copy that sends: idle, needing nothing, 4096 bytes in 3 files
      const status = (changes = {}) => ({
        state: 'idle', globalBytes: 4096, globalFiles: 3, ownedEmptyFiles: 0, localBytes: 4096, localFiles: 3, needBytes: 0, needFiles: 0, ...changes,
      });
      const folderReads = (changes) => stateMachineStub.probeFolderSyncCompletion.withArgs(FOLDER).resolves({ status: status(changes), reason: 'ok' });
      // the asker holds app `a`, whose components are web and db, and is the device ASKER-DEVICE here
      const holder = () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);
        registryManagerStub.appsListedAt.withArgs(FROM).resolves(['a']);
        dbHelperStub.findInDatabase.resolves([{ name: 'a', version: 7, compose: [{ name: 'web' }, { name: 'db' }] }]);
        peerFolderLivenessStub.peerDeviceId.withArgs(FROM).resolves('ASKER-DEVICE');
        syncthingServiceStub.getDbCompletion.resolves({
          remoteState: 'valid', needItems: 2, needDeletes: 0, completion: 40, sequence: 9,
        });
        folderReads();
      };

      beforeEach(() => {
        globalState.promotedFolderIds = new Set();
        messageHelperStub.createDataMessage.returnsArg(0);
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('appsDatabase') });
        dbHelperStub.findInDatabase.resolves([]);
      });

      it('answers for its own copy, for the cluster\'s index as it holds it, and for how it reads the asker\'s copy', async () => {
        holder();
        volumeLooksStub.askedBy.returns(true);

        const result = await appQueryService.promotedFolderHoldings(request());

        expect(result.asked).to.deep.equal({
          [FOLDER]: {
            own: {
              running: true, diskHoldsItsData: true, needsNothing: true, listsData: true,
            },
            global: { listsData: true },
            asker: { remoteState: 'valid', needItems: 2, needDeletes: 0 },
          },
        });
        sinon.assert.calledOnceWithExactly(syncthingServiceStub.getDbCompletion, { folder: FOLDER, device: 'ASKER-DEVICE' });
      });

      it('says of its volume what a look made for this asker, since the time it names, found', async () => {
        holder();
        stateMachineStub.volumeHoldsItsData.resolves(false);

        const result = await appQueryService.promotedFolderHoldings(request());

        expect(result.asked[FOLDER].own.diskHoldsItsData, 'while no look made for the asker has ended').to.equal(null);
        sinon.assert.calledOnceWithExactly(volumeLooksStub.askedBy, FOLDER, FROM, '5000', sinon.match.func);
        // the look is the index against the disk, for this folder's volume
        expect(await volumeLooksStub.askedBy.firstCall.args[3]()).to.equal(false);
        sinon.assert.calledOnceWithExactly(stateMachineStub.volumeHoldsItsData, FOLDER, sinon.match((path) => path.endsWith(FOLDER)));
      });

      it('reads the asker\'s copy afresh for every question', async () => {
        holder();

        await appQueryService.promotedFolderHoldings(request());
        syncthingServiceStub.getDbCompletion.resolves({ remoteState: 'valid', needItems: 0, needDeletes: 0 });
        const result = await appQueryService.promotedFolderHoldings(request());

        expect(result.asked[FOLDER].asker).to.deep.equal({ remoteState: 'valid', needItems: 0, needDeletes: 0 });
        sinon.assert.calledTwice(stateMachineStub.probeFolderSyncCompletion);
      });

      it('says a halted folder does not run', async () => {
        holder();
        folderReads({ state: 'error' });

        const result = await appQueryService.promotedFolderHoldings(request());

        expect(result.asked[FOLDER].own.running).to.equal(false);
      });

      it('says of a paused folder only that it does not run, and looks at nothing for it', async () => {
        holder();
        stateMachineStub.probeFolderSyncCompletion.withArgs(FOLDER).resolves({ status: null, reason: 'paused' });

        const result = await appQueryService.promotedFolderHoldings(request());

        expect(result.asked).to.deep.equal({
          [FOLDER]: {
            own: {
              running: false, diskHoldsItsData: null, needsNothing: null, listsData: null,
            },
            global: { listsData: null },
          },
        });
        sinon.assert.notCalled(volumeLooksStub.askedBy);
        sinon.assert.notCalled(syncthingServiceStub.getDbCompletion);
      });

      ['absent', 'unknown'].forEach((reason) => {
        it(`answers nothing for a folder whose status syncthing does not give (${reason})`, async () => {
          holder();
          stateMachineStub.probeFolderSyncCompletion.withArgs(FOLDER).resolves({ status: null, reason });

          const result = await appQueryService.promotedFolderHoldings(request());

          expect(result.asked).to.deep.equal({});
        });
      });

      it('says a copy that needs a file does not need nothing', async () => {
        holder();
        folderReads({ needBytes: 0, needFiles: 1 });

        expect((await appQueryService.promotedFolderHoldings(request())).asked[FOLDER].own.needsNothing).to.equal(false);
      });

      it('says a copy that lists nothing, in a cluster that lists nothing, lists no data', async () => {
        holder();
        folderReads({
          globalBytes: 0, globalFiles: 0, localBytes: 0, localFiles: 0,
        });

        const { own, global } = (await appQueryService.promotedFolderHoldings(request())).asked[FOLDER];

        expect([own.listsData, global.listsData]).to.deep.equal([false, false]);
      });

      it('says a copy that lists nothing beside a holder that lists data lists none itself', async () => {
        holder();
        folderReads({ localBytes: 0, localFiles: 0, needBytes: 4096, needFiles: 3 });

        const { own, global } = (await appQueryService.promotedFolderHoldings(request())).asked[FOLDER];

        expect([own.listsData, global.listsData, own.needsNothing]).to.deep.equal([false, true, false]);
      });

      it('cannot say whether the cluster lists data while the owner\'s empty files cannot be told apart', async () => {
        holder();
        folderReads({ globalBytes: 0, globalFiles: 2, ownedEmptyFiles: null });

        expect((await appQueryService.promotedFolderHoldings(request())).asked[FOLDER].global.listsData).to.equal(null);
      });

      it('answers without the asker\'s copy when it knows no device by the asker\'s address', async () => {
        holder();
        peerFolderLivenessStub.peerDeviceId.withArgs(FROM).resolves(null);

        const result = await appQueryService.promotedFolderHoldings(request());

        expect(result.asked[FOLDER]).to.have.all.keys('own', 'global');
        sinon.assert.notCalled(syncthingServiceStub.getDbCompletion);
      });

      it('answers without the asker\'s copy when syncthing does not read it', async () => {
        holder();
        syncthingServiceStub.getDbCompletion.rejects(new Error('folder is paused'));

        expect((await appQueryService.promotedFolderHoldings(request())).asked[FOLDER]).to.have.all.keys('own', 'global');
      });

      it('answers only for the folders of apps the asker holds', async () => {
        holder();

        const result = await appQueryService.promotedFolderHoldings(request({ asked: { [FOLDER]: 5000, fluxweb_other: 5000 } }));

        expect(Object.keys(result.asked)).to.deep.equal([FOLDER]);
        sinon.assert.neverCalledWith(stateMachineStub.probeFolderSyncCompletion, 'fluxweb_other');
      });

      it('answers for no folder to a node that holds none of the apps installed here', async () => {
        holder();
        registryManagerStub.appsListedAt.withArgs(FROM).resolves([]);

        const result = await appQueryService.promotedFolderHoldings(request());

        expect(result.asked).to.deep.equal({});
        sinon.assert.notCalled(stateMachineStub.probeFolderSyncCompletion);
      });

      it('answers for no folder when the question does not come from the address it names', async () => {
        holder();

        const result = await appQueryService.promotedFolderHoldings(request({}, '::ffff:10.0.0.66'));

        expect(result.asked).to.deep.equal({});
      });

      it('requires the signing key to own the node at the address the question names', async () => {
        holder();

        await appQueryService.promotedFolderHoldings(request());

        sinon.assert.calledWithExactly(fluxNetworkHelperStub.verifySignedFluxnodeMessage, sinon.match({ from: FROM }), { socketAddress: FROM, addressed: true });
      });

      it('reads a version 2 question\'s address from `asker`', async () => {
        holder();
        const collateral = `${'c1'.repeat(32)}:0`;

        const result = await appQueryService.promotedFolderHoldings(request({
          version: 2, pubKey: undefined, from: collateral, cert: 'a-certificate', asker: FROM,
        }));

        expect(Object.keys(result.asked)).to.deep.equal([FOLDER]);
        sinon.assert.calledWith(volumeLooksStub.askedBy, FOLDER, FROM);
      });

      it('answers for no folder to a caller whose signature does not verify', async () => {
        holder();
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(false);

        const result = await appQueryService.promotedFolderHoldings(request());

        expect(result).to.not.have.property('asked');
        sinon.assert.notCalled(stateMachineStub.probeFolderSyncCompletion);
      });

      it('answers for no folder to the Flux team, which holds none', async () => {
        holder();
        verificationHelperStub.verifyPrivilege.resolves(true);

        const result = await appQueryService.promotedFolderHoldings(request());

        expect(result).to.not.have.property('asked');
      });

      it('answers for a bounded number of folders', async () => {
        holder();
        dbHelperStub.findInDatabase.resolves([{ name: 'a', version: 7, compose: Array.from({ length: 20 }, (_v, i) => ({ name: `c${i}` })) }]);
        stateMachineStub.probeFolderSyncCompletion.resolves({ status: status(), reason: 'ok' });
        const asked = Object.fromEntries(Array.from({ length: 20 }, (_v, i) => [`fluxc${i}_a`, 5000]));

        const result = await appQueryService.promotedFolderHoldings(request({ asked }));

        expect(Object.keys(result.asked)).to.have.length(16);
      });

      it('answers one question about named folders at a time for a node, and the next once that one is answered', async () => {
        holder();
        let answer;
        stateMachineStub.probeFolderSyncCompletion.withArgs(FOLDER).onFirstCall().returns(new Promise((resolve) => { answer = resolve; }));

        const first = appQueryService.promotedFolderHoldings(request());
        await new Promise((resolve) => { setImmediate(resolve); });
        const second = await appQueryService.promotedFolderHoldings(request());
        answer({ status: status(), reason: 'ok' });

        expect(second.asked).to.deep.equal({});
        expect((await first).asked).to.have.property(FOLDER);
        expect((await appQueryService.promotedFolderHoldings(request())).asked).to.have.property(FOLDER);
      });

      it('answers a question that names no folder with none', async () => {
        holder();

        const result = await appQueryService.promotedFolderHoldings(request({ asked: undefined }));

        expect(result.asked).to.deep.equal({});
        sinon.assert.notCalled(registryManagerStub.appsListedAt);
      });
    });

    // `holding` is a size and a last-write time per app, so it is the tenant's and not
    // the open answer's. A caller proves itself as a node on the deterministic list, or
    // as the Flux team; anything else is answered WITHOUT it rather than refused, since
    // a peer too old to sign is not a peer doing something wrong.
    describe('holdings', () => {
      const signed = (over = {}) => ({
        target: '10.0.0.9:16127', timestamp: Date.now(), pubKey: 'PUB', signature: 'SIG', ...over,
      });

      beforeEach(() => {
        globalState.promotedFolderIds = new Set(['fluxw_w']);
        globalState.folderStates.set('fluxa_a', { state: 'measured', bytes: 5821604997, newestModified: 200 });
        messageHelperStub.createDataMessage.returnsArg(0);
        // no app installed unless a test says otherwise
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('appsDatabase') });
        dbHelperStub.findInDatabase.resolves([]);
      });

      afterEach(() => {
        globalState.folderStates.clear();
        globalState.seedMarks.clear();
      });

      it('serves the holdings to a node on the deterministic list', async () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);

        const result = await appQueryService.promotedFolderHoldings({ body: signed() });

        expect(result.holding).to.deep.equal({ fluxa_a: { bytes: 5821604997, newestModified: 200 } });
      });

      // Where this node stands in deciding a cold-start seed carries the same figures
      // as its holdings, so it goes where they go.
      it('serves this node\'s seed marks beside the holdings', async () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);
        globalState.seedMarks.set('fluxb_b', { stage: 'deciding', bytes: 10, newestModified: 5 });

        const result = await appQueryService.promotedFolderHoldings({ body: signed() });

        expect(result.seeding).to.deep.equal({ fluxb_b: { stage: 'deciding', bytes: 10, newestModified: 5 } });
      });

      it('serves the holdings to the flux team', async () => {
        verificationHelperStub.verifyPrivilege.resolves(true);

        const result = await appQueryService.promotedFolderHoldings({ body: {}, headers: { zelidauth: 'x' } });

        expect(result.holding).to.deep.equal({ fluxa_a: { bytes: 5821604997, newestModified: 200 } });
      });

      // Each of these is a caller that is not entitled. The answer still carries the
      // open half, so nothing a peer already relied on regresses.
      [
        ['nothing is signed', {}],
        ['the signature does not verify', signed()],
      ].forEach(([what, body]) => {
        it(`withholds the holdings when ${what}`, async () => {
          const result = await appQueryService.promotedFolderHoldings({ body });

          expect(result.holding, 'holdings went to a caller that proved nothing').to.equal(undefined);
          expect(result).to.deep.equal({
            ready: true, folders: ['fluxw_w'], notLookedAt: [], heldOut: [], volumeGone: [],
          });
        });
      });

      // A request stamped for next year is not stale, so the freshness check passes it
      // forever. That is the one a node can mint on purpose: signed once against a
      // chosen target, the body itself authorises whoever holds it, so publishing it
      // hands out what this endpoint exists to keep to nodes. Skew is bounded; choosing
      // when your own request expires is not skew.
      it('withholds the holdings from a request stamped beyond the clock-skew bound', async () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);

        const result = await appQueryService.promotedFolderHoldings({
          body: signed({ timestamp: Date.now() + (365 * 24 * 60 * 60 * 1000) }),
        });

        expect(result.holding, 'a body dated in the future served as a credential').to.equal(undefined);
        expect(result).to.deep.equal({
          ready: true, folders: ['fluxw_w'], notLookedAt: [], heldOut: [], volumeGone: [],
        });
      });

      // The bound is the fleet's clocks disagreeing, which is honest and must still work.
      it('serves a request from a node whose clock runs a little ahead', async () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);

        const result = await appQueryService.promotedFolderHoldings({
          body: signed({ timestamp: Date.now() + 60_000 }),
        });

        expect(result.holding, 'a peer 60s ahead is skew, not a forged expiry').to.deep.equal({
          fluxa_a: { bytes: 5821604997, newestModified: 200 },
        });
      });

      // A node that cannot yet say who its peers are refuses, and says so at once. The
      // open shape has no way to express it: `ready` there is syncthing's first pass,
      // set by a different pass from this one, so this node can be syncthing-ready and
      // still unable to identify anybody - and a peer would read that answer as this
      // node holding nothing, which is a claim rather than a deferral.
      it('refuses while the network state has not started, rather than waiting for it', async () => {
        networkStateServiceStub.isReady.returns(false);
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);
        messageHelperStub.createErrorMessage.returnsArg(0);
        const res = { status: sinon.stub().returnsThis(), json: sinon.stub().returnsArg(0) };

        await appQueryService.promotedFolderHoldings({ body: signed() }, res);

        sinon.assert.calledWith(res.status, 503);
        // and it never reached the list read that would have parked the request
        sinon.assert.notCalled(fluxNetworkHelperStub.verifySignedFluxnodeMessage);
      });

      // The route is open, so the ORDER the checks run in is part of its contract: a
      // caller that has proved nothing gets nothing done on its behalf. Own-address is
      // the first thing here that reaches outside the body, and the value behind it is
      // cached with an expiry - so whoever is at the door when it lapses should be a
      // caller that verified. Asserted on the call rather than the verdict, because the
      // verdict is the same under either order and only this separates them.
      it('looks nothing up about itself for a caller that did not verify', async () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(false);

        const result = await appQueryService.promotedFolderHoldings({ body: signed() });

        expect(result.holding).to.equal(undefined);
        sinon.assert.called(fluxNetworkHelperStub.verifySignedFluxnodeMessage);
        sinon.assert.notCalled(fluxNetworkHelperStub.getLocalSocketAddress);
      });

      // The signature VERIFIES here, so the address is the only thing that can refuse
      // it - which is the whole of what binding to a recipient buys: a body captured in
      // flight is a valid signature by a real node, and must still not work elsewhere.
      it('withholds the holdings when the request is addressed to another node', async () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);

        const result = await appQueryService.promotedFolderHoldings({ body: signed({ target: '10.0.0.8:16127' }) });

        expect(result.holding, 'a signature captured in flight worked on another node').to.equal(undefined);
        expect(result).to.deep.equal({
          ready: true, folders: ['fluxw_w'], notLookedAt: [], heldOut: [], volumeGone: [],
        });
      });

      it('withholds the holdings when this node does not know its own address', async () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);
        fluxNetworkHelperStub.getLocalSocketAddress.resolves(null);

        const result = await appQueryService.promotedFolderHoldings({ body: signed() });

        expect(result.holding, 'a node that cannot say who it is accepted a request naming anyone').to.equal(undefined);
      });

      it('withholds the holdings when the request is too old to be fresh', async () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);
        fluxCommunicationUtilsStub.verifyTimestampInFluxBroadcast.returns(false);

        const result = await appQueryService.promotedFolderHoldings({ body: signed() });

        expect(result.holding, 'a captured request stayed usable').to.equal(undefined);
      });

      it('does not ask whether a caller with no signature is a node', async () => {
        await appQueryService.promotedFolderHoldings({ body: { target: '10.0.0.9:16127' } });

        expect(fluxNetworkHelperStub.verifySignedFluxnodeMessage.called).to.equal(false);
      });

      it('signs the whole answer, holdings and seed marks included, as promoted folders over the request', async () => {
        fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);
        const seal = sinon.stub().callsFake(async (fields) => ({ ...fields, sealed: true }));
        peerIdentityServiceStub.answerSealer.returns(seal);
        const body = signed({ challenge: 'c'.repeat(32) });

        const result = await appQueryService.promotedFolderHoldings({ body });

        // A version 1 request names no collateral for the answer to carry.
        sinon.assert.calledOnceWithExactly(peerIdentityServiceStub.answerSealer, 'promoted', body, undefined);
        expect(seal.firstCall.args[0]).to.have.keys('ready', 'folders', 'notLookedAt', 'heldOut', 'volumeGone', 'published', 'holding', 'seeding', 'asked');
        expect(result.sealed).to.equal(true);
      });

      // An install its monitor has not reached: a peer about to seed waits on it rather
      // than read this node as holding nothing.
      describe('the folders it has not yet looked at', () => {
        beforeEach(() => {
          fluxNetworkHelperStub.verifySignedFluxnodeMessage.resolves(true);
        });

        it('lists a folder not yet looked at, to any caller, and claims nothing of it', async () => {
          globalState.folderStates.set('fluxb_b', { state: 'notLookedAt' });

          const open = await appQueryService.promotedFolderHoldings({ body: {} });
          const signedAnswer = await appQueryService.promotedFolderHoldings({ body: signed() });

          expect(open.notLookedAt).to.deep.equal(['fluxb_b']);
          expect(signedAnswer.holding).to.not.have.property('fluxb_b');
        });

        it('answers no claim for a folder it could not read and one it has sent', async () => {
          globalState.folderStates.set('fluxn_n', { state: 'noClaim' });

          const result = await appQueryService.promotedFolderHoldings({ body: signed() });

          expect(result.notLookedAt).to.deep.equal([]);
          expect(result.holding).to.deep.equal({
            fluxa_a: { bytes: 5821604997, newestModified: 200 },
            fluxn_n: { unreadable: true },
          });
        });

        it('lists a folder whose volume will not mount by whether its image is gone, to any caller, and claims nothing of it', async () => {
          globalState.folderStates.set('fluxh_h', { state: 'heldOut' });
          globalState.folderStates.set('fluxg_g', { state: 'volumeGone' });

          const open = await appQueryService.promotedFolderHoldings({ body: {} });
          const signedAnswer = await appQueryService.promotedFolderHoldings({ body: signed() });

          expect(open.heldOut).to.deep.equal(['fluxh_h']);
          expect(open.volumeGone).to.deep.equal(['fluxg_g']);
          expect(signedAnswer.holding).to.not.have.any.keys('fluxh_h', 'fluxg_g');
        });

        it('leaves a writable folder out of both, whatever its state', async () => {
          globalState.folderStates.set('fluxw_w', { state: 'notLookedAt' });

          const result = await appQueryService.promotedFolderHoldings({ body: signed() });

          expect(result.notLookedAt).to.deep.equal([]);
          expect(result.holding).to.not.have.property('fluxw_w');
        });

        // The route is open: the answer is what the monitor already recorded, read
        // from memory, so a caller cannot make this node read its database.
        it('reads no database to answer', async () => {
          globalState.folderStates.set('fluxb_b', { state: 'notLookedAt' });

          await appQueryService.promotedFolderHoldings({ body: {} });

          sinon.assert.notCalled(dbHelperStub.findInDatabase);
        });
      });

      it('answers an error when the answer cannot be signed, rather than send it unsigned', async () => {
        messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));
        peerIdentityServiceStub.answerSealer.returns(() => Promise.reject(new Error('This node cannot sign as itself')));

        const result = await appQueryService.promotedFolderHoldings({ body: signed() });

        expect(result).to.deep.equal({ status: 'error', data: { message: 'This node cannot sign as itself' } });
      });
    });

    it('drops a folder that is no longer promoted', async () => {
      // The monitor replaces the set wholesale from the folder config each pass, so
      // a demotion or an uninstall leaves by simply not being rebuilt - there is no
      // separate removal path that could be missed.
      globalState.promotedFolderIds = new Set(['fluxa_a', 'fluxb_b']);
      messageHelperStub.createDataMessage.returnsArg(0);

      globalState.promotedFolderIds = new Set(['fluxa_a']); // b demoted to receiveonly
      const result = await appQueryService.promotedFolders();

      expect(result.folders).to.deep.equal(['fluxa_a']);
    });
  });

  describe('listAllApps', () => {
    it('should return all flux apps including stopped ones', async () => {
      const mockContainers = [
        {
          Names: ['/flux_app1'], HostConfig: {}, NetworkSettings: {}, Mounts: [], State: 'running',
        },
        {
          Names: ['/flux_app2'], HostConfig: {}, NetworkSettings: {}, Mounts: [], State: 'exited',
        },
      ];
      const expectedApps = [
        { Names: ['/flux_app1'], State: 'running' },
        { Names: ['/flux_app2'], State: 'exited' },
      ];

      dockerServiceStub.dockerListContainers.resolves(mockContainers);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: expectedApps });

      const result = await appQueryService.listAllApps();

      expect(result).to.deep.equal({ status: 'success', data: expectedApps });
      expect(dockerServiceStub.dockerListContainers.calledWith(true)).to.be.true;
    });

    it('should return error if dockerService throws, no response passed', async () => {
      const error = new Error('Docker error');

      dockerServiceStub.dockerListContainers.rejects(error);
      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'Docker error' } });

      const result = await appQueryService.listAllApps();

      expect(result.status).to.equal('error');
      expect(logStub.error.calledWith(error)).to.be.true;
    });

  });

  describe('listAllAppsApi', () => {
    it('answers with the public view rather than the container object', async () => {
      dockerServiceStub.dockerListContainers.resolves([
        { ...dockerContainer, State: 'exited', Status: 'Exited (0) 5 minutes ago' },
      ]);
      messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));
      const res = { json: sinon.stub() };

      await appQueryService.listAllAppsApi({}, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0]).to.deep.equal({
        status: 'success',
        data: [{ Names: ['/fluxwww_App'], State: 'exited', Status: 'Exited (0) 5 minutes ago' }],
      });
    });

    it('hands an error envelope back as it is', async () => {
      const error = new Error('Docker error');

      dockerServiceStub.dockerListContainers.rejects(error);
      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'Docker error' } });
      const res = { json: sinon.stub() };

      await appQueryService.listAllAppsApi({}, res);

      expect(res.json.calledOnceWith({ status: 'error', data: { message: 'Docker error' } })).to.be.true;
      expect(logStub.error.calledWith(error)).to.be.true;
    });
  });

  describe('getlatestApplicationSpecificationAPI', () => {
    it('should return latest app specification version', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      messageHelperStub.createDataMessage.returns({ status: 'success', data: 1 });

      await appQueryService.getlatestApplicationSpecificationAPI(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(messageHelperStub.createDataMessage.calledOnce).to.be.true;
    });
  });

  describe('getApplicationOriginalOwner', () => {
    it('should return app owner from permanent messages', async () => {
      const req = {
        params: { appname: 'testapp' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };
      const mockMessages = [
        { appSpecifications: { owner: 'owner1', name: 'testapp' }, height: 100 },
        { appSpecifications: { owner: 'owner2', name: 'testapp' }, height: 200 },
      ];
      const mockDb = {
        db: sinon.stub().returns('appsDatabase'),
      };

      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findInDatabase.resolves(mockMessages);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: 'owner2' });

      await appQueryService.getApplicationOriginalOwner(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(dbHelperStub.findInDatabase.calledOnce).to.be.true;
    });

    it('should handle missing appname parameter', async () => {
      const req = {
        params: {},
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'No Application Name specified' } });

      await appQueryService.getApplicationOriginalOwner(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(messageHelperStub.createErrorMessage.calledOnce).to.be.true;
    });
  });

  describe('getAppsInstallingLocations', () => {
    it('should return apps installing locations', async () => {
      const mockLocations = [
        { name: 'app1', ip: '192.168.1.1' },
        { name: 'app2', ip: '192.168.1.2' },
      ];
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      registryManagerStub.appInstallingLocation.resolves(mockLocations);
      messageHelperStub.createDataMessage.returns({ status: 'success', data: mockLocations });

      await appQueryService.getAppsInstallingLocations(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(registryManagerStub.appInstallingLocation.calledOnce).to.be.true;
    });

    it('should handle registry manager errors', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };
      const error = new Error('Registry error');

      registryManagerStub.appInstallingLocation.rejects(error);
      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'Registry error' } });

      await appQueryService.getAppsInstallingLocations(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(logStub.error.calledWith(error)).to.be.true;
    });
  });
});
