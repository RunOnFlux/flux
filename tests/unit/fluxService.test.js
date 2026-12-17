const childProcess = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Readable, Writable } = require('node:stream');
const zlib = require('node:zlib');

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;

chai.use(chaiAsPromised);
const { expect } = chai;

const geolocationService = require('../../ZelBack/src/services/geolocationService');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const configManager = require('../../ZelBack/src/services/utils/configManager');
const { networks, configWith } = require('./fixtures/networkConfig');

const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const { Privilege } = require('../../ZelBack/src/services/utils/privileges');
const benchmarkService = require('../../ZelBack/src/services/benchmarkService');
const cloudUIUpdateService = require('../../ZelBack/src/services/cloudUIUpdateService');
const explorerService = require('../../ZelBack/src/services/explorerService');
const generalService = require('../../ZelBack/src/services/generalService');
const fluxCommunication = require('../../ZelBack/src/services/fluxCommunication');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const appInspector = require('../../ZelBack/src/services/appManagement/appInspector');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const resourceQueryService = require('../../ZelBack/src/services/appQuery/resourceQueryService');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const daemonServiceControlRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceControlRpcs');
// eslint-disable-next-line no-unused-vars
const daemonServiceBenchmarkRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceBenchmarkRpcs');
const daemonServiceBlockchainRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceBlockchainRpcs');
const daemonServiceFluxnodeRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceFluxnodeRpcs');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const fluxdCredentials = require('../../ZelBack/src/services/daemonService/fluxdCredentials');
const fluxdFiles = require('../../ZelBack/src/services/daemonService/fluxdFiles');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const dockerService = require('../../ZelBack/src/services/dockerService');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const kernelService = require('../../ZelBack/src/services/kernelService');
const packageJson = require('../../package.json');
const log = require('../../ZelBack/src/lib/log');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

// Mock adminConfig for consistent testing
const adminConfig = {
  initial: {
    ipaddress: '127.0.0.1',
    zelid: '1K6nyw2VjV6jEN1f1CkbKn9htWnYkQabbR',
    kadena: 'kadena:k:b3d922d1a57793651a1e0d951ef1671a10833e170810d3520388628cdc082fce?chainid=0',
    network: 'mainnet',
    apiport: 16127,
    routerIP: '',
    pgpPrivateKey: '',
    pgpPublicKey: '',
  },
};

// Create shared fs promises stubs for proxyquire
const fsPromisesStubs = {
  access: sinon.stub().resolves(), // Always resolve successfully
  writeFile: sinon.stub().resolves(), // Shared writeFile stub
};

const fluxService = proxyquire(
  '../../ZelBack/src/services/fluxService',
  {
    '../../../config/userconfig': adminConfig,
    'node:fs/promises': fsPromisesStubs,
  },
);

// The same module on an ArcaneOS node, which is one where FLUXOS_PATH is set
// when the module loads.
const fluxPathOutsideArcane = process.env.FLUXOS_PATH;
process.env.FLUXOS_PATH = '/dat/usr/lib/fluxos';
const fluxServiceOnArcane = proxyquire(
  '../../ZelBack/src/services/fluxService',
  {
    '../../../config/userconfig': adminConfig,
    'node:fs/promises': fsPromisesStubs,
  },
);
if (fluxPathOutsideArcane === undefined) delete process.env.FLUXOS_PATH;
else process.env.FLUXOS_PATH = fluxPathOutsideArcane;

// The same module on a labnet node.
const labFluxService = proxyquire(
  '../../ZelBack/src/services/fluxService',
  {
    '../../../config/userconfig': adminConfig,
    'node:fs/promises': fsPromisesStubs,
    config: configWith({
      daemon: { chainSubdir: networks.labnet.daemon.chainSubdir },
      fluxapps: { epochstart: networks.labnet.fluxapps.epochstart },
    }),
  },
);

// fluxd's published directories laid out on this machine, as fluxd keeps them:
// a chain with its databases (by default all three) and a debug log, owned by this test's user.
async function fluxdLayout(databases = ['determ_zelnodes', 'chainstate', 'blocks']) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fluxd-layout-'));
  await Promise.all(databases.map((db) => fs.mkdir(path.join(dir, 'chain', db), { recursive: true })));
  await fs.mkdir(path.join(dir, 'log'));
  await fs.writeFile(path.join(dir, 'log', 'debug.log'), 'fluxd started\nfluxd synced\n');
  const real = await fs.realpath(dir);
  return {
    published: { debuglog: path.join(dir, 'log', 'debug.log'), chain: path.join(dir, 'chain'), owner: process.getuid() },
    log: 'fluxd started\nfluxd synced\n',
    realChain: path.join(real, 'chain'),
    remove: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

// A response a download is piped into: what was written, and its headers.
function downloadResponse() {
  const chunks = [];
  const res = new Writable({
    write(chunk, encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  res.attachment = sinon.stub();
  res.setHeader = sinon.stub();
  res.json = sinon.stub();
  res.body = () => Buffer.concat(chunks).toString();
  return res;
}

// A debug log FluxOS opens in place of the one asked for, opened as the route
// opens it, so a test can name a path that does not exist on this machine.
async function stubDebugLog(text) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fluxd-debuglog-'));
  const file = path.join(dir, 'debug.log');
  await fs.writeFile(file, text);
  const real = fluxdFiles.openFluxdFile;
  const open = sinon.stub(fluxdFiles, 'openFluxdFile').callsFake(() => real(file, null));
  return { open, remove: () => fs.rm(dir, { recursive: true, force: true }) };
}

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.setHeader = sinon.stub();
  res.json = sinon.fake((param) => `Response: ${param}`);
  res.download = sinon.fake(() => 'File downloaded');
  res.end = sinon.stub();
  return res;
};

describe('fluxService tests', () => {
  describe('fluxBackendFolder tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should return a proper folder path', async () => {
      const res = generateResponse();
      const fluxBackFolder = path.join(__dirname, '../../ZelBack/');
      const expectedResponse = {
        status: 'success',
        data: fluxBackFolder,
      };

      const response = await fluxService.fluxBackendFolder(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });
  });

  describe('updateFlux tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.updateFlux(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const nodedpath = path.join(__dirname, '../../');

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Flux successfully updated',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.updateFlux(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithMatch(runCmdStub, 'npm', { cwd: nodedpath, params: ['run', 'updateflux'] });
    });

    it('should return error if cmd exec throws error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../');

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error updating Flux: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.updateFlux(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'npm', { cwd: nodedpath, params: ['run', 'updateflux'] });
    });
  });

  describe('softUpdateFlux tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      const req = {};

      const response = await fluxService.softUpdateFluxApi(req, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const nodedpath = path.join(__dirname, '../../');

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Flux successfully soft updated',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.softUpdateFluxApi({}, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'npm', { cwd: nodedpath, params: ['run', 'softupdate'] });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../');

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error soft updating Flux: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.softUpdateFluxApi({}, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'npm', { cwd: nodedpath, params: ['run', 'softupdate'] });
    });
  });

  describe('softUpdateFluxInstall tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.softUpdateFluxInstallApi({}, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const nodedpath = path.join(__dirname, '../../');

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Flux successfully soft updated with installation',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.softUpdateFluxInstallApi({}, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'npm', { cwd: nodedpath, params: ['run', 'softupdateinstall'] });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../');

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error soft updating Flux with installation: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.softUpdateFluxInstallApi({}, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'npm', { cwd: nodedpath, params: ['run', 'softupdateinstall'] });
    });
  });

  describe('the endpoints that update FluxOS\'s own code, on ArcaneOS', () => {
    const refusal = {
      status: 'error',
      data: {
        code: undefined,
        name: undefined,
        message: 'FluxOS on ArcaneOS is updated by its watchdog, not by this endpoint',
      },
    };
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      runCmdStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
    });

    afterEach(() => {
      sinon.restore();
    });

    ['updateFlux', 'softUpdateFluxApi', 'softUpdateFluxInstallApi', 'hardUpdateFlux', 'enterMasterApi',
      'enterDevelopmentApi'].forEach((handler) => {
      it(`${handler} refuses, and changes nothing`, async () => {
        const res = generateResponse();

        await fluxServiceOnArcane[handler](undefined, res);

        sinon.assert.calledOnceWithExactly(res.json, refusal);
        sinon.assert.notCalled(runCmdStub);
      });

      it(`${handler} answers a caller without the privilege as unauthorized first`, async () => {
        verifyPrivilegeStub.resolves(false);
        const res = generateResponse();

        await fluxServiceOnArcane[handler](undefined, res);

        sinon.assert.calledOnceWithMatch(res.json, { status: 'error', data: { code: 401 } });
      });
    });

    it('refuses on ArcaneOS and nowhere else', () => {
      expect(fluxService.selfUpdateRefusal(true)).to.deep.equal(refusal);
      expect(fluxService.selfUpdateRefusal(false)).to.equal(null);
    });
  });

  describe('hardUpdateFlux tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.hardUpdateFlux(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const nodedpath = path.join(__dirname, '../../');

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Flux successfully hard updated',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.hardUpdateFlux(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'npm', { cwd: nodedpath, params: ['run', 'hardupdateflux'] });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../');

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error hard updating Flux: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.hardUpdateFlux(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'npm', { cwd: nodedpath, params: ['run', 'hardupdateflux'] });
    });
  });

  // The UI is fetched from a published release, so this asserts the fetch was asked for
  // rather than that some package script was spawned. The script this used to name was
  // deleted with the UI it built, and a stubbed runCommand cannot tell a script that is
  // missing from one that succeeded - so the endpoint returned an error in the field
  // while its tests stayed green.
  describe('rebuildUi tests', () => {
    let verifyPrivilegeStub;
    let rebuildIfIdleStub;
    let runCmdStub;
    let watchdogOwnsStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      rebuildIfIdleStub = sinon.stub(cloudUIUpdateService, 'rebuildIfIdle');
      watchdogOwnsStub = sinon.stub(cloudUIUpdateService, 'watchdogManagesCloudUI').returns(false);
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should refuse a caller who is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      await fluxService.rebuildUi(undefined, res);

      sinon.assert.calledWithExactly(res.json, expectedResponse);
      sinon.assert.notCalled(rebuildIfIdleStub);
    });

    it('should report success when the UI is fetched', async () => {
      verifyPrivilegeStub.returns(true);
      rebuildIfIdleStub.resolves('installed');
      const res = generateResponse();

      await fluxService.rebuildUi(undefined, res);

      sinon.assert.calledOnce(rebuildIfIdleStub);
      expect(res.json.firstCall.args[0].status).to.equal('success');
      expect(res.json.firstCall.args[0].data.message).to.equal('Flux UI successfully rebuilt');
    });

    it('should report an error when the fetch fails', async () => {
      verifyPrivilegeStub.returns(true);
      rebuildIfIdleStub.resolves('failed');
      const res = generateResponse();

      await fluxService.rebuildUi(undefined, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.contain('Error rebuilding Flux UI');
    });

    it('answers at once that an update is in progress when another run holds the lock', async () => {
      verifyPrivilegeStub.returns(true);
      rebuildIfIdleStub.resolves('busy');
      const res = generateResponse();

      await fluxService.rebuildUi(undefined, res);

      sinon.assert.calledOnce(rebuildIfIdleStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.contain('already in progress');
    });

    // On ArcaneOS the watchdog owns CloudUI, so the route leaves it alone, as the
    // periodic check does.
    it('refuses on ArcaneOS, where the watchdog owns CloudUI', async () => {
      verifyPrivilegeStub.returns(true);
      watchdogOwnsStub.returns(true);
      const res = generateResponse();

      await fluxService.rebuildUi(undefined, res);

      sinon.assert.notCalled(rebuildIfIdleStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.contain('managed by the watchdog');
    });

    // The regression this replaced: a package script named here is one more thing that can
    // be deleted somewhere else without anything failing until a node runs it.
    it('should not spawn a package script of its own', async () => {
      verifyPrivilegeStub.returns(true);
      rebuildIfIdleStub.resolves('installed');

      await fluxService.rebuildUi(undefined, generateResponse());

      sinon.assert.notCalled(runCmdStub);
    });
  });

  describe('updateDaemon tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.updateDaemon(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Daemon successfully updated',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.updateDaemon(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/updateDaemon.sh`, { cwd: nodedpath });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error updating Daemon: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.updateDaemon(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/updateDaemon.sh`, { cwd: nodedpath });
    });
  });

  describe('updateBenchmark tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.updateBenchmark(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Benchmark successfully updated',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.updateBenchmark(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/updateBenchmark.sh`, { cwd: nodedpath });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error updating Benchmark: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.updateBenchmark(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/updateBenchmark.sh`, { cwd: nodedpath });
    });
  });

  describe('startBenchmark tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.startBenchmark(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Benchmark successfully started',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.startBenchmark(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'fluxbenchd', { params: ['-daemon'] });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error starting Benchmark: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.startBenchmark(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'fluxbenchd', { params: ['-daemon'] });
    });
  });

  // restartFluxOS was the only endpoint in its family the flux team could not
  // reach: every sibling, including hardUpdateFlux, which deletes node_modules,
  // admits adminandfluxteam. The asymmetry left the team's own update path
  // unfinishable - softupdateinstall advances the checkout and nothing can then
  // restart the process, so the node runs the old code off a new tree and the
  // watchdog, comparing disk to remote, stops trying.
  describe('restartFluxOS tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('admits the flux team, not the node operator alone', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const res = generateResponse();

      await fluxService.restartFluxOS(undefined, res);

      sinon.assert.calledWith(verifyPrivilegeStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM);
    });

    it('should throw error if user is unauthorized', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      await fluxService.restartFluxOS(undefined, res);

      sinon.assert.calledWithExactly(res.json, expectedResponse);
      sinon.assert.notCalled(runCmdStub);
    });

    it('restarts the process under pm2 once authorized', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const res = generateResponse();

      await fluxService.restartFluxOS(undefined, res);

      sinon.assert.calledWithExactly(runCmdStub, 'pm2', { params: ['restart', 'flux'] });
    });
  });

  describe('restartBenchmark tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.restartBenchmark(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Benchmark successfully restarted',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.restartBenchmark(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/restartBenchmark.sh`, { cwd: nodedpath });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error restarting Benchmark: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.restartBenchmark(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/restartBenchmark.sh`, { cwd: nodedpath });
    });
  });

  describe('startDaemon tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.startDaemon(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Daemon successfully started',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.startDaemon(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'fluxd');
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error starting Daemon: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.startDaemon(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, 'fluxd');
    });
  });

  describe('restartDaemon tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.restartDaemon(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Daemon successfully restarted',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.restartDaemon(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/restartDaemon.sh`, { cwd: nodedpath });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error restarting Daemon: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.restartDaemon(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/restartDaemon.sh`, { cwd: nodedpath });
    });
  });

  describe('reindexDaemon tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is not an admin or flux team', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const response = await fluxService.reindexDaemon(undefined, res);

      expect(response).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledWithExactly(res.json, expectedResponse);
    });

    it('should return success message if cmd exec does not return error', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Daemon successfully reindexing',
          name: undefined,
        },
        status: 'success',
      };
      const res = generateResponse();

      await fluxService.reindexDaemon(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/reindexDaemon.sh`, { cwd: nodedpath });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../helpers');

      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error reindexing Daemon: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.reindexDaemon(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithExactly(runCmdStub, `${nodedpath}/reindexDaemon.sh`, { cwd: nodedpath });
    });
  });

  describe('getFluxVersion tests', () => {
    const { version } = packageJson;
    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      const result = await fluxService.getFluxVersion();

      expect(result.status).to.equal('success');
      expect(result.data).to.be.a('string');
      expect(result.data).to.equal(version);
    });

    it('should trigger rpc, response passed', async () => {
      const res = generateResponse();
      const expectedResponse = {
        status: 'success',
        data: version,
      };

      const result = await fluxService.getFluxVersion(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });
  });

  describe('getFluxZelID tests', () => {
    let originalUserConfig;

    beforeEach(() => {
      originalUserConfig = globalThis.userconfig;
      globalThis.userconfig = adminConfig;
    });

    afterEach(() => {
      globalThis.userconfig = originalUserConfig;
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      const result = await fluxService.getFluxZelID();

      expect(result.status).to.equal('success');
      expect(result.data).to.be.a('string');
      expect(result.data).to.equal(adminConfig.initial.zelid);
    });

    it('should trigger rpc, response passed', async () => {
      const res = generateResponse();
      const expectedResponse = {
        status: 'success',
        data: adminConfig.initial.zelid,
      };

      const result = await fluxService.getFluxZelID(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });
  });

  describe('getFluxKadena tests', () => {
    let originalUserConfig;

    beforeEach(() => {
      originalUserConfig = globalThis.userconfig;
      globalThis.userconfig = adminConfig;
    });

    afterEach(() => {
      globalThis.userconfig = originalUserConfig;
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      const result = await fluxService.getFluxKadena();

      expect(result.status).to.equal('success');
      expect(result.data).to.be.a('string');
      expect(result.data).to.equal(adminConfig.initial.kadena);
    });

    it('should trigger rpc, response passed', async () => {
      const res = generateResponse();
      const expectedResponse = {
        status: 'success',
        data: adminConfig.initial.kadena,
      };

      const result = await fluxService.getFluxKadena(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });
  });

  describe('getFluxIP tests', () => {
    let getLocalSocketAddressStub;

    beforeEach(() => {
      getLocalSocketAddressStub = sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress');
    });

    afterEach(() => {
      getLocalSocketAddressStub.restore();
    });

    it('should return socket address if available, no response passed', async () => {
      getLocalSocketAddressStub.resolves('127.0.0.1:5050');
      const expectedResponse = {
        status: 'success',
        data: '127.0.0.1:5050',
      };

      const getIpResult = await fluxService.getFluxIP();

      expect(getIpResult).to.eql(expectedResponse);
      sinon.assert.calledOnce(getLocalSocketAddressStub);
    });

    it('should return socket address if available, response passed', async () => {
      getLocalSocketAddressStub.resolves('127.0.0.1:5050');
      const expectedResponse = {
        status: 'success',
        data: '127.0.0.1:5050',
      };
      const res = generateResponse();

      const getIpResult = await fluxService.getFluxIP(undefined, res);

      expect(getIpResult).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledOnce(getLocalSocketAddressStub);
    });

    it('should return null if IP cannot be detected', async () => {
      getLocalSocketAddressStub.resolves(null);
      const expectedResponse = {
        status: 'success',
        data: null,
      };

      const getIpResult = await fluxService.getFluxIP();

      expect(getIpResult).to.be.eql(expectedResponse);
      sinon.assert.calledOnce(getLocalSocketAddressStub);
    });
  });

  describe('daemonDebug tests', () => {
    let verifyPrivilegeStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return unauthorized message if the user is not an admin', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const result = await fluxService.daemonDebug(undefined, res);

      expect(result).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('downloads the debug.log fluxd keeps in its data directory', async () => {
      verifyPrivilegeStub.returns(true);
      sinon.stub(daemonServiceUtils, 'fluxdDataDir').returns('/dat/var/lib/fluxd');
      const debugLog = await stubDebugLog('line one\nline two\n');
      try {
        const res = downloadResponse();

        await fluxService.daemonDebug(undefined, res);

        sinon.assert.calledOnceWithExactly(debugLog.open, '/dat/var/lib/fluxd/debug.log', null);
        sinon.assert.calledOnceWithExactly(res.attachment, 'debug.log');
        sinon.assert.calledWithExactly(res.setHeader, 'Content-Length', 18);
        expect(res.body()).to.equal('line one\nline two\n');
      } finally {
        await debugLog.remove();
      }
    });

    it('downloads the debug.log fluxd keeps for the network', async () => {
      verifyPrivilegeStub.returns(true);
      sinon.stub(daemonServiceUtils, 'fluxdDataDir').returns('/home/flux/.flux');
      const debugLog = await stubDebugLog('labnet\n');
      try {
        const res = downloadResponse();

        await labFluxService.daemonDebug(undefined, res);

        sinon.assert.calledOnceWithExactly(debugLog.open, '/home/flux/.flux/labnet/debug.log', null);
        expect(res.body()).to.equal('labnet\n');
      } finally {
        await debugLog.remove();
      }
    });

    it('answers an empty debug log with an empty download', async () => {
      verifyPrivilegeStub.returns(true);
      sinon.stub(daemonServiceUtils, 'fluxdDataDir').returns('/dat/var/lib/fluxd');
      const debugLog = await stubDebugLog('');
      try {
        const res = downloadResponse();
        const ended = new Promise((resolve) => { res.on('finish', resolve); });

        await fluxService.daemonDebug(undefined, res);
        await ended;

        sinon.assert.calledWithExactly(res.setHeader, 'Content-Length', 0);
        expect(res.body()).to.equal('');
      } finally {
        await debugLog.remove();
      }
    });

    it('refuses a published debug log that is not fluxd\'s', async () => {
      verifyPrivilegeStub.returns(true);
      const layout = await fluxdLayout();
      try {
        sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves({ ...layout.published, debuglog: '/etc/passwd' });
        const res = downloadResponse();

        await expect(fluxService.daemonDebug(undefined, res)).to.be.rejectedWith('fluxd\'s /etc/passwd is not fluxd\'s: it belongs to uid 0');
        sinon.assert.notCalled(res.attachment);
        expect(res.body()).to.equal('');
      } finally {
        await layout.remove();
      }
    });

    it('refuses a published debug log FluxOS cannot read, and says so', async () => {
      verifyPrivilegeStub.returns(true);
      sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves({
        debuglog: '/nowhere/log/debug.log', chain: os.tmpdir(), owner: (await fs.stat(os.tmpdir())).uid,
      });
      const res = downloadResponse();

      await expect(fluxService.daemonDebug(undefined, res)).to.be.rejectedWith('cannot be read');
      sinon.assert.notCalled(res.attachment);
    });

    it('downloads fluxd\'s own debug log wherever fluxd keeps it, read from the file it checked', async () => {
      verifyPrivilegeStub.returns(true);
      const layout = await fluxdLayout();
      try {
        sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves(layout.published);
        const open = sinon.spy(fluxdFiles, 'openFluxdFile');
        const res = downloadResponse();

        await labFluxService.daemonDebug(undefined, res);

        sinon.assert.calledOnceWithExactly(open, layout.published.debuglog, process.getuid());
        expect(res.body()).to.equal(layout.log);
      } finally {
        await layout.remove();
      }
    });
  });

  describe('benchmarkDebug tests', () => {
    let verifyPrivilegeStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return unauthorized message if the user is not an admin', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const result = await fluxService.benchmarkDebug(undefined, res);

      expect(result).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return debug log file if the user is an admin', async () => {
      verifyPrivilegeStub.returns(true);
      const res = generateResponse();
      const expectedResponse = 'File downloaded';

      const result = await fluxService.benchmarkDebug(undefined, res);

      expect(result).to.eql(expectedResponse);
      sinon.assert.calledWithMatch(res.download, 'debug.log');
    });
  });

  describe('tailDaemonDebug tests', () => {
    let verifyPrivilegeStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      sinon.stub(daemonServiceUtils, 'fluxdDataDir').returns('/dat/var/lib/fluxd');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return unauthorized message if the user is not an admin', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      await fluxService.tailDaemonDebug(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('answers the last 100 lines of the debug.log fluxd keeps in its data directory', async () => {
      verifyPrivilegeStub.returns(true);
      const lines = [...Array(150).keys()].map((n) => `line ${n}`);
      const debugLog = await stubDebugLog(`${lines.join('\n')}\n`);
      try {
        const res = generateResponse();

        await fluxService.tailDaemonDebug(undefined, res);

        sinon.assert.calledOnceWithExactly(debugLog.open, '/dat/var/lib/fluxd/debug.log', null);
        sinon.assert.calledOnceWithExactly(res.json, {
          status: 'success',
          data: { code: undefined, name: undefined, message: `${lines.slice(50).join('\n')}\n` },
        });
      } finally {
        await debugLog.remove();
      }
    });

    it('answers an error naming why the debug log cannot be read', async () => {
      verifyPrivilegeStub.returns(true);
      sinon.stub(fluxdFiles, 'openFluxdFile').rejects(Object.assign(new Error('fluxd\'s /dat/var/lib/fluxd/debug.log cannot be read: ENOENT'), { code: 'ENOENT' }));
      const res = generateResponse();

      await fluxService.tailDaemonDebug(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'error',
        data: {
          code: 'ENOENT',
          name: 'Error',
          message: 'Error obtaining Daemon debug file: fluxd\'s /dat/var/lib/fluxd/debug.log cannot be read: ENOENT',
        },
      });
    });

    it('tails the debug.log fluxd keeps for the network', async () => {
      verifyPrivilegeStub.returns(true);
      const debugLog = await stubDebugLog('labnet\n');
      try {
        await labFluxService.tailDaemonDebug(undefined, generateResponse());

        sinon.assert.calledOnceWithExactly(debugLog.open, '/dat/var/lib/fluxd/labnet/debug.log', null);
      } finally {
        await debugLog.remove();
      }
    });

    it('tails fluxd\'s own debug log where fluxd publishes it, read from the file it checked', async () => {
      verifyPrivilegeStub.returns(true);
      const layout = await fluxdLayout();
      try {
        sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves(layout.published);
        const open = sinon.spy(fluxdFiles, 'openFluxdFile');
        const res = generateResponse();

        await fluxService.tailDaemonDebug(undefined, res);

        sinon.assert.calledOnceWithExactly(open, layout.published.debuglog, process.getuid());
        sinon.assert.calledOnceWithExactly(res.json, {
          status: 'success',
          data: { code: undefined, name: undefined, message: layout.log },
        });
      } finally {
        await layout.remove();
      }
    });

    it('refuses a published debug log that is not fluxd\'s, and says why', async () => {
      verifyPrivilegeStub.returns(true);
      const layout = await fluxdLayout();
      try {
        sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves({ ...layout.published, debuglog: '/etc/passwd' });
        const res = generateResponse();

        await fluxService.tailDaemonDebug(undefined, res);

        sinon.assert.calledOnceWithMatch(res.json, { status: 'error', data: { message: sinon.match('fluxd\'s /etc/passwd is not fluxd\'s: it belongs to uid 0') } });
      } finally {
        await layout.remove();
      }
    });
  });

  describe('tailBenchmarkDebug tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;
    // eslint-disable-next-line no-unused-vars
    let fsAccessStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
      // Force fs.access to fail so it falls back to .zelbenchmark path
      fsAccessStub = sinon.stub(fs, 'access').callsFake(() => Promise.reject(new Error('ENOENT: no such file or directory')));
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return unauthorized message if the user is not an admin', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      await fluxService.tailBenchmarkDebug(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return debug log file if the user is an admin', async () => {
      verifyPrivilegeStub.returns(true);
      const res = generateResponse();
      runCmdStub.resolves({ error: null, stdout: 'some logs' });

      await fluxService.tailBenchmarkDebug(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledWithMatch(res.json, {
        status: 'success',
        data: { code: undefined, name: undefined, message: 'some logs' },
      });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodedpath = path.join(__dirname, '../../../.fluxbenchmark/debug.log'); // Updated to match current implementation
      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error obtaining Benchmark debug file: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.tailBenchmarkDebug(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithMatch(runCmdStub, 'tail', { params: ['-n', '100', nodedpath] });
    });
  });

  describe('fluxLog tests', () => {
    it('should trigger download ', async () => {
      const res = generateResponse();
      const filename = 'test';
      const filepath = path.join(__dirname, `../../${filename}.log`);

      await fluxService.fluxLog(res, filename);

      sinon.assert.calledOnceWithExactly(res.download, filepath, `${filename}.log`);
    });
  });

  describe('fluxErrorLog tests', () => {
    let verifyPrivilegeStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return error when unauthorized ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.fluxErrorLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return file download', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const filepath = path.join(__dirname, '../../error.log');

      await fluxService.fluxErrorLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.download, filepath, 'error.log');
    });
  });

  describe('fluxInfoLog tests', () => {
    let verifyPrivilegeStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return error when unauthorized ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.fluxInfoLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return file download', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const filepath = path.join(__dirname, '../../info.log');

      await fluxService.fluxInfoLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.download, filepath, 'info.log');
    });
  });

  describe('fluxDebugLog tests', () => {
    let verifyPrivilegeStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return error when unauthorized ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.fluxDebugLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return file download', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const filepath = path.join(__dirname, '../../debug.log');

      await fluxService.fluxDebugLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.download, filepath, 'debug.log');
    });
  });

  describe('tailFluxLog tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return unauthorized message if the user is not an admin', async () => {
      verifyPrivilegeStub.returns(false);
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      await fluxService.tailFluxLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return debug log file if the user is an admin', async () => {
      verifyPrivilegeStub.returns(true);
      const res = generateResponse();
      runCmdStub.resolves({ error: null, stdout: 'success message' });

      await fluxService.tailFluxLog(undefined, res);
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: { code: undefined, name: undefined, message: 'success message' },
      });
    });

    it('should return error if cmd exec throws error ', async () => {
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({
        error: {
          message: 'This is an error',
          code: 403,
          name: 'testing error',
        },
      });
      const nodePath = path.join(__dirname, '../../test.log');
      const expectedResponse = {
        data: {
          code: 403,
          message: 'Error obtaining Flux log file: This is an error',
          name: 'testing error',
        },
        status: 'error',
      };
      const res = generateResponse();

      await fluxService.tailFluxLog(undefined, res, 'test');
      await serviceHelper.delay(200);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledWithMatch(runCmdStub, 'tail', { params: ['-n', '100', nodePath] });
    });
  });

  describe('tailFluxErrorLog tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return error when unauthorized', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.tailFluxErrorLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return file download', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null, stdout: 'success message' });

      await fluxService.tailFluxErrorLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'success message',
        },
      });
    });
  });

  describe('tailFluxWarnLog tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return error when unauthorized ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.tailFluxWarnLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return file download', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null, stdout: 'success message' });

      await fluxService.tailFluxWarnLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'success message',
        },
      });
    });
  });

  describe('tailFluxInfoLog tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return error when unauthorized ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.tailFluxInfoLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return file download', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null, stdout: 'success message' });

      await fluxService.tailFluxInfoLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'success message',
        },
      });
    });
  });

  describe('tailFluxDebugLog tests', () => {
    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return error when unauthorized ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.tailFluxDebugLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return file download', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      runCmdStub.resolves({ error: null, stdout: 'success message' });

      await fluxService.tailFluxDebugLog(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'success message',
        },
      });
    });
  });

  describe('getFluxTimezone tests', () => {
    it('should return timezone, no response passed', () => {
      const result = fluxService.getFluxTimezone();

      expect(result.status).to.eql('success');
      expect(result.data).to.be.a('string');
    });

    it('should return timezone,  response passed', () => {
      const res = generateResponse();

      fluxService.getFluxTimezone(undefined, res);

      sinon.assert.calledWithMatch(res.json, { status: 'success' });
    });
  });

  describe('getFluxInfo tests', () => {
    let daemonServiceControlRpcsStub;
    let daemonServiceFluxnodeRpcsStub;
    let benchmarkServiceGetInfoStub;
    let benchmarkServiceGetStatusStub;
    let benchmarkServiceGetBenchmarksStub;
    let appsServiceFluxUsageStub;
    let appsServiceListRunningAppsStub;
    let appsServiceAppsResourcesStub;
    let appsServiceGetAppHashesStub;
    let explorerServiceStub;
    let fluxCommunicationStub;
    let fluxNetworkHelperStub;
    let syncthingServiceStub;

    beforeEach(() => {
      // what this node knows of its geolocation is module state any earlier test can fill
      sinon.stub(geolocationService, 'getNodeGeolocation').resolves(null);
      daemonServiceControlRpcsStub = sinon.stub(daemonServiceControlRpcs, 'getInfo');
      daemonServiceFluxnodeRpcsStub = sinon.stub(daemonServiceFluxnodeRpcs, 'getFluxNodeStatus');
      benchmarkServiceGetInfoStub = sinon.stub(benchmarkService, 'getInfo');
      benchmarkServiceGetStatusStub = sinon.stub(benchmarkService, 'getStatus');
      benchmarkServiceGetBenchmarksStub = sinon.stub(benchmarkService, 'getBenchmarks');
      sinon.stub(appInspector, 'getAppsDOSState').returns({ status: 'success', data: { state: 'ok' } });
      appsServiceFluxUsageStub = sinon.stub(resourceQueryService, 'fluxUsage');
      appsServiceListRunningAppsStub = sinon.stub(appQueryService, 'listRunningApps');
      appsServiceAppsResourcesStub = sinon.stub(resourceQueryService, 'appsResources');
      appsServiceGetAppHashesStub = sinon.stub(registryManager, 'getAppHashes');
      explorerServiceStub = sinon.stub(explorerService, 'getScannedHeight');
      fluxCommunicationStub = sinon.stub(fluxCommunication, 'connectedPeersInfo');
      fluxNetworkHelperStub = sinon.stub(fluxNetworkHelper, 'getIncomingConnectionsInfo');
      syncthingServiceStub = sinon.stub(syncthingService, 'systemVersion');
      sinon.stub(dockerService, 'dockerVersion').resolves({ Version: '27.5.1' });
      sinon.stub(dbHelper, 'getMongoDbVersion').resolves('7.0.14');
      sinon.stub(cloudUIUpdateService, 'getLocalVersionTag').returns('v3.20.22');
      sinon.stub(cloudUIUpdateService, 'getLocalVersionHash').returns('abc123');
    });

    afterEach(() => {
      sinon.restore();
    });

    // What appsResources answers with: the totals, and the applications whose
    // specifications this node could not read.
    const lockedResources = {
      appsCpusLocked: 3,
      appsRamLocked: 6000,
      appsHddLocked: 90,
      unreadable: ['someunreadableapp'],
    };

    // A container as docker reports it, so what /flux/info publishes of it is
    // decided by the projection rather than by what the stub was told to say.
    const runningContainer = {
      Id: '9f2c1b0e4d3a',
      Names: ['/fluxwww_App'],
      Image: 'someregistry.example/private:1.2.3',
      ImageID: 'sha256:0123456789abcdef',
      Command: '/entrypoint.sh --serve',
      Ports: [{ PrivatePort: 8080, PublicPort: 31000, Type: 'tcp' }],
      Labels: { 'org.opencontainers.image.revision': 'a1b2c3d4' },
      State: 'running',
      Status: 'Up 2 hours',
    };

    it('counts the app hashes from the network\'s epoch start', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({
        status: 'success',
        data: [{ height: 0, message: true }, { height: 1, message: true }, { height: 40, message: false }],
      });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const result = await labFluxService.getFluxInfo();

      expect(result.data.appsHashesTotal).to.equal(2);
      expect(result.data.hashesPresent).to.equal(1);
    });

    it('carries the staging that is otherwise invisible', async () => {
      // A held node takes no new apps and is in every other respect
      // indistinguishable from one that has simply not been given work. This
      // field is the only thing that says otherwise, and HOLD is the stage where
      // the operator can still put the node right and lose nothing.
      // eslint-disable-next-line global-require
      const residentialNodeDosService = require('../../ZelBack/src/services/residentialNodeDosService');
      sinon.stub(residentialNodeDosService, 'getDosStaging').returns('HOLD');
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      // The shapes the projection actually reads, not placeholder strings: a
      // string here leaves result.data undefined and the assertion below fails
      // on the projection rather than on the field it is about.
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const result = await fluxService.getFluxInfo();

      expect(result.data.flux.dosStaging).to.equal('HOLD');
    });

    it('should return flux info no response passed', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });
      sinon.stub(kernelService, 'getTaintSummary').resolves({ tainted: 4736, flags: ['D', 'W', 'O'] });

      const result = await fluxService.getFluxInfo();

      expect(result).to.be.an('object');
      expect(result.status).to.equal('success');
      expect(result.data.daemon).to.eql({ info: 'info data', zmqEnabled: false });
      expect(result.data.node).to.eql({ status: 'status data' });
      expect(result.data.flux).to.be.an('object');
      // Always present, never omitted: a field that only appears on affected
      // nodes cannot be counted across the fleet, and counting it is half the
      // reason it is here.
      expect(result.data.flux.dosStaging).to.equal(null);
      expect(result.data.flux.uplink).to.eql({ tunnel: 'unknown', mtu: null, rttMs: null });
      expect(result.data.flux.kernel).to.eql({ tainted: 4736, flags: ['D', 'W', 'O'] });
      expect(result.data.flux.cloudUI).to.eql({ tag: 'v3.20.22', sha256: 'abc123' });
      expect(result.data.flux.dockerVersion).to.equal('27.5.1');
      expect(result.data.flux.mongoDbVersion).to.equal('7.0.14');
      expect(result.data.apps).to.be.an('object');
      expect(result.data.benchmark).to.eql({
        info: 'info2 data',
        status: 'status2 data',
        bench: 'benchmarks data',
      });
    });

    it('should return flux info response passed', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'success',
        data: {
          daemon: { info: 'info data' },
          node: { status: 'status data' },
          benchmark: {
            info: 'info2 data',
            status: 'status2 data',
            bench: 'benchmarks data',
          },
          apps: {
            fluxusage: 'usage data',
            // /flux/info carries the same public view /apps/listrunningapps
            // serves - it embeds the container listing, and a projection
            // applied at one exit and not the other is the shape it exists
            // to avoid.
            runningapps: [{ Names: ['/fluxwww_App'], State: 'running', Status: 'Up 2 hours' }],
            // The three totals /apps/appsresources publishes, and not the list of
            // apps this node could not read - which appsResources answers with
            // and no caller outside the node is told.
            resources: { appsCpusLocked: 3, appsRamLocked: 6000, appsHddLocked: 90 },
          },
          geolocation: null,
          appsHashesTotal: 1,
          hashesPresent: 1,
        },
      });
    });

    // calledOnceWithMatch is a partial match, so it would pass on a resources
    // object that also carried the list of apps this node cannot read. Their
    // names are public on chain, but "this node is holding an application it
    // cannot read" is a statement about its health that nobody outside needs.
    it('publishes the three resource totals and no more', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const result = await fluxService.getFluxInfo();

      expect(Object.keys(result.data.apps.resources).sort())
        .to.deep.equal(['appsCpusLocked', 'appsHddLocked', 'appsRamLocked']);
    });

    // calledOnceWithMatch is a partial match, so the assertion above would pass
    // on a runningapps entry that also carried the image. This one reads the key
    // set, which is the property the projection exists to hold.
    it('publishes three container fields and no others', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const result = await fluxService.getFluxInfo();

      expect(result.data.apps.runningapps).to.have.lengthOf(1);
      expect(Object.keys(result.data.apps.runningapps[0]).sort())
        .to.deep.equal(['Names', 'State', 'Status']);
    });

    it('should return error if control rpcs returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'error', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'info data' },
      });
    });

    it('should return error if status returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'error', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'status data' },
      });
    });

    it('should return error if benchmarkServiceGetInfo returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'error', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'info2 data' },
      });
    });

    it('should return error if benchmarkServiceGetStatus returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'error', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'status2 data' },
      });
    });

    it('should return error if benchmarkServiceGetBenchmarks returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'error', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'benchmarks data' },
      });
    });

    it('should return error if appsServiceFluxUsage returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'error', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'usage data' },
      });
    });

    it('should return error if appsServiceListRunningApps returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'error', data: 'listRunningApps data' });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'listRunningApps data' },
      });
    });

    it('should return error if appsServiceAppsResources rejects', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.rejects(new Error('appsResources data'));
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { message: 'appsResources data' },
      });
    });

    it('should return error if appsServiceGetAppHashesStub returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'error', data: 'getAppHashes data' });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'getAppHashes data' },
      });
    });

    it('should return error if explorerService returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'error', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'getScannedHeight data' },
      });
    });

    it('should return error if fluxCommunication returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'error', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'success', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'connectedPeersInfo data' },
      });
    });

    it('should return error if fluxNetworkHelperStub returns error', async () => {
      daemonServiceControlRpcsStub.returns({ status: 'success', data: 'info data' });
      daemonServiceFluxnodeRpcsStub.returns({ status: 'success', data: 'status data' });
      benchmarkServiceGetInfoStub.returns({ status: 'success', data: 'info2 data' });
      benchmarkServiceGetStatusStub.returns({ status: 'success', data: 'status2 data' });
      benchmarkServiceGetBenchmarksStub.returns({ status: 'success', data: 'benchmarks data' });
      appsServiceFluxUsageStub.returns({ status: 'success', data: 'usage data' });
      appsServiceListRunningAppsStub.returns({ status: 'success', data: [runningContainer] });
      appsServiceAppsResourcesStub.returns({ status: 'success', data: { ...lockedResources } });
      appsServiceGetAppHashesStub.returns({ status: 'success', data: [{ height: 694000, message: true }] });
      explorerServiceStub.returns({ status: 'success', data: 'getScannedHeight data' });
      fluxCommunicationStub.returns({ status: 'success', data: 'connectedPeersInfo data' });
      fluxNetworkHelperStub.returns({ status: 'error', data: 'getIncomingConnectionsInfo data' });
      syncthingServiceStub.returns({ status: 'success', data: 'syncthingVersion data' });

      const res = generateResponse();

      await fluxService.getFluxInfo(undefined, res);

      sinon.assert.calledOnceWithMatch(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'getIncomingConnectionsInfo data' },
      });
    });
  });

  describe('routerIP tests', () => {
    let verifyPrivilegeStub;
    let originalUserConfig;

    beforeEach(() => {
      sinon.stub(configManager, 'writeInitial').resolves();
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      // Reset the shared writeFile stub for each test
      fsPromisesStubs.writeFile.resetHistory();
      // Mock userconfig to match test expectations
      originalUserConfig = globalThis.userconfig;
      globalThis.userconfig = adminConfig;
    });

    afterEach(() => {
      sinon.restore();
      // Restore original userconfig
      globalThis.userconfig = originalUserConfig;
    });

    it('is refused on ArcaneOS, where configd owns the file', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      await fluxServiceOnArcane.adjustRouterIP({ params: { routerip: '10.0.0.1' } }, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.include('router address');
    });

    it('should return error when unauthorized ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.adjustRouterIP(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return a message when routerIP is proper and is adjusted ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const req = {
        params: {
          routerip: '192.168.1.50',
        },
      };
      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Router IP adjusted',
          name: undefined,
        },
        status: 'success',
      };

      await fluxService.adjustRouterIP(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(configManager.writeInitial, { routerIP: '192.168.1.50' });
    });
  });

  describe('apiport tests', () => {
    let verifyPrivilegeStub;
    let originalUserConfig;

    beforeEach(() => {
      sinon.stub(configManager, 'writeInitial').resolves();
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      // Reset the shared writeFile stub for each test
      fsPromisesStubs.writeFile.resetHistory();
      // Mock userconfig to match test expectations
      originalUserConfig = globalThis.userconfig;
      globalThis.userconfig = adminConfig;
    });

    afterEach(() => {
      sinon.restore();
      // Restore original userconfig
      globalThis.userconfig = originalUserConfig;
    });

    it('is refused on ArcaneOS, where configd owns the file', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      await fluxServiceOnArcane.adjustAPIPort({ params: { apiport: '16157' } }, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.include('API port');
    });

    it('should return error when unauthorized ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.adjustAPIPort(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return error if not valid api port is provided', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const req = {
        params: {
          apiport: '16450',
        },
      };
      const expectedResponse = {
        data: {
          code: undefined,
          message: 'API Port not valid',
          name: undefined,
        },
        status: 'error',
      };
      await fluxService.adjustAPIPort(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return a message when apiport is proper and is adjusted ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const req = {
        params: {
          apiport: 16147,
        },
      };
      const expectedResponse = {
        data: {
          code: undefined,
          message: 'API Port adjusted. A restart of FluxOS is necessary',
          name: undefined,
        },
        status: 'success',
      };

      await fluxService.adjustAPIPort(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(configManager.writeInitial, { apiport: 16147 });
    });
  });

  describe('adjustKadenaAccount tests', () => {
    let verifyPrivilegeStub;
    let originalUserConfig;

    beforeEach(() => {
      sinon.stub(configManager, 'writeInitial').resolves();
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      // Reset the shared writeFile stub for each test
      fsPromisesStubs.writeFile.resetHistory();
      // Mock userconfig to match test expectations
      originalUserConfig = globalThis.userconfig;
      globalThis.userconfig = adminConfig;
    });

    afterEach(() => {
      sinon.restore();
      // Restore original userconfig
      globalThis.userconfig = originalUserConfig;
    });

    it('should return error when unauthorized ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      await fluxService.adjustKadenaAccount(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return a message when kadena account is proper and is adjusted ', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const req = {
        params: {
          account: 'testing',
          chainid: '5',
        },
      };
      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Kadena account adjusted',
          name: undefined,
        },
        status: 'success',
      };

      await fluxService.adjustKadenaAccount(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(configManager.writeInitial, { kadena: 'kadena:testing?chainid=5' });
    });

    it('should return error if chain id > 20', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const req = {
        params: {
          account: 'testingtesting',
          chainid: '22',
        },
      };
      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Invalid Chain ID 22 provided.',
          name: 'Error',
        },
        status: 'error',
      };
      await fluxService.adjustKadenaAccount(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return error if chain id < 0', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const req = {
        params: {
          account: 'testingtesting',
          chainid: '-1',
        },
      };
      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Invalid Chain ID -1 provided.',
          name: 'Error',
        },
        status: 'error',
      };
      await fluxService.adjustKadenaAccount(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return error if there is no account provided', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const req = {
        params: {
          chainid: '10',
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = {
        data: {
          code: undefined,
          message: 'No Kadena Account provided',
          name: 'Error',
        },
        status: 'error',
      };
      await fluxService.adjustKadenaAccount(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return error if no chainid is provided', async () => {
      const res = generateResponse();
      verifyPrivilegeStub.returns(true);
      const req = {
        params: {
          account: 'test',
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = {
        data: {
          code: undefined,
          message: 'No Kadena Chain ID provided',
          name: 'Error',
        },
        status: 'error',
      };
      await fluxService.adjustKadenaAccount(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });
  });

  describe('getNodeTier tests', () => {
    let collateralTierStub;
    beforeEach(() => {
      collateralTierStub = sinon.stub(generalService, 'nodeCollateralTier');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return error if the collateral is not a tier amount', async () => {
      collateralTierStub.resolves({ collateral: 1, tier: null });
      const res = generateResponse();
      const expectedResponse = {
        data: {
          code: undefined,
          message: 'Unrecognised Flux Node tier',
          name: 'Error',
        },
        status: 'error',
      };

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    // generalService.nodeCollateralTier raises the daemon's own error envelope,
    // a plain object carrying the RPC error code.
    it('answers 503 with a Retry-After while the daemon is still loading', async () => {
      collateralTierStub.rejects({ code: -28, name: 'Error', message: 'Loading block index...' });
      const res = generateResponse();
      const expectedResponse = {
        status: 'error',
        data: { code: 503, name: 'ServiceUnavailable', message: 'Loading block index...' },
      };

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.calledOnceWithExactly(res.setHeader, 'Retry-After', '5');
      sinon.assert.calledOnceWithExactly(res.status, 503);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('answers 503 while nothing is listening on the daemon port', async () => {
      collateralTierStub.rejects({ code: 'ECONNREFUSED', name: 'Error', message: 'connect ECONNREFUSED 127.0.0.1:16124' });
      const res = generateResponse();

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.calledOnceWithExactly(res.status, 503);
      sinon.assert.calledOnceWithExactly(res.setHeader, 'Retry-After', '5');
      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'error',
        data: { code: 503, name: 'ServiceUnavailable', message: 'connect ECONNREFUSED 127.0.0.1:16124' },
      });
    });

    it('reports a daemon error that is an answer as a 200 error envelope', async () => {
      collateralTierStub.rejects({ code: -8, name: 'Error', message: 'Invalid parameter' });
      const res = generateResponse();

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.notCalled(res.status);
      sinon.assert.notCalled(res.setHeader);
      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'error',
        data: { code: -8, name: 'Error', message: 'Invalid parameter' },
      });
    });

    it('should return cumulus for a collateral of 10000', async () => {
      collateralTierStub.resolves({ collateral: 10000, tier: generalService.COLLATERAL_TIERS[10000] });
      const res = generateResponse();
      const expectedResponse = { status: 'success', data: 'cumulus' };

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return nimbus for a collateral of 25000', async () => {
      collateralTierStub.resolves({ collateral: 25000, tier: generalService.COLLATERAL_TIERS[25000] });
      const res = generateResponse();
      const expectedResponse = { status: 'success', data: 'nimbus' };

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return stratus for a collateral of 100000', async () => {
      collateralTierStub.resolves({ collateral: 100000, tier: generalService.COLLATERAL_TIERS[100000] });
      const res = generateResponse();
      const expectedResponse = { status: 'success', data: 'stratus' };

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return cumulus_new for a collateral of 1000', async () => {
      collateralTierStub.resolves({ collateral: 1000, tier: generalService.COLLATERAL_TIERS[1000] });
      const res = generateResponse();
      const expectedResponse = { status: 'success', data: 'cumulus_new' };

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return nimbus_new for a collateral of 12500', async () => {
      collateralTierStub.resolves({ collateral: 12500, tier: generalService.COLLATERAL_TIERS[12500] });
      const res = generateResponse();
      const expectedResponse = { status: 'success', data: 'nimbus_new' };

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return stratus_new for a collateral of 40000', async () => {
      collateralTierStub.resolves({ collateral: 40000, tier: generalService.COLLATERAL_TIERS[40000] });
      const res = generateResponse();
      const expectedResponse = { status: 'success', data: 'stratus_new' };

      await fluxService.getNodeTier(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });
  });

  describe('streamChain tests', () => {
    let osStub;
    // eslint-disable-next-line no-unused-vars
    let readdirStub;
    let daemonServiceUtilsStub;
    let tarPackStub;

    beforeEach(() => {
      osStub = sinon.stub(os, 'homedir');
      // Reset and configure the shared fs stubs for streamChain tests
      if (!fsPromisesStubs.stat || typeof fsPromisesStubs.stat.resetHistory !== 'function') {
        fsPromisesStubs.stat = sinon.stub();
      } else {
        fsPromisesStubs.stat.resetHistory();
      }
      if (!fsPromisesStubs.readdir || typeof fsPromisesStubs.readdir.resetHistory !== 'function') {
        fsPromisesStubs.readdir = sinon.stub();
      } else {
        fsPromisesStubs.readdir.resetHistory();
      }

      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'buildFluxdClient');
      tarPackStub = sinon.stub(fluxdFiles, 'chainTar');
      sinon.stub(dockerService, 'getFluxDockerNetworkSubnets').resolves(['172.23.5.0/24']);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return 422 if streaming is disabled', async () => {
      const res = generateResponse();
      fluxService.disableStreaming();

      await fluxService.streamChain(null, res);

      expect(res.statusMessage).to.equal('Failed minimium throughput criteria. Disabled.');
      expect(fluxService.getStreamLock()).to.equal(false);

      sinon.assert.calledWithExactly(res.status, 422);
      sinon.assert.calledOnce(res.end);
      fluxService.enableStreaming();
    });

    it('should return 503 if a stream is already in progress', async () => {
      const res = generateResponse();
      fluxService.lockStreamLock();

      await fluxService.streamChain(null, res);

      expect(res.statusMessage).to.equal('Streaming of chain already in progress, server busy.');
      expect(fluxService.getStreamLock()).to.equal(true);
      sinon.assert.calledWithExactly(res.status, 503);
      sinon.assert.calledOnce(res.end);
      fluxService.unlockStreamLock();
    });

    it('should lock if no other streams are in progress', async () => {
      // add this test
    });

    it('should return 400 if Fluxnode is behind a proxy', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '' }, body: {} };

      await fluxService.streamChain(req, res);

      expect(res.statusMessage).to.equal('Socket closed.');
      sinon.assert.calledWithExactly(res.status, 400);
      sinon.assert.calledOnce(res.end);
    });

    it('should return 403 if request if from a public IP address', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '1.2.3.4' }, body: {} };

      await fluxService.streamChain(req, res);

      expect(res.statusMessage).to.equal('Request must be from an address on the same private network as the host.');
      sinon.assert.calledWithExactly(res.status, 403);
      sinon.assert.calledOnce(res.end);
    });

    for (const containerAddress of ['172.23.5.9', '::ffff:172.23.5.200']) {
      it(`should return 403 if the request comes from an app container's address ${containerAddress}`, async () => {
        const res = generateResponse();
        const req = { socket: { remoteAddress: containerAddress }, body: {} };

        await fluxService.streamChain(req, res);

        expect(res.statusMessage).to.equal('Request must be from an address on the same private network as the host.');
        sinon.assert.calledWithExactly(res.status, 403);
        sinon.assert.calledOnce(res.end);
      });
    }

    it('should not refuse a private address in the range of the app networks that is none of them', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '172.23.200.9' }, body: {} };

      await fluxService.streamChain(req, res);

      expect(res.statusMessage).to.not.equal('Request must be from an address on the same private network as the host.');
    });

    it('should turn a private address away for now, not let it through, when docker cannot be asked', async () => {
      dockerService.getFluxDockerNetworkSubnets.rejects(new Error('docker is down'));
      const res = generateResponse();
      const req = { socket: { remoteAddress: '172.23.5.9' }, body: {} };

      await fluxService.streamChain(req, res);

      expect(res.statusMessage).to.equal('Cannot tell yet whether the request comes from an app network, try again shortly.');
      sinon.assert.calledWithExactly(res.status, 503);
      expect(fluxService.getStreamLock()).to.equal(false);
    });

    it('should turn a private address away for now when docker does not answer in time', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        dockerService.getFluxDockerNetworkSubnets.returns(new Promise(() => {}));
        const res = generateResponse();
        const req = { socket: { remoteAddress: '10.20.30.40' }, body: {} };

        const pending = fluxService.streamChain(req, res);
        await clock.tickAsync(3000);
        await pending;

        sinon.assert.calledWithExactly(res.status, 503);
        expect(fluxService.getStreamLock()).to.equal(false);
      } finally {
        clock.restore();
      }
    });

    it('should return 500 if any chain folders are missing', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '10.20.30.40' }, body: {} };

      osStub.returns('/home/testuser');

      fsPromisesStubs.stat.rejects(new Error("Test block dir doesn't exist"));

      await fluxService.streamChain(req, res);

      expect(res.statusMessage).to.equal('Unable to find chain');
      sinon.assert.calledWithExactly(res.status, 500);
      sinon.assert.calledOnce(res.end);
    });

    it('should return 422 if unsafe and compression requested', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '10.20.30.40' }, body: { unsafe: true, compress: true } };

      osStub.returns('/home/testuser');
      // Use callsFake to ensure each call to stat returns the right value
      fsPromisesStubs.stat.callsFake(async () => ({ isDirectory: () => true }));

      await fluxService.streamChain(req, res);

      expect(res.statusMessage).to.equal('Unable to compress blockchain in unsafe mode, it will corrupt new db.');
      sinon.assert.calledWithExactly(res.status, 422);
      sinon.assert.calledOnce(res.end);
    });

    it('streams the chain from the directory fluxd publishes', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '10.20.30.40' }, body: { unsafe: true, compress: true } };
      const layout = await fluxdLayout();
      try {
        sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves(layout.published);
        fsPromisesStubs.stat = sinon.stub().callsFake((p) => fs.stat(p));

        await labFluxService.streamChain(req, res);

        // Past the chain check: the next refusal is the unsafe-compression one.
        expect(res.statusMessage).to.equal('Unable to compress blockchain in unsafe mode, it will corrupt new db.');
      } finally {
        await layout.remove();
      }
    });

    it('answers 500 for a published chain one of whose databases is a link', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '10.20.30.40' }, body: { unsafe: true, compress: true } };
      const layout = await fluxdLayout();
      try {
        await fs.rm(path.join(layout.published.chain, 'blocks'), { recursive: true });
        await fs.symlink(os.tmpdir(), path.join(layout.published.chain, 'blocks'));
        sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves(layout.published);
        fsPromisesStubs.stat = sinon.stub().callsFake((p) => fs.stat(p));

        await labFluxService.streamChain(req, res);

        expect(res.statusMessage).to.equal('Unable to find chain');
        sinon.assert.calledWithExactly(res.status, 500);
      } finally {
        await layout.remove();
      }
    });

    it('answers 500 when the chain directory cannot be read', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '10.20.30.40' }, body: { unsafe: true, compress: true } };
      sinon.stub(fluxdCredentials, 'readFluxdDirs').rejects(new Error('/var/lib/fluxd/dirs.json is not JSON'));

      await labFluxService.streamChain(req, res);

      expect(res.statusMessage).to.equal('Unable to stream the chain');
      sinon.assert.calledWithExactly(res.status, 500);
      sinon.assert.calledOnce(res.end);
    });

    it('answers 500 for a published chain that is not fluxd\'s', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '10.20.30.40' }, body: { unsafe: true, compress: true } };
      const layout = await fluxdLayout();
      try {
        sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves({ ...layout.published, owner: process.getuid() + 1 });
        fsPromisesStubs.stat = sinon.stub().callsFake((p) => fs.stat(p));

        await labFluxService.streamChain(req, res);

        expect(res.statusMessage).to.equal('Unable to stream the chain');
        sinon.assert.calledWithExactly(res.status, 500);
      } finally {
        await layout.remove();
      }
    });

    it('streams the chain fluxd keeps for the network', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '10.20.30.40' }, body: { unsafe: true, compress: true } };
      const savedPath = process.env.FLUXD_PATH;
      delete process.env.FLUXD_PATH;
      osStub.returns('/home/testuser');
      fsPromisesStubs.stat.callsFake(async (dir) => {
        if (dir.startsWith('/home/testuser/.flux/labnet/')) return { isDirectory: () => true };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

      try {
        await labFluxService.streamChain(req, res);
      } finally {
        if (savedPath !== undefined) process.env.FLUXD_PATH = savedPath;
      }

      // Past the chain check: the next refusal is the unsafe-compression one.
      expect(res.statusMessage).to.equal('Unable to compress blockchain in unsafe mode, it will corrupt new db.');
      ['determ_zelnodes', 'chainstate', 'blocks'].forEach((folder) => {
        sinon.assert.calledWith(fsPromisesStubs.stat, `/home/testuser/.flux/labnet/${folder}`);
      });
    });

    it('should return 503 when fluxd still running when in safe mode', async () => {
      const res = generateResponse();
      const req = { socket: { remoteAddress: '10.20.30.40' }, body: {} };

      osStub.returns('/home/testuser');
      fsPromisesStubs.stat.resolves({ isDirectory: () => true });
      daemonServiceUtilsStub.resolves({ run: async () => 123456 });

      await fluxService.streamChain(req, res);

      expect(res.statusMessage).to.equal('Flux daemon still running, unable to clone blockchain.');
      sinon.assert.calledWithExactly(res.status, 503);
      sinon.assert.calledOnce(res.end);
    });

    it('takes a fluxd that publishes no RPC port for one that is not running', async () => {
      const res = generateResponse();
      res.setHeader = sinon.stub();
      const req = { socket: { remoteAddress: '10.20.30.40' }, body: {} };

      osStub.returns('/home/testuser');
      fsPromisesStubs.stat.resolves({ isDirectory: () => true });
      const dirInfoStub = sinon.stub(serviceHelper, 'dirInfo').resolves({ count: 0, size: 0 });
      daemonServiceUtilsStub.rejects(Object.assign(new Error('unpublished'), { code: daemonServiceUtils.FLUXD_RPC_PORT_UNPUBLISHED }));

      await fluxService.streamChain(req, res).catch(() => {});

      sinon.assert.calledOnce(daemonServiceUtilsStub);
      expect(res.statusMessage).to.not.equal('Flux daemon still running, unable to clone blockchain.');
      sinon.assert.neverCalledWith(res.status, 503);
      // Past the check: it went on to size the chain folders and announce the size.
      sinon.assert.called(dirInfoStub);
      sinon.assert.calledWith(res.setHeader, 'Approx-Content-Length');
    });

    it('should set Approx-Content-Length response header with expected value', async () => {
      const received = [];

      const req = { socket: { remoteAddress: '10.20.30.40' }, body: {} };

      const res = new Writable({
        write(chunk, encoding, done) {
          received.push(chunk.toString());
          done();
        },
      });

      res.setHeader = sinon.stub();

      let count = 0;
      const readable = new Readable({
        read() {
          this.push('test');
          if (count === 3) this.push(null);
          count += 1;
        },
      });

      osStub.returns('/home/testuser');

      const createFile = (name) => ({
        name,
        isDirectory: () => false,
        isFile: () => true,
      });

      const folderCount = 3;
      const testFileSize = 1048576;
      const testFiles = [...Array(50).keys()].map((x) => createFile(x.toString()));
      const headerSize = testFiles.length * 512 * folderCount;
      const eof = 1024;
      const totalFileSize = testFiles.length * testFileSize * folderCount;
      const expectedSize = headerSize + totalFileSize + eof;

      const daemonServiceError = new Error();
      daemonServiceError.code = 'ECONNREFUSED';

      fsPromisesStubs.stat.resolves({
        isDirectory: () => true,
        size: testFileSize,
      });

      fsPromisesStubs.readdir.resolves(testFiles);

      daemonServiceUtilsStub.resolves({ run: async () => daemonServiceError });
      tarPackStub.returns(readable);

      // Stub serviceHelper.dirInfo to return expected data for each folder
      const dirInfoStub = sinon.stub(serviceHelper, 'dirInfo');
      dirInfoStub.resolves({
        count: testFiles.length, // 50 files per folder
        size: testFiles.length * testFileSize, // total size per folder
      });

      await fluxService.streamChain(req, res);
      sinon.assert.calledWithExactly(res.setHeader, 'Approx-Content-Length', expectedSize.toString());
    });

    it('should stream chain uncompressed when no compression requested', async () => {
      const received = [];

      const req = { socket: { remoteAddress: '10.20.30.40' }, body: {} };
      const daemonServiceError = new Error();
      daemonServiceError.code = 'ECONNREFUSED';

      const res = new Writable({
        write(chunk, encoding, done) {
          received.push(chunk.toString());
          done();
        },
      });

      res.setHeader = sinon.stub();

      let count = 0;
      const readable = new Readable({
        read() {
          this.push('test');
          if (count === 3) this.push(null);
          count += 1;
        },
      });

      osStub.returns('/home/testuser');
      fsPromisesStubs.stat.resolves({ isDirectory: () => true });
      daemonServiceUtilsStub.resolves({ run: async () => daemonServiceError });
      tarPackStub.returns(readable);

      await fluxService.streamChain(req, res);
      expect(received).to.deep.equal(['test', 'test', 'test', 'test']);
    });

    it('should stream chain compressed when compression requested', async () => {
      const received = [];

      const req = { socket: { remoteAddress: '10.20.30.40' }, body: { compress: true } };

      const daemonServiceError = new Error();
      daemonServiceError.code = 'ECONNREFUSED';

      const res = zlib.createGunzip();
      res.setHeader = sinon.stub();

      res.on('data', (data) => {
        // this gets all data in buffer
        received.push(data.toString());
      });

      res.on('end', () => { });

      let count = 0;
      const readable = new Readable({
        read() {
          this.push('test');
          if (count === 3) this.push(null);
          count += 1;
        },
      });

      osStub.returns('/home/testuser');
      fsPromisesStubs.stat.resolves({ isDirectory: () => true });
      daemonServiceUtilsStub.resolves({ run: async () => daemonServiceError });
      tarPackStub.returns(readable);

      await fluxService.streamChain(req, res);
      expect(received).to.deep.equal(['testtesttesttest']);
    });
  });
  // Each of these is a pair: an endpoint that authorises, and an operation that
  // does not, because it has no caller to authorise. One function cannot be
  // both, which is what the shape these replaced attempted - it decided whether
  // to check by whether a request object happened to have been passed, so the
  // scheduler that passed none was trusted, and so was anyone who arrived in a
  // way that left it undefined.
  describe('the command is behind the privilege check, not beside it', () => {
    // Two kinds of operation under one rule. The update pair runs a package script; the
    // branch switch drives git directly, so it is asserted on the git it runs.
    const npmPairs = [
      ['softUpdateFluxApi', 'softupdate'],
      ['softUpdateFluxInstallApi', 'softupdateinstall'],
    ];
    const gitPairs = [
      ['enterMasterApi', 'master'],
      ['enterDevelopmentApi', 'development'],
    ];

    let verifyPrivilegeStub;
    let runCmdStub;

    beforeEach(() => {
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null, stdout: 'master\n' });
    });

    afterEach(() => {
      sinon.restore();
    });

    [...npmPairs, ...gitPairs].forEach(([api]) => {
      it(`${api} runs nothing when the caller is refused`, async () => {
        verifyPrivilegeStub.resolves(false);

        await fluxService[api]({}, generateResponse());

        sinon.assert.notCalled(runCmdStub);
      });
    });

    npmPairs.forEach(([api, script]) => {
      it(`${api} runs npm ${script} once the caller is admitted`, async () => {
        verifyPrivilegeStub.resolves(true);

        await fluxService[api]({}, generateResponse());

        const npmCalls = runCmdStub.getCalls().filter((call) => call.args[0] === 'npm');
        expect(npmCalls, 'npm runs once').to.have.length(1);
        sinon.assert.calledWithMatch(runCmdStub, 'npm', { params: ['run', script] });
      });
    });

    gitPairs.forEach(([api, branch]) => {
      it(`${api} verifies ${branch} exists before checking it out`, async () => {
        verifyPrivilegeStub.resolves(true);

        await fluxService[api]({}, generateResponse());

        sinon.assert.calledWithMatch(runCmdStub, 'git', { params: ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`] });
        sinon.assert.calledWithMatch(runCmdStub, 'git', { params: ['checkout', branch] });
      });

      // The ordinary state of a node, not an edge case: it carries only the
      // branch it was installed on, and every other branch is a remote-tracking
      // ref alone. git checkout creates the local branch from that, so refusing
      // here would refuse a switch the node can make - and this is the endpoint
      // the flux team uses to move a node onto development.
      it(`${api} accepts ${branch} when the node has it only as origin/${branch}`, async () => {
        verifyPrivilegeStub.resolves(true);
        runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`] }))
          .resolves({ error: new Error('exit 1'), stdout: '' });
        const res = generateResponse();

        await fluxService[api]({}, res);

        sinon.assert.calledWithMatch(runCmdStub, 'git', { params: ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`] });
        sinon.assert.calledWithMatch(runCmdStub, 'git', { params: ['checkout', branch] });
        expect(res.json.firstCall.args[0].status).to.equal('success');
      });

      // The ordinary state of an Arcane node: the installer clones
      // --depth 1 --single-branch, so no other branch is on the box in any
      // form. Refusing here would refuse every switch such a node could ever
      // be asked to make.
      const absent = () => {
        runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`] }))
          .resolves({ error: new Error('exit 1'), stdout: '' });
        runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`] }))
          .resolves({ error: new Error('exit 1'), stdout: '' });
      };

      const shallowIs = (value) => {
        runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--is-shallow-repository'] }))
          .resolves({ error: null, stdout: `${value}\n` });
      };

      it(`${api} fetches ${branch} when the node has no reference to it`, async () => {
        verifyPrivilegeStub.resolves(true);
        absent();
        shallowIs('true');
        const res = generateResponse();

        await fluxService[api]({}, res);

        // Into the local branch, not a tracking ref: git will not check out a
        // remote-tracking ref the configured refspec does not map.
        sinon.assert.calledWithMatch(runCmdStub, 'git', { params: ['fetch', '--depth', '1', 'origin', `${branch}:refs/heads/${branch}`] });
        sinon.assert.calledWithMatch(runCmdStub, 'git', { params: ['config', `branch.${branch}.remote`, 'origin'] });
        sinon.assert.calledWithMatch(runCmdStub, 'git', { params: ['config', `branch.${branch}.merge`, `refs/heads/${branch}`] });
        sinon.assert.calledWithMatch(runCmdStub, 'git', { params: ['checkout', branch] });
        expect(res.json.firstCall.args[0].status).to.equal('success');
      });

      // A --depth fetch turns a FULL clone shallow, so a legacy node would be
      // quietly truncated by a branch switch.
      it(`${api} does not shallow a full clone when fetching ${branch}`, async () => {
        verifyPrivilegeStub.resolves(true);
        absent();
        shallowIs('false');

        await fluxService[api]({}, generateResponse());

        sinon.assert.calledWithMatch(runCmdStub, 'git', { params: ['fetch', 'origin', `${branch}:refs/heads/${branch}`] });
        sinon.assert.neverCalledWithMatch(runCmdStub, 'git', { params: sinon.match.array.contains(['--depth']) });
      });

      it(`${api} refuses ${branch} when it cannot be fetched either`, async () => {
        verifyPrivilegeStub.resolves(true);
        absent();
        shallowIs('true');
        runCmdStub.withArgs('git', sinon.match({ params: ['fetch', '--depth', '1', 'origin', `${branch}:refs/heads/${branch}`] }))
          .resolves({ error: new Error('couldn\'t find remote ref'), stdout: '' });
        const res = generateResponse();

        await fluxService[api]({}, res);

        sinon.assert.neverCalledWithMatch(runCmdStub, 'git', { params: ['checkout', branch] });
        expect(res.json.firstCall.args[0].status).to.equal('error');
        expect(res.json.firstCall.args[0].data.message).to.contain('could not be fetched');
      });

      // Told where to run, not left to inherit whatever directory the process is
      // in. Two of these read and one writes - a checkout changes files on disk -
      // and every npm sibling in the file has always passed it.
      it(`${api} runs every git command in the node's own checkout`, async () => {
        verifyPrivilegeStub.resolves(true);

        await fluxService[api]({}, generateResponse());

        const gitCalls = runCmdStub.getCalls().filter((call) => call.args[0] === 'git');
        expect(gitCalls.length, 'no git command ran at all').to.be.greaterThan(0);
        const unanchored = gitCalls
          .filter((call) => !call.args[1] || !call.args[1].cwd)
          .map((call) => (call.args[1]?.params ?? []).join(' '));
        expect(unanchored, 'these git commands ran wherever the process happened to be').to.deep.equal([]);
      });

      it(`${api} does not pull, so a switch changes the branch and nothing else`, async () => {
        verifyPrivilegeStub.resolves(true);

        await fluxService[api]({}, generateResponse());

        sinon.assert.neverCalledWithMatch(runCmdStub, 'git', { params: ['pull'] });
      });
    });

    // The operation itself takes no request and consults nobody. If one of
    // these ever asks a privilege question again, the endpoint above stops
    // being the only door and this fails.
    [...npmPairs, ...gitPairs].forEach(([api]) => {
      const operation = api.replace(/Api$/, '');
      it(`${operation} authorises nobody - that is the endpoint's job`, async () => {
        await fluxService[operation]();

        sinon.assert.notCalled(verifyPrivilegeStub);
        sinon.assert.called(runCmdStub);
      });
    });
  });

  // The branch switch reports what git says the node is on, rather than repeating the
  // branch it was asked for. The two are not the same thing when the checkout only
  // half worked, which is the case the old npm route could not tell apart.
  describe('switching branch says where the node actually ended up', () => {
    let runCmdStub;

    beforeEach(() => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('names the branch and commit read back from git', async () => {
      runCmdStub.resolves({ error: null, stdout: 'ok\n' });
      runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--abbrev-ref', 'HEAD'] }))
        .resolves({ error: null, stdout: 'master\n' });
      runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--short', 'HEAD'] }))
        .resolves({ error: null, stdout: 'abc1234\n' });
      const res = generateResponse();

      await fluxService.enterMasterApi({}, res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
      expect(res.json.firstCall.args[0].data.message).to.contain('master at abc1234');
    });

    // A detached HEAD, or a node not deployed from a checkout at all, leaves nothing to
    // name. The switch still happened, so it must still be reported as success - failing
    // to describe an operation is not the same as the operation failing.
    it('still reports success when git cannot name the checkout', async () => {
      runCmdStub.resolves({ error: null, stdout: 'ok\n' });
      runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--abbrev-ref', 'HEAD'] }))
        .resolves({ error: new Error('not a git repository'), stdout: '' });
      const res = generateResponse();

      await fluxService.enterMasterApi({}, res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
      expect(res.json.firstCall.args[0].data.message).to.equal('Master branch successfully entered');
    });

    it('reports the branch it could not find, not just that it failed', async () => {
      runCmdStub.resolves({ error: null, stdout: 'ok\n' });
      runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--verify', '--quiet', 'refs/heads/master'] }))
        .resolves({ error: new Error('exit 1'), stdout: '' });
      runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/master'] }))
        .resolves({ error: new Error('exit 1'), stdout: '' });
      runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--is-shallow-repository'] }))
        .resolves({ error: null, stdout: 'true\n' });
      runCmdStub.withArgs('git', sinon.match({ params: ['fetch', '--depth', '1', 'origin', 'master:refs/heads/master'] }))
        .resolves({ error: new Error("couldn't find remote ref master"), stdout: '' });
      const res = generateResponse();

      await fluxService.enterMasterApi({}, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.contain('Branch master is not on this node and could not be fetched');
    });

    it('does not check out a branch it could neither find nor fetch', async () => {
      runCmdStub.resolves({ error: null, stdout: 'ok\n' });
      runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--verify', '--quiet', 'refs/heads/master'] }))
        .resolves({ error: new Error('exit 1'), stdout: '' });
      runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/master'] }))
        .resolves({ error: new Error('exit 1'), stdout: '' });
      runCmdStub.withArgs('git', sinon.match({ params: ['rev-parse', '--is-shallow-repository'] }))
        .resolves({ error: null, stdout: 'true\n' });
      runCmdStub.withArgs('git', sinon.match({ params: ['fetch', '--depth', '1', 'origin', 'master:refs/heads/master'] }))
        .resolves({ error: new Error("couldn't find remote ref master"), stdout: '' });

      await fluxService.enterMasterApi({}, generateResponse());

      sinon.assert.neverCalledWithMatch(runCmdStub, 'git', { params: ['checkout', 'master'] });
    });
  });

  describe('the kill timeout of FluxOS\'s pm2 registration', () => {
    const savedPm2Id = process.env.pm_id;
    const REQUEST = path.join(os.homedir(), '.flux-pm2-kill-timeout-request');
    let runCmdStub;
    let spawnStub;
    let child;
    let publishStub;
    let files;
    // A restart request a test leaves waiting on pm2.
    let asked;
    const registration = (killTimeout) => JSON.stringify([
      { pm_id: 2, name: 'watchdog', pm2_env: {} },
      { pm_id: 3, name: 'flux', pm2_env: killTimeout === undefined ? {} : { kill_timeout: killTimeout } },
    ]);
    // Resolves to whether ensurePm2KillTimeout has returned by the time the
    // work it started has settled.
    const returnedBy = async (pending) => {
      let returned = false;
      pending.then(() => { returned = true; });
      await new Promise((resolve) => { setImmediate(resolve); });
      return returned;
    };

    beforeEach(() => {
      runCmdStub = sinon.stub(serviceHelper, 'runCommand').resolves({ stdout: registration(undefined), error: null });
      child = { unref: sinon.stub(), on: sinon.stub() };
      spawnStub = sinon.stub(childProcess, 'spawn').returns(child);
      publishStub = sinon.stub(fluxEventBus, 'publish');
      files = { '/proc/sys/kernel/random/boot_id': 'boot-a\n' };
      fsPromisesStubs.readFile = sinon.fake(async (file) => {
        if (file in files) return files[file];
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      fsPromisesStubs.writeFile.resetHistory();
      process.env.pm_id = '3';
      asked = null;
    });

    afterEach(async () => {
      if (asked) {
        // Ended as pm2 reports a restart that failed.
        process.emit('SIGUSR2');
        await asked;
      }
      delete fsPromisesStubs.readFile;
      process.removeAllListeners('SIGUSR2');
      sinon.restore();
      if (savedPm2Id === undefined) delete process.env.pm_id; else process.env.pm_id = savedPm2Id;
    });

    it('records the boot, asks pm2 detached from this process, and waits for the restart', async () => {
      asked = fluxService.ensurePm2KillTimeout();

      expect(await returnedBy(asked), 'returned while the restart is under way').to.equal(false);
      sinon.assert.calledWithExactly(fsPromisesStubs.writeFile, REQUEST, 'boot-a');
      sinon.assert.calledOnce(spawnStub);
      const [cmd, args, opts] = spawnStub.firstCall.args;
      expect(cmd).to.equal('sh');
      expect(args[1]).to.equal(`setsid sh -c 'if pm2 restart 3 --kill-timeout ${fluxService.PM2_KILL_TIMEOUT_MS}; then pm2 save; else kill -USR2 ${process.pid}; fi' >/dev/null 2>&1 </dev/null &`);
      expect(opts).to.include({ detached: true, stdio: 'ignore' });
      sinon.assert.calledOnce(child.unref);
      sinon.assert.notCalled(publishStub);
    });

    it('boots on, and says so, when the restart signals that it failed', async () => {
      runCmdStub.resolves({ stdout: registration(1600), error: null });
      const error = sinon.stub(log, 'error');
      const pending = fluxService.ensurePm2KillTimeout();
      await returnedBy(pending);

      process.emit('SIGUSR2');

      expect(await returnedBy(pending)).to.equal(true);
      sinon.assert.calledWithExactly(publishStub, 'pm2:killTimeoutRaiseFailed', { killTimeout: 1600 });
      sinon.assert.calledWithMatch(error, /pm2 could not restart FluxOS to raise its kill timeout from 1600/);
    });

    it('boots on, and says so, when pm2 has not restarted it within its wait', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      runCmdStub.resolves({ stdout: registration(1600), error: null });
      const error = sinon.stub(log, 'error');
      const pending = fluxService.ensurePm2KillTimeout();
      await returnedBy(pending);

      await clock.tickAsync(fluxService.PM2_RESTART_WAIT_MS - 1);
      expect(await returnedBy(pending), 'returned before its wait was over').to.equal(false);
      await clock.tickAsync(1);

      expect(await returnedBy(pending)).to.equal(true);
      sinon.assert.calledWithExactly(publishStub, 'pm2:killTimeoutRaiseUnanswered', { killTimeout: 1600 });
      sinon.assert.calledWithMatch(error, /pm2 did not restart FluxOS within 90000ms to raise its kill timeout from 1600/);
      expect(process.listenerCount('SIGUSR2'), 'listeners for the request still out').to.equal(1);
      process.removeAllListeners('SIGUSR2');
    });

    it('records a restart that fails after its wait, and keeps running', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      runCmdStub.resolves({ stdout: registration(1600), error: null });
      const error = sinon.stub(log, 'error');
      const pending = fluxService.ensurePm2KillTimeout();
      await returnedBy(pending);
      await clock.tickAsync(fluxService.PM2_RESTART_WAIT_MS);
      expect(await returnedBy(pending), 'fixture: the wait is over').to.equal(true);

      process.emit('SIGUSR2', 'SIGUSR2');

      sinon.assert.calledWithExactly(publishStub, 'pm2:killTimeoutRaiseFailedLate', { killTimeout: 1600 });
      sinon.assert.calledWithMatch(error, /pm2 could not restart FluxOS to raise its kill timeout from 1600, after FluxOS had booted on with it/);
      expect(process.listenerCount('SIGUSR2'), 'a listener left after the one failure the request can send').to.equal(0);
    });

    it('leaves no SIGUSR2 listener once the restart has failed within its wait', async () => {
      runCmdStub.resolves({ stdout: registration(1600), error: null });
      sinon.stub(log, 'error');
      const pending = fluxService.ensurePm2KillTimeout();
      await returnedBy(pending);

      process.emit('SIGUSR2', 'SIGUSR2');

      expect(await returnedBy(pending)).to.equal(true);
      expect(process.listenerCount('SIGUSR2')).to.equal(0);
    });

    it('lists pm2\'s processes within its own time limit', async () => {
      runCmdStub.resolves({ stdout: registration(fluxService.PM2_KILL_TIMEOUT_MS), error: null });

      await fluxService.ensurePm2KillTimeout();

      sinon.assert.calledWithMatch(runCmdStub, 'pm2', { params: ['jlist'], timeout: fluxService.PM2_LIST_TIMEOUT_MS });
    });

    it('boots on when the command that asks pm2 cannot be started', async () => {
      const pending = fluxService.ensurePm2KillTimeout();
      await returnedBy(pending);

      child.on.withArgs('error').firstCall.args[1](new Error('spawn sh ENOENT'));

      expect(await returnedBy(pending)).to.equal(true);
      sinon.assert.calledWithExactly(publishStub, 'pm2:killTimeoutRaiseFailed', { killTimeout: null });
    });

    it('asks pm2 once per machine boot, and boots on when the kill timeout is still short on that boot', async () => {
      runCmdStub.resolves({ stdout: registration(1600), error: null });
      files[REQUEST] = 'boot-a\n';
      const error = sinon.stub(log, 'error');

      await fluxService.ensurePm2KillTimeout();

      sinon.assert.notCalled(spawnStub);
      sinon.assert.notCalled(fsPromisesStubs.writeFile);
      sinon.assert.calledWithExactly(publishStub, 'pm2:killTimeoutUnchanged', { killTimeout: 1600 });
      sinon.assert.calledWithMatch(error, /pm2 kept FluxOS's kill timeout at 1600 after FluxOS asked it for 60000ms on this boot/);
    });

    it('asks again on a later machine boot', async () => {
      files[REQUEST] = 'boot-before\n';

      asked = fluxService.ensurePm2KillTimeout();
      await new Promise((resolve) => { setImmediate(resolve); });

      sinon.assert.calledOnce(spawnStub);
      sinon.assert.calledWithExactly(fsPromisesStubs.writeFile, REQUEST, 'boot-a');
    });

    it('leaves the registration alone when the machine boot cannot be identified', async () => {
      delete files['/proc/sys/kernel/random/boot_id'];
      const warn = sinon.stub(log, 'warn');

      await fluxService.ensurePm2KillTimeout();

      sinon.assert.notCalled(spawnStub);
      sinon.assert.calledWithMatch(warn, /cannot be identified/);
    });

    it('leaves a registration that already has the kill timeout', async () => {
      runCmdStub.resolves({ stdout: registration(fluxService.PM2_KILL_TIMEOUT_MS), error: null });

      await fluxService.ensurePm2KillTimeout();
      sinon.assert.notCalled(spawnStub);
      sinon.assert.notCalled(fsPromisesStubs.writeFile);
    });

    it('asks nothing of pm2, and says nothing, when pm2 does not run FluxOS', async () => {
      const warn = sinon.stub(log, 'warn');
      delete process.env.pm_id;

      await fluxService.ensurePm2KillTimeout();
      sinon.assert.notCalled(runCmdStub);
      sinon.assert.notCalled(spawnStub);
      sinon.assert.notCalled(warn);
    });

    it('leaves the registration alone when the pm2 id is not a number', async () => {
      process.env.pm_id = '3; reboot';

      await fluxService.ensurePm2KillTimeout();
      sinon.assert.notCalled(runCmdStub);
      sinon.assert.notCalled(spawnStub);
    });

    it('leaves the registration alone, and says so, when pm2 cannot list it', async () => {
      runCmdStub.resolves({ stdout: '', error: new Error('pm2 not found') });

      await fluxService.ensurePm2KillTimeout();
      sinon.assert.notCalled(spawnStub);
      sinon.assert.calledWithExactly(publishStub, 'pm2:registrationUnread', { error: 'pm2 not found' });
    });

    it('leaves the registration alone when pm2 lists no process with this id', async () => {
      process.env.pm_id = '9';

      await fluxService.ensurePm2KillTimeout();
      sinon.assert.notCalled(spawnStub);
    });
  });

  // A node whose FluxOS runs under pm2 starts new code by a pm2 restart, which
  // goes through start.sh and installs the modules first.
  describe('running the code an update put on disk', () => {
    let runCmdStub;
    let clock;
    let heads;
    const savedPm2Id = process.env.pm_id;

    const pm2Restarts = () => runCmdStub.getCalls().filter((call) => call.args[0] === 'pm2');

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      heads = ['aaa1111'];
      runCmdStub = sinon.stub(serviceHelper, 'runCommand').callsFake(async (cmd, opts = {}) => {
        if (cmd === 'git' && opts.params?.[0] === 'rev-parse' && opts.params?.includes('HEAD')) {
          return { stdout: `${heads.length > 1 ? heads.shift() : heads[0]}\n`, error: null };
        }
        return { stdout: '', error: null };
      });
      process.env.pm_id = '3';
    });

    afterEach(() => {
      clock.restore();
      sinon.restore();
      if (savedPm2Id === undefined) delete process.env.pm_id; else process.env.pm_id = savedPm2Id;
    });

    it('restarts through pm2 once the reply has had time to go, when the checkout moved', async () => {
      heads = ['bbb2222'];

      expect(await fluxService.runNewCode('aaa1111')).to.equal(true);
      await clock.tickAsync(4999);
      expect(pm2Restarts(), 'restarted before the reply').to.have.length(0);
      await clock.tickAsync(1);
      expect(pm2Restarts().map((call) => call.args[1])).to.deep.equal([{ params: ['restart', '3'] }]);
    });

    it('leaves FluxOS running when the checkout did not move', async () => {
      expect(await fluxService.runNewCode('aaa1111')).to.equal(false);
      await clock.tickAsync(10000);
      expect(pm2Restarts()).to.have.length(0);
    });

    it('asks nothing of pm2 when pm2 does not run FluxOS', async () => {
      delete process.env.pm_id;
      heads = ['bbb2222'];

      expect(await fluxService.runNewCode('aaa1111')).to.equal(false);
      await clock.tickAsync(10000);
      expect(pm2Restarts()).to.have.length(0);
    });

    it('restarts after an update that removed the installed modules, whatever the commit', async () => {
      expect(await fluxService.runNewCode('aaa1111', { always: true })).to.equal(true);
      await clock.tickAsync(5000);
      expect(pm2Restarts()).to.have.length(1);
    });

    it('restarts after a soft update that moved the checkout', async () => {
      heads = ['aaa1111', 'bbb2222'];

      await fluxService.softUpdateFlux();
      await clock.tickAsync(5000);
      expect(pm2Restarts()).to.have.length(1);
    });

    it('restarts after a hard update', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const res = generateResponse();

      await fluxService.hardUpdateFlux(undefined, res);
      await clock.tickAsync(5000);
      expect(pm2Restarts()).to.have.length(1);
    });

    it('restarts after a branch switch that moved the checkout', async () => {
      heads = ['aaa1111', 'bbb2222'];

      await fluxService.enterDevelopment();
      await clock.tickAsync(5000);
      expect(pm2Restarts()).to.have.length(1);
    });

    it('restarts after a switch to master that moved the checkout', async () => {
      heads = ['aaa1111', 'bbb2222'];

      await fluxService.enterMaster();
      await clock.tickAsync(5000);
      expect(pm2Restarts()).to.have.length(1);
    });

    it('restarts after a soft update with install that moved the checkout', async () => {
      heads = ['aaa1111', 'bbb2222'];

      await fluxService.softUpdateFluxInstall();
      await clock.tickAsync(5000);
      expect(pm2Restarts()).to.have.length(1);
    });

    it('restarts after an update that moved the checkout', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      heads = ['aaa1111', 'bbb2222'];

      await fluxService.updateFlux(undefined, generateResponse());
      await clock.tickAsync(5000);
      expect(pm2Restarts()).to.have.length(1);
    });
  });

  describe('daemon and benchmark control on ArcaneOS', () => {
    let runCommandStub;

    beforeEach(() => {
      sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      runCommandStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
    });

    afterEach(() => { sinon.restore(); });

    ['stopDaemon', 'stopBenchmark', 'startBenchmarkByDaemon', 'stopBenchmarkByDaemon'].forEach((endpoint) => {
      it(`${endpoint} is refused`, async () => {
        const res = generateResponse();
        await fluxServiceOnArcane[endpoint]({}, res);
        expect(res.json.firstCall.args[0].status).to.equal('error');
        expect(res.json.firstCall.args[0].data.message).to.include('ArcaneOS');
      });
    });

    it('restartFluxOS is refused and runs nothing', async () => {
      const res = generateResponse();
      await fluxServiceOnArcane.restartFluxOS({}, res);
      sinon.assert.notCalled(runCommandStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    ['startDaemon', 'restartDaemon', 'reindexDaemon', 'updateDaemon',
      'startBenchmark', 'restartBenchmark', 'updateBenchmark'].forEach((endpoint) => {
      it(`${endpoint} is refused and runs nothing`, async () => {
        const res = generateResponse();
        await fluxServiceOnArcane[endpoint]({}, res);
        sinon.assert.notCalled(runCommandStub);
        expect(res.json.firstCall.args[0].status).to.equal('error');
      });

      it(`${endpoint} still runs off ArcaneOS`, async () => {
        const res = generateResponse();
        await fluxService[endpoint]({}, res);
        sinon.assert.calledOnce(runCommandStub);
      });
    });
  });

  describe('chain streaming on ArcaneOS', () => {
    const socketBefore = process.env.FLUXOS_API_SOCKET;
    let runCommandStub;
    let clock;
    // A request every check of the preparation passes: a private caller on no app
    // network, a synced fluxd and a node outside its confirmation window.
    const preparationRequest = () => ({ socket: { remoteAddress: '10.20.30.40' } });

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: 1_800_000_000_000, toFake: ['setTimeout', 'Date'] });
      runCommandStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
      sinon.stub(dockerService, 'getFluxDockerNetworkSubnets').resolves(['172.23.5.0/24']);
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlockchainInfo').resolves({ status: 'success', data: { bestblockhash: 'aa', blocks: 1000 } });
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlock').resolves({ status: 'success', data: { time: 1_800_000_000 - 60 } });
      sinon.stub(daemonServiceFluxnodeRpcs, 'getFluxNodeStatus').resolves({ status: 'success', data: { status: 'CONFIRMED', last_confirmed_height: 990 } });
      sinon.stub(daemonServiceUtils, 'buildFluxdClient');
    });

    afterEach(async () => {
      if (socketBefore === undefined) delete process.env.FLUXOS_API_SOCKET;
      else process.env.FLUXOS_API_SOCKET = socketBefore;
      // the preparation's timer starts the services again and frees the next preparation
      await clock.tickAsync(30_000);
      clock.restore();
      sinon.restore();
    });

    it('without the proxy the preparation stops the watchdog and fluxd through their units', async () => {
      delete process.env.FLUXOS_API_SOCKET;
      const res = generateResponse();
      await fluxServiceOnArcane.streamChainPreparation(preparationRequest(), res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
      sinon.assert.calledWith(runCommandStub, 'systemctl', sinon.match({ params: ['stop', 'flux-watchdog.service', 'fluxd.service'] }));
    });

    it('behind the proxy the preparation is refused, and neither stops nor starts a service', async () => {
      process.env.FLUXOS_API_SOCKET = '/run/fluxos/api.sock';
      const res = generateResponse();
      await fluxServiceOnArcane.streamChainPreparation(preparationRequest(), res);
      await clock.tickAsync(30_000);

      sinon.assert.calledWithExactly(res.status, 404);
      expect(res.statusMessage).to.include('flux-chainstreamd');
      sinon.assert.notCalled(runCommandStub);
      sinon.assert.notCalled(daemonServiceBlockchainRpcs.getBlockchainInfo);
    });

    it('behind the proxy the stream is refused, and neither reads the chain nor starts a service', async () => {
      process.env.FLUXOS_API_SOCKET = '/run/fluxos/api.sock';
      const res = generateResponse();
      await fluxServiceOnArcane.streamChain({ socket: { remoteAddress: '10.20.30.40' }, body: {} }, res);

      sinon.assert.calledWithExactly(res.status, 404);
      expect(res.statusMessage).to.include('flux-chainstreamd');
      sinon.assert.notCalled(runCommandStub);
      sinon.assert.notCalled(daemonServiceUtils.buildFluxdClient);
      expect(fluxServiceOnArcane.getStreamLock()).to.equal(false);
    });

    it('a safe stream after a preparation streams the chain fluxd publishes, as fluxd\'s', async () => {
      delete process.env.FLUXOS_API_SOCKET;
      const layout = await fluxdLayout();
      try {
        sinon.stub(daemonServiceUtils, 'fluxdDataDir').returns('/home/flux/.flux');
        const readFluxdDirs = sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves(null);
        await fluxService.streamChainPreparation(preparationRequest(), generateResponse());
        readFluxdDirs.resolves(layout.published);
        daemonServiceUtils.buildFluxdClient.rejects(
          Object.assign(new Error('no RPC port'), { code: daemonServiceUtils.FLUXD_RPC_PORT_UNPUBLISHED }),
        );
        sinon.stub(serviceHelper, 'dirInfo').resolves({ count: 0, size: 0 });
        fsPromisesStubs.stat = sinon.stub().callsFake((p) => fs.stat(p));
        const chainTar = sinon.stub(fluxdFiles, 'chainTar').throws(new Error('stop here'));

        await fluxService.streamChain({ socket: { remoteAddress: '10.20.30.40' }, body: {} }, generateResponse());

        sinon.assert.calledOnceWithExactly(chainTar, layout.realChain, ['determ_zelnodes', 'chainstate', 'blocks'], process.getuid());
      } finally {
        await layout.remove();
      }
    });

    // A node whose fluxd keeps the fluxnode state in its chainstate, prepared for a stream:
    // `exportResult` is what runCommand answers for fluxd's export. Returns the stream's
    // response, the chainTar stub and the export's call.
    async function streamWithoutDetermZelnodes(exportResult, body = {}) {
      delete process.env.FLUXOS_API_SOCKET;
      const layout = await fluxdLayout(['chainstate', 'blocks']);
      try {
        sinon.stub(daemonServiceUtils, 'fluxdDataDir').returns('/home/flux/.flux');
        const readFluxdDirs = sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves(null);
        await fluxService.streamChainPreparation(preparationRequest(), generateResponse());
        readFluxdDirs.resolves(layout.published);
        daemonServiceUtils.buildFluxdClient.rejects(
          Object.assign(new Error('no RPC port'), { code: daemonServiceUtils.FLUXD_RPC_PORT_UNPUBLISHED }),
        );
        runCommandStub.withArgs('fluxd').resolves(exportResult);
        sinon.stub(serviceHelper, 'dirInfo').resolves({ count: 0, size: 0 });
        fsPromisesStubs.stat = sinon.stub().callsFake((p) => fs.stat(p));
        const chainTar = sinon.stub(fluxdFiles, 'chainTar').throws(new Error('stop here'));
        const res = generateResponse();
        await fluxService.streamChain({ socket: { remoteAddress: '10.20.30.40' }, body }, res);
        const exportCall = runCommandStub.getCalls().find((c) => c.args[0] === 'fluxd');
        return {
          res, chainTar, exportCall, realChain: layout.realChain,
        };
      } finally {
        await layout.remove();
      }
    }

    it('a chain whose fluxnode state is in its chainstate streams with the determ_zelnodes fluxd writes for an earlier release', async () => {
      const { chainTar, exportCall, realChain } = await streamWithoutDetermZelnodes({ error: null });

      const { params } = exportCall.args[1];
      expect(params.slice(0, 2)).to.eql(['-datadir=/home/flux/.flux', '-conf=/home/flux/.flux/flux.conf']);
      const dir = params[2].replace('-exportlegacynodedb=', '');
      sinon.assert.calledOnceWithExactly(
        chainTar,
        realChain,
        [{ name: 'determ_zelnodes', base: dir }, 'chainstate', 'blocks'],
        process.getuid(),
      );
      expect(await fs.stat(dir).catch(() => null)).to.equal(null, 'the export is removed after the stream');
    });

    it('a chain no earlier release follows streams its chainstate and blocks alone', async () => {
      const refused = { error: Object.assign(new Error('exit 3'), { code: 3 }), stderr: 'under the PON-VRF upgrade' };
      const { chainTar, realChain } = await streamWithoutDetermZelnodes(refused);

      sinon.assert.calledOnceWithExactly(chainTar, realChain, ['chainstate', 'blocks'], process.getuid());
    });

    it('a failed export sends no chain', async () => {
      const failed = { error: Object.assign(new Error('exit 1'), { code: 1 }), stderr: 'Error opening block database' };
      const { res, chainTar } = await streamWithoutDetermZelnodes(failed);

      sinon.assert.calledWithExactly(res.status, 500);
      sinon.assert.notCalled(chainTar);
    });

    it('a chain whose fluxnode state is in its chainstate is refused in unsafe mode', async () => {
      const { res, chainTar, exportCall } = await streamWithoutDetermZelnodes({ error: null }, { unsafe: true });

      sinon.assert.calledWithExactly(res.status, 422);
      expect(res.statusMessage).to.include('safe mode only');
      expect(exportCall).to.equal(undefined);
      sinon.assert.notCalled(chainTar);
    });

    it('a determ_zelnodes that is not fluxd\'s own directory refuses the stream', async () => {
      delete process.env.FLUXOS_API_SOCKET;
      const layout = await fluxdLayout(['chainstate', 'blocks']);
      try {
        await fs.symlink(os.tmpdir(), path.join(layout.realChain, 'determ_zelnodes'));
        sinon.stub(daemonServiceUtils, 'fluxdDataDir').returns('/home/flux/.flux');
        const readFluxdDirs = sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves(null);
        await fluxService.streamChainPreparation(preparationRequest(), generateResponse());
        readFluxdDirs.resolves(layout.published);
        fsPromisesStubs.stat = sinon.stub().callsFake((p) => fs.stat(p));
        const chainTar = sinon.stub(fluxdFiles, 'chainTar').throws(new Error('stop here'));
        const res = generateResponse();

        await fluxService.streamChain({ socket: { remoteAddress: '10.20.30.40' }, body: {} }, res);

        expect(res.statusMessage).to.equal('Unable to find chain');
        sinon.assert.calledWithExactly(res.status, 500);
        sinon.assert.notCalled(chainTar);
      } finally {
        await layout.remove();
      }
    });

    it('a stream with no preparation reads the chain where fluxd publishes it', async () => {
      const layout = await fluxdLayout();
      try {
        sinon.stub(fluxdCredentials, 'readFluxdDirs').resolves(layout.published);
        fsPromisesStubs.stat = sinon.stub().callsFake((p) => fs.stat(p));
        const res = generateResponse();

        await fluxService.streamChain({ socket: { remoteAddress: '10.20.30.40' }, body: { unsafe: true, compress: true } }, res);

        expect(res.statusMessage).to.equal('Unable to compress blockchain in unsafe mode, it will corrupt new db.');
      } finally {
        await layout.remove();
      }
    });

    it('off ArcaneOS the preparation stops the pm2 watchdog and zelcash', async () => {
      const res = generateResponse();
      await fluxService.streamChainPreparation(preparationRequest(), res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
      sinon.assert.calledWith(runCommandStub, 'pm2', sinon.match({ params: ['stop', 'watchdog'] }));
      sinon.assert.calledWith(runCommandStub, 'systemctl', sinon.match({ runAsRoot: true, params: ['stop', 'zelcash.service'] }));
    });
  });
});
