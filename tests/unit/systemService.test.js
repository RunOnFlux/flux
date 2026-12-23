const chai = require('chai');
const sinon = require('sinon');
const { spawnSync } = require('node:child_process');
const proxyquire = require('proxyquire').noCallThru();

const { expect } = chai;

const config = require('config');

const fs = require('node:fs/promises');
const axios = require('axios');

const log = require('../../ZelBack/src/lib/log');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');

const systemService = require('../../ZelBack/src/services/systemService');

// dpkg --compare-versions for the plain x.y.z versions the syncthing tests use:
// exit 0 when the comparison holds, 1 when it does not.
function fakeDpkgCompare({ params: [, version, , minimum] }) {
  if (serviceHelper.semverAtLeast(version, minimum)) return { error: null, stdout: '' };
  return { error: Object.assign(new Error('dpkg exited 1'), { code: 1 }), stdout: '' };
}
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');

// Asks dpkg how it compares versions, which the code under test must agree with.
require('./realCommands').runsPrograms(__filename, ['dpkg']);

describe('system Services tests', () => {
  describe('apt queue construction', () => {
    // The queue is built COMPLETE and LATE. Complete because one that arrives
    // without its worker silently accepts work it cannot run; late because
    // importing a module should not start anything - an Arcane node never queues
    // apt work, and a test or script reaching in for one unrelated function
    // should not acquire a worker it never asked for.
    function loadWithSpy() {
      const instance = {
        on: sinon.stub(), push: sinon.stub(), resume: sinon.stub(), clear: sinon.stub(),
      };
      const FifoQueue = sinon.stub().returns(instance);
      const service = proxyquire('../../ZelBack/src/services/systemService', {
        './utils/fifoQueue': { FifoQueue },
      });
      return { service, FifoQueue, instance };
    }

    it('builds nothing merely because the module was imported', () => {
      const { FifoQueue } = loadWithSpy();

      sinon.assert.notCalled(FifoQueue);
    });

    it('builds it complete on first use, and only once', () => {
      const { service, FifoQueue, instance } = loadWithSpy();

      const first = service.getQueue();
      const second = service.getQueue();

      sinon.assert.calledOnce(FifoQueue);
      expect(first).to.equal(second);
      // the worker arrives WITH it, never bolted on afterwards
      expect(FifoQueue.firstCall.args[0].worker).to.be.a('function');
      sinon.assert.calledWith(instance.on, 'failed');
      sinon.assert.calledWith(instance.on, 'abandoned');
    });
  });

  // The branch that installs a package the system does not have at all. Its
  // return value IS the contract - upgradePackage answers whether the install
  // FAILED, and this branch used to discard that and report the install either
  // way, so an apt-get that could not find the package read back the same as one
  // that installed it. The queue is stubbed rather than driven: a real failure
  // walks five retries a minute apart, which is not what is under test here.
  describe('dpkgFrontendLocked tests', () => {
    // /var/lib/dpkg/lock-frontend: device 8:2, inode 114071576.
    const lockFile = { dev: 0x802n, ino: 114071576n };
    const held = '14: POSIX  ADVISORY  WRITE 2132266 08:02:114071576 0 EOF\n';
    let statStub;
    let readFileStub;

    beforeEach(() => {
      statStub = sinon.stub(fs, 'stat').withArgs('/var/lib/dpkg/lock-frontend', { bigint: true }).resolves(lockFile);
      readFileStub = sinon.stub(fs, 'readFile');
      sinon.stub(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    const lockTable = (table) => readFileStub.withArgs('/proc/locks', 'utf-8').resolves(table);

    it('answers true when a process holds a lock on the lock file', async () => {
      lockTable(`1: FLOCK  ADVISORY  WRITE 9 00:19:1234 0 EOF\n${held}`);

      expect(await systemService.dpkgFrontendLocked()).to.equal(true);
    });

    it('answers false when no lock is held on the lock file', async () => {
      lockTable('1: FLOCK  ADVISORY  WRITE 9 00:19:1234 0 EOF\n');

      expect(await systemService.dpkgFrontendLocked()).to.equal(false);
    });

    it('answers false for an empty lock table', async () => {
      lockTable('');

      expect(await systemService.dpkgFrontendLocked()).to.equal(false);
    });

    it('answers true for a lock on the lock file\'s inode whatever device the table names, as btrfs and ZFS report another', async () => {
      lockTable('14: POSIX  ADVISORY  WRITE 2132266 00:2f:114071576 0 EOF\n');

      expect(await systemService.dpkgFrontendLocked()).to.equal(true);
    });

    it('answers false for a lock on an inode that only begins or ends with the lock file\'s', async () => {
      lockTable('14: POSIX  ADVISORY  WRITE 2132266 08:02:1140715760 0 EOF\n15: POSIX  ADVISORY  WRITE 9 08:02:4114071576 0 EOF\n');

      expect(await systemService.dpkgFrontendLocked()).to.equal(false);
    });

    it('matches only the file field, not a process id equal to the inode', async () => {
      lockTable('14: POSIX  ADVISORY  WRITE 114071576 08:02:99 0 EOF\n');

      expect(await systemService.dpkgFrontendLocked()).to.equal(false);
    });

    it('answers false when there is no lock file, as on a host without dpkg', async () => {
      statStub.rejects(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      expect(await systemService.dpkgFrontendLocked()).to.equal(false);
      sinon.assert.notCalled(readFileStub);
    });

    it('answers true, and logs, when the lock table cannot be read', async () => {
      readFileStub.withArgs('/proc/locks', 'utf-8').rejects(new Error('EACCES'));

      expect(await systemService.dpkgFrontendLocked()).to.equal(true);
      sinon.assert.calledOnce(log.error);
    });
  });

  describe('packageVersionAtLeast tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('asks dpkg whether the version is at least the minimum, as the node\'s user', async () => {
      const runCommand = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null, stdout: '' });

      expect(await systemService.packageVersionAtLeast('1:2.4.1-1ubuntu2', '2.4.1')).to.equal(true);

      sinon.assert.calledOnceWithExactly(runCommand, 'dpkg', { logError: false, params: ['--compare-versions', '1:2.4.1-1ubuntu2', 'ge', '2.4.1'] });
    });

    it('answers false when dpkg says the version is below the minimum, and logs nothing', async () => {
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: Object.assign(new Error('exit 1'), { code: 1 }), stdout: '' });
      const logged = sinon.stub(log, 'error');

      expect(await systemService.packageVersionAtLeast('1.27.6', '2.0.10')).to.equal(false);
      sinon.assert.notCalled(logged);
    });

    it('answers false, and logs it, when dpkg cannot compare them', async () => {
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: Object.assign(new Error('bad syntax'), { code: 2 }), stdout: '' });
      const logged = sinon.stub(log, 'error');

      expect(await systemService.packageVersionAtLeast('2.0.10', 'not a version!')).to.equal(false);
      sinon.assert.calledOnce(logged);
    });

    describe('against dpkg itself', () => {
      before(function requireDpkg() {
        // CI runs on Ubuntu, which has dpkg; a host without it has no dpkg ordering to check.
        if (spawnSync('dpkg', ['--version']).error) this.skip();
      });

      // [version, minimum, at least], by Debian policy's ordering: epoch, then the
      // upstream version, then the revision; digits compare as numbers, letters
      // sort before non-letters, and ~ sorts before anything, even the end.
      [
        ['2.0.10', '2.0.10', true],
        ['2.0.11', '2.0.10', true],
        ['2.0.9', '2.0.10', false],
        ['2.10.0', '2.9.0', true],
        ['2.0.10~rc1', '2.0.10', false],
        ['2.0.10', '2.0.10~rc1', true],
        ['2.0.10~rc1', '2.0.10~rc2', false],
        ['2.0.10~', '2.0.10~~', true],
        ['2.0.10-1', '2.0.10', true],
        ['2.0.10', '2.0.10-1', false],
        ['2.0.10-2', '2.0.10-10', false],
        ['1:1.0', '2.0', true],
        ['2.0', '1:1.0', false],
        ['0:2.0', '2.0', true],
        ['1.218-4ubuntu1', '1.187', true],
        ['1.187-1', '1.218', false],
        ['20230311ubuntu0.22.04.1', '20230311', true],
        ['20230310', '20230311', false],
        ['2.0.10+dfsg1', '2.0.10', true],
        ['1.27.6', '2.0.0', false],
        ['1.27.6', '2.0.10', false],
        ['2.0.0', '2.0.0', true],
        ['5:28.1.1-1~ubuntu.22.04~jammy', '5:28.1.1-1', false],
        ['5:28.1.1-1~ubuntu.22.04~jammy', '28.1.1', true],
        ['1.0a', '1.0', true],
        ['1.0', '1.0a', false],
        ['1.0+', '1.0', true],
        ['1.0.', '1.0', true],
        ['2.0.10', 'not a version!', false],
        ['2.0.10', '1:', false],
        ['', '1.0', false],
      ].forEach(([version, minimum, atLeast]) => {
        it(`answers ${atLeast} for ${JSON.stringify(version)} at least ${JSON.stringify(minimum)}`, async () => {
          sinon.stub(log, 'error');
          expect(await systemService.packageVersionAtLeast(version, minimum)).to.equal(atLeast);
        });
      });
    });
  });

  describe('getPackageVersion tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    [
      ["'1:2.4.1-1ubuntu2|install ok installed'", '1:2.4.1-1ubuntu2'],
      ["'1.218-4ubuntu1|install ok installed'", '1.218-4ubuntu1'],
      ["'20230311ubuntu0.22.04.1|install ok installed'", '20230311ubuntu0.22.04.1'],
      ["'2.0.10|install ok installed'", '2.0.10'],
      ["'2.0.10|deinstall ok config-files'", ''],
      ["'2.0.10'", ''],
      ['', ''],
    ].forEach(([stdout, version]) => {
      it(`reads ${JSON.stringify(stdout)} as ${JSON.stringify(version)}`, async () => {
        sinon.stub(serviceHelper, 'runCommand').resolves({ error: null, stdout });

        expect(await systemService.getPackageVersion('syncthing')).to.equal(version);
      });
    });

    it('answers empty when dpkg-query fails', async () => {
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: new Error('no packages found'), stdout: '' });

      expect(await systemService.getPackageVersion('syncthing')).to.equal('');
    });
  });

  describe('ensurePackageVersion tests', () => {
    function loadWithInstallResult(installError) {
      const instance = {
        on: sinon.stub(), push: sinon.stub(), resume: sinon.stub(), clear: sinon.stub(),
      };
      instance.push
        .withArgs(sinon.match({ commandOptions: sinon.match({ command: 'install' }) }), true)
        .resolves({ error: installError });
      instance.push.resolves({ error: null });
      const FifoQueue = sinon.stub().returns(instance);
      return proxyquire('../../ZelBack/src/services/systemService', {
        './utils/fifoQueue': { FifoQueue },
      });
    }

    beforeEach(() => {
      // dpkg-query answers empty, so the package is absent and the install runs
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: null, stdout: '' });
      sinon.stub(log, 'info');
      sinon.stub(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('reports an install apt could not perform as not installed', async () => {
      const service = loadWithInstallResult(new Error('E: Unable to locate package netcat-openbsd'));

      const installed = await service.ensurePackageVersion('netcat-openbsd', '1.187');

      expect(installed).to.equal(false);
    });

    it('reports an install that succeeded as installed', async () => {
      const service = loadWithInstallResult(null);

      const installed = await service.ensurePackageVersion('netcat-openbsd', '1.187');

      expect(installed).to.equal(true);
    });
  });

  describe('get last cache time update tests', () => {
    let statStub;
    let stubFake;

    beforeEach(() => {
      statStub = sinon.stub(fs, 'stat');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return 0 if neither cache path exists', async () => {
      statStub.rejects(new Error('No file'));

      const res = await systemService.cacheUpdateTime();

      expect(res).to.equal(0);
    });

    it('should return mtime of update-success-stamp if it exists', async () => {
      const testTime = 1713858779721.123;

      stubFake = sinon.fake(async (path) => {
        if (path === '/var/lib/apt/periodic/update-success-stamp') {
          return { mtimeMs: testTime };
        }
        throw new Error('Test Error here');
      });
      statStub.callsFake(stubFake);

      const res = await systemService.cacheUpdateTime();

      expect(res).to.equal(testTime);
    });

    it('should return mtime of lists if stamp does not exist and lists does', async () => {
      const testTime = 1713858779721.123;

      stubFake = sinon.fake(async (path) => {
        if (path === '/var/lib/apt/periodic/update-success-stamp') {
          throw new Error('Test Error here');
        }
        return { mtimeMs: testTime };
      });
      statStub.callsFake(stubFake);

      const res = await systemService.cacheUpdateTime();

      expect(res).to.equal(testTime);
    });
  });

  describe('updateAptCache tests', () => {
    let statStub;
    let runCmdStub;

    beforeEach(() => {
      statStub = sinon.stub(fs, 'stat');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
      systemService.getQueue().clear();
    });

    it('should skip updating if last update was within 24 hours', async () => {
      const now = 1713858779721;

      sinon.useFakeTimers({
        now,
      });

      // 10 seconds ago
      statStub.resolves({ mtimeMs: now - 10000 });

      const cacheUpdateError = await systemService.updateAptCache();

      expect(cacheUpdateError).to.equal(false);
      sinon.assert.notCalled(runCmdStub);
    });

    it('should update cache if last update was over 24 hours ago', async () => {
      const now = 1713858779721;
      const oneDay = 86400 * 1000;

      runCmdStub.resolves({ error: null });

      sinon.useFakeTimers({
        now,
      });

      // 2 days ago
      statStub.resolves({ mtimeMs: now - oneDay * 2 });

      const cacheUpdateError = await systemService.updateAptCache();

      expect(cacheUpdateError).to.equal(false);
      sinon.assert.calledOnceWithExactly(runCmdStub, 'env', { runAsRoot: true, params: ['DEBIAN_FRONTEND=noninteractive', 'apt-get', '-y', '--no-install-recommends', '-o', 'DPkg::Lock::Timeout=180', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', 'update'] });
    });
  });

  describe('updateSyncthing tests', () => {
    let statStub;
    let runCmdStub;

    beforeEach(() => {
      statStub = sinon.stub(fs, 'stat');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
      systemService.getQueue().clear();
    });

    it('should upgrade syncthing', async () => {
      // it checks for version first with dpkg, check that
      const now = 1713858779721;
      const oneDay = 86400 * 1000;

      runCmdStub.resolves({ error: null });

      sinon.useFakeTimers({
        now,
      });

      // 2 days ago
      statStub.resolves({ mtimeMs: now - oneDay * 2 });

      const error = await systemService.upgradePackage('syncthing');

      expect(error).to.equal(false);
      sinon.assert.calledWithExactly(runCmdStub, 'env', {
        runAsRoot: true,
        params: [
          'DEBIAN_FRONTEND=noninteractive', 'apt-get', '-y', '--no-install-recommends',
          '-o', 'DPkg::Lock::Timeout=180',
          '-o', 'Dpkg::Options::=--force-confdef',
          '-o', 'Dpkg::Options::=--force-confold',
          'install', 'syncthing',
        ],
      });
    });
  });

  describe('monitorSyncthingPackage tests', () => {
    let statStub;
    let runCmdStub;
    let logSpy;

    beforeEach(() => {
      systemService.resetTimers();
      statStub = sinon.stub(fs, 'stat');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
      logSpy = sinon.spy(log, 'info');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should use stats.runonflux.io over local minimum version', async () => {
      const statsEndpoint = 'https://stats.runonflux.io/getmodulesminimumversions';
      const statsVersion = '1.27.3';

      const axiosRes = { data: { status: 'success', data: { syncthing: statsVersion } } };

      const axiosStub = sinon.stub(axios, 'get').resolves(axiosRes);

      // for aptSource
      statStub.resolves(true);

      runCmdStub.resolves({ error: null, stdout: statsVersion });

      await systemService.monitorSyncthingPackage();

      sinon.assert.calledOnceWithExactly(axiosStub, statsEndpoint, { timeout: 10000 });
      sinon.assert.calledWith(logSpy, `Checking package syncthing is updated to version ${statsVersion}`);
    });

    it('should fallback to local syncthing version if there is an axios error', async () => {
      const statsEndpoint = 'https://stats.runonflux.io/getmodulesminimumversions';
      const localVersion = config.minimumSyncthingAllowedVersion;

      const axiosStub = sinon.stub(axios, 'get').rejects(new Error('Simulated Axios error'));

      // for aptSource
      statStub.resolves(true);

      runCmdStub.resolves({ error: null, stdout: localVersion });

      await systemService.monitorSyncthingPackage();

      sinon.assert.calledOnceWithExactly(axiosStub, statsEndpoint, { timeout: 10000 });
      sinon.assert.calledWith(logSpy, `Checking package syncthing is updated to version ${localVersion}`);
    });

    it('should fallback to local syncthing version if there is a fluxstats error', async () => {
      const statsEndpoint = 'https://stats.runonflux.io/getmodulesminimumversions';
      const localVersion = config.minimumSyncthingAllowedVersion;

      const axiosStub = sinon.stub(axios, 'get').resolves({ data: { status: 'error', data: { code: 123, error: 'Test error', message: 'Broken' } } });

      // for aptSource
      statStub.resolves(true);

      runCmdStub.resolves({ error: null, stdout: localVersion });

      await systemService.monitorSyncthingPackage();

      sinon.assert.calledOnceWithExactly(axiosStub, statsEndpoint, { timeout: 10000 });
      sinon.assert.calledWith(logSpy, `Checking package syncthing is updated to version ${localVersion}`);
    });

    it('should fallback to local syncthing version if fluxstats syncthing response is empty', async () => {
      const statsEndpoint = 'https://stats.runonflux.io/getmodulesminimumversions';
      const localVersion = config.minimumSyncthingAllowedVersion;

      const axiosStub = sinon.stub(axios, 'get').resolves({ data: { status: 'success', data: { syncthing: null } } });

      // for aptSource
      statStub.resolves(true);

      runCmdStub.resolves({ error: null, stdout: localVersion });

      await systemService.monitorSyncthingPackage();

      sinon.assert.calledOnceWithExactly(axiosStub, statsEndpoint, { timeout: 10000 });
      sinon.assert.calledWith(logSpy, `Checking package syncthing is updated to version ${localVersion}`);
    });

    it('should upgrade syncthing immediately if on lower version', async () => {
      const now = 1713858779721;

      const statsVersion = '2.2.2';

      const axiosRes = { data: { status: 'success', data: { syncthing: statsVersion } } };

      sinon.stub(axios, 'get').resolves(axiosRes);

      const cmdRunner = sinon.fake((cmd, options) => {
        if (cmd === 'dpkg-query') return { error: null, stdout: '1.27.3:install ok installed' };
        if (cmd === 'dpkg') return fakeDpkgCompare(options);
        if (cmd === 'env') return { error: null };
        return null;
      });

      runCmdStub.callsFake(cmdRunner);

      // don't update apt cache
      statStub.resolves({ mtimeMs: now });

      sinon.useFakeTimers({
        now,
      });

      await systemService.monitorSyncthingPackage();

      sinon.assert.calledWithExactly(runCmdStub, 'env', {
        runAsRoot: true,
        params: [
          'DEBIAN_FRONTEND=noninteractive', 'apt-get', '-y', '--no-install-recommends',
          '-o', 'DPkg::Lock::Timeout=180',
          '-o', 'Dpkg::Options::=--force-confdef',
          '-o', 'Dpkg::Options::=--force-confold',
          'install', 'syncthing',
        ],
      });
    });

    it('should upgrade syncthing immediately if correct version present but uninstalled', async () => {
      const now = 1713858779721;

      const statsVersion = '2.2.2';

      const axiosRes = { data: { status: 'success', data: { syncthing: statsVersion } } };

      sinon.stub(axios, 'get').resolves(axiosRes);

      const cmdRunner = sinon.fake((cmd, options) => {
        if (cmd === 'dpkg-query') return { error: null, stdout: '2.2.2:deinstall ok config-files' };
        if (cmd === 'dpkg') return fakeDpkgCompare(options);
        if (cmd === 'env') return { error: null };
        return null;
      });

      runCmdStub.callsFake(cmdRunner);

      // don't update apt cache
      statStub.resolves({ mtimeMs: now });

      sinon.useFakeTimers({
        now,
      });

      await systemService.monitorSyncthingPackage();

      sinon.assert.calledWithExactly(runCmdStub, 'env', {
        runAsRoot: true,
        params: [
          'DEBIAN_FRONTEND=noninteractive', 'apt-get', '-y', '--no-install-recommends',
          '-o', 'DPkg::Lock::Timeout=180',
          '-o', 'Dpkg::Options::=--force-confdef',
          '-o', 'Dpkg::Options::=--force-confold',
          'install', 'syncthing',
        ],
      });
    });

    it('creates the missing apt source before the sources update can give up', async () => {
      // The node this exists for: syncthing 1.x installed and no
      // /etc/apt/sources.list.d/syncthing.list at all - a key fetch failed in
      // some earlier pass, or syncthing came from Ubuntu's archive. The
      // sources rewrite cannot read a file that does not exist, and its
      // failure must not stand between this node and the file being created:
      // that ordering leaves the node warning once a day, forever.
      const now = 1713858779721;
      const statsVersion = '2.2.2';

      sinon.stub(axios, 'get').callsFake(async (url) => {
        if (url.includes('stats.runonflux.io')) {
          return { data: { status: 'success', data: { syncthing: statsVersion } } };
        }
        return { data: Buffer.from('fake-keyring') };
      });

      const cmdRunner = sinon.fake((cmd, options) => {
        if (cmd === 'dpkg-query') return { error: null, stdout: "'1.19.2|install ok installed'" };
        if (cmd === 'dpkg') return fakeDpkgCompare(options);
        if (cmd === 'cat') return { error: null, stdout: '' };
        return { error: null, stdout: '' };
      });
      runCmdStub.callsFake(cmdRunner);

      statStub.withArgs('/etc/apt/sources.list.d/syncthing.list').rejects(new Error('ENOENT'));
      statStub.resolves({ mtimeMs: now });
      sinon.stub(fs, 'access').resolves();
      const writeFileStub = sinon.stub(fs, 'writeFile').resolves();

      sinon.useFakeTimers({ now });

      await systemService.monitorSyncthingPackage();

      sinon.assert.calledWith(writeFileStub, '/etc/apt/sources.list.d/syncthing.list', sinon.match('stable-v2'));
    });

    it('should not call upgradeSyncthing if on correct version', async () => {
      const now = 1713858779721;

      const statsVersion = '2.2.2';
      const dpgkVersion = '2.2.2|install ok installed';

      const axiosRes = { data: { status: 'success', data: { syncthing: statsVersion } } };

      sinon.stub(axios, 'get').resolves(axiosRes);

      const cmdRunner = sinon.fake((cmd, options) => {
        if (cmd === 'dpkg-query') return { error: null, stdout: dpgkVersion };
        if (cmd === 'dpkg') return fakeDpkgCompare(options);
        if (cmd === 'apt-get') return { error: null };
        return null;
      });

      runCmdStub.callsFake(cmdRunner);

      // don't update apt cache
      statStub.resolves({ mtimeMs: now });

      sinon.useFakeTimers({
        now,
      });

      await systemService.monitorSyncthingPackage();
      // monitorSyncthingPackage calls getPackageVersion once (optimized):
      // The current version is fetched once and passed to ensurePackageVersion
      sinon.assert.calledOnce(runCmdStub.withArgs('dpkg-query'));
      sinon.assert.calledWith(runCmdStub, 'dpkg', sinon.match({ params: ['--compare-versions', '2.2.2', 'ge', '2.2.2'] }));
      sinon.assert.neverCalledWith(runCmdStub, 'env');
    });
  });

  describe('monitorAptCache tests', () => {
    let runCmdStub;
    let errorSpy;

    beforeEach(() => {
      systemService.resetTimers();
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
      errorSpy = sinon.spy(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
      systemService.getQueue().clear();
      systemService.resetTimers();
    });

    after(() => {
      systemService.getQueue().worker = systemService.aptRunner;
    });

    it('should resume halted queue if the error was for apt-get update', async () => {
      const event = { options: { command: 'update', params: [] }, error: new Error('Lock error') };

      let count = 0;

      const worker = () => { count += 1; };

      const queue = systemService.getQueue();

      queue.halted = true;
      queue.worker = worker;
      queue.push('42');

      expect(count).to.equal(0);

      await systemService.monitorAptCache(event);

      expect(queue.halted).to.equal(false);
      expect(count).to.equal(1);
    });

    it('should retry 3 times with a 10 minute wait between retries if unable to get a lock', async () => {
      const clock = sinon.useFakeTimers();

      let checkCount = 0;

      const lockError = new Error('No lock: /var/lib/dpkg/lock-frontend');
      const event = { options: { command: 'install', params: ['syncthing'] }, error: lockError };

      const cmdRunner = sinon.fake((cmd, opts) => {
        // apt-get check
        if (cmd === 'apt-get' && opts.params.includes('check')) {
          checkCount += 1;
          return { error: lockError };
        }
        if (cmd === 'fuser') return { error: null };
        if (cmd === 'dpkg') return { error: null };
        if (cmd === 'apt-get') return { error: null }; // install --fix-broken
        return null;
      });

      runCmdStub.callsFake(cmdRunner);

      const promise = systemService.monitorAptCache(event);

      expect(checkCount).to.equal(0);
      await clock.tickAsync(10 * 60 * 1000);
      expect(checkCount).to.equal(1);
      await clock.tickAsync(10 * 60 * 1000);
      expect(checkCount).to.equal(2);
      await clock.tickAsync(10 * 60 * 1000);
      // extra call to check after reconfigure
      expect(checkCount).to.equal(4);

      await promise;
      expect(checkCount).to.equal(4);
      sinon.assert.calledOnceWithExactly(errorSpy, 'Unable to run apt-get command(s), clearing the queue and resetting state.');
    });

    it('should SIGTERM, then SIGKILL any processes holding the locks after 30 minutes', async () => {
      const clock = sinon.useFakeTimers();

      let checkCount = 0;

      const lockError = new Error('No lock: /var/lib/dpkg/lock-frontend');
      const event = { options: { command: 'install', params: ['syncthing'] }, error: lockError };

      const cmdRunner = sinon.fake((cmd, opts) => {
        // apt-get check
        if (cmd === 'apt-get' && opts.params.includes('check')) {
          checkCount += 1;
          if (checkCount === 4) return { error: null };
          return { error: lockError };
        }
        if (cmd === 'dpkg') return { error: null };
        if (cmd === 'fuser' && opts.params[1] === '-TERM') return { error: new Error('Unable to kill processes') };
        if (cmd === 'fuser' && opts.params[1] === '-KILL') return { error: null };
        if (cmd === 'apt-get' && opts.params.includes('install')) return { error: null };
        return null;
      });

      runCmdStub.callsFake(cmdRunner);

      const promise = systemService.monitorAptCache(event);

      expect(checkCount).to.equal(0);
      await clock.tickAsync(10 * 60 * 1000);
      expect(checkCount).to.equal(1);
      await clock.tickAsync(10 * 60 * 1000);
      expect(checkCount).to.equal(2);
      await clock.tickAsync(10 * 60 * 1000);
      // extra call to check after reconfigure
      expect(checkCount).to.equal(4);

      await promise;
      expect(checkCount).to.equal(4);
      sinon.assert.calledWith(runCmdStub, 'fuser', { runAsRoot: true, timeout: 10000, params: ['-k', '-TERM', '/var/lib/dpkg/lock', '/var/lib/dpkg/lock-frontend'] });
      sinon.assert.calledWith(runCmdStub, 'fuser', { runAsRoot: true, timeout: 10000, params: ['-k', '-KILL', '/var/lib/dpkg/lock', '/var/lib/dpkg/lock-frontend'] });
      sinon.assert.notCalled(errorSpy);
    });

    it('should resume if there is a lock error and it clears', async () => {
      const clock = sinon.useFakeTimers();
      let checkCount = 0;
      let workCount = 0;

      const worker = () => { workCount += 1; };

      const queue = systemService.getQueue();

      queue.halted = true;
      queue.worker = worker;
      queue.push('42');

      expect(workCount).to.equal(0);

      const lockError = new Error('No lock: /var/lib/dpkg/lock-frontend');
      const event = { options: { command: 'install', params: ['syncthing'] }, error: lockError };

      const cmdRunner = sinon.fake((cmd) => {
        // apt-get check
        if (cmd === 'apt-get') {
          checkCount += 1;
          if (checkCount === 1) return { error: lockError };
          return { error: null };
        }
        return null;
      });

      runCmdStub.callsFake(cmdRunner);

      const promise = systemService.monitorAptCache(event);

      expect(checkCount).to.equal(0);
      await clock.tickAsync(10 * 60 * 1000);
      expect(checkCount).to.equal(1);
      await clock.tickAsync(10 * 60 * 1000);
      expect(checkCount).to.equal(2);

      await promise;
      expect(checkCount).to.equal(2);
      expect(workCount).to.equal(1);

      sinon.assert.notCalled(errorSpy);
    });

    it('should run dpkg configure if there is a non Lock error after a lock error', async () => {
      const clock = sinon.useFakeTimers();

      let dpkgCount = 0;

      const lockError = new Error('No lock: /var/lib/dpkg/lock-frontend');
      const event = { options: { command: 'install', params: ['syncthing'] }, error: lockError };

      const cmdRunner = sinon.fake((cmd) => {
        // apt-get check
        if (cmd === 'apt-get') return { error: new Error('Some other error') };
        if (cmd === 'dpkg') {
          dpkgCount += 1;
          return { error: null };
        }
        return null;
      });

      runCmdStub.callsFake(cmdRunner);

      const promise = systemService.monitorAptCache(event);
      await clock.tickAsync(10 * 60 * 1000);
      await promise;
      expect(dpkgCount).to.equal(1);
    });

    it('should resume if there is a non lock error and it clears after running dpkg configure', async () => {
      let workCount = 0;

      const worker = () => { workCount += 1; };

      const queue = systemService.getQueue();

      queue.halted = true;
      queue.worker = worker;
      queue.push('42');

      expect(workCount).to.equal(0);

      const nonLockError = new Error('Some other error');
      const event = { options: { command: 'install', params: ['syncthing'] }, error: nonLockError };

      const cmdRunner = sinon.fake((cmd) => {
        // apt-get check
        if (cmd === 'apt-get') return { error: null };
        return null;
      });

      runCmdStub.callsFake(cmdRunner);

      await systemService.monitorAptCache(event);

      sinon.assert.notCalled(errorSpy);
      expect(workCount).to.equal(1);
    });

    it('should clear the queue and reset state if there is an unrecoverable error', async () => {
      let workCount = 0;

      const worker = () => { workCount += 1; };

      const queue = systemService.getQueue();

      queue.halted = true;
      queue.worker = worker;
      queue.push('42');

      expect(workCount).to.equal(0);

      const nonLockError = new Error('Some other error');
      const event = { options: { command: 'install', params: ['syncthing'] }, error: nonLockError };

      const cmdRunner = sinon.fake((cmd) => {
        // apt-get check
        if (cmd === 'apt-get') return { error: nonLockError };
        if (cmd === 'dpkg') return { error: null };
        return null;
      });

      runCmdStub.callsFake(cmdRunner);

      await systemService.monitorAptCache(event);

      sinon.assert.calledOnceWithExactly(errorSpy, 'Unable to run apt-get command(s), clearing the queue and resetting state.');
      expect(workCount).to.equal(0);
      expect(queue.workAvailable).to.equal(false);
      expect(queue.halted).to.equal(false);
    });
  });

  describe('addSyncthingRepository tests', () => {
    let statStub;
    let runCmdStub;
    let axiosStub;
    let accessStub;
    let writeStub;

    beforeEach(() => {
      systemService.resetTimers();
      statStub = sinon.stub(fs, 'stat');
      accessStub = sinon.stub(fs, 'access');
      writeStub = sinon.stub(fs, 'writeFile');
      axiosStub = sinon.stub(axios, 'get');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should bail out if the source already exists', async () => {
      // for aptSource
      statStub.resolves(true);

      await systemService.addSyncthingRepository();

      sinon.assert.calledOnceWithExactly(statStub, '/etc/apt/sources.list.d/syncthing.list');
      sinon.assert.notCalled(axiosStub);
      sinon.assert.notCalled(runCmdStub);
    });

    it('should fetch and install keyfile in keyring', async () => {
      const expectedPath = '/usr/share/keyrings/syncthing-archive-keyring.gpg';
      // for aptSource - means we need to install
      statStub.resolves(false);

      const axiosRes = { data: 'Binary Data Blob' };
      axiosStub.resolves(axiosRes);

      // can access /usr/share/keyrings
      accessStub.resolves(null);

      // no write error
      writeStub.resolves(null);

      // can update cache
      runCmdStub.resolves({ error: false });

      await systemService.addSyncthingRepository();

      sinon.assert.calledWithExactly(statStub, '/etc/apt/sources.list.d/syncthing.list');
      sinon.assert.calledOnceWithExactly(axiosStub, 'https://syncthing.net/release-key.gpg', { responseType: 'arraybuffer', timeout: 10000 });
      sinon.assert.calledWithExactly(accessStub, '/usr/share/keyrings', 6);
      sinon.assert.calledWithExactly(writeStub, expectedPath, Buffer.from(axiosRes.data, 'binary'));
    });

    it('should retry fetching keyring file is there is an axios error', async () => {
      const clock = sinon.useFakeTimers();

      const expectedPath = '/usr/share/keyrings/syncthing-archive-keyring.gpg';

      // for aptSource - means we need to install
      statStub.resolves(false);

      let calls = 0;

      const axiosRes = { data: 'Binary Data Blob' };
      const axiosFake = sinon.fake(async () => {
        calls += 1;
        if (calls === 1) {
          return Promise.reject(new Error('Axios Error'));
        }
        return axiosRes;
      });
      axiosStub.callsFake(axiosFake);

      // can access /usr/share/keyrings
      accessStub.resolves(null);

      // no write error
      writeStub.resolves(null);

      // can update cache
      runCmdStub.resolves({ error: false });

      const promise = systemService.addSyncthingRepository();

      await clock.tickAsync(30000);

      await promise;

      sinon.assert.calledWithExactly(statStub, '/etc/apt/sources.list.d/syncthing.list');
      sinon.assert.calledWithExactly(axiosStub, 'https://syncthing.net/release-key.gpg', { responseType: 'arraybuffer', timeout: 10000 });
      expect(calls).to.equal(2);
      sinon.assert.calledWithExactly(accessStub, '/usr/share/keyrings', 6);
      sinon.assert.calledWithExactly(writeStub, expectedPath, Buffer.from(axiosRes.data, 'binary'));
    });

    it('should not add apt source if there is a problem with keyfile', async () => {
      const clock = sinon.useFakeTimers();

      // for aptSource - means we need to install
      statStub.resolves(false);

      axiosStub.rejects('Test Axios Error');

      // can access /usr/share/keyrings
      accessStub.resolves(null);

      // no write error
      writeStub.resolves(null);

      // can update cache
      runCmdStub.resolves({ error: false });

      const promise = systemService.addSyncthingRepository();

      await clock.tickAsync(3 * 30000);
      await promise;

      sinon.assert.calledThrice(axiosStub);
      sinon.assert.notCalled(accessStub);
      sinon.assert.notCalled(writeStub);
    });

    it('should add apt source if keyfile was added', async () => {
      // for aptSource - means we need to install
      statStub.resolves(false);

      const axiosRes = { data: 'Binary Data Blob' };
      axiosStub.resolves(axiosRes);

      // can access /usr/share/keyrings
      accessStub.resolves(null);

      // no write error
      writeStub.resolves(null);

      // can update cache
      runCmdStub.resolves({ error: false });

      await systemService.addSyncthingRepository();

      sinon.assert.calledWithExactly(writeStub, '/etc/apt/sources.list.d/syncthing.list', 'deb [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable-v2\n');
    });

    it('should force update cache if source added, even if cache was just updated', async () => {
      const now = 1713858779721;
      const oneMinute = 60 * 1000;

      sinon.useFakeTimers({
        now,
      });

      const statFake = sinon.fake(async (cmd) => {
        if (cmd === '/etc/apt/sources.list.d/syncthing.list') return false;
        // 10 minutes ago
        return { mtimeMs: now - oneMinute * 10 };
      });

      statStub.callsFake(statFake);

      const axiosRes = { data: 'Binary Data Blob' };
      axiosStub.resolves(axiosRes);

      // can access /usr/share/keyrings
      accessStub.resolves(null);

      // no write error
      writeStub.resolves(null);

      // can update cache
      runCmdStub.resolves({ error: false });

      await systemService.addSyncthingRepository();

      sinon.assert.calledWithExactly(writeStub, '/etc/apt/sources.list.d/syncthing.list', 'deb [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable-v2\n');
      sinon.assert.calledWithExactly(runCmdStub, 'env', { runAsRoot: true, params: ['DEBIAN_FRONTEND=noninteractive', 'apt-get', '-y', '--no-install-recommends', '-o', 'DPkg::Lock::Timeout=180', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', 'update'] });
    });
  });
  describe('ensureFluxdRunDirectory tests', () => {
    const RULE = '/etc/tmpfiles.d/fluxd.conf';
    // FluxOS's own run directory, the account FluxOS runs as alone.
    const FLUXOS_RUN_RULE = 'd /run/fluxos 0700 1003 1004 -\n';
    let runCommandStub;
    let readFileStub;
    let writeFileStub;
    let errorStub;

    beforeEach(() => {
      sinon.stub(daemonServiceUtils, 'ensureConfigLoaded').resolves();
      sinon.stub(daemonServiceUtils, 'getFluxdDir').returns('/home/operator/.flux');
      sinon.stub(fs, 'stat').resolves({ uid: 1001, gid: 1002 });
      sinon.stub(process, 'getuid').returns(1003);
      sinon.stub(process, 'getgid').returns(1004);
      sinon.stub(process, 'env').value({ ...process.env, RUNTIME_DIRECTORY: '' });
      readFileStub = sinon.stub(fs, 'readFile').rejects(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      sinon.stub(fs, 'mkdtemp').resolves('/tmp/fluxd-tmpfiles-x');
      writeFileStub = sinon.stub(fs, 'writeFile').resolves();
      sinon.stub(fs, 'rm').resolves();
      runCommandStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
      errorStub = sinon.stub(log, 'error');
      sinon.stub(log, 'info');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('installs a rule owned by the owner of fluxd\'s data directory, and applies it', async () => {
      expect(await systemService.ensureFluxdRunDirectory()).to.equal(true);

      sinon.assert.calledWithExactly(fs.stat, '/home/operator/.flux');
      sinon.assert.calledOnceWithExactly(writeFileStub, '/tmp/fluxd-tmpfiles-x/fluxd.conf', `d /run/fluxd 0755 1001 1002 -\n${FLUXOS_RUN_RULE}`);
      expect(runCommandStub.args).to.deep.equal([
        ['install', { runAsRoot: true, params: ['-m', '0644', '-o', 'root', '-g', 'root', '/tmp/fluxd-tmpfiles-x/fluxd.conf', RULE] }],
        ['systemd-tmpfiles', { runAsRoot: true, params: ['--create', RULE] }],
      ]);
      sinon.assert.calledWith(fs.rm, '/tmp/fluxd-tmpfiles-x', { recursive: true, force: true });
      sinon.assert.notCalled(errorStub);
    });

    it('leaves a rule that is already right and applies it', async () => {
      readFileStub.resolves(`d /run/fluxd 0755 1001 1002 -\n${FLUXOS_RUN_RULE}`);

      expect(await systemService.ensureFluxdRunDirectory()).to.equal(true);

      sinon.assert.notCalled(writeFileStub);
      expect(runCommandStub.args).to.deep.equal([
        ['systemd-tmpfiles', { runAsRoot: true, params: ['--create', RULE] }],
      ]);
    });

    it('rewrites the rule when the data directory has a new owner', async () => {
      readFileStub.resolves(`d /run/fluxd 0755 1000 1000 -\n${FLUXOS_RUN_RULE}`);

      expect(await systemService.ensureFluxdRunDirectory()).to.equal(true);

      sinon.assert.calledOnceWithExactly(writeFileStub, '/tmp/fluxd-tmpfiles-x/fluxd.conf', `d /run/fluxd 0755 1001 1002 -\n${FLUXOS_RUN_RULE}`);
      expect(runCommandStub.args.map(([command]) => command)).to.deep.equal(['install', 'systemd-tmpfiles']);
    });

    it('applies nothing when the rule cannot be installed', async () => {
      runCommandStub.resolves({ error: new Error('sudo: a password is required') });

      expect(await systemService.ensureFluxdRunDirectory()).to.equal(false);

      sinon.assert.calledOnce(runCommandStub);
      sinon.assert.calledOnce(errorStub);
      sinon.assert.calledWith(fs.rm, '/tmp/fluxd-tmpfiles-x', { recursive: true, force: true });
    });

    it('reports a rule systemd-tmpfiles cannot apply', async () => {
      readFileStub.resolves(`d /run/fluxd 0755 1001 1002 -\n${FLUXOS_RUN_RULE}`);
      runCommandStub.resolves({ error: new Error('Failed to parse') });

      expect(await systemService.ensureFluxdRunDirectory()).to.equal(false);

      sinon.assert.calledOnce(errorStub);
    });

    it('does nothing while fluxd\'s data directory is unknown', async () => {
      daemonServiceUtils.getFluxdDir.returns(undefined);

      expect(await systemService.ensureFluxdRunDirectory()).to.equal(false);

      sinon.assert.notCalled(runCommandStub);
      sinon.assert.calledOnce(errorStub);
    });

    it('does not reject when the data directory cannot be read', async () => {
      fs.stat.rejects(new Error('ENOENT: no such file or directory'));

      expect(await systemService.ensureFluxdRunDirectory()).to.equal(false);

      sinon.assert.notCalled(runCommandStub);
      sinon.assert.calledOnce(errorStub);
    });
  });

  describe('monitorSystem tests', () => {
    let runCommandStub;

    beforeEach(() => {
      sinon.stub(daemonServiceUtils, 'ensureConfigLoaded').resolves();
      sinon.stub(daemonServiceUtils, 'getFluxdDir').returns('/home/operator/.flux');
      sinon.stub(fs, 'stat').resolves({ uid: 1001, gid: 1002 });
      sinon.stub(fs, 'readFile').rejects(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      sinon.stub(fs, 'mkdtemp').resolves('/tmp/fluxd-tmpfiles-x');
      sinon.stub(fs, 'writeFile').resolves();
      sinon.stub(fs, 'rm').resolves();
      sinon.stub(axios, 'get').resolves({ data: { data: {} } });
      sinon.stub(log, 'info');
      sinon.stub(log, 'error');
      // Every package installed and current, systemd-timesyncd already replaced by chrony.
      runCommandStub = sinon.stub(serviceHelper, 'runCommand').callsFake(async (command, { params = [] } = {}) => {
        if (command === 'dpkg-query') return { error: null, stdout: "'99.0.0|install ok installed'" };
        if (command === 'systemctl' && params[0] === 'is-active') return { error: new Error('inactive'), stdout: '' };
        return { error: null, stdout: '' };
      });
    });

    afterEach(() => {
      systemService.resetTimers();
      sinon.restore();
    });

    it('applies the /run/fluxd tmpfiles rule on a legacy node', async () => {
      await systemService.monitorSystem();

      sinon.assert.calledWith(runCommandStub, 'systemd-tmpfiles', { runAsRoot: true, params: ['--create', '/etc/tmpfiles.d/fluxd.conf'] });
    });

    it('does nothing on ArcaneOS, whose fluxd unit makes /run/fluxd', async () => {
      const saved = process.env.FLUXOS_PATH;
      process.env.FLUXOS_PATH = '/usr/lib/fluxos';
      let arcaneSystemService;
      try {
        arcaneSystemService = proxyquire('../../ZelBack/src/services/systemService', {});
      } finally {
        if (saved === undefined) delete process.env.FLUXOS_PATH;
        else process.env.FLUXOS_PATH = saved;
      }

      await arcaneSystemService.monitorSystem();

      sinon.assert.notCalled(runCommandStub);
    });
  });

  describe('enableFluxdZmq tests', () => {
    const endpoint = 'tcp://127.0.0.1:16123';
    const wanted = [
      'zmqpubhashblock',
      'zmqpubhashblockheight',
      'zmqpubchainreorg',
      'zmqpubfluxnodestatus',
      'zmqpubfluxnodelistdelta',
    ];
    const dropped = ['zmqpubhashtx', 'zmqpubrawblock', 'zmqpubrawtx', 'zmqpubsequence'];
    let fluxConf;
    let errorSpy;
    let configBackupStub;
    let configWriteStub;
    let readConfigStub;
    let runCommandStub;

    function holding(keys, at = endpoint) {
      return new Map(keys.map((key) => [key, at]));
    }

    beforeEach(async () => {
      fluxConf = holding(['zmqpubhashtx', 'zmqpubhashblock', 'zmqpubrawblock', 'zmqpubrawtx', 'zmqpubsequence']);
      errorSpy = sinon.spy(log, 'error');

      sinon.stub(fs, 'rm').resolves();
      sinon.stub(daemonServiceUtils, 'getFluxdDir').returns('/home/testuser/.flux');
      sinon.stub(daemonServiceUtils, 'getFluxdConfigPath').returns('/home/testuser/.flux/flux.conf');
      sinon.stub(daemonServiceUtils, 'getConfigValue').callsFake((key) => fluxConf.get(key));
      sinon.stub(daemonServiceUtils, 'setConfigValue').callsFake((key, value) => { fluxConf.set(key, value); });
      sinon.stub(daemonServiceUtils, 'deleteConfigValue').callsFake((key) => { fluxConf.delete(key); });
      readConfigStub = sinon.stub(daemonServiceUtils, 'readDaemonConfig').resolves();

      configWriteStub = sinon.stub(daemonServiceUtils, 'writeFluxdConfig').resolves();
      configBackupStub = sinon.stub(daemonServiceUtils, 'createBackupFluxdConfig').resolves();
      runCommandStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('leaves fluxd alone when flux.conf publishes the topics on the endpoint and nothing else', async () => {
      fluxConf = holding(wanted);

      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(true);
      sinon.assert.notCalled(configWriteStub);
      sinon.assert.notCalled(runCommandStub);
    });

    it('publishes the topics and drops the others on a node holding the earlier set', async () => {
      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(true);
      expect(Object.fromEntries(fluxConf)).to.deep.equal(Object.fromEntries(holding(wanted)));
      sinon.assert.calledWithExactly(configWriteStub);
      sinon.assert.calledWithExactly(runCommandStub, 'systemctl', { runAsRoot: true, params: ['restart', 'zelcash.service'] });
    });

    it('rewrites a node that publishes the topics on another endpoint', async () => {
      fluxConf = holding(wanted, 'tcp://127.0.0.1:28332');

      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(true);
      expect(Object.fromEntries(fluxConf)).to.deep.equal(Object.fromEntries(holding(wanted)));
    });

    it('rewrites a node that publishes the topics and one of the dropped ones', async () => {
      fluxConf = holding([...wanted, dropped[0]]);

      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(true);
      expect(fluxConf.has(dropped[0])).to.equal(false);
      sinon.assert.calledWithExactly(configWriteStub);
    });

    it('should return false if endpoint is not a string', async () => {
      const result = await systemService.enableFluxdZmq({ badendpoint: true });

      expect(result).to.equal(false);
    });

    it('should return false and log error if url string is unparseable', async () => {
      const result = await systemService.enableFluxdZmq('notaurl');

      expect(result).to.equal(false);
      sinon.assert.calledWithMatch(errorSpy, 'Error parsing zmqEndpoint');
    });

    it('should return false if there is an error getting flux-cli blockcount', async () => {
      runCommandStub.resolves({ error: 'Test: not running' });

      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(false);
      sinon.assert.calledOnceWithExactly(errorSpy, 'Error getting blockcount via flux-cli to validate new zmq config, skipping');
    });

    it('should return false if there is an error getting systemd zelcash status', async () => {
      runCommandStub.callsFake(async (cmd) => {
        if (cmd === 'flux-cli') return { error: null };
        return { error: 'Zelcash.service does not exist (test error)' };
      });

      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(false);
      sinon.assert.calledOnceWithExactly(errorSpy, 'Unable to get Fluxd status via systemd, skipping config update');
    });

    it('should write a fluxd config backupfile if flux-cli returns no error', async () => {
      await systemService.enableFluxdZmq(endpoint);

      sinon.assert.calledOnceWithExactly(configBackupStub, 'flux.conf.bak');
    });

    it('reads flux.conf back when fluxd cannot parse the new file', async () => {
      runCommandStub.callsFake(async (cmd, opts) => {
        const { params } = opts;
        if (params.length && params[0].startsWith('-conf')) return { error: new Error('test: not working') };
        return { error: null };
      });

      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(false);
      sinon.assert.calledOnceWithExactly(errorSpy, 'Parsing error on new zmq fluxd config file... skipping');
      sinon.assert.calledOnce(readConfigStub);
      sinon.assert.calledOnceWithExactly(configWriteStub, 'flux.conf.new');
    });

    it('keeps the new flux.conf when the restart is cut short and fluxd starts on it', async () => {
      runCommandStub.callsFake(async (cmd, opts) => {
        if (cmd === 'systemctl' && opts.params[0] === 'restart') return { error: new Error('Job for zelcash.service canceled.') };
        return { error: null };
      });
      const renameStub = sinon.stub(fs, 'rename').resolves();

      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(true);
      sinon.assert.notCalled(renameStub);
      const units = runCommandStub.getCalls().filter((call) => call.args[0] === 'systemctl').map((call) => call.args[1].params);
      expect(units).to.deep.equal([['status', 'zelcash.service'], ['restart', 'zelcash.service'], ['start', 'zelcash.service']]);
    });

    it('puts flux.conf back, reads it and restarts fluxd when fluxd does not start on the new file', async () => {
      const renameStub = sinon.stub(fs, 'rename').resolves();
      runCommandStub.callsFake(async (cmd, opts) => {
        if (cmd === 'systemctl' && ['restart', 'start'].includes(opts.params[0]) && !renameStub.called) return { error: 'broken' };
        return { error: null };
      });

      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(false);
      sinon.assert.calledOnceWithExactly(renameStub, '/home/testuser/.flux/flux.conf.bak', '/home/testuser/.flux/flux.conf');
      sinon.assert.calledOnce(readConfigStub);
      sinon.assert.callOrder(renameStub, readConfigStub);
      sinon.assert.calledWithExactly(runCommandStub.lastCall, 'systemctl', { runAsRoot: true, params: ['restart', 'zelcash.service'] });
    });
  });

  describe('apt hygiene tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('asks apt for what a package needs, not what it suggests', async () => {
      // Recommends are how shared-mime-info, dbus, glib and python3-gi arrive on a
      // node that asked for chrony - and how ten of them came to sit in
      // uninterruptible sleep running update-mime-database during a gate.
      const runCmdStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });

      await systemService.aptRunner({ command: 'install', params: ['chrony'] });

      const [, options] = runCmdStub.firstCall.args;
      expect(options.params).to.include('--no-install-recommends');
    });

    it('does not write an apt source to a node whose syncthing is already current', async () => {
      // addSyncthingRepository fetches a release key and writes a keyring and a
      // source. A node that has nothing to install reads neither.
      const statStub = sinon.stub(fs, 'stat').resolves({ mtimeMs: 0 });
      sinon.stub(axios, 'get').resolves({ data: { status: 'success', data: { syncthing: '1.0.0' } } });
      sinon.stub(serviceHelper, 'runCommand').resolves({
        error: null, stdout: "'2.1.3|install ok installed'",
      });
      sinon.stub(log, 'info');

      systemService.resetTimers();
      await systemService.monitorSyncthingPackage();
      systemService.resetTimers();

      const touchedSource = statStub.getCalls()
        .some((call) => String(call.args[0]).includes('sources.list.d/syncthing.list'));
      expect(touchedSource).to.equal(false);
    });
  });

  describe('getPackageStatus tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('answers the package\'s dpkg status', async () => {
      const runCommandStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null, stdout: 'deinstall ok config-files\n' });

      expect(await systemService.getPackageStatus('openssh-server')).to.equal('deinstall ok config-files');
      sinon.assert.calledOnceWithExactly(runCommandStub, 'dpkg-query', {
        logError: false,
        // eslint-disable-next-line no-template-curly-in-string
        params: ['--showformat=${Status}', '--show', 'openssh-server'],
      });
    });

    it('answers an empty status for a package dpkg has no record of', async () => {
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: new Error('no packages found matching openssh-server'), stdout: '' });

      expect(await systemService.getPackageStatus('openssh-server')).to.equal('');
    });
  });

  describe('queueAptGetCommand option forwarding tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('forwards every worker option the caller set, not just retries', async () => {
      // updateAptCache asks for retainErrors: false precisely so a failed update is
      // dropped instead of left at the head of the queue. Dropped here, the queue
      // kept it, and the apt cache monitor's resume() ran it again immediately -
      // with retries at 0 there is no delay, so the two of them span flat out.
      sinon.stub(fs, 'stat').resolves({ mtimeMs: 0 });
      const pushStub = sinon.stub(systemService.getQueue(), 'push').resolves({ error: null });

      await systemService.updateAptCache({ force: true });

      sinon.assert.calledOnce(pushStub);
      const [payload] = pushStub.firstCall.args;
      expect(payload.commandOptions.command).to.equal('update');
      expect(payload.workerOptions.retries).to.equal(0);
      expect(payload.workerOptions.retainErrors).to.equal(false);
    });
  });

  describe('updateSyncthingSourceComponent tests', () => {
    describe('legacy format tests', () => {
      it('should update normal legacy format with single space', () => {
        const input = 'deb [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable\n';
        const expected = 'deb [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable-v2\n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });

      it('should handle legacy format with extra spaces between fields', () => {
        const input = 'deb    [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ]    https://apt.syncthing.net/    syncthing    stable\n';
        const expected = 'deb    [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ]    https://apt.syncthing.net/    syncthing    stable-v2\n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });

      it('should handle legacy format with tabs', () => {
        const input = 'deb\t[ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ]\thttps://apt.syncthing.net/\tsyncthing\tstable\n';
        const expected = 'deb\t[ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ]\thttps://apt.syncthing.net/\tsyncthing\tstable-v2\n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });

      it('should handle deb-src (source packages)', () => {
        const input = 'deb-src [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable\n';
        const expected = 'deb-src [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable-v2\n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });

      it('should handle legacy format without options', () => {
        const input = 'deb https://apt.syncthing.net/ syncthing stable\n';
        const expected = 'deb https://apt.syncthing.net/ syncthing stable-v2\n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });

      it('should not update if already on stable-v2', () => {
        const input = 'deb [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable-v2\n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(null);
      });

      it('should handle legacy format with trailing spaces', () => {
        const input = 'deb https://apt.syncthing.net/ syncthing stable   \n';
        const expected = 'deb https://apt.syncthing.net/ syncthing stable-v2   \n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });
    });

    describe('deb822 format tests', () => {
      it('should update normal deb822 format', () => {
        const input = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components: stable
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;
        const expected = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components: stable-v2
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });

      it('should handle deb822 format with extra spaces after colon', () => {
        const input = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components:   stable
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;
        const expected = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components:   stable-v2
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });

      it('should not update deb822 format already on stable-v2', () => {
        const input = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components: stable-v2
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(null);
      });

      it('should handle deb822 format with multiple components (only update stable)', () => {
        const input = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components: stable contrib
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;
        const expected = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components: stable-v2 contrib
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });

      it('should handle deb822 format with trailing whitespace', () => {
        const input = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components: stable
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;
        const expected = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components: stable-v2
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(expected);
      });
    });

    describe('edge case tests', () => {
      it('should return null for empty string', () => {
        const result = systemService.updateSyncthingSourceComponent('');

        expect(result).to.equal(null);
      });

      it('should return null for null input', () => {
        const result = systemService.updateSyncthingSourceComponent(null);

        expect(result).to.equal(null);
      });

      it('should return null for non-string input', () => {
        const result = systemService.updateSyncthingSourceComponent({ foo: 'bar' });

        expect(result).to.equal(null);
      });

      it('should not match "stable" in comments', () => {
        const input = `# This is for stable repository
deb https://apt.syncthing.net/ syncthing testing
`;

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(null);
      });

      it('should not match "stable" in URL field', () => {
        const input = 'deb https://stable.example.com/ syncthing testing\n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(null);
      });

      it('should return null if no stable component found', () => {
        const input = 'deb https://apt.syncthing.net/ syncthing testing\n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(null);
      });

      it('should not partially match "stable" in "unstable"', () => {
        const input = 'deb https://apt.syncthing.net/ syncthing unstable\n';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(null);
      });

      it('should handle malformed content gracefully', () => {
        const input = 'this is not a valid apt source line stable';

        const result = systemService.updateSyncthingSourceComponent(input);

        expect(result).to.equal(null);
      });
    });

    describe('updateSyncthingRepository tests', () => {
      let runCmdStub;
      let writeStub;
      let rmStub;
      let logSpy;
      // eslint-disable-next-line no-unused-vars
      let cacheUpdateTimeStub;

      beforeEach(() => {
        runCmdStub = sinon.stub(serviceHelper, 'runCommand');
        writeStub = sinon.stub(fs, 'writeFile');
        rmStub = sinon.stub(fs, 'rm');
        logSpy = sinon.spy(log, 'info');
        // Stub cacheUpdateTime to avoid file system operations in updateAptCache
        cacheUpdateTimeStub = sinon.stub(systemService, 'cacheUpdateTime').resolves(0);
      });

      afterEach(() => {
        sinon.restore();
        systemService.getQueue().clear();
      });

      it('should successfully update syncthing source from stable to stable-v2', async () => {
        // Mock reading the source file as root
        const sourceContent = 'deb [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable\n';
        runCmdStub.withArgs('cat', sinon.match.any).resolves({ stdout: sourceContent });

        // Mock moving the temp file as root
        runCmdStub.withArgs('mv', sinon.match.any).resolves({ error: null });

        // Mock apt-get update (called by updateAptCache)
        runCmdStub.withArgs('apt-get', sinon.match.any).resolves({ error: null });

        // Mock temp file operations
        writeStub.resolves();
        rmStub.resolves();

        const result = await systemService.updateSyncthingRepository();

        // Should return true on success
        expect(result).to.equal(true);

        // Should have read the file as root
        sinon.assert.calledWith(runCmdStub, 'cat', sinon.match({
          runAsRoot: true,
          params: ['/etc/apt/sources.list.d/syncthing.list'],
        }));

        // Should have written temp file
        const expectedNewContent = 'deb [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable-v2\n';
        sinon.assert.calledWith(writeStub, './syncthing.list.tmp', expectedNewContent, 'utf8');

        // Should have moved temp file as root
        sinon.assert.calledWith(runCmdStub, 'mv', sinon.match({
          runAsRoot: true,
          params: ['./syncthing.list.tmp', '/etc/apt/sources.list.d/syncthing.list'],
        }));

        // Should have cleaned up temp file
        sinon.assert.calledWith(rmStub, './syncthing.list.tmp', { force: true });

        // Should have logged success
        sinon.assert.calledWith(logSpy, 'Switching syncthing apt source from stable to stable-v2...');
        sinon.assert.calledWith(logSpy, 'Apt source updated to stable-v2');
      });

      it('should handle already migrated source (stable-v2)', async () => {
        const sourceContent = 'deb [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable-v2\n';
        runCmdStub.withArgs('cat', sinon.match.any).resolves({ stdout: sourceContent });

        const result = await systemService.updateSyncthingRepository();

        // Should return true - sources are ready for v2
        expect(result).to.equal(true);

        // Should have read the file
        sinon.assert.calledWith(runCmdStub, 'cat', sinon.match.any);

        // Should NOT have written anything
        sinon.assert.notCalled(writeStub);
        sinon.assert.notCalled(rmStub);

        // Should have logged already on v2
        sinon.assert.calledWith(logSpy, 'Syncthing sources already on v2, nothing to do');
      });

      it('should handle file read failure gracefully', async () => {
        runCmdStub.withArgs('cat', sinon.match.any).resolves({ stdout: '' });

        const warnSpy = sinon.spy(log, 'warn');

        const result = await systemService.updateSyncthingRepository();

        // Should return false on failure
        expect(result).to.equal(false);

        // Should have warned about read failure
        sinon.assert.calledWith(warnSpy, 'Unable to read syncthing sources, unable to update syncthing');

        // Should NOT have written anything
        sinon.assert.notCalled(writeStub);
        sinon.assert.notCalled(rmStub);
      });

      it('should handle temp file write failure gracefully', async () => {
        const sourceContent = 'deb https://apt.syncthing.net/ syncthing stable\n';
        runCmdStub.withArgs('cat', sinon.match.any).resolves({ stdout: sourceContent });

        // Mock write failure
        writeStub.rejects(new Error('Write failed'));

        const warnSpy = sinon.spy(log, 'warn');

        const result = await systemService.updateSyncthingRepository();

        // Should return false on failure
        expect(result).to.equal(false);

        // Should have warned about write failure
        sinon.assert.calledWith(warnSpy, 'Unable to write to current directory, unable to update syncthing');

        // Should NOT have tried to move the file
        sinon.assert.neverCalledWith(runCmdStub, 'mv', sinon.match.any);
      });

      it('should handle move failure and log error', async () => {
        const sourceContent = 'deb https://apt.syncthing.net/ syncthing stable\n';
        runCmdStub.withArgs('cat', sinon.match.any).resolves({ stdout: sourceContent });
        runCmdStub.withArgs('mv', sinon.match.any).resolves({ error: 'Permission denied' });

        writeStub.resolves();
        rmStub.resolves();

        const errorSpy = sinon.spy(log, 'error');

        const result = await systemService.updateSyncthingRepository();

        // Should return false on failure
        expect(result).to.equal(false);

        // Should have logged the error
        sinon.assert.calledWith(errorSpy, 'Failed to write syncthing apt source');

        // Should still clean up temp file
        sinon.assert.calledWith(rmStub, './syncthing.list.tmp', { force: true });
      });

      it('should handle deb822 format', async () => {
        const sourceContent = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components: stable
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;
        runCmdStub.withArgs('cat', sinon.match.any).resolves({ stdout: sourceContent });
        runCmdStub.withArgs('mv', sinon.match.any).resolves({ error: null });
        runCmdStub.withArgs('apt-get', sinon.match.any).resolves({ error: null });

        writeStub.resolves();
        rmStub.resolves();

        const result = await systemService.updateSyncthingRepository();

        // Should return true on success
        expect(result).to.equal(true);

        const expectedNewContent = `Types: deb
URIs: https://apt.syncthing.net/
Suites: syncthing
Components: stable-v2
Signed-By: /usr/share/keyrings/syncthing-archive-keyring.gpg
`;

        // Should have written the correct deb822 format
        sinon.assert.calledWith(writeStub, './syncthing.list.tmp', expectedNewContent, 'utf8');

        // Should have logged success
        sinon.assert.calledWith(logSpy, 'Apt source updated to stable-v2');
      });
    });
  });
});
