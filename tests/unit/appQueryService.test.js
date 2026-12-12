const { expect } = require('chai');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { NodeCaller } = require('../../ZelBack/src/services/nodeRequests/nodeCaller');
const { Privilege } = require('../../ZelBack/src/services/utils/privileges');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const appReconciler = require('../../ZelBack/src/services/appMonitoring/appReconciler');
const primaryRoleChanges = require('../../ZelBack/src/services/appLifecycle/primaryRoleChanges');

describe('appQueryService tests', () => {
  let appQueryService;
  let fluxCommunicationUtilsStub;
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
    fluxCommunicationUtilsStub = { deterministicFluxList: sinon.stub().resolves([]) };
    syncthingServiceStub = {
      getConfigFolders: sinon.stub().resolves([]),
      getDbFile: sinon.stub(),
      getDbStatus: sinon.stub().resolves({ sequence: 25 }),
      getDeviceId: sinon.stub().resolves('LWQSRBY'),
    };
    appQueryService = proxyquire('../../ZelBack/src/services/appQuery/appQueryService', {
      config: configStub,
      '../dbHelper': dbHelperStub,
      '../messageHelper': messageHelperStub,
      '../dockerService': dockerServiceStub,
      '../appDatabase/registryManager': registryManagerStub,
      '../utils/enterpriseHelper': enterpriseHelperStub,
      '../utils/appSpecHelpers': appSpecHelpersStub,
      '../utils/cacheManager': cacheManagerStub,
      '../../lib/log': logStub,
      '../fluxCommunicationUtils': fluxCommunicationUtilsStub,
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

    beforeEach(() => {
      installedAppsAre([]);
      nowNs += 10n ** 10n;
      sinon.stub(process.hrtime, 'bigint').callsFake(() => nowNs);
      dockerServiceStub.dockerListContainers.resolves([{ Names: ['/fluxwww_App'] }]);
      sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
      sinon.stub(appsRuntimeState, 'operatorHeldIdentifiers').resolves([]);
      sinon.stub(appsRuntimeState, 'leavingApps').resolves([]);
      sinon.stub(appsRuntimeState, 'generationAnswers').resolves({ generation: {}, ready: {} });
      messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));
      messageHelperStub.createErrorMessage.callsFake((message) => ({ status: 'error', data: { message } }));
      sealWith((fields) => Promise.resolve({ ...fields, sealed: true }));
    });

    it('answers what this node holds, as `held` and `decided`, signed as held components over the request', async () => {
      const req = { body: { challenge: 'c'.repeat(32) } };

      const answer = await appQueryService.heldComponentsAnswer(req, res());

      expect(answer).to.deep.equal({
        status: 'success', data: { held: ['fluxwww_App'], decided: ['fluxwww_App'], leaving: [], generation: {}, ready: {}, sealed: true },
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
      expect(dockerServiceStub.dockerListContainers.callCount).to.equal(1);
      expect(syncthingServiceStub.getConfigFolders.callCount).to.equal(1);

      nowNs += 10n ** 6n;
      await appQueryService.heldComponentsAnswer({}, res());
      expect(dockerServiceStub.dockerListContainers.callCount).to.equal(2);
      expect(syncthingServiceStub.getConfigFolders.callCount).to.equal(2);
    });

    // A copy counting the copies that stay marks itself first and then asks, so
    // the mark it is asked about must be the one standing now.
    it('names the apps this node is leaving, read at every call though the account is reused', async () => {
      appsRuntimeState.leavingApps.resolves([]);
      const first = await appQueryService.heldComponentsAnswer({}, res());
      appsRuntimeState.leavingApps.resolves(['Game']);
      const second = await appQueryService.heldComponentsAnswer({}, res());

      expect(first.data.leaving).to.deep.equal([]);
      expect(second.data.leaving).to.deep.equal(['Game']);
      expect(dockerServiceStub.dockerListContainers.callCount).to.equal(1);
    });

    // The app's primary admits a holder ready for its generation, so the answer it
    // reads is the one standing now.
    it('gives the generation of each app it holds and the one it is ready for, read at every call', async () => {
      const g = { n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'] };
      const ready = { n: 2, by: '10.0.0.1:16127' };
      appsRuntimeState.generationAnswers.resolves({ generation: {}, ready: {} });
      const first = await appQueryService.heldComponentsAnswer({}, res());
      appsRuntimeState.generationAnswers.resolves({ generation: { Game: g }, ready: { Game: ready } });
      const second = await appQueryService.heldComponentsAnswer({}, res());

      expect([first.data.generation, first.data.ready]).to.deep.equal([{}, {}]);
      expect([second.data.generation, second.data.ready]).to.deep.equal([{ Game: g }, { Game: ready }]);
    });

    it('fails the answer when its generations cannot be read, rather than answering it holds none', async () => {
      appsRuntimeState.generationAnswers.rejects(new Error('no primary available'));

      const answer = await appQueryService.heldComponentsAnswer({}, res());

      expect(answer.status).to.equal('error');
    });

    it('fails the answer when its leaving marks cannot be read, rather than answering it leaves nothing', async () => {
      appsRuntimeState.leavingApps.rejects(new Error('no primary available'));

      const answer = await appQueryService.heldComponentsAnswer({}, res());

      expect(answer.status).to.equal('error');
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
      const COLLATERAL = `${'c1'.repeat(32)}:0`;
      // The address the router read from the request it verified: `from` here.
      const request = (over = {}, remoteAddress = '::ffff:10.0.0.5') => ({
        body: body(over),
        socket: { remoteAddress },
        nodeCaller: new NodeCaller({ pubKey: 'PUB', address: Object.hasOwn(over, 'from') ? over.from : FROM }),
        admittedAs: Privilege.FLUX_NODE,
      });
      const version2Request = (over = {}) => ({
        ...request(over),
        nodeCaller: new NodeCaller({ collateral: COLLATERAL, address: FROM }),
      });
      const holder = () => {
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('appsDatabase') });
        fluxCommunicationUtilsStub.deterministicFluxList.resolves([{ ip: FROM }]);
        registryManagerStub.appsListedAt.withArgs(FROM).resolves(['a']);
        dbHelperStub.findInDatabase.resolves([{ name: 'a', version: 7, compose: [{ name: 'web' }, { name: 'db' }] }]);
        syncthingServiceStub.getDbFile.resolves({ local: { deleted: true, version: ['LSS:773'], size: 0 } });
      };

      beforeEach(() => {
        messageHelperStub.createDataMessage.returnsArg(0);
        messageHelperStub.createErrorMessage.returnsArg(0);
      });

      it('answers with this node\'s record of each item', async () => {
        holder();

        const result = await appQueryService.folderRecords(request());

        expect(result.records).to.deep.equal({ 'x.sav': { deleted: true, version: ['LSS:773'] } });
        expect(result.folder).to.equal('fluxweb_a');
      });

      it('names this node\'s syncthing device and its position in its own index of the folder', async () => {
        holder();

        const result = await appQueryService.folderRecords(request());

        expect(result).to.include({ deviceID: 'LWQSRBY', sequence: 25 });
        sinon.assert.calledWithExactly(syncthingServiceStub.getDbStatus, 'fluxweb_a');
      });

      it('answers a body without items with the folder\'s position alone', async () => {
        holder();

        const result = await appQueryService.folderRecords(request({ items: [] }));

        expect(result).to.deep.include({
          folder: 'fluxweb_a', records: {}, deviceID: 'LWQSRBY', sequence: 25,
        });
        sinon.assert.notCalled(syncthingServiceStub.getDbFile);
      });

      it('answers the error, and no records, when syncthing cannot say where the folder stands', async () => {
        holder();
        syncthingServiceStub.getDbStatus.rejects(new Error('syncthing down'));

        const result = await appQueryService.folderRecords(request());

        expect(result).to.equal('syncthing down');
        sinon.assert.notCalled(peerIdentityServiceStub.answerSealer);
      });

      it('leaves out an item this node has no record of', async () => {
        holder();
        syncthingServiceStub.getDbFile.resolves({});

        expect((await appQueryService.folderRecords(request())).records).to.deep.equal({});
      });

      it('seals its answer for a version 2 node by its collateral, and for no one else', async () => {
        holder();

        await appQueryService.folderRecords(version2Request());
        expect(peerIdentityServiceStub.answerSealer.lastCall.args[2]).to.equal(COLLATERAL);

        await appQueryService.folderRecords(request());
        expect(peerIdentityServiceStub.answerSealer.lastCall.args[2]).to.equal(undefined);

        await appQueryService.folderRecords({ body: body({ from: undefined }), admittedAs: Privilege.FLUX_TEAM });
        expect(peerIdentityServiceStub.answerSealer.lastCall.args[2]).to.equal(undefined);
      });

      it('answers the Flux team without an address', async () => {
        holder();

        const result = await appQueryService.folderRecords({ body: body({ from: undefined }), admittedAs: Privilege.FLUX_TEAM });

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

      it('refuses a body whose items are not a list of names', async () => {
        holder();

        await appQueryService.folderRecords(request({ items: 'x.sav' }));
        await appQueryService.folderRecords(request({ items: [1] }));

        sinon.assert.notCalled(syncthingServiceStub.getDbFile);
        sinon.assert.notCalled(syncthingServiceStub.getDbStatus);
      });

      describe('whether the calling node holds the folder', () => {
        it('holds it when the node at the address it names holds the folder\'s app', async () => {
          holder();

          expect(await appQueryService.nodeHoldsFolder(request())).to.equal(true);
          sinon.assert.calledWithExactly(fluxCommunicationUtilsStub.deterministicFluxList, { filter: 'PUB' });
        });

        // The router checked a version 2 signature against the node listed at the address.
        it('holds it for a version 2 node at the address it asks from, without looking the address up again', async () => {
          holder();

          expect(await appQueryService.nodeHoldsFolder(version2Request())).to.equal(true);
          sinon.assert.notCalled(fluxCommunicationUtilsStub.deterministicFluxList);
          sinon.assert.calledWith(registryManagerStub.appsListedAt, FROM);
        });

        it('does not hold it for a version 2 node asking from another IP than its address', async () => {
          holder();

          expect(await appQueryService.nodeHoldsFolder({ ...version2Request(), socket: { remoteAddress: '::ffff:10.0.0.6' } })).to.equal(false);
        });

        [
          ['a caller that is not a node', () => {}, () => ({ ...request(), nodeCaller: null })],
          ['a request naming no address', () => {}, () => request({ from: undefined })],
          ['a request from another IP than the address it names', () => {}, () => request({}, '::ffff:10.0.0.6')],
          ['a request from no known IP', () => {}, () => request({}, null)],
          ['a key that does not own the node at the address it names', () => fluxCommunicationUtilsStub.deterministicFluxList.resolves([{ ip: '10.0.0.7:16127' }]), request],
          ['a caller the network lists holding no app installed here', () => registryManagerStub.appsListedAt.withArgs(FROM).resolves([]), request],
          ['a folder of no component of the apps the caller holds', () => {}, () => request({ folder: 'fluxweb_b' })],
          ['a folder of an app whose specification cannot be read', () => dbHelperStub.findInDatabase.resolves([]), request],
        ].forEach(([name, arrange, build]) => {
          it(`does not hold it for ${name}`, async () => {
            holder();
            arrange();

            expect(await appQueryService.nodeHoldsFolder(build())).to.equal(false);
          });
        });
      });
    });

    // `holding` is a size and a last-write time per app, so it is the tenant's and not
    // the open answer's.
    describe('holdings', () => {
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

      it('serves the holdings', async () => {
        const result = await appQueryService.promotedFolderHoldings({ body: {} });

        expect(result.holding).to.deep.equal({ fluxa_a: { bytes: 5821604997, newestModified: 200 } });
      });

      // Where this node stands in deciding a cold-start seed carries the same figures
      // as its holdings, so it goes where they go.
      it('serves this node\'s seed marks beside the holdings', async () => {
        globalState.seedMarks.set('fluxb_b', { stage: 'deciding', bytes: 10, newestModified: 5 });

        const result = await appQueryService.promotedFolderHoldings({ body: {} });

        expect(result.seeding).to.deep.equal({ fluxb_b: { stage: 'deciding', bytes: 10, newestModified: 5 } });
      });

      it('serves the holdings on the older route to a node the router identified', async () => {
        const result = await appQueryService.promotedFoldersSigned({ body: {}, nodeCaller: new NodeCaller({ pubKey: 'PUB' }) });

        expect(result.holding).to.deep.equal({ fluxa_a: { bytes: 5821604997, newestModified: 200 } });
      });

      it('answers anyone else on the older route without the holdings', async () => {
        const result = await appQueryService.promotedFoldersSigned({ body: {} });

        expect(result).to.deep.equal({
          ready: true, folders: ['fluxw_w'], notLookedAt: [], heldOut: [], volumeGone: [],
        });
      });

      it('signs the whole answer, holdings and seed marks included, as promoted folders over the request', async () => {
        const seal = sinon.stub().callsFake(async (fields) => ({ ...fields, sealed: true }));
        peerIdentityServiceStub.answerSealer.returns(seal);
        const body = { challenge: 'c'.repeat(32) };

        const result = await appQueryService.promotedFolderHoldings({ body });

        // A version 1 request names no collateral for the answer to carry.
        sinon.assert.calledOnceWithExactly(peerIdentityServiceStub.answerSealer, 'promoted', body, undefined);
        expect(seal.firstCall.args[0]).to.have.keys('ready', 'folders', 'notLookedAt', 'heldOut', 'volumeGone', 'published', 'holding', 'seeding');
        expect(result.sealed).to.equal(true);
      });

      // An install its monitor has not reached: a peer about to seed waits on it rather
      // than read this node as holding nothing.
      describe('the folders it has not yet looked at', () => {
        it('lists a folder not yet looked at, to any caller, and claims nothing of it', async () => {
          globalState.folderStates.set('fluxb_b', { state: 'notLookedAt' });

          const open = await appQueryService.promotedFoldersSigned({ body: {} });
          const holdings = await appQueryService.promotedFolderHoldings({ body: {} });

          expect(open.notLookedAt).to.deep.equal(['fluxb_b']);
          expect(holdings.holding).to.not.have.property('fluxb_b');
        });

        it('answers no claim for a folder it could not read and one it has sent', async () => {
          globalState.folderStates.set('fluxn_n', { state: 'noClaim' });

          const result = await appQueryService.promotedFolderHoldings({ body: {} });

          expect(result.notLookedAt).to.deep.equal([]);
          expect(result.holding).to.deep.equal({
            fluxa_a: { bytes: 5821604997, newestModified: 200 },
            fluxn_n: { unreadable: true },
          });
        });

        it('lists a folder whose volume will not mount by whether its image is gone, to any caller, and claims nothing of it', async () => {
          globalState.folderStates.set('fluxh_h', { state: 'heldOut' });
          globalState.folderStates.set('fluxg_g', { state: 'volumeGone' });

          const open = await appQueryService.promotedFoldersSigned({ body: {} });
          const holdings = await appQueryService.promotedFolderHoldings({ body: {} });

          expect(open.heldOut).to.deep.equal(['fluxh_h']);
          expect(open.volumeGone).to.deep.equal(['fluxg_g']);
          expect(holdings.holding).to.not.have.any.keys('fluxh_h', 'fluxg_g');
        });

        it('leaves a writable folder out of both, whatever its state', async () => {
          globalState.folderStates.set('fluxw_w', { state: 'notLookedAt' });

          const result = await appQueryService.promotedFolderHoldings({ body: {} });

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

        const result = await appQueryService.promotedFolderHoldings({ body: {} });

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
