// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const appUtilities = require('../../ZelBack/src/services/utils/appUtilities');
const geolocationService = require('../../ZelBack/src/services/geolocationService');
const dockerService = require('../../ZelBack/src/services/dockerService');
const log = require('../../ZelBack/src/lib/log');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');

describe('appUtilities tests', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('nodeFullGeolocation tests', () => {
    it('should return formatted geolocation string', async () => {
      sinon.stub(geolocationService, 'getNodeGeolocation').resolves({
        continentCode: 'NA',
        countryCode: 'US',
        regionName: 'California',
      });

      const result = await appUtilities.nodeFullGeolocation();

      expect(result).to.equal('NA_US_California');
    });

    it('should throw error when geolocation not set', async () => {
      sinon.stub(geolocationService, 'getNodeGeolocation').resolves(null);

      try {
        await appUtilities.nodeFullGeolocation();
        expect.fail('Should have thrown error');
      } catch (error) {
        expect(error.message).to.include('Node Geolocation not set');
      }
    });

    it('should handle different continent codes', async () => {
      sinon.stub(geolocationService, 'getNodeGeolocation').resolves({
        continentCode: 'EU',
        countryCode: 'DE',
        regionName: 'Bavaria',
      });

      const result = await appUtilities.nodeFullGeolocation();

      expect(result).to.equal('EU_DE_Bavaria');
    });

    it('should format with underscores', async () => {
      sinon.stub(geolocationService, 'getNodeGeolocation').resolves({
        continentCode: 'AS',
        countryCode: 'JP',
        regionName: 'Tokyo',
      });

      const result = await appUtilities.nodeFullGeolocation();

      expect(result).to.match(/^[A-Z]{2}_[A-Z]{2}_\w+$/);
      expect(result.split('_')).to.have.lengthOf(3);
    });
  });

  // which require proper system access. These should be tested in integration tests.

  describe('getContainerStorage tests', () => {
    // A fresh cache per test, never the process-global one: a complete reading
    // is cached under the app name for 60 seconds, and an entry written to the
    // shared cache is served to any test in this process that asks about the
    // same name inside that window - an order-dependent coupling nothing here
    // clears (sinon.restore restores stubs, not cache contents).
    let utils;
    beforeEach(() => {
      const cacheStore = new Map();
      utils = proxyquire('../../ZelBack/src/services/utils/appUtilities', {
        './cacheManager': {
          default: {
            containerStorageCache: {
              get: (key) => cacheStore.get(key),
              set: (key, value) => cacheStore.set(key, value),
            },
          },
        },
      });
    });

    it('should handle containers with no mounts', async () => {
      sinon.stub(dockerService, 'dockerContainerInspect').resolves({
        SizeRootFs: 1000000,
        Mounts: [],
      });

      const result = await utils.getContainerStorage('testapp');

      expect(result.bind).to.equal(0);
      expect(result.volume).to.equal(0);
      expect(result.rootfs).to.equal(1000000);
      expect(result.used).to.equal(1000000);
      expect(result.status).to.equal('success');
    });

    it('should return error status on failure', async () => {
      sinon.stub(dockerService, 'dockerContainerInspect').rejects(new Error('Container not found'));
      sinon.stub(log, 'error');

      const result = await utils.getContainerStorage('missingapp');

      expect(result.status).to.equal('error');
      expect(result.message).to.include('Container not found');
      expect(result.used).to.equal(0);
    });

    // Tests that require sudo access removed - should be in integration tests
  });

  describe('getContainerStorage accounting tests', () => {
    const APPS_FOLDER_DEV = 100;
    const VOLUME_DEV = 200;
    const OTHER_VOLUME_DEV = 300;

    // Paths under the REAL apps folder. The whole-filesystem shortcut is only
    // valid for an app's OWN volume, and that is identified by living here - a
    // synthetic '/apps/...' prefix could never occur on a node, so it would not
    // exercise the check at all.
    // eslint-disable-next-line global-require
    const APPS = require('../../ZelBack/src/services/utils/appConstants').appsFolder;
    const src = (rel) => `${APPS}${rel}`;

    let cacheStore;
    let runStub;
    let statStub;
    let statfsStub;
    let inspectStub;

    // Each app volume is its own mounted image, so a path's device tells us whether a
    // whole-filesystem reading describes that app alone or the node it sits on.
    function build(shortPathDevices) {
      // keys are given relative to the apps folder and anchored here
      const deviceByPath = Object.fromEntries(
        // absolute keys are left alone: a path outside the apps folder is the
        // point of some of these cases
        Object.entries(shortPathDevices).map(([rel, dev]) => [rel.startsWith('/') ? rel : src(rel), dev]),
      );
      cacheStore = new Map();
      // The real seam: runCommand returns { error, stdout, stderr } and KEEPS stdout
      // when the command exits non-zero, which is what lets a partial du reading
      // through. Stubbed on the module so the call-time property lookup finds it.
      runStub = sinon.stub(serviceHelper, 'runCommand')
        .callsFake(async (_cmd, opts) => ({ error: null, stdout: `4096\t${opts.params[1]}`, stderr: '' }));
      statStub = sinon.stub().callsFake(async (target) => ({
        dev: deviceByPath[target] ?? APPS_FOLDER_DEV,
      }));
      // Path-sensitive, so the assertion is "the app's own volume was measured",
      // not "a number came back": a statfs against any path the test did not
      // declare throws, the way a wrong source fails on a real node.
      statfsStub = sinon.stub().callsFake(async (target) => {
        if (!(target in deviceByPath)) throw new Error(`statfs of a path the test never declared: ${target}`);
        return { blocks: 1000, bfree: 400, bsize: 4096 };
      });
      inspectStub = sinon.stub();

      return proxyquire('../../ZelBack/src/services/utils/appUtilities', {
        'fs/promises': { stat: statStub, statfs: statfsStub },
        '../dockerService': { dockerContainerInspect: inspectStub, hostMountsOf: dockerService.hostMountsOf },
        './cacheManager': {
          default: {
            containerStorageCache: {
              get: (key) => cacheStore.get(key),
              set: (key, value) => cacheStore.set(key, value),
            },
          },
        },
      });
    }

    it('should read the volume filesystem rather than walking it', async () => {
      const utils = build({ 'myapp/appdata': VOLUME_DEV });
      inspectStub.resolves({
        SizeRootFs: 500,
        Mounts: [{ Type: 'bind', Source: src('myapp/appdata') }],
      });

      const result = await utils.getContainerStorage('myapp');

      // (1000 - 400) blocks * 4096
      expect(result.bind).to.equal(2457600);
      expect(result.status).to.equal('success');
      sinon.assert.calledOnce(statfsStub);
      sinon.assert.notCalled(runStub);
    });

    it('should count one volume once when an app mounts it twice', async () => {
      const utils = build({
        'myapp/appdata': VOLUME_DEV,
        'myapp/mods': VOLUME_DEV,
      });
      inspectStub.resolves({
        SizeRootFs: 0,
        Mounts: [
          { Type: 'bind', Source: src('myapp/appdata') },
          { Type: 'bind', Source: src('myapp/mods') },
        ],
      });

      const result = await utils.getContainerStorage('myapp');

      expect(result.bind).to.equal(2457600);
    });

    it('should count separate app volumes separately', async () => {
      const utils = build({
        'myapp/appdata': VOLUME_DEV,
        'myapp/second': OTHER_VOLUME_DEV,
      });
      inspectStub.resolves({
        SizeRootFs: 0,
        Mounts: [
          { Type: 'bind', Source: src('myapp/appdata') },
          { Type: 'bind', Source: src('myapp/second') },
        ],
      });

      const result = await utils.getContainerStorage('myapp');

      expect(result.bind).to.equal(2457600 * 2);
    });

    // A whole-filesystem reading is only sound when the filesystem is THIS APP'S.
    // Docker creates an anonymous volume for any VOLUME an image declares that the
    // spec does not bind (mongo declares /data/db AND /data/configdb, so mapping
    // one is enough), and its source lives under docker's data root. Where that
    // root is a separate filesystem, reading it whole charges the app every image
    // and every other app's container on the disk.
    it('walks a docker-managed volume instead of charging the app its whole filesystem', async () => {
      const utils = build({
        'myapp/appdata': VOLUME_DEV,
        '/var/lib/docker/volumes/anon/_data': OTHER_VOLUME_DEV,
      });
      inspectStub.resolves({
        SizeRootFs: 0,
        Mounts: [
          { Type: 'bind', Source: src('myapp/appdata') },
          { Type: 'volume', Source: '/var/lib/docker/volumes/anon/_data' },
        ],
      });

      const result = await utils.getContainerStorage('myapp');

      // the app's own volume: read whole, because that filesystem is its own
      expect(result.bind).to.equal(2457600);
      // docker's: walked, the du stub's 4096 - NOT the filesystem's 2457600
      expect(
        result.volume,
        'charged the app the whole of the filesystem docker keeps its volumes on',
      ).to.equal(4096);
    });

    it('should walk the tree when the path is not on its own volume', async () => {
      // Same device as the apps folder — the volume is not mounted, so a whole-filesystem
      // reading would report the node's usage as this app's.
      const utils = build({ 'myapp/appdata': APPS_FOLDER_DEV });
      inspectStub.resolves({
        SizeRootFs: 0,
        Mounts: [{ Type: 'bind', Source: src('myapp/appdata') }],
      });

      const result = await utils.getContainerStorage('myapp');

      expect(result.bind).to.equal(4096);
      sinon.assert.notCalled(statfsStub);
      sinon.assert.calledOnce(runStub);
    });

    it('keeps the total du printed even though it exited non-zero', async () => {
      // du exits 1 at the first entry it cannot read - on a busy app that is a temp
      // file vanishing mid-walk, not an exceptional state - and still prints the
      // total for everything it did walk. Reading the exit code alone throws that
      // number away once a minute, on exactly the apps that write the most.
      const utils = build({ 'myapp/appdata': APPS_FOLDER_DEV });
      inspectStub.resolves({
        SizeRootFs: 0,
        Mounts: [{ Type: 'bind', Source: src('myapp/appdata') }],
      });
      runStub.resolves({
        error: new Error("du: cannot read directory '/apps/myapp/appdata/tmp': Permission denied"),
        stdout: '4096\t/apps/myapp/appdata',
        stderr: '',
      });

      const result = await utils.getContainerStorage('myapp');

      expect(result.bind).to.equal(4096);
      expect(result.status, 'a reading du actually produced is not a failed one').to.equal('success');
    });

    it('reports partial, and caches nothing, when a mount cannot be measured at all', async () => {
      // Contributing zero and calling the total a success serves a customer a disk
      // figure that is short by a whole mount, and the cache makes one transient
      // failure stick for the whole window.
      const utils = build({ 'myapp/appdata': APPS_FOLDER_DEV });
      inspectStub.resolves({
        SizeRootFs: 512,
        Mounts: [{ Type: 'bind', Source: src('myapp/appdata') }],
      });
      runStub.resolves({ error: new Error('du: command not found'), stdout: '', stderr: '' });

      const result = await utils.getContainerStorage('myapp');

      expect(result.status).to.equal('partial');
      expect(result.unmeasured).to.deep.equal([src('myapp/appdata')]);
      expect(result.bind, 'the mount contributed nothing').to.equal(0);
      expect(result.rootfs, 'what WAS measured is still reported').to.equal(512);
      expect(cacheStore.size, 'a short reading must not be served again from cache').to.equal(0);
    });

    it('still measures the mounts it can when one of several fails', async () => {
      const utils = build({
        'myapp/appdata': APPS_FOLDER_DEV,
        'myapp/other': APPS_FOLDER_DEV,
      });
      inspectStub.resolves({
        SizeRootFs: 0,
        Mounts: [
          { Type: 'bind', Source: src('myapp/appdata') },
          { Type: 'bind', Source: src('myapp/other') },
        ],
      });
      runStub.callsFake(async (_cmd, opts) => (opts.params[1] === src('myapp/other')
        ? { error: new Error('gone'), stdout: '', stderr: '' }
        : { error: null, stdout: '4096\t/apps/myapp/appdata', stderr: '' }));

      const result = await utils.getContainerStorage('myapp');

      expect(result.bind).to.equal(4096);
      expect(result.status).to.equal('partial');
      expect(result.unmeasured).to.deep.equal([src('myapp/other')]);
    });

    it('caches a complete reading and calls it a success', async () => {
      const utils = build({ 'myapp/appdata': APPS_FOLDER_DEV });
      inspectStub.resolves({
        SizeRootFs: 0,
        Mounts: [{ Type: 'bind', Source: src('myapp/appdata') }],
      });

      const result = await utils.getContainerStorage('myapp');

      expect(result.status).to.equal('success');
      expect(result).to.not.have.property('unmeasured');
      expect(cacheStore.size).to.equal(1);
    });

    it('hands du its path as an argument, never inside a shell string', async () => {
      // The source is a path docker reports. Interpolated into `sudo du -sb ${source}`
      // any metacharacter in it becomes part of the command.
      const utils = build({ 'myapp/appdata': APPS_FOLDER_DEV });
      inspectStub.resolves({
        SizeRootFs: 0,
        Mounts: [{ Type: 'bind', Source: src('myapp/appdata') }],
      });

      await utils.getContainerStorage('myapp');

      sinon.assert.calledWith(runStub, 'du', sinon.match({
        runAsRoot: true,
        params: ['-sb', src('myapp/appdata')],
      }));
    });

    it('refuses to size anything when the shared filesystem cannot be identified', async () => {
      const utils = build({ 'myapp/appdata': VOLUME_DEV });
      sinon.stub(log, 'error');
      inspectStub.resolves({
        SizeRootFs: 500,
        Mounts: [{ Type: 'bind', Source: src('myapp/appdata') }],
      });
      // Every mount is classified against the apps folder's device. Without it
      // nothing can be classified, and the honest answer is no answer: sizing
      // each mount at zero would report a working node as using almost no disk,
      // and the UI only blanks its values on an error.
      statStub.callsFake(async (target) => {
        if (target === src('myapp/appdata')) return { dev: VOLUME_DEV };
        throw new Error('ENOENT: apps folder is gone');
      });

      const result = await utils.getContainerStorage('myapp');

      expect(result.status, 'an unclassifiable node is an error, not zero bytes').to.equal('error');
      sinon.assert.notCalled(statfsStub);
      sinon.assert.notCalled(runStub);
    });

    // A mount type this code does not understand must contribute NOTHING:
    // falling through would walk or filesystem-read a source with unknowable
    // semantics and charge the app for it. The type filter is what stands
    // between docker growing a new mount type and that number.
    it('skips a mount of an unsupported type without charging the app', async () => {
      const utils = build({ 'myapp/appdata': VOLUME_DEV });
      inspectStub.resolves({
        SizeRootFs: 500,
        Mounts: [
          { Type: 'bind', Source: src('myapp/appdata') },
          { Type: 'npipe', Source: '//./pipe/docker_engine' },
        ],
      });

      const result = await utils.getContainerStorage('myapp');

      expect(result.bind).to.equal(2457600);
      expect(result.volume, 'the unsupported mount was sized and charged').to.equal(0);
      expect(result.used).to.equal(2457600 + 500);
      expect(result.status).to.equal('success');
    });

    // The shared device answers one question - is this mount under the apps
    // folder a dedicated volume - and a mount living anywhere else never asks
    // it, so the apps folder being unstattable must not stop those mounts
    // being sized.
    it('still walks mounts that never needed the apps folder when it cannot be statted', async () => {
      const utils = build({});
      inspectStub.resolves({
        SizeRootFs: 500,
        Mounts: [{ Type: 'volume', Source: '/var/lib/docker/volumes/anon/_data' }],
      });
      statStub.callsFake(async () => {
        throw new Error('ENOENT: apps folder is gone');
      });

      const result = await utils.getContainerStorage('myapp');

      expect(result.status, 'a mount that never needed classifying is still sized').to.equal('success');
      // walked: the du stub's 4096, plus the root filesystem's 500
      expect(result.volume).to.equal(4096);
      expect(result.used).to.equal(4096 + 500);
      sinon.assert.notCalled(statfsStub);
    });

    it('should serve repeat calls from cache without re-measuring', async () => {
      const utils = build({ 'myapp/appdata': VOLUME_DEV });
      inspectStub.resolves({
        SizeRootFs: 0,
        Mounts: [{ Type: 'bind', Source: src('myapp/appdata') }],
      });

      const first = await utils.getContainerStorage('myapp');
      const second = await utils.getContainerStorage('myapp');

      expect(second).to.deep.equal(first);
      sinon.assert.calledOnce(inspectStub);
      sinon.assert.calledOnce(statfsStub);
    });

    it('should re-measure after a failure rather than serving the error for a minute', async () => {
      const utils = build({ 'myapp/appdata': VOLUME_DEV });
      sinon.stub(log, 'error');
      inspectStub.onFirstCall().rejects(new Error('Container not found'));
      inspectStub.onSecondCall().resolves({
        SizeRootFs: 0,
        Mounts: [{ Type: 'bind', Source: src('myapp/appdata') }],
      });

      const failed = await utils.getContainerStorage('myapp');
      const recovered = await utils.getContainerStorage('myapp');

      expect(failed.status).to.equal('error');
      expect(recovered.status).to.equal('success');
      expect(recovered.bind).to.equal(2457600);
    });
  });

  describe('getAppPorts tests', () => {
    // The guards live here now, with the one function that derives this. They
    // came from a second extraction in portManager that has been deleted: two
    // answers to one question is a drift nobody notices until they disagree.
    it('answers empty rather than throwing for a shape with no ports', () => {
      expect(appUtilities.getAppPorts({ version: 3 })).to.deep.equal([]);
      expect(appUtilities.getAppPorts({ version: 8 })).to.deep.equal([]);
      expect(appUtilities.getAppPorts({ version: 8, compose: [{}] })).to.deep.equal([]);
      expect(appUtilities.getAppPorts()).to.deep.equal([]);
    });

    it('answers empty rather than NaN for a version 1 app with no port', () => {
      // `+undefined` is NaN, and NaN is worse than an exception here: it is a
      // number that compares unequal to everything and fails far from home.
      expect(appUtilities.getAppPorts({ version: 1 })).to.deep.equal([]);
    });

    it('reads string ports as numbers', () => {
      expect(appUtilities.getAppPorts({ version: 3, ports: ['31000', 31001] })).to.deep.equal([31000, 31001]);
    });

    it('reads every component of a composed app', () => {
      const appSpecs = { version: 8, compose: [{ ports: [31000] }, { ports: [31001, 31002] }] };

      expect(appUtilities.getAppPorts(appSpecs)).to.deep.equal([31000, 31001, 31002]);
    });


    it('should extract port from version 1 app', () => {
      const appSpecs = {
        version: 1,
        port: 8080,
      };

      const ports = appUtilities.getAppPorts(appSpecs);

      expect(ports).to.deep.equal([8080]);
    });

    it('should extract ports from version 2 app', () => {
      const appSpecs = {
        version: 2,
        ports: [8080, 8081, 8082],
      };

      const ports = appUtilities.getAppPorts(appSpecs);

      expect(ports).to.deep.equal([8080, 8081, 8082]);
    });

    it('should extract ports from version 3 app', () => {
      const appSpecs = {
        version: 3,
        ports: [3000, 3001],
      };

      const ports = appUtilities.getAppPorts(appSpecs);

      expect(ports).to.deep.equal([3000, 3001]);
    });

    it('should extract ports from version 4+ composed app', () => {
      const appSpecs = {
        version: 4,
        compose: [
          { name: 'Frontend', ports: [80, 443] },
          { name: 'Backend', ports: [3000] },
          { name: 'Database', ports: [5432] },
        ],
      };

      const ports = appUtilities.getAppPorts(appSpecs);

      expect(ports).to.deep.equal([80, 443, 3000, 5432]);
    });

    it('should convert string ports to numbers for version 1', () => {
      const appSpecs = {
        version: 1,
        port: '8080',
      };

      const ports = appUtilities.getAppPorts(appSpecs);

      expect(ports[0]).to.be.a('number');
      expect(ports[0]).to.equal(8080);
    });

    it('should handle compose with no ports', () => {
      const appSpecs = {
        version: 4,
        compose: [
          { name: 'Worker', ports: [] },
        ],
      };

      const ports = appUtilities.getAppPorts(appSpecs);

      expect(ports).to.be.an('array').that.is.empty;
    });

    it('should handle multiple components with varying ports', () => {
      const appSpecs = {
        version: 5,
        compose: [
          { name: 'Web', ports: [80] },
          { name: 'API', ports: [3000, 3001, 3002] },
          { name: 'Cache', ports: [] },
        ],
      };

      const ports = appUtilities.getAppPorts(appSpecs);

      expect(ports).to.have.lengthOf(4);
      expect(ports).to.include(80);
      expect(ports).to.include(3000);
    });
  });

  describe('updateToLatestAppSpecifications tests', () => {
    it('should update version 1 app to version 8', () => {
      const v1Spec = {
        version: 1,
        name: 'OldApp',
        description: 'Legacy app',
        owner: 'owner123',
        repotag: 'repo/old:v1',
        port: 8080,
        containerPort: 80,
        enviromentParameters: ['ENV=prod'],
        commands: ['start.sh'],
        containerData: '/data',
        cpu: 1,
        ram: 2000,
        hdd: 50,
        hash: 'hash123',
        height: 100000,
      };

      const result = appUtilities.updateToLatestAppSpecifications(v1Spec);

      expect(result.version).to.equal(8);
      expect(result.name).to.equal('OldApp');
      expect(result.compose).to.be.an('array').with.lengthOf(1);
      expect(result.compose[0].ports).to.deep.equal([8080]);
      expect(result.expire).to.equal(22000);
      expect(result.nodes).to.be.an('array').that.is.empty;
      expect(result.staticip).to.be.false;
    });

    it('should update version 3 app to version 8', () => {
      const v3Spec = {
        version: 3,
        name: 'MediumApp',
        description: 'Mid-age app',
        owner: 'owner456',
        repotag: 'repo/med:v3',
        ports: [8080, 8081],
        containerPorts: [80, 81],
        enviromentParameters: ['ENV=prod'],
        commands: ['start.sh'],
        domains: ['app.example.com'],
        containerData: '/data',
        cpu: 2,
        ram: 4000,
        hdd: 100,
        instances: 5,
        hash: 'hash456',
        height: 200000,
      };

      const result = appUtilities.updateToLatestAppSpecifications(v3Spec);

      expect(result.version).to.equal(8);
      expect(result.istances).to.equal(5);
      expect(result.compose[0].domains).to.deep.equal(['app.example.com']);
    });

    it('should update version 4 composed app to version 8', () => {
      const v4Spec = {
        version: 4,
        name: 'ModernApp',
        description: 'Modern app',
        owner: 'owner789',
        instances: 10,
        compose: [
          {
            name: 'Frontend',
            description: 'Web frontend',
            repotag: 'repo/frontend:v1',
            ports: [80, 443],
            containerPorts: [8080, 8443],
            environmentParameters: [],
            commands: [],
            domains: [],
            containerData: '/app',
            cpu: 1,
            ram: 2000,
            hdd: 50,
          },
        ],
        hash: 'hash789',
        height: 300000,
      };

      const result = appUtilities.updateToLatestAppSpecifications(v4Spec);

      expect(result.version).to.equal(8);
      expect(result.compose).to.have.lengthOf(1);
      expect(result.compose[0].name).to.equal('Frontend');
      expect(result.compose[0].repoauth).to.equal('');
    });

    it('should update version 7 app to version 8', () => {
      const v7Spec = {
        version: 7,
        name: 'RecentApp',
        description: 'Recent app',
        contacts: ['admin@example.com'],
        expire: 44000,
        geolocation: ['NA_US'],
        instances: 7,
        nodes: [],
        staticip: true,
        compose: [
          {
            name: 'Service',
            description: 'Main service',
            repotag: 'repo/service:v1',
            ports: [3000],
            containerPorts: [3000],
            environmentParameters: [],
            commands: [],
            domains: [],
            containerData: '/data',
            cpu: 2,
            ram: 4000,
            hdd: 100,
            repoauth: 'auth123',
          },
        ],
        hash: 'hash999',
        height: 400000,
      };

      const result = appUtilities.updateToLatestAppSpecifications(v7Spec);

      expect(result.version).to.equal(8);
      expect(result.staticip).to.be.true;
      expect(result.expire).to.equal(44000);
      expect(result.compose[0].repoauth).to.equal('auth123');
      expect(result.nodes).to.be.an('array').that.is.empty; // v7 nodes cleared
    });

    it('should return version 8 app unchanged', () => {
      const v8Spec = {
        version: 8,
        name: 'LatestApp',
        description: 'Latest version app',
        contacts: [],
        expire: 22000,
        geolocation: [],
        istances: 3,
        nodes: [],
        staticip: false,
        enterprise: '',
        compose: [],
        hash: 'hash111',
        height: 500000,
      };

      const result = appUtilities.updateToLatestAppSpecifications(v8Spec);

      expect(result).to.deep.equal(v8Spec);
    });

    it('should throw error for unrecognized version', () => {
      const invalidSpec = {
        version: 99,
        name: 'FutureApp',
      };

      try {
        appUtilities.updateToLatestAppSpecifications(invalidSpec);
        expect.fail('Should have thrown error');
      } catch (error) {
        expect(error.message).to.include('version not recognized');
      }
    });

    it('should handle version 2 with multiple ports', () => {
      const v2Spec = {
        version: 2,
        name: 'V2App',
        description: 'Version 2 app',
        owner: 'owner222',
        repotag: 'repo/v2:latest',
        ports: [8080, 8081, 8082],
        containerPorts: [80, 81, 82],
        enviromentParameters: ['ENV=dev'],
        commands: ['run.sh'],
        domains: ['api.example.com', 'web.example.com'],
        containerData: '/data',
        cpu: 1.5,
        ram: 3000,
        hdd: 75,
        hash: 'hash222',
        height: 150000,
      };

      const result = appUtilities.updateToLatestAppSpecifications(v2Spec);

      expect(result.version).to.equal(8);
      expect(result.compose[0].ports).to.have.lengthOf(3);
      expect(result.compose[0].domains).to.have.lengthOf(2);
    });

    it('should preserve hash and height in migration', () => {
      const v5Spec = {
        version: 5,
        name: 'V5App',
        description: 'Version 5 app',
        contacts: ['contact@example.com'],
        geolocation: ['EU_DE'],
        instances: 4,
        compose: [
          {
            name: 'App',
            description: 'Main app',
            repotag: 'repo/app:v1',
            ports: [3000],
            containerPorts: [3000],
            environmentParameters: [],
            commands: [],
            domains: [],
            containerData: '/app',
            cpu: 1,
            ram: 2000,
            hdd: 50,
          },
        ],
        hash: 'preserved_hash',
        height: 250000,
      };

      const result = appUtilities.updateToLatestAppSpecifications(v5Spec);

      expect(result.hash).to.equal('preserved_hash');
      expect(result.height).to.equal(250000);
    });
  });

  describe('module exports tests', () => {
    it('should export all required functions', () => {
      expect(appUtilities.appPricePerMonth).to.be.a('function');
      expect(appUtilities.nodeFullGeolocation).to.be.a('function');
      expect(appUtilities.getContainerStorage).to.be.a('function');
      expect(appUtilities.getAppPorts).to.be.a('function');
      expect(appUtilities.specificationFormatter).to.be.a('function');
      expect(appUtilities.updateToLatestAppSpecifications).to.be.a('function');
    });
  });
});
