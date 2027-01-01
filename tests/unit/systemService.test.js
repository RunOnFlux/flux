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
    let renameStub;
    const INSTALL = sinon.match({ params: sinon.match((params) => params.includes('install') && params.includes('syncthing')) });

    beforeEach(() => {
      systemService.resetTimers();
      statStub = sinon.stub(fs, 'stat');
      sinon.stub(fs, 'access').resolves();
      sinon.stub(fs, 'writeFile').resolves();
      sinon.stub(fs, 'chmod').resolves();
      sinon.stub(fs, 'rm').resolves();
      renameStub = sinon.stub(fs, 'rename').resolves();
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    // The node's syncthing as dpkg-query prints it, '' for none, and what the key's host does.
    function nodeWith(installed, { keyHostAnswers = true } = {}) {
      sinon.stub(axios, 'get').callsFake(async (url) => {
        if (url.includes('stats.runonflux.io')) return { data: { status: 'success', data: { syncthing: '2.0.10' } } };
        if (!keyHostAnswers) throw new Error('key host down');
        return { data: Buffer.from('keyring') };
      });
      runCmdStub.callsFake(async (cmd, options) => {
        if (cmd === 'dpkg-query') return { error: null, stdout: installed };
        if (cmd === 'dpkg') return fakeDpkgCompare(options);
        return { error: null, stdout: '' };
      });
      // Every path exists, the source file among them, and the apt cache is current.
      statStub.resolves({ mtimeMs: Date.now() });
    }

    // A node above every minimum: the check ends at the comparison.
    async function minimumComparedWith(statsAnswer) {
      const axiosStub = sinon.stub(axios, 'get').callsFake(statsAnswer);
      runCmdStub.callsFake(async (cmd, options) => {
        if (cmd === 'dpkg-query') return { error: null, stdout: "'99.0.0|install ok installed'" };
        if (cmd === 'dpkg') return fakeDpkgCompare(options);
        return { error: null, stdout: '' };
      });

      expect(await systemService.monitorSyncthingPackage()).to.equal(false);

      sinon.assert.calledOnceWithExactly(axiosStub, 'https://stats.runonflux.io/getmodulesminimumversions', { timeout: 10000 });
      return runCmdStub.withArgs('dpkg').firstCall.args[1].params;
    }

    it('should use stats.runonflux.io over local minimum version', async () => {
      const compared = await minimumComparedWith(async () => ({ data: { status: 'success', data: { syncthing: '1.27.3' } } }));

      expect(compared).to.deep.equal(['--compare-versions', '99.0.0', 'ge', '1.27.3']);
    });

    it('should fallback to local syncthing version if there is an axios error', async () => {
      const compared = await minimumComparedWith(async () => { throw new Error('Simulated Axios error'); });

      expect(compared).to.deep.equal(['--compare-versions', '99.0.0', 'ge', config.minimumSyncthingAllowedVersion]);
    });

    it('should fallback to local syncthing version if there is a fluxstats error', async () => {
      const compared = await minimumComparedWith(async () => ({ data: { status: 'error', data: { code: 123, error: 'Test error', message: 'Broken' } } }));

      expect(compared).to.deep.equal(['--compare-versions', '99.0.0', 'ge', config.minimumSyncthingAllowedVersion]);
    });

    it('should fallback to local syncthing version if fluxstats syncthing response is empty', async () => {
      const compared = await minimumComparedWith(async () => ({ data: { status: 'success', data: { syncthing: null } } }));

      expect(compared).to.deep.equal(['--compare-versions', '99.0.0', 'ge', config.minimumSyncthingAllowedVersion]);
    });

    it('should upgrade syncthing immediately if correct version present but uninstalled', async () => {
      nodeWith("'2.2.2|deinstall ok config-files'");

      expect(await systemService.monitorSyncthingPackage()).to.equal(true);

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

    it('writes the key and the source over the ones there, then upgrades', async () => {
      nodeWith("'1.27.2|install ok installed'");

      expect(await systemService.monitorSyncthingPackage()).to.equal(true);

      expect(renameStub.args.map(([, target]) => target)).to.deep.equal([
        '/usr/share/keyrings/syncthing-archive-keyring.gpg',
        '/etc/apt/sources.list.d/syncthing.list',
      ]);
      sinon.assert.calledWith(runCmdStub, 'env', INSTALL);
      expect(renameStub.lastCall.calledBefore(runCmdStub.withArgs('env').firstCall)).to.equal(true);
    });

    it('writes neither file on a node at the minimum', async () => {
      nodeWith("'2.0.10|install ok installed'");

      expect(await systemService.monitorSyncthingPackage()).to.equal(false);

      sinon.assert.notCalled(renameStub);
      sinon.assert.neverCalledWith(runCmdStub, 'env');
    });

    it('leaves an old syncthing and its source alone while the key cannot be fetched', async () => {
      const clock = sinon.useFakeTimers({ now: 1713858779721 });
      nodeWith("'1.27.2|install ok installed'", { keyHostAnswers: false });

      const check = systemService.monitorSyncthingPackage();
      await clock.tickAsync(3 * 30000);

      expect(await check).to.equal(false);
      sinon.assert.notCalled(renameStub);
      sinon.assert.neverCalledWith(runCmdStub, 'env');
    });

    it('installs what apt offers on a node with no syncthing while the key cannot be fetched', async () => {
      const clock = sinon.useFakeTimers({ now: 1713858779721 });
      nodeWith('', { keyHostAnswers: false });

      const check = systemService.monitorSyncthingPackage();
      await clock.tickAsync(3 * 30000);
      await check;

      sinon.assert.notCalled(renameStub);
      sinon.assert.calledWith(runCmdStub, 'env', INSTALL);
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
    let chmodStub;
    let renameStub;
    let rmStub;
    const KEY = '/usr/share/keyrings/syncthing-archive-keyring.gpg';
    const KEY_TEMP = '/usr/share/keyrings/.syncthing-archive-keyring.gpg.tmp';
    const SOURCE = '/etc/apt/sources.list.d/syncthing.list';
    const SOURCE_TEMP = '/etc/apt/sources.list.d/.syncthing.list.tmp';
    const SOURCE_LINE = 'deb [ signed-by=/usr/share/keyrings/syncthing-archive-keyring.gpg ] https://apt.syncthing.net/ syncthing stable-v2\n';

    beforeEach(() => {
      systemService.resetTimers();
      statStub = sinon.stub(fs, 'stat');
      accessStub = sinon.stub(fs, 'access');
      writeStub = sinon.stub(fs, 'writeFile');
      chmodStub = sinon.stub(fs, 'chmod').resolves();
      renameStub = sinon.stub(fs, 'rename').resolves();
      rmStub = sinon.stub(fs, 'rm').resolves();
      axiosStub = sinon.stub(axios, 'get');
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('writes each file beside its place, readable by all, and moves it in', async () => {
      statStub.resolves({ mtimeMs: 0 });
      axiosStub.resolves({ data: 'Binary Data Blob' });
      accessStub.resolves();
      writeStub.resolves();
      runCmdStub.resolves({ error: null });

      expect(await systemService.addSyncthingRepository()).to.equal(true);

      expect(writeStub.args).to.deep.equal([
        [KEY_TEMP, Buffer.from('Binary Data Blob', 'binary'), { flush: true }],
        [SOURCE_TEMP, SOURCE_LINE, { flush: true }],
      ]);
      expect(chmodStub.args).to.deep.equal([[KEY_TEMP, 0o644], [SOURCE_TEMP, 0o644]]);
      expect(renameStub.args).to.deep.equal([[KEY_TEMP, KEY], [SOURCE_TEMP, SOURCE]]);
    });

    it('leaves the source in place when the new one cannot be written', async () => {
      statStub.resolves({ mtimeMs: 0 });
      axiosStub.resolves({ data: 'Binary Data Blob' });
      accessStub.resolves();
      writeStub.withArgs(KEY_TEMP).resolves();
      writeStub.withArgs(SOURCE_TEMP).rejects(new Error('ENOSPC'));

      expect(await systemService.addSyncthingRepository()).to.equal(false);

      sinon.assert.calledOnceWithExactly(renameStub, KEY_TEMP, KEY);
      sinon.assert.calledWithExactly(rmStub, SOURCE_TEMP, { force: true });
      sinon.assert.notCalled(runCmdStub);
    });

    it('should fetch and install keyfile in keyring', async () => {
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

      sinon.assert.calledOnceWithExactly(axiosStub, 'https://syncthing.net/release-key.gpg', { responseType: 'arraybuffer', timeout: 10000 });
      sinon.assert.calledWithExactly(accessStub, '/usr/share/keyrings', 6);
      sinon.assert.calledWithExactly(writeStub, KEY_TEMP, Buffer.from(axiosRes.data, 'binary'), { flush: true });
    });

    it('should retry fetching keyring file is there is an axios error', async () => {
      const clock = sinon.useFakeTimers();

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

      sinon.assert.calledWithExactly(axiosStub, 'https://syncthing.net/release-key.gpg', { responseType: 'arraybuffer', timeout: 10000 });
      expect(calls).to.equal(2);
      sinon.assert.calledWithExactly(accessStub, '/usr/share/keyrings', 6);
      sinon.assert.calledWithExactly(writeStub, KEY_TEMP, Buffer.from(axiosRes.data, 'binary'), { flush: true });
    });

    it('should not add apt source if there is a problem with keyfile', async () => {
      const clock = sinon.useFakeTimers();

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

      expect(await promise).to.equal(false);

      sinon.assert.calledThrice(axiosStub);
      sinon.assert.notCalled(accessStub);
      sinon.assert.notCalled(writeStub);
    });

    it('should add apt source if keyfile was added', async () => {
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

      sinon.assert.calledWithExactly(writeStub, SOURCE_TEMP, SOURCE_LINE, { flush: true });
    });

    it('should force update cache if source added, even if cache was just updated', async () => {
      const now = 1713858779721;
      const oneMinute = 60 * 1000;

      sinon.useFakeTimers({
        now,
      });

      const statFake = sinon.fake(async () => {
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

      sinon.assert.calledWithExactly(writeStub, SOURCE_TEMP, SOURCE_LINE, { flush: true });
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

    it('puts flux.conf back, reads it and restarts fluxd when fluxd does not restart on the new file', async () => {
      runCommandStub.callsFake(async (cmd, opts) => {
        if (cmd === 'systemctl' && opts.params[0] === 'restart' && runCommandStub.getCalls()
          .filter((call) => call.args[0] === 'systemctl' && call.args[1].params[0] === 'restart').length === 1) {
          return { error: 'broken' };
        }
        return { error: null };
      });
      const renameStub = sinon.stub(fs, 'rename').resolves();

      const result = await systemService.enableFluxdZmq(endpoint);

      expect(result).to.equal(false);
      sinon.assert.calledOnceWithExactly(renameStub, '/home/testuser/.flux/flux.conf.bak', '/home/testuser/.flux/flux.conf');
      sinon.assert.calledOnce(readConfigStub);
      sinon.assert.callOrder(renameStub, readConfigStub);
      sinon.assert.calledOnceWithExactly(errorSpy, 'Error restarting zelcash.service after config update');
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
});
