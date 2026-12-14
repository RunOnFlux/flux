const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const axios = require('axios');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const portManager = require('../../ZelBack/src/services/appNetwork/portManager');
const upnpService = require('../../ZelBack/src/services/upnpService');
const portReconciler = require('../../ZelBack/src/services/portReconciler');
const upnpd = require('../../ZelBack/src/services/upnpd');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const log = require('../../ZelBack/src/lib/log');
const { BOOT_STEP_RETRY_MS } = require('../../ZelBack/src/services/utils/untilSucceeds');
const localRemovalQueue = require('../../ZelBack/src/services/appLifecycle/localRemovalQueue');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const { EventEmitter } = require('node:events');
const fluxHttpTestServer = require('../../ZelBack/src/services/utils/fluxHttpTestServer');
const fluxUdpTestServer = require('../../ZelBack/src/services/utils/fluxUdpTestServer');
const policyStore = require('../../ZelBack/src/services/policyStore');
const { requireMongo, releaseMongo } = require('./dbTestHelper');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const portClaims = require('../../ZelBack/src/services/appNetwork/portClaims');
const { default: cacheManager } = require('../../ZelBack/src/services/utils/cacheManager');

// what portReconciler.want and keep answer for a port mapped, and for one the router refused
const MAPPED = {
  mapped: true, code: null, reason: null, routerWide: false,
};
const REFUSED = {
  mapped: false, code: 728, reason: 'TCP 31000 not mapped: UPnP error 728: NoPortMapsAvailable (action: AddPortMapping)', routerWide: true,
};

describe('portManager tests', () => {
  before(requireMongo);

  after(() => {
    cacheManager.resetCaches();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('appPortsUnique tests', () => {
    it('should return true for unique ports', () => {
      const ports = [30001, 30002, 30003];
      const result = portManager.appPortsUnique(ports);

      expect(result).to.be.true;
    });

    it('should return false for duplicate ports', () => {
      const ports = [30001, 30002, 30001];
      const result = portManager.appPortsUnique(ports);

      expect(result).to.be.false;
    });

    it('should return true for empty array', () => {
      const ports = [];
      const result = portManager.appPortsUnique(ports);

      expect(result).to.be.true;
    });

    it('should return true for single port', () => {
      const ports = [30001];
      const result = portManager.appPortsUnique(ports);

      expect(result).to.be.true;
    });
  });

  describe('ensureAppUniquePorts tests', () => {
    it('should return true for version 1 apps', () => {
      const appSpec = {
        version: 1,
        name: 'TestApp',
        port: 30001,
      };

      const result = portManager.ensureAppUniquePorts(appSpec);

      expect(result).to.be.true;
    });

    it('should validate unique ports for version 2-3 apps', () => {
      const appSpec = {
        version: 3,
        name: 'TestApp',
        ports: [30001, 30002, 30003],
      };

      const result = portManager.ensureAppUniquePorts(appSpec);

      expect(result).to.be.true;
    });

    it('should throw error for duplicate ports in version 2-3 apps', () => {
      const appSpec = {
        version: 3,
        name: 'TestApp',
        ports: [30001, 30002, 30001],
      };

      expect(() => portManager.ensureAppUniquePorts(appSpec)).to.throw('must have unique ports');
    });

    it('should validate unique ports across compose components for version 4+', () => {
      const appSpec = {
        version: 4,
        name: 'TestApp',
        compose: [
          { name: 'Component1', ports: [30001, 30002] },
          { name: 'Component2', ports: [30003, 30004] },
        ],
      };

      const result = portManager.ensureAppUniquePorts(appSpec);

      expect(result).to.be.true;
    });

    it('should throw error for duplicate ports across compose components', () => {
      const appSpec = {
        version: 4,
        name: 'TestApp',
        compose: [
          { name: 'Component1', ports: [30001, 30002] },
          { name: 'Component2', ports: [30002, 30003] },
        ],
      };

      expect(() => portManager.ensureAppUniquePorts(appSpec)).to.throw('must have unique ports');
    });
  });

  describe('assignedPortsInstalledApps tests', () => {
    let db;
    let database;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      db = dbHelper.databaseConnection();
      database = db.db(config.database.appslocal.database);

      const collection = config.database.appslocal.collections.appsInformation;
      const testApps = [
        {
          name: 'App1',
          version: 3,
          ports: [30001, 30002],
        },
        {
          name: 'App2',
          version: 3,
          ports: [30003, 30004],
        },
      ];

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, testApps);
    });

    it('should return ports assigned by installed apps', async () => {
      const result = await portManager.assignedPortsInstalledApps();

      expect(result).to.be.an('array');
      expect(result.length).to.be.at.least(2);

      const app1 = result.find((app) => app.name === 'App1');
      expect(app1).to.exist;
      expect(app1.ports).to.include(30001);
      expect(app1.ports).to.include(30002);
    });

    // The endpoint reading this is unauthenticated, and the primitive underneath
    // the wrapper holds no cache of its own: it costs two globalAppsMessages
    // queries and a benchd RSA decrypt per enterprise app, on every call. Which
    // of the two is reached is load-bearing rather than a style choice, and
    // nothing else here would notice it being swapped back.
    it('decrypts through the cached path, keeping the key that path caches on', async () => {
      const collection = config.database.appslocal.collections.appsInformation;
      await database.collection(collection).drop();
      await dbHelper.insertOneToDatabase(database, collection, {
        name: 'EnterpriseApp', version: 8, enterprise: 'blob', hash: 'h1',
      });
      const decrypted = { name: 'EnterpriseApp', version: 4, compose: [{ name: 'c', ports: [31000] }] };
      const decrypt = sinon.stub(appQueryService, 'decryptEnterpriseApps').resolves({
        inPlace: [decrypted],
        readable: [decrypted],
        unreadable: [],
      });

      const result = await portManager.assignedPortsInstalledApps();

      // formatSpecs false: the formatter strips the hash that path caches on
      sinon.assert.calledOnceWithExactly(decrypt, sinon.match.array, { formatSpecs: false });
      expect(result.find((app) => app.name === 'EnterpriseApp').ports).to.include(31000);
    });

    // A hole in this list reads as "that port is free", and every caller is
    // asking which ports are taken. Refusing the whole answer is what the
    // per-spec decrypt this replaced already did, by throwing on the first one
    // it could not read.
    it('refuses to answer at all when a specification cannot be read', async () => {
      const collection = config.database.appslocal.collections.appsInformation;
      await database.collection(collection).drop();
      await dbHelper.insertOneToDatabase(database, collection, {
        name: 'EnterpriseApp', version: 8, enterprise: 'blob', hash: 'h1',
      });
      sinon.stub(appQueryService, 'decryptEnterpriseApps').resolves({
        inPlace: [{ name: 'EnterpriseApp', version: 8, enterprise: 'blob', compose: [] }],
        readable: [],
        unreadable: [{ name: 'EnterpriseApp' }],
      });

      let raised = null;
      await portManager.assignedPortsInstalledApps().catch((error) => { raised = error; });

      expect(raised, 'an unreadable specification was answered as though it held no ports').to.not.equal(null);
      expect(raised.message).to.match(/could not be read/);
    });

    it('should handle version 1 apps', async () => {
      const collection = config.database.appslocal.collections.appsInformation;
      await database.collection(collection).drop();

      const testApp = {
        name: 'OldApp',
        version: 1,
        port: 30005,
      };
      await dbHelper.insertOneToDatabase(database, collection, testApp);

      const result = await portManager.assignedPortsInstalledApps();

      const oldApp = result.find((app) => app.name === 'OldApp');
      expect(oldApp).to.exist;
      expect(oldApp.ports).to.include(30005);
    });

    it('should handle version 4+ compose apps', async () => {
      const collection = config.database.appslocal.collections.appsInformation;
      await database.collection(collection).drop();

      const testApp = {
        name: 'ComposedApp',
        version: 4,
        compose: [
          { name: 'Component1', ports: [30006, 30007] },
          { name: 'Component2', ports: [30008] },
        ],
      };
      await dbHelper.insertOneToDatabase(database, collection, testApp);

      const result = await portManager.assignedPortsInstalledApps();

      const composedApp = result.find((app) => app.name === 'ComposedApp');
      expect(composedApp).to.exist;
      expect(composedApp.ports).to.include(30006);
      expect(composedApp.ports).to.include(30007);
      expect(composedApp.ports).to.include(30008);
    });
  });

  describe('assignedPortsGlobalApps tests', () => {
    let database;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
      try {
        await database.collection(config.database.appsglobal.collections.appsInformation).drop();
      } catch (err) {
        // collection does not exist
      }
    });

    // These are OTHER nodes' applications - the ones the network reports running
    // at a public address this node shares. A version 8 specification seals its
    // compose, and every port lives in there, so a reader that does not decrypt
    // sees an enterprise application as holding no ports at all. The caller is
    // asking which ports are already taken before installing onto one of them.
    it('reads the ports an enterprise application holds, rather than seeing none', async () => {
      const collection = config.database.appsglobal.collections.appsInformation;
      await dbHelper.insertOneToDatabase(database, collection, {
        name: 'SealedApp', version: 8, enterprise: 'blob', hash: 'h1',
      });
      const decrypted = { name: 'SealedApp', version: 8, compose: [{ name: 'c', ports: [31500] }] };
      sinon.stub(appQueryService, 'decryptEnterpriseApps').resolves({
        inPlace: [decrypted], readable: [decrypted], unreadable: [],
      });

      const result = await portManager.assignedPortsGlobalApps(['SealedApp']);

      const sealed = result.find((app) => app.name === 'SealedApp');
      expect(sealed, 'a sealed specification was read as holding no ports').to.exist;
      expect(sealed.ports).to.include(31500);
    });

    // The opposite rule to assignedPortsInstalledApps, and deliberately so. Every
    // node stores every global specification, including enterprise ones sealed to
    // a key a node not running ArcaneOS does not hold. Refusing there would stop
    // every installation on every such node over a specification it was never
    // meant to read; siblingHoldingPort covers what is missed.
    //
    // Nothing is stubbed here. This process has no FLUXOS_PATH, so it IS a node
    // that cannot decrypt and checkAndDecryptAppSpecs refuses outright - which is
    // the case being asserted, rather than a stand-in for it.
    it('on a node that cannot decrypt, answers with the applications it can read', async () => {
      const collection = config.database.appsglobal.collections.appsInformation;
      await dbHelper.insertManyToDatabase(database, collection, [
        { name: 'SealedApp', version: 8, enterprise: 'blob', hash: 'h-cannot-decrypt' },
        { name: 'PlainApp', version: 3, ports: [31600] },
      ]);

      const result = await portManager.assignedPortsGlobalApps(['SealedApp', 'PlainApp']);

      const plain = result.find((app) => app.name === 'PlainApp');
      expect(plain, 'one sealed specification took the whole answer with it').to.exist;
      expect(plain.ports).to.include(31600);
      expect(result.find((app) => app.name === 'SealedApp'), 'a specification that would not open was answered as holding no ports').to.not.exist;
    });

    it('asks nothing when there are no applications to look up', async () => {
      const decrypt = sinon.stub(appQueryService, 'decryptEnterpriseApps');

      expect(await portManager.assignedPortsGlobalApps([])).to.deep.equal([]);
      expect(await portManager.assignedPortsGlobalApps(undefined)).to.deep.equal([]);
      sinon.assert.notCalled(decrypt);
    });
  });

  describe('ensureApplicationPortsNotUsed tests', () => {
    let db;
    let database;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      db = dbHelper.databaseConnection();
      database = db.db(config.database.appslocal.database);

      const collection = config.database.appslocal.collections.appsInformation;
      const existingApp = {
        name: 'ExistingApp',
        version: 3,
        ports: [30001, 30002],
      };

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertOneToDatabase(database, collection, existingApp);
    });

    it('should pass if ports are not used', async () => {
      const appSpec = {
        name: 'NewApp',
        version: 3,
        ports: [30010, 30011],
      };

      const result = await portManager.ensureApplicationPortsNotUsed(appSpec, []);

      expect(result).to.be.true;
    });

    it('should throw error if port is already used by different app', async () => {
      const appSpec = {
        name: 'NewApp',
        version: 3,
        ports: [30001, 30011],
      };

      try {
        await portManager.ensureApplicationPortsNotUsed(appSpec, []);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('port 30001 already used');
      }
    });

    it('should allow same app to use its own ports', async () => {
      const appSpec = {
        name: 'ExistingApp',
        version: 3,
        ports: [30001, 30002],
      };

      const result = await portManager.ensureApplicationPortsNotUsed(appSpec, []);

      expect(result).to.be.true;
    });

    it('should handle version 1 apps', async () => {
      const appSpec = {
        name: 'OldNewApp',
        version: 1,
        port: 30001,
      };

      try {
        await portManager.ensureApplicationPortsNotUsed(appSpec, []);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('port 30001 already used');
      }
    });

    it('should handle version 4+ compose apps', async () => {
      const appSpec = {
        name: 'NewComposedApp',
        version: 4,
        compose: [
          { name: 'Component1', ports: [30001] },
          { name: 'Component2', ports: [30020] },
        ],
      };

      try {
        await portManager.ensureApplicationPortsNotUsed(appSpec, []);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('port 30001 already used');
      }
    });
  });

  describe('getAllUsedPorts tests', () => {
    let db;
    let database;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      db = dbHelper.databaseConnection();
      database = db.db(config.database.appslocal.database);

      const collection = config.database.appslocal.collections.appsInformation;
      const testApps = [
        {
          name: 'App1',
          version: 3,
          ports: [30001, 30002],
        },
        {
          name: 'App2',
          version: 3,
          ports: [30002, 30003],
        },
      ];

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, testApps);
    });

    it('should return all used ports without duplicates', async () => {
      const result = await portManager.getAllUsedPorts();

      expect(result).to.be.an('array');
      expect(result).to.include(30001);
      expect(result).to.include(30002);
      expect(result).to.include(30003);
      // Check for no duplicates
      expect(result.length).to.equal(new Set(result).size);
    });
  });

  describe('restoreFluxPortsSupport tests', () => {
    beforeEach(() => {
      sinon.stub(upnpService, 'isUPNP').returns(false);
      sinon.stub(fluxNetworkHelper, 'isFirewallActive').resolves(false);
      sinon.stub(fluxNetworkHelper, 'allowPort').resolves(true);
      sinon.stub(upnpService, 'setupUPNP').resolves(true);
    });

    it('should setup firewall rules when firewall is active', async () => {
      fluxNetworkHelper.isFirewallActive.resolves(true);

      await portManager.restoreFluxPortsSupport();

      sinon.assert.called(fluxNetworkHelper.allowPort);
    });

    it('should setup UPNP when UPNP is active', async () => {
      upnpService.isUPNP.returns(true);

      await portManager.restoreFluxPortsSupport();

      sinon.assert.called(upnpService.setupUPNP);
    });

    it('should handle errors gracefully', async () => {
      fluxNetworkHelper.isFirewallActive.rejects(new Error('Firewall error'));

      // Should not throw
      await portManager.restoreFluxPortsSupport();
    });
  });

  describe('removeStaleUpnpMappings tests', () => {
    let database;
    let originalUserConfig;
    let held;
    const collection = config.database.appslocal.collections.appsInformation;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      database = dbHelper.databaseConnection().db(config.database.appslocal.database);
      await database.collection(collection).drop().catch(() => {});
      await dbHelper.insertManyToDatabase(database, collection, [
        { name: 'App1', version: 3, ports: [30001, 30002] },
        { name: 'App2', version: 3, ports: [30003] },
      ]);
      originalUserConfig = globalThis.userconfig;
      globalThis.userconfig = { initial: { ...originalUserConfig.initial, apiport: 16137 } };
      held = undefined;
      sinon.stub(globalState, 'waitForBootContainerStateSettled').resolves();
      sinon.stub(upnpService, 'msUntilCleanupSlot').returns(42000);
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(upnpService, 'isUPNP').returns(true);
      sinon.stub(upnpService, 'corePorts').callsFake((apiport) => [+apiport - 1, +apiport]);
      // what the pass was told is held, as it would ask once the router is listed
      sinon.stub(upnpService, 'removeStaleMappings').callsFake(async (heldPorts) => {
        held = [...await heldPorts()].sort();
        return 0;
      });
    });

    afterEach(() => {
      globalThis.userconfig = originalUserConfig;
    });

    it('should wait for the boot gate, then for the slot of the api port it listens on, then run within that slot', async () => {
      await portManager.removeStaleUpnpMappings();

      sinon.assert.callOrder(globalState.waitForBootContainerStateSettled, upnpService.msUntilCleanupSlot, serviceHelper.delay, upnpService.removeStaleMappings);
      // the suite's config listens on 16127
      sinon.assert.calledOnceWithExactly(upnpService.msUntilCleanupSlot, 16127);
      sinon.assert.calledOnceWithExactly(serviceHelper.delay, 42000);
      expect(upnpService.removeStaleMappings.firstCall.args[1]).to.equal(upnpService.CLEANUP_SLOT_MS);
    });

    it('should hold the node\'s own ports for the api port it listens on and the one its config names, and every installed app\'s', async () => {
      // a reload has named 16137 without a restart
      await portManager.removeStaleUpnpMappings();

      sinon.assert.calledOnce(upnpService.removeStaleMappings);
      expect(held).to.deep.equal([16126, 16127, 16136, 16137, 30001, 30002, 30003].sort());
    });

    it('should not run on a node without UPnP', async () => {
      upnpService.isUPNP.returns(false);

      await portManager.removeStaleUpnpMappings();

      sinon.assert.notCalled(upnpService.removeStaleMappings);
    });

    it('should not run once a shutdown has begun', async () => {
      sinon.stub(globalState, 'shutdownInProgress').get(() => true);

      await portManager.removeStaleUpnpMappings();

      sinon.assert.notCalled(upnpService.removeStaleMappings);
    });

    it('should remove nothing when an installed app\'s ports cannot be read', async () => {
      await dbHelper.insertOneToDatabase(database, collection, { name: 'Sealed', version: 8, enterprise: 'blob', hash: 'h1' });
      sinon.stub(appQueryService, 'decryptEnterpriseApps').resolves({
        inPlace: [{ name: 'Sealed', version: 8, enterprise: 'blob', compose: [] }],
        readable: [],
        unreadable: [{ name: 'Sealed' }],
      });

      await portManager.removeStaleUpnpMappings();

      expect(held).to.equal(undefined);
    });

    it('should not throw when the router cannot be read', async () => {
      upnpService.removeStaleMappings.rejects(new Error('Incorrect response'));

      await portManager.removeStaleUpnpMappings();
    });
  });

  describe('restoreAppsPortsSupport tests', () => {
    beforeEach(() => {
      // what installations want mapped: App1's one port
      sinon.stub(portReconciler, 'desiredAppPorts').returns([{ port: 30001, description: 'Flux_App_App1' }]);
      sinon.stub(upnpService, 'isUPNP').returns(false);
      sinon.stub(fluxNetworkHelper, 'isFirewallActive').resolves(false);
      sinon.stub(fluxNetworkHelper, 'allowPort').resolves(true);
      sinon.stub(portReconciler, 'keep').resolves(MAPPED);
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(localRemovalQueue, 'queueRemovals');
      portManager.upnpMapFailures.clear();
    });

    it('should write no host firewall rule for app ports, even with the firewall active', async () => {
      fluxNetworkHelper.isFirewallActive.resolves(true);
      upnpService.isUPNP.returns(true);

      await portManager.restoreAppsPortsSupport();

      sinon.assert.notCalled(fluxNetworkHelper.allowPort);
      sinon.assert.called(portReconciler.keep);
    });

    it('renews each port installations want, by its port, app by app', async () => {
      portReconciler.desiredAppPorts.returns([
        { port: 30001, description: 'Flux_App_App1' },
        { port: 30003, description: 'Flux_App_App2' },
        { port: 30002, description: 'Flux_App_App1' },
      ]);
      upnpService.isUPNP.returns(true);

      await portManager.restoreAppsPortsSupport();

      expect(portReconciler.keep.getCalls().map((call) => call.args[0])).to.deep.equal([30001, 30002, 30003]);
    });

    it('renews nothing installations do not want, whatever the installed apps hold', async () => {
      portReconciler.desiredAppPorts.returns([]);
      upnpService.isUPNP.returns(true);

      await portManager.restoreAppsPortsSupport();

      sinon.assert.notCalled(portReconciler.keep);
    });

    it('should handle errors gracefully', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.rejects(new Error('UPnP error'));

      // Should not throw
      await portManager.restoreAppsPortsSupport();
    });

    it('counts no failure of an app whose port no installation wants by its turn', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves({
        mapped: false, code: null, reason: '30001 not wanted by an installation', routerWide: false, released: true,
      });

      await portManager.restoreAppsPortsSupport();

      sinon.assert.calledOnce(portReconciler.keep);
      sinon.assert.notCalled(serviceHelper.delay);
      expect(portManager.upnpMapFailures.has('App1')).to.equal(false);
    });

    it('should NOT remove an app on a single UPNP mapping failure', async () => {
      // the incident regression: one failed map used to escalate straight to
      // removeAppLocally(force, sendMessage) - a transient router blip nuked
      // a running app and broadcast its removal to the network
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);

      await portManager.restoreAppsPortsSupport();

      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
      expect(portManager.upnpMapFailures.get('App1').cycles).to.equal(1);
    });

    it('asks for each port once a pass, and counts a refusal as the app\'s failed cycle', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.onFirstCall().resolves(REFUSED);
      portReconciler.keep.resolves(MAPPED);

      await portManager.restoreAppsPortsSupport();

      sinon.assert.calledOnce(portReconciler.keep);
      sinon.assert.notCalled(serviceHelper.delay);
      expect(portManager.upnpMapFailures.get('App1').cycles).to.equal(1);
    });

    it('should not remove before the sustained window even after enough failing cycles', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);

      await portManager.restoreAppsPortsSupport();
      await portManager.restoreAppsPortsSupport();
      await portManager.restoreAppsPortsSupport();

      // 3 consecutive cycles, but wall-clock window not yet elapsed
      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
      expect(portManager.upnpMapFailures.get('App1').cycles).to.equal(3);
    });

    it('should remove and broadcast only after sustained failure (cycles AND window)', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);
      const nowMonotonicMs = Number(process.hrtime.bigint() / 1000000n);
      portManager.upnpMapFailures.set('App1', {
        cycles: 2,
        firstFailureAtMs: nowMonotonicMs - (31 * 60 * 1000),
      });

      await portManager.restoreAppsPortsSupport();

      sinon.assert.calledOnceWithExactly(localRemovalQueue.queueRemovals, ['App1']);
      expect(portManager.upnpMapFailures.has('App1')).to.be.false;
    });

    it('queues each app past its limit for removal, and waits for nothing', async () => {
      portReconciler.desiredAppPorts.returns([
        { port: 30001, description: 'Flux_App_App1' },
        { port: 30002, description: 'Flux_App_App2' },
      ]);
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);
      const longAgoMs = Number(process.hrtime.bigint() / 1000000n) - (31 * 60 * 1000);
      portManager.upnpMapFailures.set('App1', { cycles: 2, firstFailureAtMs: longAgoMs });
      portManager.upnpMapFailures.set('App2', { cycles: 2, firstFailureAtMs: longAgoMs });

      await portManager.restoreAppsPortsSupport();

      expect(localRemovalQueue.queueRemovals.getCalls().map((call) => call.args[0])).to.deep.equal([['App1'], ['App2']]);
      sinon.assert.notCalled(serviceHelper.delay);
      expect(portReconciler.keep.callCount).to.equal(2);
    });

    it('should clear the failure tracker once mapping succeeds again', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);
      await portManager.restoreAppsPortsSupport();
      expect(portManager.upnpMapFailures.get('App1').cycles).to.equal(1);

      portReconciler.keep.resolves(MAPPED);
      await portManager.restoreAppsPortsSupport();

      expect(portManager.upnpMapFailures.has('App1')).to.be.false;
      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
    });

    // boot starts a pass without waiting on it, and the refresh may come round
    // while it runs
    it('should join a pass in progress, so the router is asked once', async () => {
      upnpService.isUPNP.returns(true);
      let answer;
      const asked = new Promise((resolveAsked) => {
        portReconciler.keep.callsFake(() => new Promise((resolve) => { answer = resolve; resolveAsked(); }));
      });

      const first = portManager.restoreAppsPortsSupport();
      await asked;
      const second = portManager.restoreAppsPortsSupport();
      answer(MAPPED);
      await Promise.all([first, second]);

      sinon.assert.calledOnce(portReconciler.keep);
      expect(second).to.equal(first);
    });

    it('should run a new pass once the one in progress has ended', async () => {
      upnpService.isUPNP.returns(true);

      await portManager.restoreAppsPortsSupport();
      await portManager.restoreAppsPortsSupport();

      sinon.assert.calledTwice(portReconciler.keep);
    });
  });

  describe('declareInstalledAppsPorts tests', () => {
    let database;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      database = dbHelper.databaseConnection().db(config.database.appslocal.database);
      const collection = config.database.appslocal.collections.appsInformation;
      await database.collection(collection).drop().catch(() => {});
      await dbHelper.insertManyToDatabase(database, collection, [
        { name: 'App1', version: 3, ports: [30001] },
        { name: 'App2', version: 3, ports: [30002] },
      ]);
      sinon.stub(upnpService, 'identifyRouter').resolves();
      sinon.stub(upnpService, 'isUPNP').returns(true);
      sinon.stub(portReconciler, 'declare').resolves();
      sinon.stub(portReconciler, 'keep').resolves(MAPPED);
      sinon.stub(portReconciler, 'want').resolves(MAPPED);
    });

    it('reads the installed apps again until it can, and wants their ports then', async () => {
      const read = portManager.installedAppsWithPorts;
      const reads = sinon.stub(portManager, 'installedAppsWithPorts').callsFake(() => read());
      reads.onFirstCall().rejects(new Error('the database did not answer'));
      sinon.stub(serviceHelper, 'delay').resolves();

      await portManager.declareInstalledAppsPorts();

      sinon.assert.calledTwice(portManager.installedAppsWithPorts);
      sinon.assert.calledOnceWithExactly(serviceHelper.delay, BOOT_STEP_RETRY_MS);
      expect(portReconciler.declare.getCalls().map((call) => call.args).sort()).to.deep.equal([
        [30001, 'Flux_App_App1'],
        [30002, 'Flux_App_App2'],
      ]);
    });

    it('wants every installed app\'s ports, described as the app\'s, before it resolves', async () => {
      await portManager.declareInstalledAppsPorts();

      expect(portReconciler.declare.getCalls().map((call) => call.args).sort()).to.deep.equal([
        [30001, 'Flux_App_App1'],
        [30002, 'Flux_App_App2'],
      ]);
      sinon.assert.notCalled(portReconciler.want);
    });

    it('wants no port of an app being removed, which releases its own', async () => {
      globalState.departingApps.enter('App2');
      try {
        await portManager.declareInstalledAppsPorts();
      } finally {
        globalState.departingApps.leave('App2');
      }

      expect(portReconciler.declare.getCalls().map((call) => call.args)).to.deep.equal([[30001, 'Flux_App_App1']]);
    });

    it('maps the ports it wanted after it resolves, each while still wanted, without waiting on them', async () => {
      let answer;
      portReconciler.keep.returns(new Promise((resolve) => { answer = resolve; }));

      await portManager.declareInstalledAppsPorts();
      sinon.assert.calledTwice(portReconciler.declare);
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(portReconciler.keep.getCalls().map((call) => call.args[0]), 'one at a time').to.have.length(1);
      sinon.assert.callOrder(portReconciler.declare, portReconciler.keep);
      answer(MAPPED);
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(portReconciler.keep.getCalls().map((call) => call.args[0]).sort()).to.deep.equal([30001, 30002]);
    });

    it('records every installed app\'s ports and maps none on a node that does not map through UPnP', async () => {
      upnpService.isUPNP.returns(false);

      await portManager.declareInstalledAppsPorts();
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(portReconciler.declare.getCalls().map((call) => call.args).sort()).to.deep.equal([
        [30001, 'Flux_App_App1'],
        [30002, 'Flux_App_App2'],
      ]);
      sinon.assert.notCalled(portReconciler.keep);
      sinon.assert.notCalled(portReconciler.want);
    });

    it('gives flux-upnpd the set while UPnP is off, for flux-upnpd to map once it comes on', async () => {
      upnpService.isUPNP.returns(false);
      sinon.stub(upnpd, 'connection').returns('/run/flux-upnpd/api.sock');
      sinon.stub(upnpd, 'openDesired').resolves();

      await portManager.declareInstalledAppsPorts();

      sinon.assert.calledTwice(portReconciler.declare);
      sinon.assert.calledOnce(upnpd.openDesired);
    });

    it('gives flux-upnpd the set once every port is wanted, and maps nothing itself', async () => {
      sinon.stub(upnpd, 'connection').returns('/run/flux-upnpd/api.sock');
      sinon.stub(upnpd, 'openDesired').resolves();

      await portManager.declareInstalledAppsPorts();
      await new Promise((resolve) => { setImmediate(resolve); });

      sinon.assert.calledTwice(portReconciler.declare);
      sinon.assert.calledOnce(upnpd.openDesired);
      expect(upnpd.openDesired.firstCall.calledAfter(portReconciler.declare.secondCall)).to.equal(true);
      sinon.assert.notCalled(portReconciler.keep);
    });

    it('gives flux-upnpd no set while the installed apps cannot be read, and gives it once they can', async () => {
      sinon.stub(upnpd, 'connection').returns('/run/flux-upnpd/api.sock');
      sinon.stub(upnpd, 'openDesired').resolves();
      const find = dbHelper.findInDatabase;
      const reads = sinon.stub(dbHelper, 'findInDatabase').rejects(new Error('database gone'));
      let retry;
      sinon.stub(serviceHelper, 'delay').callsFake(() => new Promise((resolve) => { retry = resolve; }));

      const declaring = portManager.declareInstalledAppsPorts();
      await new Promise((resolve) => { setImmediate(resolve); });
      sinon.assert.notCalled(upnpd.openDesired);

      reads.callsFake(find);
      retry();
      await declaring;
      sinon.assert.calledOnce(upnpd.openDesired);
    });
  });

  describe('declareInstalledAppsPorts with an application whose specification does not read', () => {
    let readable;
    let retry;

    beforeEach(() => {
      readable = { App1: true, App2: false };
      sinon.stub(appQueryService, 'decryptEnterpriseApps').callsFake(async (specs) => ({
        readable: specs.filter((spec) => readable[spec.name]),
        unreadable: specs.filter((spec) => !readable[spec.name]),
      }));
      sinon.stub(portManager, 'installedAppsWithPorts').callsFake(async () => {
        const { readable: opened, unreadable } = await appQueryService.decryptEnterpriseApps(installedSpecs());
        return { apps: opened.map((app) => ({ name: app.name, ports: app.ports })), unreadable };
      });
      sinon.stub(upnpService, 'isUPNP').returns(false);
      sinon.stub(upnpd, 'connection').returns('/run/flux-upnpd/api.sock');
      sinon.stub(upnpd, 'openDesired').resolves();
      sinon.stub(portReconciler, 'declare').resolves();
      sinon.stub(serviceHelper, 'delay').callsFake(() => new Promise((resolve) => { retry = resolve; }));
    });

    let installed;
    const installedSpecs = () => installed;
    const settle = () => new Promise((resolve) => { setImmediate(resolve); });

    it('declares the readable applications\' ports and finishes, without waiting on the other', async () => {
      installed = [{ name: 'App1', ports: [30001] }, { name: 'App2', ports: [30002] }];

      await portManager.declareInstalledAppsPorts();

      expect(portReconciler.declare.getCalls().map((call) => call.args)).to.deep.equal([[30001, 'Flux_App_App1']]);
      sinon.assert.calledOnce(upnpd.openDesired);
      sinon.assert.calledOnceWithExactly(serviceHelper.delay, portManager.UNREADABLE_RETRY_MS);
    });

    it('declares the other\'s ports once its specification reads', async () => {
      installed = [{ name: 'App1', ports: [30001] }, { name: 'App2', ports: [30002] }];
      await portManager.declareInstalledAppsPorts();

      retry();
      await settle();
      expect(portReconciler.declare.getCalls().map((call) => call.args), 'still unreadable').to.deep.equal([[30001, 'Flux_App_App1']]);

      readable.App2 = true;
      retry();
      await settle();
      expect(portReconciler.declare.getCalls().map((call) => call.args)).to.deep.equal([[30001, 'Flux_App_App1'], [30002, 'Flux_App_App2']]);
      sinon.assert.calledTwice(serviceHelper.delay);
    });

    it('logs a read that fails and reads again at the next retry', async () => {
      installed = [{ name: 'App1', ports: [30001] }, { name: 'App2', ports: [30002] }];
      await portManager.declareInstalledAppsPorts();
      const logError = sinon.stub(log, 'error');

      portManager.installedAppsWithPorts.onCall(1).rejects(new Error('database unreachable'));
      retry();
      await settle();
      sinon.assert.calledWithExactly(logError, 'declareOnceReadable - database unreachable');

      readable.App2 = true;
      retry();
      await settle();
      expect(portReconciler.declare.getCalls().map((call) => call.args)).to.deep.equal([[30001, 'Flux_App_App1'], [30002, 'Flux_App_App2']]);
    });

    it('lets go of an application removed before its specification reads', async () => {
      installed = [{ name: 'App1', ports: [30001] }, { name: 'App2', ports: [30002] }];
      await portManager.declareInstalledAppsPorts();

      installed = [{ name: 'App1', ports: [30001] }];
      readable.App2 = true;
      retry();
      await settle();

      expect(portReconciler.declare.getCalls().map((call) => call.args)).to.deep.equal([[30001, 'Flux_App_App1']]);
      sinon.assert.calledOnce(serviceHelper.delay);
    });
  });

  describe('removeAppsWithFailingPorts tests', () => {
    let clock;
    let stop;
    let states;
    let declared;
    let openDesired;
    let upnpOn;
    const minute = 60 * 1000;
    const nowMs = () => Number(process.hrtime.bigint() / 1000000n);
    const failing = (port, protocol, forMs, failure = 'refused') => ({
      port, protocol, state: 'failing', failure, holder: null, reason: 'NoPortMapsAvailable', sinceMs: nowMs() - forMs,
    });
    // flux-upnpd reports a mapping's new state, as upnpd.js keeps and announces it.
    const report = (entry) => {
      states = [...states.filter(({ port, protocol }) => port !== entry.port || protocol !== entry.protocol), entry];
      upnpd.events.emit('mappingState', entry);
    };

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'hrtime'] });
      states = [];
      upnpOn = true;
      sinon.stub(upnpd, 'mappingStates').callsFake(() => states);
      sinon.stub(upnpd, 'upnpOn').callsFake(() => upnpOn);
      sinon.stub(localRemovalQueue, 'queueRemovals');
      declared = [];
      sinon.stub(portReconciler, 'desiredAppPorts').callsFake(() => declared);
      sinon.stub(upnpd, 'whenDesiredOpen').returns(new Promise((resolve) => {
        openDesired = () => {
          declared = [
            { port: 31000, description: 'Flux_App_example1' },
            { port: 31001, description: 'Flux_App_example2' },
          ];
          resolve();
        };
      }));
    });

    // Boot declares the installed apps' ports, and the follower takes them up.
    const declare = async () => {
      openDesired();
      await new Promise(setImmediate);
    };
    const follow = async () => {
      stop = portManager.removeAppsWithFailingPorts();
      await declare();
    };

    afterEach(() => {
      stop?.();
      stop = null;
      clock.restore();
    });

    it('removes an app once one of its ports has been failing for the removal window', async () => {
      states = [failing(31000, 'udp', 20 * minute)];
      await follow();

      clock.tick(10 * minute - 1000);
      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
      clock.tick(1000);
      sinon.assert.calledOnceWithExactly(localRemovalQueue.queueRemovals, ['example1']);
    });

    it('times a port flux-upnpd reports failing from the report', async () => {
      await follow();
      report(failing(31001, 'tcp', 0));

      clock.tick(config.upnp.failingAppRemovalMs - 1);
      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
      clock.tick(1);
      sinon.assert.calledOnceWithExactly(localRemovalQueue.queueRemovals, ['example2']);
    });

    it('keeps an app whose port maps again before the window ends', async () => {
      states = [failing(31000, 'tcp', 20 * minute)];
      await follow();

      clock.tick(5 * minute);
      report({
        port: 31000, protocol: 'tcp', state: 'mapped', failure: null, holder: null, reason: null, sinceMs: nowMs(),
      });
      clock.tick(config.upnp.failingAppRemovalMs);

      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
    });

    it('times every port again from a new stream\'s state', async () => {
      states = [failing(31000, 'tcp', 0)];
      await follow();
      clock.tick(5 * minute);

      states = [failing(31000, 'tcp', 0)];
      upnpd.events.emit('states');
      clock.tick(config.upnp.failingAppRemovalMs - 1);
      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
      clock.tick(1);
      sinon.assert.calledOnceWithExactly(localRemovalQueue.queueRemovals, ['example1']);
    });

    it('removes nothing for a failing port no installed app holds', async () => {
      states = [failing(32000, 'tcp', 0)];
      await follow();

      clock.tick(config.upnp.failingAppRemovalMs);

      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
    });

    ['held', 'lapsed'].forEach((failure) => {
      it(`times a port failing ${failure}, which says the port is not working`, async () => {
        await follow();
        report(failing(31000, 'tcp', 0, failure));

        clock.tick(config.upnp.failingAppRemovalMs);
        sinon.assert.calledOnceWithExactly(localRemovalQueue.queueRemovals, ['example1']);
      });
    });

    // Not known not to work: the router did not answer a write over a mapping that may still be
    // there, the node is leaving its address, or flux-upnpd stopped.
    ['unanswered', 'leaving', 'stopped'].forEach((failure) => {
      it(`starts no timer for a port failing ${failure}`, async () => {
        states = [failing(31000, 'tcp', 20 * minute, failure)];
        await follow();
        report(failing(31001, 'tcp', 0, failure));

        clock.tick(config.upnp.failingAppRemovalMs);
        sinon.assert.notCalled(localRemovalQueue.queueRemovals);
      });
    });

    it('ends every timer when UPnP goes off, and times them again when it comes back on', async () => {
      states = [failing(31000, 'tcp', 0)];
      await follow();
      clock.tick(5 * minute);

      upnpOn = false;
      upnpd.events.emit('upnp', false);
      clock.tick(config.upnp.failingAppRemovalMs);
      sinon.assert.notCalled(localRemovalQueue.queueRemovals);

      upnpOn = true;
      upnpd.events.emit('upnp', true);
      clock.tick(0);
      sinon.assert.calledOnceWithExactly(localRemovalQueue.queueRemovals, ['example1']);
    });

    it('ends every timer when the stream ends', async () => {
      states = [failing(31000, 'tcp', 0)];
      await follow();

      states = [];
      upnpd.events.emit('ended');
      clock.tick(config.upnp.failingAppRemovalMs);

      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
    });

    it('removes nothing where the port\'s state no longer says it is not working when its timer ends', async () => {
      states = [failing(31000, 'tcp', 0)];
      await follow();

      states = [failing(31000, 'tcp', 0, 'leaving')];
      clock.tick(config.upnp.failingAppRemovalMs);

      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
    });

    it('times a port already failing past the window only once boot has declared the apps\' ports', async () => {
      states = [failing(31000, 'tcp', 20 * minute)];
      stop = portManager.removeAppsWithFailingPorts();

      clock.tick(config.upnp.failingAppRemovalMs);
      sinon.assert.notCalled(localRemovalQueue.queueRemovals);

      await declare();
      clock.tick(0);
      sinon.assert.calledOnceWithExactly(localRemovalQueue.queueRemovals, ['example1']);
    });
  });


  describe('refreshPortsInSlot tests', () => {
    let shuttingDown;
    let delays;

    beforeEach(() => {
      shuttingDown = false;
      delays = [];
      sinon.stub(globalState, 'waitForBootContainerStateSettled').resolves();
      sinon.stub(globalState, 'shutdownInProgress').get(() => shuttingDown);
      sinon.stub(upnpService, 'msUntilRefreshSlot').returns(42000);
      sinon.stub(upnpService, 'isUPNP').returns(false);
      // one pass of the node's own ports reads the firewall once
      sinon.stub(fluxNetworkHelper, 'isFirewallActive').resolves(false);
      // shuts down at the third wait, so the test ends after two passes
      sinon.stub(serviceHelper, 'delay').callsFake(async (ms) => {
        delays.push(ms);
        if (delays.length === 3) shuttingDown = true;
      });
    });

    it('should wait for the boot gate, then for the slot of the api port it listens on, then refresh', async () => {
      await portManager.refreshPortsInSlot();

      sinon.assert.callOrder(globalState.waitForBootContainerStateSettled, upnpService.msUntilRefreshSlot, serviceHelper.delay, fluxNetworkHelper.isFirewallActive);
      // the suite's config listens on 16127
      sinon.assert.alwaysCalledWithExactly(upnpService.msUntilRefreshSlot, 16127, config.fluxapps.portRestoreIntervalMs);
    });

    it('should refresh once in each cycle until shutdown', async () => {
      await portManager.refreshPortsInSlot();

      expect(delays).to.deep.equal([42000, 42000, 42000]);
      sinon.assert.calledTwice(fluxNetworkHelper.isFirewallActive);
    });

    it('should wait a whole cycle after a pass that ended at its slot\'s very start', async () => {
      upnpService.msUntilRefreshSlot.returns(0);

      await portManager.refreshPortsInSlot();

      expect(delays).to.deep.equal([0, config.fluxapps.portRestoreIntervalMs, config.fluxapps.portRestoreIntervalMs]);
    });

    it('should listen to the node\'s peers around each refresh on a node that maps through UPnP, waiting on none of it', async () => {
      upnpService.isUPNP.returns(true);
      sinon.stub(portReconciler, 'desiredAppPorts').returns([]);
      sinon.stub(upnpService, 'setupUPNP').resolves(true);
      sinon.stub(upnpService, 'listenAroundRefresh').returns(new Promise(() => {}));

      await portManager.refreshPortsInSlot();

      sinon.assert.calledWith(upnpService.listenAroundRefresh, 16127, 42000);
      sinon.assert.calledTwice(fluxNetworkHelper.isFirewallActive);
    });

    it('should listen to nobody on a node that does not map through UPnP', async () => {
      sinon.stub(upnpService, 'listenAroundRefresh').resolves();

      await portManager.refreshPortsInSlot();

      sinon.assert.notCalled(upnpService.listenAroundRefresh);
    });

    it('should not refresh when shutdown begins during its wait', async () => {
      serviceHelper.delay.callsFake(async () => { shuttingDown = true; });

      await portManager.refreshPortsInSlot();

      sinon.assert.notCalled(fluxNetworkHelper.isFirewallActive);
    });
  });

  // The router forwards each port to exactly one node, so an install onto a port
  // a sibling at this address already holds produces an app that is unreachable
  // from the moment it starts - and every per-node check passes, because each
  // node has its own docker and its own database.
  describe('siblingHoldingPort tests', () => {
    // The ports themselves, not a specification: the spawner has already derived
    // them for the blocked-port check, and deriving them a second time here is
    // two answers to one question that nothing keeps in agreement.
    const ports = [31000];
    const ours = '86.9.47.94:16127';

    const nodesAt = (...addresses) => addresses.map((ip) => ({ ip }));

    const SIBLING = '86.9.47.94:16137';
    const SIBLING_KEY = '04siblingpubkey';

    // The answer is signed now: a node's own record of what it has installed is
    // the truth about which ports are spoken for here, but only once it is that
    // node saying it rather than whatever is listening on the address. It signs
    // the ask's time back, so it answers one question rather than every later one.
    const answering = (heldPorts, askedAt) => ({
      data: {
        status: 'success',
        data: {
          pubKey: SIBLING_KEY, ports: heldPorts, askedAt, signature: 'sig',
        },
      },
    });

    // A real sibling answers the ask it was handed, so the stub reads the time
    // out of the body rather than the test guessing what Date.now() produced.
    const respond = (...perCall) => async (url, sent) => {
      const heldPorts = perCall.length === 1 ? perCall[0] : perCall.shift();
      return answering(heldPorts, sent.timestamp);
    };

    // Lets the real verifier run: the key is on the list, it belongs to the
    // address that was dialled, and the signature checks out.
    const canVerify = (...addresses) => {
      const listed = addresses.length ? addresses : [SIBLING];
      sinon.stub(fluxCommunicationUtils, 'deterministicFluxList').resolves(listed.map((ip) => ({ ip })));
      sinon.stub(verificationHelper, 'verifyMessage').returns(true);
    };

    // The ask is signed now, so every test that expects a sibling to be asked
    // has to let the signing succeed. Without this the six tests below that
    // assert null pass on an unsigned ask rather than on the thing they name -
    // which is how two of them were passing before this stub existed.
    const canSign = () => {
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves('04pubkey');
      sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves('Kwif');
      sinon.stub(verificationHelper, 'signMessage').returns('signature');
    };

    it('asks no sibling it cannot sign for, and answers null', async () => {
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves('04pubkey');
      sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves('Kwif');
      sinon.stub(verificationHelper, 'signMessage').returns(null);
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, SIBLING));
      const post = sinon.stub(axios, 'post').callsFake(respond([31000]));

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
      sinon.assert.notCalled(post);
    });

    it('answers null when no other Flux node shares our address', async () => {
      canSign();
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, '1.2.3.4:16127'));
      const get = sinon.stub(axios, 'post');

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
      sinon.assert.notCalled(get);
    });

    it('names the port a sibling reports, and which sibling', async () => {
      canSign();
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, '86.9.47.94:16137'));
      canVerify();
      sinon.stub(axios, 'post').callsFake(respond([31000, 31005]));

      const held = await portManager.siblingHoldingPort(ports, ours);

      expect(held).to.deep.equal({ address: '86.9.47.94:16137', port: 31000 });
    });

    // The point of signing the answer: this address is only as trustworthy as
    // whatever is listening on it, and a listed Fluxnode signing from somewhere
    // else says nothing about what is installed HERE.
    it('ignores an answer signed by a Fluxnode at a different address', async () => {
      canSign();
      canVerify('9.9.9.9:16127');
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, SIBLING));
      sinon.stub(axios, 'post').callsFake(respond([31000]));

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
    });

    it('ignores an answer that is not signed at all', async () => {
      canSign();
      canVerify();
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, SIBLING));
      sinon.stub(axios, 'post').resolves({
        data: { status: 'success', data: { pubKey: SIBLING_KEY, ports: [31000], askedAt: Date.now() } },
      });

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
    });

    // A signed answer with no question attached is a recording, and a recording
    // says what was true then. The ask carries a time and the answer signs it
    // back, which is the same field that stops the ASK being replayable.
    it('ignores an answer that names a different question', async () => {
      canSign();
      canVerify();
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, SIBLING));
      sinon.stub(axios, 'post').resolves(answering([31000], Date.now() - 5000));

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
    });

    it('answers null when the sibling holds other ports', async () => {
      canSign();
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, '86.9.47.94:16137'));
      canVerify();
      sinon.stub(axios, 'post').callsFake(respond([31005, 31006]));

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
    });

    it('does not ask ourselves', async () => {
      canSign();
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours));
      const get = sinon.stub(axios, 'post');

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
      sinon.assert.notCalled(get);
    });

    // Advisory, not authoritative: this narrows the window cheaply, and the port
    // test that follows is what decides. A sibling that cannot answer must not
    // block an install.
    it('answers null when a sibling does not answer', async () => {
      canSign();
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, '86.9.47.94:16137'));
      sinon.stub(axios, 'post').rejects(new Error('ECONNREFUSED'));

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
    });

    it('answers null when a sibling answers something it cannot read', async () => {
      canSign();
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, '86.9.47.94:16137'));
      sinon.stub(axios, 'post').resolves({ data: { status: 'error', data: 'nope' } });

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
    });

    // networkState() answers an unknown list and a genuinely empty one with the
    // same value, so an empty result is read as no information rather than as
    // no siblings - and nothing is asked.
    it('asks nobody when the node list is not known', async () => {
      canSign();
      sinon.stub(networkStateService, 'isReady').returns(false);
      const state = sinon.stub(networkStateService, 'networkState').returns([]);
      const get = sinon.stub(axios, 'post');

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
      sinon.assert.notCalled(state);
      sinon.assert.notCalled(get);
    });

    it('asks nobody when the app names no port', async () => {
      const ready = sinon.stub(networkStateService, 'isReady').returns(true);
      const get = sinon.stub(axios, 'post');

      expect(await portManager.siblingHoldingPort([], ours)).to.equal(null);
      sinon.assert.notCalled(ready);
      sinon.assert.notCalled(get);
    });

    it('finds the one sibling holding the port among several that do not', async () => {
      canSign();
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState')
        .returns(nodesAt(ours, '86.9.47.94:16137', '86.9.47.94:16147', '86.9.47.94:16157'));
      canVerify('86.9.47.94:16137', '86.9.47.94:16147', '86.9.47.94:16157');
      const get = sinon.stub(axios, 'post').callsFake(respond([31005], [31000], [31006]));

      const held = await portManager.siblingHoldingPort(ports, ours);

      expect(get.callCount).to.equal(3);
      expect(held).to.deep.equal({ address: '86.9.47.94:16147', port: 31000 });
    });
    // Signing can fail on its own - signMessage catches and answers with
    // nothing - and an unsigned ask would be refused by every sibling and read
    // back as "no sibling holds the port". That is the advisory check failing
    // open, so it must be a deliberate no-information answer instead.
    it('asks nobody when the request cannot be signed', async () => {
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves('04pubkey');
      sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves(undefined);
      sinon.stub(verificationHelper, 'signMessage').returns(undefined);
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, '86.9.47.94:16137'));
      const post = sinon.stub(axios, 'post');

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
      sinon.assert.notCalled(post);
    });

    // The dial was guarded and the verification beside it was not, so one
    // sibling breaking took the answers of every sibling that had replied.
    it('loses only the sibling that broke, not the ones that answered', async () => {
      canSign();
      const broken = '86.9.47.94:16137';
      const good = '86.9.47.94:16147';
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, broken, good));
      sinon.stub(axios, 'post').callsFake(async (url, sent) => (
        url.includes('16137') ? answering([31005], sent.timestamp) : answering([31000], sent.timestamp)
      ));
      sinon.stub(fluxNetworkHelper, 'verifySignedFluxnodeMessage')
        .callsFake(async (answer, options) => {
          if (options.socketAddress === broken) throw new Error('node list unavailable');
          return true;
        });

      const held = await portManager.siblingHoldingPort(ports, ours);

      expect(held).to.deep.equal({ address: good, port: 31000 });
    });

    // Everything outside the per-sibling loop - the key, the signing, building
    // the list - reaches the spawner's catch if it throws, and the spawner
    // reads that as the APPLICATION having failed: six hours in the pre-install
    // error cache for a question this node could not ask.
    it('answers no information when the question cannot be asked at all', async () => {
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').rejects(new Error('daemon down'));
      sinon.stub(networkStateService, 'isReady').returns(true);
      sinon.stub(networkStateService, 'networkState').returns(nodesAt(ours, SIBLING));
      const post = sinon.stub(axios, 'post');

      expect(await portManager.siblingHoldingPort(ports, ours)).to.equal(null);
      sinon.assert.notCalled(post);
    });
  });

  // What the peer's pass is worth. It reports that something answered at our
  // public address; where several Flux nodes share that address, what answered
  // can be a sibling's application while our own test server sat unreached.
  // The peer hands back what each port replied; the comparison happens HERE,
  // against a secret the peer was never given. That direction is the design: a
  // peer cannot tell this node's application from a neighbour's at the same
  // address, which is why this check exists, so a peer is not in a position to
  // judge - and one that is old, broken or lying cannot manufacture a token it
  // never saw.
  describe('portsInUseApi tests', () => {
    // It must ANSWER. The first version read the raw request stream, and
    // express.json() is global - so for a JSON content type the body was already
    // consumed, the 'end' event had been and gone, and the handler waited for it
    // forever. Nothing failed; the caller timed out. A stubbed res is enough to
    // catch that, and nothing was calling this function at all before.
    const resStub = () => { const r = { json: sinon.stub() }; return r; };

    // The answer is signed, so a handler that can answer at all must be able to
    // sign; a node that cannot says so rather than sending something the caller
    // will discard without a word.
    const canSignAnswer = () => {
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves('04pubkey');
      sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves('Kwif');
      sinon.stub(verificationHelper, 'signMessage').returns('signature');
    };

    it('answers a request that carries operator privilege', async () => {
      canSignAnswer();
      sinon.stub(fluxNetworkHelper, 'verifySignedFluxnodeMessage').resolves(false);
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(portManager, 'portsInUse').resolves([31000]);
      const res = resStub();

      await portManager.portsInUseApi({ body: {} }, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('success');
    });

    it('answers a Fluxnode that signed the question', async () => {
      canSignAnswer();
      sinon.stub(fluxNetworkHelper, 'verifySignedFluxnodeMessage').resolves(true);
      const privilege = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const res = resStub();

      await portManager.portsInUseApi({ body: { pubKey: '04', signature: 'sig', timestamp: Date.now() } }, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('success');
      // The signature settles it; no privilege check is needed or made.
      sinon.assert.notCalled(privilege);
    });

    // The body is otherwise constant - a key and a fixed word - so without a time
    // in it one captured signature is a bearer token for this endpoint on every
    // node, for ever.
    // The window is checked before the signature: an ask outside it is refused
    // for nothing, whoever sent it, rather than after a signature check it
    // would fail anyway.
    it('refuses a signed ask that is older than its window, before verifying it', async () => {
      canSignAnswer();
      const verify = sinon.stub(fluxNetworkHelper, 'verifySignedFluxnodeMessage').resolves(true);
      const res = resStub();

      const stale = Date.now() - (config.fluxapps.siblingAskValidityMs + 1000);
      await portManager.portsInUseApi({ body: { pubKey: '04', signature: 'sig', timestamp: stale } }, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.match(/stale/i);
      sinon.assert.notCalled(verify);
    });

    it('refuses a signed ask that carries no time at all, before verifying it', async () => {
      canSignAnswer();
      const verify = sinon.stub(fluxNetworkHelper, 'verifySignedFluxnodeMessage').resolves(true);
      const res = resStub();

      await portManager.portsInUseApi({ body: { pubKey: '04', signature: 'sig' } }, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.match(/stale|timestamp/i);
      sinon.assert.notCalled(verify);
    });

    // Not asked of an operator: they authenticated as themselves, and a person
    // asking by hand has no signature for anyone to capture.
    it('does not ask an operator for a timestamp', async () => {
      canSignAnswer();
      sinon.stub(fluxNetworkHelper, 'verifySignedFluxnodeMessage').resolves(false);
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const res = resStub();

      await portManager.portsInUseApi({ body: {} }, res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
    });

    it('refuses a caller that neither signed nor is entitled, and still answers', async () => {
      sinon.stub(fluxNetworkHelper, 'verifySignedFluxnodeMessage').resolves(false);
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const res = resStub();

      await portManager.portsInUseApi({ body: {} }, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.match(/verify request authenticity/i);
    });

    it('answers rather than hanging when there is no body at all', async () => {
      sinon.stub(fluxNetworkHelper, 'verifySignedFluxnodeMessage').resolves(false);
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const res = resStub();

      await portManager.portsInUseApi({}, res);

      sinon.assert.calledOnce(res.json);
    });
  });

  describe('refusedPort tests', () => {
    // One witness to accept, two to refuse. Our own token coming back is proof
    // and needs no corroboration; anything else is one peer's report about a
    // third party, and refusing on it stops the node installing anything.
    it('holds while only one peer has disagreed', () => {
      const disagreements = new Map([['1.2.3.4', 31201]]);

      expect(portManager.refusedPort(disagreements, 2)).to.equal(null);
    });

    it('refuses once a second, independent peer agrees', () => {
      const disagreements = new Map([['1.2.3.4', 31201], ['5.6.7.8', 31201]]);

      expect(portManager.refusedPort(disagreements, 2)).to.equal(31201);
    });

    it('names the first port that was disputed', () => {
      // The peers need not have tripped on the same port for the ports to be
      // unusable; the message names the one seen first.
      const disagreements = new Map([['1.2.3.4', 31201], ['5.6.7.8', 31202]]);

      expect(portManager.refusedPort(disagreements, 2)).to.equal(31201);
    });

    it('does not count one peer asked twice as two witnesses', () => {
      // The draw is random and can return the same peer again. Keying on the
      // peer is what makes a second reading a second OPINION.
      const disagreements = new Map();
      disagreements.set('1.2.3.4', 31201);
      disagreements.set('1.2.3.4', 31202);

      expect(portManager.refusedPort(disagreements, 2)).to.equal(null);
    });

    it('holds on no disagreement at all', () => {
      expect(portManager.refusedPort(new Map(), 2)).to.equal(null);
    });
  });

  describe('portNotOurs tests', () => {
    const token = 'a1b2c3d4e5f6';
    // What a port really answers is an HTTP response, headers and all, capped
    // by the peer. The token is in there; equality would never match.
    const served = (t) => `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"status":"success","data":{"token":"${t}"}}`;

    it('proves the ports when every one of them answered with our token', () => {
      const answered = { 31000: served(token), 31001: served(token) };

      expect(portManager.portNotOurs([31000, 31001], answered, token)).to.equal(null);
    });

    // The collision this exists for: something answered the peer, so the peer
    // passed the port - but it was not us, and it cannot produce our token.
    it('names a port answered by something that is not us', () => {
      const answered = { 31000: served(token), 31001: served('somebody-elses') };

      expect(portManager.portNotOurs([31000, 31001], answered, token)).to.equal(31001);
    });

    it('names the first such port when several were not ours', () => {
      const answered = { 31000: served('nope'), 31001: served('also-nope') };

      expect(portManager.portNotOurs([31000, 31001], answered, token)).to.equal(31000);
    });

    // A port the peer could not read at all is not a port we may install on.
    it('names a port the peer got nothing back from', () => {
      const answered = { 31000: served(token) };

      expect(portManager.portNotOurs([31000, 31001], answered, token)).to.equal(31001);
    });

    // The peer skips any port outside the app range, so it says nothing either
    // way and must not read as a failure.
    it('says nothing about a port the peer would not have read', () => {
      const answered = { 31000: served(token) };

      expect(portManager.portNotOurs([31000, 70000], answered, token)).to.equal(null);
    });

    // Absence of a token is absence of a test, not a failed one - it is how the
    // node behaves before this rolls out, and it must not refuse.
    it('refuses nothing when this node published no token', () => {
      expect(portManager.portNotOurs([31000], {}, null)).to.equal(null);
    });

    it('refuses nothing when there are no ports', () => {
      expect(portManager.portNotOurs([], {}, token)).to.equal(null);
    });

    // The peer's answer arrives over JSON, so its keys are strings.
    it('reads the peer\'s answer whether its keys are numbers or strings', () => {
      expect(portManager.portNotOurs([31000], { '31000': served(token) }, token)).to.equal(null);
    });
  });

});

// The port test's own loop, which had no unit coverage of any kind: suite 98 is
// the only thing that has ever run it. Everything here is about what the loop
// does when it does NOT get a clean answer, which is where its two rules live -
// one witness to accept, two to refuse - and where the exits that skip them are.
describe('checkInstallingAppPortAvailable decides on every way of running out', () => {
  let port;
  let token;
  let udpServers;

  const PEERS = ['10.0.0.1:16127', '10.0.0.2:16127', '10.0.0.3:16127', '10.0.0.4:16127', '10.0.0.5:16127'];

  const answeringSomethingElse = (p) => ({
    data: { status: 'success', data: { answered: { [p]: 'HTTP/1.1 200 OK\r\n\r\nsomebody else entirely' } } },
  });
  const couldNotReach = (p) => ({
    data: { status: 'error', data: { message: `Flux Applications on 1.2.3.4:16127 are not available. Failed port: ${p}` } },
  });
  const wouldNotAnswer = () => ({
    data: { status: 'error', data: { message: 'Unable to verify request authenticity' } },
  });
  const UNREACHABLE = 'unreachable';

  // The subject here is the verdict, not the socket: what this decides when the
  // peers it asked do not give it a clean answer. So the listener is stubbed like
  // every other collaborator in this block - a real one binds a real port, and a
  // port this process was given and then released is one the rest of the suite can
  // be handed before these tests reach it. That bind then fails, the whole check
  // exits as { ok: false, reason: 'error' }, and every test here fails together
  // over a port. What the listener itself answers is fluxHttpTestServer's own
  // suite, which tests it against real sockets.
  before(() => {
    port = 31350;
  });

  beforeEach(() => {
    token = null;
    udpServers = [];
    sinon.stub(fluxHttpTestServer, 'FluxHttpTestServer').callsFake((runToken) => {
      token = runToken;
      const server = new EventEmitter();
      server.listen = () => { setImmediate(() => server.emit('listening')); return server; };
      server.close = (callback) => { if (callback) setImmediate(callback); return server; };
      return server;
    });
    sinon.stub(fluxUdpTestServer, 'FluxUdpTestServer').callsFake(() => {
      const server = { listen: sinon.stub().resolves(), allow: sinon.stub(), close: sinon.stub() };
      udpServers.push(server);
      return server;
    });
    sinon.stub(serviceHelper, 'delay').resolves();
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('1.2.3.4:16127');
    sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves('04pubkey');
    sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves('privkey');
    sinon.stub(fluxNetworkHelper, 'isPortBanned').returns(false);
    sinon.stub(fluxNetworkHelper, 'isFirewallActive').resolves(false);
    sinon.stub(verificationHelper, 'signMessage').resolves('signature');
    sinon.stub(upnpService, 'isUPNP').returns(false);
  });

  afterEach(() => {
    sinon.restore();
    fluxNetworkHelper.setUdpReachability(null);
  });

  // One attempt per drawn peer: the observer is drawn first, so the attempt
  // index advances there and the answer is looked up against it.
  const withPeers = (answers, peers = PEERS, options = undefined) => {
    let attempt = -1;

    sinon.stub(networkStateService, 'getRandomExternalObserver').callsFake(async () => {
      attempt += 1;
      return peers[attempt] || null;
    });

    sinon.stub(axios, 'post').callsFake(async () => {
      // An answer that carries our token is written against the run's token.
      const answer = typeof answers[attempt] === 'function' ? answers[attempt](token) : answers[attempt];
      if (!answer || answer === UNREACHABLE) throw new Error('connect ECONNREFUSED');
      return answer;
    });

    return portManager.checkInstallingAppPortAvailable([port], 'web', options);
  };

  // The bug: a verdict and "nobody has decided" were the same value, so a last
  // attempt that never got an answer fell out of the bottom of the loop onto the
  // false it started with - and refused the install on one peer's word, which is
  // the exact thing the two-witness rule exists to stop.
  it('proceeds when one peer disagreed and every peer after it went silent', async () => {
    const result = await withPeers([
      answeringSomethingElse(port), UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE,
    ]);

    expect(result.ok, 'refused on a single witness after running out of peers').to.equal(true);
    expect(result.reason).to.equal('singleWitness');
    expect(result.port).to.equal(port);
  });

  // ufw counts the IPv6 half of a rule for both families as the same rule as an app
  // port's IPv6 rule, so a test that opened and deleted one would delete the app's.
  it('opens each port under test to IPv4 only while it tests it, and deletes only that rule', async () => {
    fluxNetworkHelper.isFirewallActive.resolves(true);
    const allowTest = sinon.stub(fluxNetworkHelper, 'allowTestPort').resolves({ status: true, message: 'Rule added' });
    const deleteTest = sinon.stub(fluxNetworkHelper, 'deleteTestPortRule').resolves({ status: true, message: 'Rule deleted' });
    const allowBoth = sinon.stub(fluxNetworkHelper, 'allowPort').resolves({ status: true });
    const deleteBoth = sinon.stub(fluxNetworkHelper, 'deleteAllowPortRule').resolves({ status: true });

    await withPeers([UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE]);

    expect(allowTest.args).to.deep.equal([[port, 'tcp'], [port, 'udp']]);
    expect(deleteTest.args).to.deep.equal([[port, 'tcp'], [port, 'udp']]);
    expect(deleteTest.firstCall.calledAfter(allowTest.lastCall)).to.equal(true);
    sinon.assert.notCalled(allowBoth);
    sinon.assert.notCalled(deleteBoth);
  });

  it('proceeds when no peer answered at all, and says so', async () => {
    const result = await withPeers([UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE]);

    expect(result.ok, 'refused having learned nothing from anybody').to.equal(true);
    expect(result.reason).to.equal('noneAnswered');
    expect(result.silent).to.equal(true);
  });

  // A peer refusing the question is not a report about our ports. Read as one it
  // refuses an install that was fine and records a cause that never happened.
  it('does not treat a peer that rejects the request as a witness', async () => {
    const result = await withPeers([
      wouldNotAnswer(), UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE,
    ]);

    expect(result.ok, 'a peer rejecting the request refused the install').to.equal(true);
    expect(result.reason, 'refused on an authentication failure').to.equal('noneAnswered');
  });

  // A peer that NAMES the port it could not reach has read something at this
  // address. That is evidence, and it goes to the same rule everything else
  // does - one peer's report is not enough to refuse.
  it('counts a peer that could not reach a port as one witness, not a verdict', async () => {
    const result = await withPeers([
      couldNotReach(port), UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE,
    ]);

    expect(result.ok, 'refused on one peer failing to reach the port').to.equal(true);
    expect(result.reason).to.equal('singleWitness');
  });

  it('refuses once two distinct peers agree the port is not ours', async () => {
    const result = await withPeers([
      answeringSomethingElse(port), answeringSomethingElse(port), UNREACHABLE, UNREACHABLE, UNREACHABLE,
    ]);

    expect(result.ok, 'two corroborating witnesses did not refuse').to.equal(false);
    expect(result.reason).to.equal('notOurs');
    expect(result.port).to.equal(port);
    expect(result.peers).to.have.length(2);
  });

  // Corroboration counts distinct peers, not identical readings - so an
  // unreachable-port report and a token mismatch corroborate each other, and the
  // line has to name what each peer actually read rather than one port twice.
  it('corroborates across the two kinds of disagreement and records both readings', async () => {
    const result = await withPeers([
      couldNotReach(port), answeringSomethingElse(port), UNREACHABLE, UNREACHABLE, UNREACHABLE,
    ]);

    expect(result.ok).to.equal(false);
    expect(result.reason).to.equal('notOurs');
    expect(Object.keys(result.readings)).to.have.length(2);
  });

  it('proceeds when every peer reached the ports but was too old to read them', async () => {
    const older = { data: { status: 'success', data: {} } };
    const result = await withPeers([older, older, older, older, older]);

    expect(result.ok).to.equal(true);
    expect(result.reason).to.equal('noReader');
  });

  it('proceeds, naming the disagreement, when there is nobody else outside this address', async () => {
    const result = await withPeers([answeringSomethingElse(port)], [PEERS[0]]);

    expect(result.ok).to.equal(true);
    expect(result.reason).to.equal('noOtherObserver');
    expect(result.peers).to.have.length(1);
  });

  it('asks no peer, and removes what the router kept, when the router refuses the port under test', async () => {
    upnpService.isUPNP.returns(true);
    sinon.stub(portReconciler, 'want').resolves(REFUSED);
    const removeMapping = sinon.stub(portReconciler, 'release').resolves(true);

    const result = await withPeers([UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE]);

    expect(result).to.include({ ok: false, reason: 'error' });
    expect(result.error).to.match(/^Failed to create map UPNP port: /);
    sinon.assert.notCalled(axios.post);
    sinon.assert.calledWith(removeMapping, port, 'Flux_App_web');
  });

  it('maps the port under test under the application\'s own description, the one it installs under', async () => {
    upnpService.isUPNP.returns(true);
    const want = sinon.stub(portReconciler, 'want').resolves(REFUSED);
    sinon.stub(portReconciler, 'release').resolves(true);

    await withPeers([UNREACHABLE]);

    sinon.assert.calledOnceWithExactly(want, port, 'Flux_App_web', { holder: null });
  });

  // What a peer that probes UDP answers. `udp` is the port's UDP reply: our
  // token's reply, null for silence, or absent for a port it could not send to.
  const answering = (udp) => (runToken) => ({
    data: {
      status: 'success',
      data: {
        answered: { [port]: `HTTP/1.1 200 OK\r\nX-Flux-Port-Test: ${runToken}\r\n\r\n` },
        udpAnswered: udp === undefined ? {} : { [port]: udp === 'ours' ? fluxUdpTestServer.udpReply(runToken).toString() : udp },
      },
    },
  });
  // A peer on code that reads TCP and does not probe UDP.
  const tcpOnly = (runToken) => ({
    data: { status: 'success', data: { answered: { [port]: `X-Flux-Port-Test: ${runToken}` } } },
  });

  it('proves the ports when one peer reads our token over TCP and hears it over UDP', async () => {
    const result = await withPeers([answering('ours')]);

    expect(result).to.deep.equal({ ok: true, reason: 'proven', port: null });
    sinon.assert.calledOnce(axios.post);
  });

  it('keeps the mapping of a port it proves for the installation, held for the attempt it was given', async () => {
    upnpService.isUPNP.returns(true);
    const holder = {};
    const want = sinon.stub(portReconciler, 'want').resolves(MAPPED);
    const release = sinon.stub(portReconciler, 'release').resolves(true);

    const result = await withPeers([answering('ours')], PEERS, { holder });

    expect(result.ok).to.equal(true);
    sinon.assert.calledOnceWithExactly(want, port, 'Flux_App_web', { holder });
    sinon.assert.notCalled(release);
  });

  it('releases the mapping of a port it proves when it is given no attempt to keep it for', async () => {
    upnpService.isUPNP.returns(true);
    sinon.stub(portReconciler, 'want').resolves(MAPPED);
    const release = sinon.stub(portReconciler, 'release').resolves(true);

    await withPeers([answering('ours')]);

    sinon.assert.calledOnceWithExactly(release, port, 'Flux_App_web', { holder: null });
  });

  it('releases, for the attempt it was given, the mapping of a port it refuses', async () => {
    upnpService.isUPNP.returns(true);
    const holder = {};
    sinon.stub(portReconciler, 'want').resolves(MAPPED);
    const release = sinon.stub(portReconciler, 'release').resolves(true);

    const result = await withPeers([answering(null), answering(null), UNREACHABLE, UNREACHABLE, UNREACHABLE], PEERS, { holder });

    expect(result.ok).to.equal(false);
    sinon.assert.calledOnceWithExactly(release, port, 'Flux_App_web', { holder });
  });

  it('asks the peer to probe UDP, and opens a UDP test server on every port', async () => {
    await withPeers([answering('ours')]);

    expect(JSON.parse(axios.post.firstCall.args[1]).protocols).to.deep.equal(['tcp', 'udp']);
    expect(udpServers).to.have.length(1);
    sinon.assert.calledWith(udpServers[0].listen, port);
    sinon.assert.calledOnce(udpServers[0].close);
  });

  // A UDP reply goes wherever a probe claims to come from; answering anyone
  // but the peer being asked would make the port under test a reflector.
  it('answers only the peer it is asking, from before it asks', async () => {
    await withPeers([answering(null), answering('ours')]);

    expect(udpServers[0].allow.args).to.deep.equal([['10.0.0.1'], ['10.0.0.2']]);
    expect(udpServers[0].allow.secondCall.calledBefore(axios.post.secondCall)).to.equal(true);
  });

  it('refuses once two distinct peers hear nothing over UDP and no peer proves it', async () => {
    const result = await withPeers([answering(null), answering(null), UNREACHABLE, UNREACHABLE, UNREACHABLE]);

    expect(result.ok, 'two peers hearing nothing did not refuse').to.equal(false);
    expect(result.reason).to.equal('udpUnreachable');
    expect(result.port).to.equal(port);
    expect(result.peers).to.deep.equal(['10.0.0.1', '10.0.0.2']);
  });

  it('refuses on a UDP answer that is not our token, as on silence', async () => {
    const result = await withPeers([answering('somebody else'), answering(null)]);

    expect(result.ok).to.equal(false);
    expect(result.reason).to.equal('udpUnreachable');
  });

  // A peer that cannot hear UDP replies is silent for every node. Two of them
  // first do not refuse while a peer that can prove the port is still to ask.
  it('asks every attempt left for proof after two peers hear nothing', async () => {
    const result = await withPeers([answering(null), answering(null), answering('ours')]);

    expect(result).to.deep.equal({ ok: true, reason: 'proven', port: null });
    sinon.assert.callCount(axios.post, 3);
  });

  // UDP loses datagrams. Our token heard by one peer is proof, and another
  // peer's silence on the same port is loss.
  it('takes our token heard by one peer over silence heard by another', async () => {
    const result = await withPeers([answering(null), answering('ours'), answering(null)]);

    expect(result).to.deep.equal({ ok: true, reason: 'proven', port: null });
  });

  it('proceeds without proof over UDP when one peer alone heard nothing', async () => {
    const result = await withPeers([answering(null), UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE]);

    expect(result.ok, 'refused on a single UDP witness').to.equal(true);
    expect(result.reason).to.equal('udpUnproven');
    expect(result.port).to.equal(port);
    expect(result.peers).to.deep.equal(['10.0.0.1']);
  });

  // A peer that could not send says nothing about the port.
  it('counts a port the peer could not send to as no evidence', async () => {
    const result = await withPeers([answering(undefined), answering(undefined), answering(undefined), answering(undefined), answering(undefined)]);

    expect(result.ok).to.equal(true);
    expect(result.reason).to.equal('udpUnproven');
    expect(result.peers).to.deep.equal([]);
  });

  // While the fleet carries peers that do not probe UDP, an install goes ahead
  // on TCP proof, having asked every peer it may for UDP.
  it('proceeds on TCP proof when no peer asked probes UDP', async () => {
    const result = await withPeers([tcpOnly, tcpOnly, tcpOnly, tcpOnly, tcpOnly]);

    expect(result.ok).to.equal(true);
    expect(result.reason).to.equal('udpUnproven');
    sinon.assert.callCount(axios.post, 5);
  });

  // Our token over TCP is proof; peers that later fail to reach the port over
  // TCP cannot outweigh it.
  it('lets no later peers that could not reach the port outweigh TCP proof', async () => {
    const result = await withPeers([tcpOnly, couldNotReach(port), couldNotReach(port), UNREACHABLE, UNREACHABLE]);

    expect(result.ok, 'TCP proof was outweighed').to.equal(true);
    expect(result.reason).to.equal('udpUnproven');
  });

  it('lets no later peers reading something else outweigh TCP proof', async () => {
    const result = await withPeers([tcpOnly, answeringSomethingElse(port), answeringSomethingElse(port), UNREACHABLE, UNREACHABLE]);

    expect(result.ok, 'TCP proof was outweighed').to.equal(true);
    expect(result.reason).to.equal('udpUnproven');
  });

  // Two ports. The first peer hears nothing on either; the second proves the
  // first port and hears nothing on the second. Both peers are silent on the
  // second port, and the first peer's silence on the first is withdrawn.
  it('corroborates on the port two peers heard nothing on, withdrawing what was proven', async () => {
    const other = port + 1;
    const two = (udp) => (runToken) => ({
      data: {
        status: 'success',
        data: {
          answered: { [port]: `X-Flux-Port-Test: ${runToken}`, [other]: `X-Flux-Port-Test: ${runToken}` },
          udpAnswered: Object.fromEntries(Object.entries(udp).map(([p, v]) => [p, v === 'ours' ? fluxUdpTestServer.udpReply(runToken).toString() : v])),
        },
      },
    });
    let attempt = -1;
    sinon.stub(networkStateService, 'getRandomExternalObserver').callsFake(async () => { attempt += 1; return PEERS[attempt] || null; });
    const answers = [two({ [port]: null, [other]: null }), two({ [port]: 'ours', [other]: null })];
    sinon.stub(axios, 'post').callsFake(async () => {
      if (!answers[attempt]) throw new Error('connect ECONNREFUSED');
      return answers[attempt](token);
    });

    const result = await portManager.checkInstallingAppPortAvailable([port, other], 'web');

    expect(result.ok).to.equal(false);
    expect(result.reason).to.equal('udpUnreachable');
    expect(result.port).to.equal(other);
    expect(result.readings).to.deep.equal({ '10.0.0.1': other, '10.0.0.2': other });
  });

  // A port answered over TCP by something else is forwarded elsewhere; what the
  // same peer heard over UDP describes that forward, not this node's UDP.
  it('refuses as notOurs, not udpUnreachable, when the peers that hear nothing read TCP as someone else\'s', async () => {
    const elsewhere = () => ({
      data: {
        status: 'success',
        data: { answered: { [port]: 'HTTP/1.1 200 OK\r\n\r\nsomebody else' }, udpAnswered: { [port]: null } },
      },
    });

    const result = await withPeers([elsewhere, elsewhere, UNREACHABLE]);

    expect(result.reason).to.equal('notOurs');
    expect(result.udpReadings).to.deep.equal({ '10.0.0.1': 'silent', '10.0.0.2': 'silent' });
    expect(fluxNetworkHelper.getUdpReachability(), 'reported as this node\'s UDP').to.equal(null);
  });

  it('reports UDP reachable in health on a proof', async () => {
    await withPeers([answering('ours')]);
    expect(fluxNetworkHelper.getUdpReachability()).to.deep.equal({ reachable: true });
  });

  // A kill switch, not an opt-in: absent, the refusal stands.
  it('installs as udpUnproven, still reporting UDP in health, when the policy turns the refusal over UDP off', async () => {
    sinon.stub(policyStore, 'getDocument').withArgs('udpinstallrefusaloff').returns(true);

    const result = await withPeers([answering(null), answering(null), UNREACHABLE]);

    expect(result.ok).to.equal(true);
    expect(result.reason).to.equal('udpUnproven');
    expect(result.peers).to.deep.equal(['10.0.0.1', '10.0.0.2']);
    expect(fluxNetworkHelper.getUdpReachability()).to.deep.equal({ reachable: false, port, peers: ['10.0.0.1', '10.0.0.2'] });
  });

  it('refuses when the policy carries the switch as anything but true', async () => {
    sinon.stub(policyStore, 'getDocument').withArgs('udpinstallrefusaloff').returns(false);

    const result = await withPeers([answering(null), answering(null), UNREACHABLE]);

    expect(result.reason).to.equal('udpUnreachable');
  });

  it('reports the refused port and its peers in health when two peers hear nothing over UDP', async () => {
    await withPeers([answering(null), answering(null), UNREACHABLE]);
    expect(fluxNetworkHelper.getUdpReachability()).to.deep.equal({ reachable: false, port, peers: ['10.0.0.1', '10.0.0.2'] });
  });

  it('names why it could not listen on a port, and asks no peer', async () => {
    fluxHttpTestServer.FluxHttpTestServer.restore();
    sinon.stub(fluxHttpTestServer, 'FluxHttpTestServer').callsFake(() => {
      const server = new EventEmitter();
      server.listen = () => { setImmediate(() => server.emit('error', new Error(`listen EACCES: permission denied 0.0.0.0:${port}`))); return server; };
      server.close = (callback) => { if (callback) setImmediate(callback); return server; };
      return server;
    });

    const result = await withPeers([answering('ours')]);

    expect(result).to.deep.equal({ ok: false, reason: 'error', error: `listen EACCES: permission denied 0.0.0.0:${port}` });
    sinon.assert.notCalled(axios.post);
  });

  it('closes its UDP test servers when the test fails', async () => {
    fluxNetworkHelper.getLocalSocketAddress.resolves('1.2.3.4:16127');
    fluxUdpTestServer.FluxUdpTestServer.callsFake(() => {
      const server = { listen: sinon.stub().rejects(new Error('EADDRINUSE')), allow: sinon.stub(), close: sinon.stub() };
      udpServers.push(server);
      return server;
    });

    const result = await withPeers([answering('ours')]);

    expect(result).to.deep.equal({ ok: false, reason: 'error', error: 'EADDRINUSE' });
    sinon.assert.calledOnce(udpServers[0].close);
  });

  describe('its claim on the ports', () => {
    afterEach(() => {
      expect(portClaims.claimedPorts(), 'a claim outlived the test').to.deep.equal([]);
      expect(portClaims.waiting(), 'a caller is still waiting').to.equal(0);
    });

    it('holds the app\'s ports as its installation while it listens and asks, and releases them once its servers have closed', async () => {
      let heldWhileAsking = null;
      const answers = [(t) => ({ data: { status: 'success', data: { answered: { [port]: `X-Flux-Port-Test: ${t}` } } } })];
      const result = withPeers(answers);
      axios.post.callsFake(async () => {
        heldWhileAsking = portClaims.holderOf([port]);
        return answers[0](token);
      });

      await result;

      expect(heldWhileAsking).to.include({ kind: portClaims.ClaimKind.INSTALL, owner: 'web' });
    });

    it('releases the ports when the test fails part way', async () => {
      fluxUdpTestServer.FluxUdpTestServer.callsFake(() => {
        const server = { listen: sinon.stub().rejects(new Error('EADDRINUSE')), allow: sinon.stub(), close: sinon.stub() };
        udpServers.push(server);
        return server;
      });

      const result = await withPeers([UNREACHABLE]);

      expect(result).to.deep.equal({ ok: false, reason: 'error', error: 'EADDRINUSE' });
    });

    it('tests nothing on a port another installation holds, and says which port', async () => {
      const other = portClaims.claim([port], portClaims.ClaimKind.INSTALL, 'web');
      try {
        const result = await withPeers([UNREACHABLE]);

        expect(result).to.deep.equal({ ok: false, reason: 'portClaimed', port });
        sinon.assert.notCalled(fluxHttpTestServer.FluxHttpTestServer);
        sinon.assert.notCalled(axios.post);
        expect(portClaims.holderOf([port]), 'the other installation\'s claim').to.equal(other);
      } finally {
        portClaims.release(other);
      }
    });

    it('waits for the availability check to release a port, and then tests it', async () => {
      const check = portClaims.claim([port], portClaims.ClaimKind.CHECK, 'availabilityCheck');
      let settled = false;
      const result = withPeers([UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE, UNREACHABLE]).then((verdict) => {
        settled = true;
        return verdict;
      });

      await new Promise((resolve) => { setImmediate(resolve); });
      expect(settled, 'tested while the check listened').to.equal(false);
      sinon.assert.notCalled(fluxHttpTestServer.FluxHttpTestServer);

      portClaims.release(check);
      expect((await result).reason).to.equal('noneAnswered');
      sinon.assert.called(fluxHttpTestServer.FluxHttpTestServer);
    });
  });
});

describe('releaseTestedPorts', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('releases each tested port under the application\'s own description, for the attempt that held it', async () => {
    sinon.stub(upnpService, 'isUPNP').returns(true);
    const release = sinon.stub(portReconciler, 'release').resolves(true);
    const holder = {};

    await portManager.releaseTestedPorts([31000, 31001], 'web', holder);

    expect(release.args).to.deep.equal([
      [31000, 'Flux_App_web', { holder }],
      [31001, 'Flux_App_web', { holder }],
    ]);
  });

  it('asks nothing of a node without UPnP', async () => {
    sinon.stub(upnpService, 'isUPNP').returns(false);
    const release = sinon.stub(portReconciler, 'release').resolves(true);

    await portManager.releaseTestedPorts([31000], 'web', {});

    sinon.assert.notCalled(release);
  });
});

describe('udpPortsNotOurs and udpDisputes', () => {
  after(releaseMongo);

  const TOKEN = 'a'.repeat(32);
  const ours = fluxUdpTestServer.udpReply(TOKEN).toString();

  it('adds every port our token came back from to the proven set', () => {
    const proven = new Set();
    expect(portManager.udpPortsNotOurs([31000, 31001], { 31000: ours, 31001: ours }, TOKEN, proven)).to.deep.equal([]);
    expect([...proven]).to.deep.equal([31000, 31001]);
  });

  it('names every port this peer heard nothing of ours on', () => {
    expect(portManager.udpPortsNotOurs([31000, 31001, 31002], { 31000: ours, 31001: null, 31002: 'other' }, TOKEN, new Set()))
      .to.deep.equal([31001, 31002]);
  });

  it('reads a port missing from the answers as no evidence', () => {
    expect(portManager.udpPortsNotOurs([31000], {}, TOKEN, new Set())).to.deep.equal([]);
  });

  it('skips ports outside the app port range, which the peer does not probe', () => {
    const proven = new Set();
    expect(portManager.udpPortsNotOurs([0], { 0: null }, TOKEN, proven)).to.deep.equal([]);
    expect(portManager.everyUdpPortProven([0], proven)).to.equal(true);
  });

  it('reads one port\'s UDP answer as ours, silent, another\'s answer, or not probed', () => {
    expect(portManager.udpReadingOf({ 31000: ours }, 31000, TOKEN)).to.equal('ours');
    expect(portManager.udpReadingOf({ 31000: null }, 31000, TOKEN)).to.equal('silent');
    expect(portManager.udpReadingOf({ 31000: 'hello' }, 31000, TOKEN)).to.equal('otherAnswer');
    expect(portManager.udpReadingOf({}, 31000, TOKEN)).to.equal('notProbed');
  });

  it('keeps a peer as a witness only while a port it heard nothing on is unproven', () => {
    const disagreements = new Map([['a', [31000, 31001]], ['b', [31000]]]);
    expect(portManager.udpDisputes(disagreements, new Set([31000]))).to.deep.equal(new Map([['a', 31001]]));
  });
});
