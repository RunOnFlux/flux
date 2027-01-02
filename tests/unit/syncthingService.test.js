// NodeJS Stubbed
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

// 3rd Party Stubbed
const axios = require('axios');
const log = require('../../ZelBack/src/lib/log');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const numericIdTables = require('../../ZelBack/src/services/utils/numericIdTables');
const volumeService = require('../../ZelBack/src/services/utils/volumeService');
const { appsFolderPath } = require('../../ZelBack/src/services/utils/appConstants');

// Testing imports
const chai = require('chai');

const { expect } = chai;
const proxyquire = require('proxyquire');
const sinon = require('sinon');
const config = require('config');
const syncthingFixtures = require('./data/syncthingFixtures');
const generalService = require('../../ZelBack/src/services/generalService');

// The script syncthing's namespace runs before syncthing (syncthingService NUMERIC_ID_SYNCTHING).
const LAUNCH_SCRIPT = 'mount --rbind /etc "$3"'
  + ' && mount -t tmpfs -o size=1m,mode=0755 syncthing-etc /etc'
  + ' && for e in "$3"/* "$3"/.[!.]*; do n="${e##*/}"; case "$n" in passwd|group|"*"|".[!.]*") continue;; esac;'
  + ' if [ -L "$e" ]; then ln -s "$(readlink "$e")" "/etc/$n"; else ln -s "$e" "/etc/$n"; fi || exit 1; done'
  + ' && : > /etc/passwd && : > /etc/group'
  + ' && mount --bind "$1" /etc/passwd && mount --bind "$2" /etc/group && shift 3 && exec syncthing "$@"';

// Fakes
const runExecStub = sinon.stub();
const utilFake = { promisify: () => runExecStub };

// Module under test
const syncthingService = proxyquire('../../ZelBack/src/services/syncthingService', { 'node:util': utilFake });

/**
 * Move the monotonic clock forward for the duration of a check. Health windows
 * are measured on process.hrtime.bigint, so faking Date does nothing to them -
 * which is the property the ntp test below pins.
 * @param {number} ms
 * @returns {Function} restores the real clock
 */
// The paths handed to chown, in call order.
function chownedPaths(runCmdStub) {
  return runCmdStub.getCalls()
    .filter((call) => call.args[0] === 'chown')
    .map((call) => call.args[1].params[call.args[1].params.length - 1]);
}

function advanceMonotonic(ms) {
  const real = process.hrtime.bigint;
  process.hrtime.bigint = () => real() + BigInt(ms) * 1000000n;
  return () => { process.hrtime.bigint = real; };
}

const HOST_SYNCTHING = ['-x', 'syncthing', '--ns', '1', '--nslist', 'pid'];

/**
 * runCommand's pgrep, pkill and stat over a host running its own syncthing
 * and an app container running another, matched as procps matches: the
 * namespace match keeps the host's processes, and as a user it can read no
 * root process's namespace and keeps none. The host's syncthing sees the
 * numeric id tables; the container's sees its own passwd and group.
 * @returns {{runCommand: Function, alive: Function}}
 */
function hostAndContainerSyncthing() {
  const processes = [
    { pid: '4242', hostNamespace: true, alive: true },
    { pid: '5150', hostNamespace: false, alive: true },
  ];

  function matched({ runAsRoot, params }) {
    const byNamespace = params.includes('--ns');
    return processes.filter((proc) => proc.alive && (!byNamespace || (runAsRoot && proc.hostNamespace)));
  }

  function identity(filePath) {
    const inContainer = filePath.startsWith('/proc/5150/');
    if (filePath.endsWith('passwd')) return inContainer ? '56:1' : '8:100';
    return inContainer ? '56:2' : '8:101';
  }

  async function runCommand(cmd, options) {
    if (cmd === 'pgrep') return { stdout: matched(options).map((proc) => `${proc.pid}\n`).join('') };
    if (cmd === 'pkill') {
      matched(options).forEach((proc) => { proc.alive = false; });
      return { error: null };
    }
    if (cmd === 'stat') return { stdout: options.params.slice(3).map(identity).join('\n') };
    return { error: null };
  }

  function alive() {
    return processes.filter((proc) => proc.alive).map((proc) => proc.pid);
  }

  return { runCommand, alive };
}

describe('syncthingService tests', () => {
  // The gui config carries syncthing's apikey - the credential that authenticates
  // every syncthing call on this node - so these ask for fluxteam where their
  describe('getConfigFile tests', () => {
    let runCmdStub;
    beforeEach(async () => {
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should set the .config dir permissions to the current user', async () => {
      runCmdStub.resolves({ stdout: '', error: null });
      sinon.stub(fs, 'readFile').resolves();
      sinon.stub(os, 'homedir').returns('/home/usertest');
      sinon.stub(os, 'userInfo').returns({ username: 'testuser' });

      const expectedParams = ['testuser:testuser', '/home/usertest/.config'];

      await syncthingService.getConfigFile();

      sinon.assert.calledWithExactly(runCmdStub, 'chown', { runAsRoot: true, logError: false, params: expectedParams });
    });

    it('should set the syncthing dir permissions to the current user', async () => {
      runCmdStub.resolves({ stdout: '', error: null });
      sinon.stub(fs, 'readFile').resolves();
      sinon.stub(os, 'homedir').returns('/home/usertest');
      sinon.stub(os, 'userInfo').returns({ username: 'testuser' });

      const expectedParams = ['testuser:testuser', '/home/usertest/.config/syncthing'];

      await syncthingService.getConfigFile();
      sinon.assert.calledWithExactly(runCmdStub, 'chown', { runAsRoot: true, logError: false, params: expectedParams });
    });

    it('should set the syncthing config file permissions to 644', async () => {
      runCmdStub.resolves({ stdout: '', error: null });
      sinon.stub(fs, 'readFile').resolves();
      sinon.stub(os, 'homedir').returns('/home/usertest');
      sinon.stub(os, 'userInfo').returns({ username: 'testuser' });

      const expectedParams = ['644', '/home/usertest/.config/syncthing/config.xml'];

      await syncthingService.getConfigFile();
      sinon.assert.calledWithExactly(runCmdStub, 'chmod', { runAsRoot: true, logError: false, params: expectedParams });
    });

    it('should return the syncthing config file with utf-8 format', async () => {
      const expected = 'Test config file';
      runCmdStub.resolves({ stdout: '', error: null });

      sinon.stub(fs, 'readFile').resolves(expected);
      sinon.stub(os, 'homedir').returns('/home/usertest');
      sinon.stub(os, 'userInfo').returns({ username: 'testuser' });

      const res = await syncthingService.getConfigFile();
      expect(res).to.be.equal(expected);
    });

    it('should return null if there is an error getting config file', async () => {
      runCmdStub.resolves({ stdout: '', error: null });
      sinon.stub(fs, 'readFile').rejects('Test ENOENT');
      sinon.stub(os, 'homedir').returns('/home/usertest');
      sinon.stub(os, 'userInfo').returns({ username: 'testuser' });

      const res = await syncthingService.getConfigFile();
      expect(res).to.be.equal(null);
    });
  });

  describe('eachDbLocalChanged tests', () => {
    // syncthing serves local changes a page at a time. The total is what decides
    // which copy of an owner's data survives an election, so a caller reading one
    // page reads a prefix of any larger folder - and two nodes each totalling their
    // own prefix produce figures that no longer order by how much each holds.
    const PAGE = 65536;
    const MAX_PAGES = 16;
    const entry = (i) => ({ name: `f${i}`, type: 'FILE_INFO_TYPE_FILE', size: 1, deleted: false, modified: '2026-09-16T10:00:00Z' });
    const pageOf = (n) => Array.from({ length: n }, (_, i) => entry(i));
    // One full page, served for every full page a case needs: the walk decides on a
    // page's length, so the same entries stand for any page number.
    const fullPage = pageOf(PAGE);

    let pagesServed;
    let pathsRequested;

    // A page generator rather than an array of pages, so a case can describe a folder
    // far larger than a test could hold.
    const serve = (pageAt) => {
      pagesServed = [];
      pathsRequested = [];
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
      sinon.stub(fs, 'readFile').resolves(syncthingFixtures.configFile);
      sinon.stub(axios, 'create').returns({
        get: sinon.fake(async (reqPath) => {
          pathsRequested.push(reqPath);
          const page = Number(new URLSearchParams(reqPath.split('?')[1]).get('page'));
          pagesServed.push(page);
          return { data: { files: pageAt(page) } };
        }),
      });
    };

    const collect = async (folder = 'fluxapp_x') => {
      let seen = 0;
      const outcome = await syncthingService.eachDbLocalChanged(folder, (batch) => { seen += batch.length; });
      return { seen, outcome };
    };

    afterEach(async () => {
      syncthingService.getAxiosCache().reset();
      await syncthingService.syncthingController().abort();
      sinon.restore();
    });

    it('asks for one page and stops when it comes back short', async () => {
      serve((p) => (p === 1 ? pageOf(3) : null));

      const { seen, outcome } = await collect();

      expect(seen).to.equal(3);
      expect(outcome).to.deep.equal({ read: true, pages: 1, truncated: false });
      expect(pagesServed).to.deep.equal([1]);
    });

    it('reads on while a page comes back full, and hands over every entry', async () => {
      serve((p) => (p <= 2 ? fullPage : pageOf(7)));

      const { seen, outcome } = await collect();

      expect(seen).to.equal(PAGE * 2 + 7);
      expect(outcome.pages).to.equal(3);
      expect(outcome.truncated).to.equal(false);
      expect(pagesServed).to.deep.equal([1, 2, 3]);
    });

    it('stops on a page with no list at all, which is how an exact multiple ends', async () => {
      // A folder holding exactly one page answers the second request with no list
      // rather than an empty one. That is the end, not a failure.
      serve((p) => (p === 1 ? fullPage : null));

      const { seen, outcome } = await collect();

      expect(seen).to.equal(PAGE);
      expect(outcome.read).to.equal(true);
      expect(outcome.pages).to.equal(1);
      expect(pagesServed).to.deep.equal([1, 2]);
    });

    it('reports an unreadable folder rather than an empty one', async () => {
      // Only the FIRST page can say the folder cannot be read. The caller must tell
      // that from "holds nothing", because it treats unknown as holding data.
      serve(() => null);

      const { seen, outcome } = await collect();

      expect(seen).to.equal(0);
      expect(outcome.read).to.equal(false);
      expect(pagesServed).to.deep.equal([1]);
    });

    it('never accumulates the entries it walks', async () => {
      // How many entries exist is the app's to choose - it writes the files. The
      // walk hands each page over and keeps none of it, so a folder of any size
      // costs this process the same.
      serve((p) => (p <= 3 ? fullPage : pageOf(1)));

      const batchSizes = [];
      await syncthingService.eachDbLocalChanged('fluxapp_x', (batch) => { batchSizes.push(batch.length); });

      expect(batchSizes).to.deep.equal([PAGE, PAGE, PAGE, 1]);
    });

    it('stops at the page bound and says the total is a floor', async () => {
      // Every one of these requests is paid again on the next monitor pass, so a
      // folder large enough would make the pass itself the expense. The bound is
      // ours rather than the app's, and what was counted is reported as partial.
      // The folder ends one page past the bound, so a walk that ignores the bound
      // still ends.
      serve((p) => (p <= MAX_PAGES + 1 ? fullPage : pageOf(1)));

      const { seen, outcome } = await collect();

      expect(outcome.truncated).to.equal(true);
      expect(outcome.pages).to.equal(MAX_PAGES);
      expect(seen).to.equal(PAGE * MAX_PAGES);
      expect(pagesServed).to.have.length(MAX_PAGES);
    });

    it('sends the page size it counts against rather than inheriting a default', async () => {
      // The walk ends on a page shorter than the size it asked for, so the size has
      // to be the one sent - a default left to syncthing is not a contract, and a
      // larger one there would make every full page read as short.
      serve((p) => (p === 1 ? pageOf(1) : null));

      await collect();

      expect(pathsRequested).to.have.length(1);
      const query = new URLSearchParams(pathsRequested[0].split('?')[1]);
      expect(query.get('folder')).to.equal('fluxapp_x');
      expect(query.get('page')).to.equal('1');
      expect(query.get('perpage')).to.equal(String(PAGE));
    });
  });

  describe('getDeviceId tests', () => {
    let fakePerformRequest;
    let fakeMeta;
    let fakeGet;

    const deviceId = 'AEYDK6D-2U3U5AI-MEDDSIE-5WC7F0K-FDLAOJQ-24AFG44-Z2B749L-BOUX3QM';

    beforeEach(() => {
      // this is for all the chown/chmod stuff
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });

      // for getSynchingApiKey
      sinon.stub(fs, 'readFile').resolves().resolves(syncthingFixtures.configFile);
      // the apps folder the launch asks the propagation of
      sinon.stub(fs, 'stat').resolves({});
      // the numeric id tables the sentinel writes
      sinon.stub(fs, 'mkdir').resolves();
      sinon.stub(fs, 'writeFile').resolves();
      // syncthing's key is in its home, unless a test says otherwise
      sinon.stub(fs, 'access').resolves();
      syncthingService.setNumericIdTablesChecked(false);

      fakeMeta = sinon.stub().resolves({
        status: 'success', data: `var metadata = {"authenticated":true,"deviceID":"${deviceId}","deviceIDShort":"AEYDK6D"};\n`,
      });

      fakeGet = sinon.fake(async (reqPath) => {
        if (reqPath === '/meta.js') {
          return fakeMeta();
        } if (reqPath === '/rest/noauth/health') {
          return { status: 'success', data: { status: 'OK' } };
        }
        if (reqPath === '/rest/system/ping') {
          return { status: 'success', data: { ping: 'pong' } };
        }
        return {};
      });
      fakePerformRequest = { get: fakeGet };
      sinon.stub(axios, 'create').returns(fakePerformRequest);
    });

    afterEach(async () => {
      syncthingService.getAxiosCache().reset();
      syncthingService.resetDeviceIdCache();
      await syncthingService.syncthingController().abort();
      sinon.restore();
    });

    it('should only run getDeviceId one at a time', async () => {
      const clock = sinon.useFakeTimers();

      const blah = {
        status: 'success', data: `var metadata = {"authenticated":true,"deviceID":"${deviceId}","deviceIDShort":"AEYDK6D"};\n`,
      };

      // a dummy command that takes 2 seconds
      const timeout = async () => new Promise((r) => { setTimeout(() => r(blah), 2000); });

      fakeMeta.callsFake(timeout);
      const promise1 = syncthingService.getDeviceId();
      const promise2 = syncthingService.getDeviceId();

      await clock.tickAsync(1999);

      expect(fakeMeta.callCount).to.be.equal(1);
      await clock.tickAsync(1);
      expect(fakeMeta.callCount).to.be.equal(2);
      await clock.nextAsync();
      await Promise.all([promise1, promise2]);
    });

    it('should return syncthing deviceId', async () => {
      const res = await syncthingService.getDeviceId();

      expect(res).to.be.equal(deviceId);
    });

    it('should return null if commands were not successful', async () => {
      const error = new Error('Axios not working today');
      fakeMeta.throws(error);

      const res = await syncthingService.getDeviceId();
      expect(res).to.be.equal(null);
    });
  });


  describe('refetchesDroppedDevicesForVersion', () => {
    [
      ['v2.0.15', false], ['v2.1.1', false], ['v2.1.2', true], ['v2.1.5', true], ['2.1.7', true],
      ['v2.2.0', true], ['v3.0.0', true], ['v1.30.0', false], ['v2.1.5-rc.1', true],
    ].forEach(([version, expected]) => {
      it(`reads ${version} as ${expected}`, () => {
        expect(syncthingService.refetchesDroppedDevicesForVersion(version)).to.equal(expected);
      });
    });

    it('throws on a version it cannot read', () => {
      expect(() => syncthingService.refetchesDroppedDevicesForVersion('unknown')).to.throw('cannot be read');
    });
  });

  describe('drainFoldersToPeers', () => {
    const deviceId = 'AEYDK6D-2U3U5AI-MEDDSIE-5WC7F0K-FDLAOJQ-24AFG44-Z2B749L-BOUX3QM';
    const peer = 'PEER111-2U3U5AI-MEDDSIE-5WC7F0K-FDLAOJQ-24AFG44-Z2B749L-BOUX3QM';
    const gone = 'GONE111-2U3U5AI-MEDDSIE-5WC7F0K-FDLAOJQ-24AFG44-Z2B749L-BOUX3QM';
    const metaBody = `var metadata = {"authenticated":true,"deviceID":"${deviceId}","deviceIDShort":"AEYDK6D"};\n`;
    const folders = [
      { id: 'fluxa_app', type: 'sendreceive', devices: [{ deviceID: deviceId }, { deviceID: peer }, { deviceID: gone }] },
      { id: 'fluxb_app', type: 'receiveonly', devices: [{ deviceID: deviceId }, { deviceID: peer }] },
    ];
    let fakeGet;
    let fakePost;
    let completion;
    let mounted;
    beforeEach(() => {
      syncthingService.getAxiosCache().reset();
      syncthingService.resetDeviceIdCache();
      syncthingService.setSyncthingRunningState(true);
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: null, stdout: '' });
      sinon.stub(fs, 'readFile').resolves(syncthingFixtures.configFile);
      sinon.stub(serviceHelper, 'delay').resolves();
      mounted = sinon.stub(volumeService, 'isPathMounted').resolves(true);
      fakeGet = sinon.fake(async (reqPath) => {
        if (reqPath === '/meta.js') return { status: 'success', data: metaBody };
        if (reqPath === '/rest/noauth/health') return { status: 'success', data: { status: 'OK' } };
        if (reqPath === '/rest/system/ping') return { status: 'success', data: { ping: 'pong' } };
        if (reqPath === '/rest/config/folders') return { data: folders };
        if (reqPath === '/rest/system/connections') return { data: { connections: { [peer]: { connected: true }, [gone]: { connected: false } } } };
        if (reqPath.startsWith('/rest/db/completion')) return { data: completion() };
        return {};
      });
      fakePost = sinon.fake.resolves({ data: '' });
      sinon.stub(axios, 'create').returns({ get: fakeGet, post: fakePost });
    });
    afterEach(() => {
      syncthingService.getAxiosCache().reset();
      syncthingService.resetDeviceIdCache();
      sinon.restore();
    });

    it('scanFolder asks syncthing to scan exactly the folder named', async () => {
      await syncthingService.scanFolder('fluxa_app');

      sinon.assert.calledOnce(fakePost);
      expect(fakePost.firstCall.args[0]).to.equal('/rest/db/scan?folder=fluxa_app');
    });

    it('scans every sendreceive folder before asking what the peers hold, and skips folders that only receive', async () => {
      completion = () => ({ needBytes: 0, needItems: 0, needDeletes: 0 });

      const incomplete = await syncthingService.drainFoldersToPeers(1000);

      expect(incomplete).to.deep.equal([]);
      sinon.assert.calledOnce(fakePost);
      expect(fakePost.firstCall.args[0]).to.equal('/rest/db/scan?folder=fluxa_app');
      const scanAt = fakePost.firstCall.callId;
      const firstCompletion = fakeGet.getCalls().find((call) => call.args[0].startsWith('/rest/db/completion'));
      expect(firstCompletion.callId, 'the scan must precede the first completion read, or the read answers about the old index').to.be.greaterThan(scanAt);
    });

    it('reports the folder a connected peer has not completed by the deadline', async () => {
      completion = () => ({ needBytes: 4096, needItems: 1, needDeletes: 0 });

      const incomplete = await syncthingService.drainFoldersToPeers(50);

      expect(incomplete).to.deep.equal(['fluxa_app']);
    });

    // A scan over a volume that is not mounted finds its files gone, and sends
    // their deletion to every peer.
    it('scanFolder asks syncthing nothing for a folder whose volume is not mounted, and says why', async () => {
      mounted.resolves(false);

      let refused = null;
      await syncthingService.scanFolder('fluxa_app').catch((error) => { refused = error; });

      sinon.assert.notCalled(fakePost);
      expect(refused?.code).to.equal('VOLUME_NOT_MOUNTED');
      sinon.assert.calledOnceWithExactly(mounted, path.join(appsFolderPath, 'fluxa_app'));
    });

    it('scans no folder in a drain whose volume is not mounted, and still waits on its peers', async () => {
      completion = () => ({ needBytes: 0, needItems: 0, needDeletes: 0 });
      mounted.resolves(false);
      const warn = sinon.stub(log, 'warn');

      const incomplete = await syncthingService.drainFoldersToPeers(1000);

      expect(incomplete).to.deep.equal([]);
      sinon.assert.notCalled(fakePost);
      sinon.assert.calledWithMatch(warn, /fluxa_app was not scanned: its volume is not mounted/);
    });

    it('scanFolder gives the scan the time it is allowed, and the client\'s own timeout otherwise', async () => {
      await syncthingService.scanFolder('fluxa_app', { timeoutMs: 1234 });
      await syncthingService.scanFolder('fluxa_app');

      expect(fakePost.firstCall.args[2]).to.deep.equal({ timeout: 1234 });
      expect(fakePost.secondCall.args[2]).to.equal(undefined);
    });

    it('gives each scan what is left of the drain\'s own time', async () => {
      completion = () => ({ needBytes: 0, needItems: 0, needDeletes: 0 });

      await syncthingService.drainFoldersToPeers(1000);

      const { timeout } = fakePost.firstCall.args[2];
      expect(timeout).to.be.greaterThan(0);
      expect(timeout).to.be.at.most(1000);
    });

    // syncthing answers a scan only once it is done, so a large folder can
    // outlast its time; the peers may still hold everything written before it.
    it('still waits on the peers of a folder whose scan did not finish', async () => {
      completion = () => ({ needBytes: 0, needItems: 0, needDeletes: 0 });
      fakePost = sinon.fake.rejects(Object.assign(new Error('timeout of 1000ms exceeded'), { code: 'ECONNABORTED' }));
      axios.create.returns({ get: fakeGet, post: fakePost });
      const warn = sinon.stub(log, 'warn');

      const incomplete = await syncthingService.drainFoldersToPeers(1000);

      expect(incomplete).to.deep.equal([]);
      const asked = fakeGet.getCalls().map((call) => call.args[0]).filter((reqPath) => reqPath.startsWith('/rest/db/completion'));
      expect(asked, 'the folder\'s peers were asked what they hold').to.have.length(1);
      sinon.assert.calledWithMatch(warn, /the scan of fluxa_app did not finish: timeout of 1000ms exceeded/);
    });

    it('does not wait for a peer that is not connected', async () => {
      completion = () => ({ needBytes: 0, needItems: 0, needDeletes: 0 });

      await syncthingService.drainFoldersToPeers(1000);

      const asked = fakeGet.getCalls().map((call) => call.args[0]).filter((reqPath) => reqPath.startsWith('/rest/db/completion'));
      expect(asked).to.have.length(1);
      expect(asked[0]).to.include(`device=${peer}`);
    });
  });

  // syncthing before v2.1.2 counts every directory as 128 bytes (v1 counts every
  // symlink too), so a folder of empty directories reads as holding data. These
  // reads take that off, by entry count, for the release the daemon reports.
  describe('a folder\'s counts in file bytes', () => {
    const folder = 'fluxapp_app';
    let version;
    let status;
    let get;

    beforeEach(() => {
      syncthingService.getAxiosCache().reset();
      syncthingService.setSyncthingRunningState(true);
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: null, stdout: '' });
      sinon.stub(fs, 'readFile').resolves(syncthingFixtures.configFile);
      get = sinon.fake(async (reqPath) => {
        if (reqPath === '/rest/system/version') return { data: { version } };
        if (reqPath.startsWith('/rest/db/status')) return { data: status };
        return {};
      });
      sinon.stub(axios, 'create').returns({ get });
    });

    afterEach(() => {
      syncthingService.getAxiosCache().reset();
      sinon.restore();
    });

    it('names the synthetic size each release counts', () => {
      const sized = (v) => syncthingService.nonFileEntryBytesForVersion(v);
      expect(sized('v1.30.0')).to.deep.equal({ directory: 128, symlink: 128 });
      expect(sized('v2.0.0')).to.deep.equal({ directory: 128, symlink: 0 });
      expect(sized('v2.0.15')).to.deep.equal({ directory: 128, symlink: 0 });
      expect(sized('v2.1.1')).to.deep.equal({ directory: 128, symlink: 0 });
      expect(sized('v2.1.2')).to.deep.equal({ directory: 0, symlink: 0 });
      expect(sized('v2.1.6-rc.1')).to.deep.equal({ directory: 0, symlink: 0 });
      expect(sized('v3.0.0')).to.deep.equal({ directory: 0, symlink: 0 });
      expect(() => sized('unknown-dev')).to.throw('cannot be read');
      expect(() => sized(undefined)).to.throw('cannot be read');
    });

    it('takes 128 off for each directory on v2.0.15, leaving nothing for a folder of scaffolding', async () => {
      version = 'v2.0.15';
      status = {
        globalBytes: 256, globalFiles: 1, globalDirectories: 2, needBytes: 0, needDirectories: 0, inSyncBytes: 256,
      };

      const result = await syncthingService.getDbStatusInFileBytes(folder);

      expect(result).to.include({ globalFileBytes: 0, needFileBytes: 0, inSyncFileBytes: 0 });
      expect(result.globalBytes, 'syncthing\'s own figure is kept').to.equal(256);
    });

    it('keeps the bytes of files on v2.0.15, needed and in sync alike', async () => {
      version = 'v2.0.15';
      status = {
        globalBytes: 256 + 1000, globalFiles: 2, globalDirectories: 2,
        needBytes: 128 + 400, needDirectories: 1, inSyncBytes: 128 + 600,
      };

      expect(await syncthingService.getDbStatusInFileBytes(folder))
        .to.include({ globalFileBytes: 1000, needFileBytes: 400, inSyncFileBytes: 600 });
    });

    it('gives what this node\'s own index holds in files, less 128 for each of its directories on v2.0.15', async () => {
      version = 'v2.0.15';
      status = {
        globalBytes: 5128, globalDirectories: 1, needBytes: 0, inSyncBytes: 5128, localBytes: 128 + 40, localDirectories: 1,
      };

      expect((await syncthingService.getDbStatusInFileBytes(folder)).localFileBytes).to.equal(40);
    });

    it('gives no local figure when syncthing gave none', async () => {
      version = 'v2.1.5';
      status = { globalBytes: 1000, needBytes: 0, inSyncBytes: 1000 };

      expect((await syncthingService.getDbStatusInFileBytes(folder)).localFileBytes).to.equal(null);
    });

    it('gives no need figure when syncthing gave none', async () => {
      version = 'v2.1.5';
      status = { globalBytes: 1000, inSyncBytes: 1000, localBytes: 0 };

      expect((await syncthingService.getDbStatusInFileBytes(folder)).needFileBytes).to.equal(null);
    });

    it('takes nothing off from v2.1.2, where directories count 0', async () => {
      version = 'v2.1.5';
      status = {
        globalBytes: 1000, globalFiles: 2, globalDirectories: 2, needBytes: 400, needDirectories: 1, inSyncBytes: 600,
      };

      expect(await syncthingService.getDbStatusInFileBytes(folder))
        .to.include({ globalFileBytes: 1000, needFileBytes: 400, inSyncFileBytes: 600 });
    });

    it('takes 128 off for each symlink on v1 as well', async () => {
      version = 'v1.30.0';
      status = {
        globalBytes: 2 * 128 + 128 + 50, globalDirectories: 2, globalSymlinks: 1, needBytes: 0, inSyncBytes: 2 * 128 + 128 + 50,
      };

      expect((await syncthingService.getDbStatusInFileBytes(folder)).globalFileBytes).to.equal(50);
    });

    // A restart between the two reads pairs one daemon's counts with another's
    // release. Status first means that can only be an older daemon's counts with a
    // newer release, which takes nothing off - never bytes off counts without them.
    it('reads the counts before the release', async () => {
      version = 'v2.0.15';
      status = { globalBytes: 0 };

      await syncthingService.getDbStatusInFileBytes(folder);

      const asked = get.getCalls().map((call) => call.args[0]).filter((p) => p.startsWith('/rest/'));
      expect(asked.indexOf('/rest/system/version')).to.be.greaterThan(asked.findIndex((p) => p.startsWith('/rest/db/status')));
    });

    it('gives no figure when the release cannot be read', async () => {
      version = 'nightly';
      status = { globalBytes: 256, globalDirectories: 2 };

      const result = await syncthingService.getDbStatusInFileBytes(folder).catch((err) => err);

      expect(result).to.be.an('error');
    });
  });

  describe('syncthing health robustness', () => {
    const deviceId = 'AEYDK6D-2U3U5AI-MEDDSIE-5WC7F0K-FDLAOJQ-24AFG44-Z2B749L-BOUX3QM';
    const metaBody = `var metadata = {"authenticated":true,"deviceID":"${deviceId}","deviceIDShort":"AEYDK6D"};\n`;
    let fakeMeta;

    const wireSyncthing = (metaStub) => {
      const get = sinon.fake(async (reqPath) => {
        if (reqPath === '/meta.js') return metaStub();
        if (reqPath === '/rest/noauth/health') return { status: 'success', data: { status: 'OK' } };
        if (reqPath === '/rest/system/ping') return { status: 'success', data: { ping: 'pong' } };
        return {};
      });
      sinon.stub(axios, 'create').returns({ get });
    };

    beforeEach(() => {
      // Start from a clean axios instance and id cache so this block's stub is
      // the one used, not an instance a prior test left warm in the cache.
      syncthingService.getAxiosCache().reset();
      syncthingService.resetDeviceIdCache();
      syncthingService.setSyncthingRunningState(true);
      // getConfigFile runs chown/chmod via runCommand to read the api key; stub it
      // so no real sudo fires and the key is read from the fixture below.
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: null, stdout: '' });
      sinon.stub(fs, 'readFile').resolves(syncthingFixtures.configFile);
      fakeMeta = sinon.stub().resolves({ status: 'success', data: metaBody });
      wireSyncthing(fakeMeta);
    });

    afterEach(() => {
      syncthingService.getAxiosCache().reset();
      syncthingService.resetDeviceIdCache();
      syncthingService.setSyncthingRunningState(true);
      sinon.restore();
    });

    it('holds no device id until the sentinel has read one, then the one it read - and never asks syncthing itself', async () => {
      expect(syncthingService.heldDeviceId()).to.equal(null);
      expect(fakeMeta.callCount, 'reading what is held asked syncthing').to.equal(0);

      await syncthingService.refreshSyncthingHealth();
      const asked = fakeMeta.callCount;

      expect(syncthingService.heldDeviceId()).to.equal(deviceId);
      expect(fakeMeta.callCount, 'reading what is held asked syncthing').to.equal(asked);
    });

    it('caches the device id - a second read does not re-probe syncthing', async () => {
      const first = await syncthingService.getDeviceId();
      const second = await syncthingService.getDeviceId();

      expect(first).to.equal(deviceId);
      expect(second).to.equal(deviceId);
      expect(fakeMeta.callCount).to.equal(1);
    });

    it('getDeviceId does not touch the health flag - peer reads cannot move it', async () => {
      syncthingService.setSyncthingRunningState(false);

      const id = await syncthingService.getDeviceId();

      expect(id).to.equal(deviceId);
      expect(syncthingService.isRunning()).to.equal(false);
    });

    // Who owns the daemon is two facts, not one, and reading either environment
    // variable alone gets a real case wrong. A legacy node pointed at a syncthing
    // on another host is the case that has no equivalent in production and is
    // exactly what the harness boots: FluxOS treating it as its own spawned a
    // second, unconfigured daemon beside the stub, which then went looking for
    // discovery servers, relays and STUN.
    describe('who owns the syncthing daemon', () => {
      const cases = [
        ['legacy node, syncthing on this host', '127.0.0.1', false, true],
        ['the same by name', 'localhost', false, true],
        ['the same over v6', '::1', false, true],
        ['Arcane ships and supervises it, so FluxOS stands back', '127.0.0.1', true, false],
        ['syncthing on another host cannot be stopped or reinstalled from here', '31.200.0.9', false, false],
        ['and neither can it on Arcane', '31.200.0.9', true, false],
      ];

      cases.forEach(([name, ip, arcane, expected]) => {
        it(name, () => {
          expect(syncthingService.supervisesSyncthing(ip, arcane)).to.equal(expected);
        });
      });
    });

    it('keeps health up through a blip: the last success is still fresh', async () => {
      syncthingService.resetDeviceIdCache();
      fakeMeta.throws(new Error('syncthing busy'));

      await syncthingService.refreshSyncthingHealth();
      await syncthingService.refreshSyncthingHealth();
      await syncthingService.refreshSyncthingHealth();

      expect(
        syncthingService.isRunning(),
        'a run of failed probes inside the window flipped the node, which is what fails a benchmark over nothing',
      ).to.equal(true);
    });

    // The point of deriving health rather than storing it: NOTHING has to write
    // a failure. Every way the sentinel can fail to land a probe - a throw out
    // of the repair path, a sentinel that never starts because the binary is
    // missing, the loop dying outright - arrives here as the same thing. No
    // probe has succeeded lately, so the node is not running syncthing.
    it('reports not running once no probe has succeeded inside the window, with nothing having written a failure', () => {
      syncthingService.resetDeviceIdCache();
      expect(syncthingService.isRunning(), 'fixture: healthy to begin with').to.equal(true);

      // Not one call into the service: this is the sentinel simply never coming
      // back, which is the case a stored flag reports as healthy forever.
      const restore = advanceMonotonic(5 * 60 * 1000 + 1);

      try {
        expect(
          syncthingService.isRunning(),
          'the sentinel stopped landing probes and the node still claimed syncthing was fine',
        ).to.equal(false);
      } finally {
        restore();
      }
    });

    // The window is elapsed time, so it is measured on the monotonic clock. A
    // node boots, ntp steps the wall clock, and a window measured on Date.now()
    // expires on the spot or never - and boot is precisely when this window is
    // load-bearing, because it is the one covering the first probe.
    it('an ntp step does not move health, forwards or backwards', () => {
      syncthingService.resetDeviceIdCache();

      const realNow = Date.now;
      Date.now = () => realNow() + 60 * 60 * 1000;
      try {
        expect(syncthingService.isRunning(), 'the wall clock jumped an hour forward and expired the window').to.equal(true);
      } finally {
        Date.now = realNow;
      }

      syncthingService.setSyncthingRunningState(false);
      Date.now = () => realNow() - 60 * 60 * 1000;
      try {
        expect(syncthingService.isRunning(), 'the wall clock jumped an hour back and made a stale reading fresh').to.equal(false);
      } finally {
        Date.now = realNow;
      }
    });

    // Three states, not two. Until the sentinel starts there is no reading to be
    // stale, and either default is a lie: healthy invents a probe that never
    // ran, unhealthy blames syncthing for a check this node has not made.
    describe('before anything has measured syncthing', () => {
      beforeEach(() => {
        syncthingService.setSyncthingUnmeasured();
      });

      it('says so, rather than guessing in either direction', () => {
        expect(syncthingService.healthState()).to.equal(syncthingService.SYNCTHING_HEALTH.UNMEASURED);
      });

      it('is not "running" - nothing should scrape a daemon no probe has reached', () => {
        expect(syncthingService.isRunning()).to.equal(false);
      });

      // The boot defect this exists for: the sentinel starts behind whatever
      // else startFluxFunctions is waiting on, and a node that stamped itself
      // healthy at module load went stale before the first probe ever ran -
      // then told fluxbench its syncthing was broken.
      it('stays unmeasured however long the sentinel takes to start', () => {
        const restore = advanceMonotonic(60 * 60 * 1000);

        try {
          expect(syncthingService.healthState()).to.equal(syncthingService.SYNCTHING_HEALTH.UNMEASURED);
        } finally {
          restore();
        }
      });
    });

    // The other half: unmeasured must not become a place to hide. Once the
    // sentinel has taken the question on, silence is a fault - and the sentinel
    // stamps itself before the binary wait, which is where a legacy node with
    // no syncthing executable sits for ever.
    describe('once the sentinel has taken responsibility', () => {
      it('holds unmeasured for one window while the first probe lands', () => {
        syncthingService.setSyncthingUnmeasured();
        syncthingService.noteMeasurementStarted();

        expect(syncthingService.healthState()).to.equal(syncthingService.SYNCTHING_HEALTH.UNMEASURED);
      });

      // The node that has never worked is the more serious of the two, and it is
      // the one the old boolean could not say anything about: it reached
      // UNHEALTHY from UNMEASURED rather than from OK, so a check written as
      // "was healthy, is not now" stayed silent through the whole outage.
      it('says so in the log when it gives up on a syncthing that never answered', async () => {
        const errorSpy = sinon.spy(log, 'error');
        syncthingService.setSyncthingUnmeasured();
        syncthingService.noteMeasurementStarted();
        fakeMeta.throws(new Error('syncthing has never come up'));

        await syncthingService.refreshSyncthingHealth();
        sinon.assert.neverCalledWithMatch(errorSpy, /marking syncthing not running/);

        const restore = advanceMonotonic(5 * 60 * 1000 + 1);
        try {
          await syncthingService.refreshSyncthingHealth();
        } finally {
          restore();
        }

        sinon.assert.calledWithMatch(errorSpy, /marking syncthing not running/);
      });

      // A log that says a node went down and never says it came back reads as a
      // node still down. Only from unhealthy: a first probe landing after boot
      // is the node starting up, not a recovery.
      it('says so in the log when syncthing comes back', async () => {
        const infoSpy = sinon.spy(log, 'info');
        syncthingService.setSyncthingUnmeasured();
        syncthingService.noteMeasurementStarted();
        fakeMeta.throws(new Error('syncthing is down'));

        const restore = advanceMonotonic(5 * 60 * 1000 + 1);
        try {
          await syncthingService.refreshSyncthingHealth();
        } finally {
          restore();
        }
        sinon.assert.neverCalledWithMatch(infoSpy, /marking syncthing running/);

        fakeMeta.resetBehavior();
        fakeMeta.resolves({
          status: 'success', data: `var metadata = {"authenticated":true,"deviceID":"${deviceId}","deviceIDShort":"AEYDK6D"};\n`,
        });

        await syncthingService.refreshSyncthingHealth();

        sinon.assert.calledWithMatch(infoSpy, /marking syncthing running/);
      });

      it('says nothing when the first probe of the node\'s life lands', async () => {
        const infoSpy = sinon.spy(log, 'info');
        syncthingService.setSyncthingUnmeasured();
        syncthingService.noteMeasurementStarted();

        await syncthingService.refreshSyncthingHealth();

        sinon.assert.neverCalledWithMatch(infoSpy, /marking syncthing running/);
      });

      it('reports unhealthy once that window passes with no probe having succeeded', () => {
        syncthingService.setSyncthingUnmeasured();
        syncthingService.noteMeasurementStarted();

        const restore = advanceMonotonic(5 * 60 * 1000 + 1);
        try {
          expect(
            syncthingService.healthState(),
            'a node whose syncthing binary is missing never leaves the wait, and unmeasured would hide it for ever',
          ).to.equal(syncthingService.SYNCTHING_HEALTH.UNHEALTHY);
        } finally {
          restore();
        }
      });
    });

    it('a single success restores health', async () => {
      syncthingService.setSyncthingRunningState(false);
      expect(syncthingService.isRunning()).to.equal(false);

      fakeMeta.resolves({ status: 'success', data: metaBody });
      await syncthingService.refreshSyncthingHealth();

      expect(syncthingService.isRunning()).to.equal(true);
    });

    // probeSyncthing promises {ok, deviceId}. It used to parse the meta body
    // outside its own try, so a body that answered but did not parse threw at
    // the caller instead - and a throw out of refreshSyncthingHealth is one more
    // way for a pass to record nothing.
    it('a meta body that does not parse is a failed probe, not a throw', async () => {
      syncthingService.resetDeviceIdCache();
      fakeMeta.resolves({ status: 'success', data: 'not json at all' });

      const result = await syncthingService.refreshSyncthingHealth();

      expect(result, 'the probe reported success on a body it could not read').to.equal(false);
    });

    it('stopSyncthing drops the cached id, so the next read re-probes', async () => {
      await syncthingService.getDeviceId();
      expect(fakeMeta.callCount).to.equal(1);

      await syncthingService.stopSyncthing();
      await syncthingService.getDeviceId();

      expect(fakeMeta.callCount).to.equal(2);
    });
  });

  describe('adjustSyncthing listen addresses', () => {
    let patch;
    let configOptions;

    beforeEach(() => {
      ({ configOptions } = syncthingFixtures);
      syncthingService.getAxiosCache().reset();
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
      sinon.stub(fs, 'readFile').resolves(syncthingFixtures.configFile);
      const get = sinon.fake(async (reqPath) => {
        if (reqPath === '/rest/config/options') return { data: configOptions };
        return { data: {} };
      });
      patch = sinon.fake.resolves({ data: {} });
      sinon.stub(axios, 'create').returns({ get, patch, put: sinon.fake.resolves({ data: {} }) });
    });

    afterEach(() => {
      syncthingService.getAxiosCache().reset();
      sinon.restore();
    });

    it('has syncthing listen over TCP alone', async () => {
      await syncthingService.adjustSyncthing();

      const options = patch.getCalls().find((call) => call.args[0] === '/rest/config/options');
      expect(options, 'the options written').to.not.equal(undefined);
      expect(options.args[1].listenAddresses).to.deep.equal([`tcp://:${+config.server.apiport + 2}`]);
    });

    it('leaves syncthing\'s listener to configd behind the front proxy', async () => {
      configOptions = { ...syncthingFixtures.configOptions, globalAnnounceEnabled: true };
      const socketBefore = process.env.FLUXOS_API_SOCKET;
      process.env.FLUXOS_API_SOCKET = '/run/fluxos/api.sock';
      try {
        await syncthingService.adjustSyncthing();
      } finally {
        if (socketBefore === undefined) delete process.env.FLUXOS_API_SOCKET;
        else process.env.FLUXOS_API_SOCKET = socketBefore;
      }

      const options = patch.getCalls().find((call) => call.args[0] === '/rest/config/options');
      expect(options, 'the options written').to.not.equal(undefined);
      expect(options.args[1]).to.not.have.property('listenAddresses');
      expect(options.args[1]).to.include({ globalAnnounceEnabled: false, natEnabled: false });
    });
  });

  describe('installSyncthingIdempotently tests', () => {
    let runCmdStub;
    let infoSpy;
    let errorSpy;

    beforeEach(() => {
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
      infoSpy = sinon.spy(log, 'info');
      errorSpy = sinon.spy(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return without installing if syncthing already installed', async () => {
      const version = 'syncthing v1.27.3 "Gold Grasshopper" (go1.21.6 linux-amd64) debian@github.syncthing.net 2024-01-15 03:45:19 UTC [noupgrade]';
      runCmdStub.resolves({ stdout: version });

      await syncthingService.installSyncthingIdempotently();

      sinon.assert.calledWithExactly(runCmdStub, 'syncthing', { logError: false, params: ['--version'] });
      sinon.assert.calledWithExactly(infoSpy, 'Checking if Syncthing is installed...');
      sinon.assert.calledWithExactly(infoSpy, 'Syncthing already installed. Version: v1.27.3 ');
      sinon.assert.notCalled(errorSpy);
    });

    it('should run install syncthing script if syncthing not installed and log outcome', async () => {
      const scriptPath = '/home/testuser/helpers/installSyncthing.sh';
      sinon.stub(path, 'join').returns(scriptPath);

      // this wouldn't usually happen but easier to stub the same for both calls
      runCmdStub.resolves({ stdout: '', error: null });

      await syncthingService.installSyncthingIdempotently();

      sinon.assert.calledWithExactly(runCmdStub, scriptPath);
      sinon.assert.calledWithExactly(infoSpy, 'Installing Syncthing...');
      sinon.assert.calledWithExactly(infoSpy, 'Syncthing installed');

      sinon.assert.notCalled(errorSpy);
    });
  });

  describe('configureDirectories tests', () => {
    let runCmdStub;

    beforeEach(() => {
      runCmdStub = sinon.stub(serviceHelper, 'runCommand').resolves();
      sinon.stub(os, 'homedir').returns('/home/testuser');
      sinon.stub(os, 'userInfo').returns({ username: 'testuser' });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call mkdir -p for the syncthing dir', async () => {
      await syncthingService.configureDirectories();

      sinon.assert.calledWithExactly(runCmdStub, 'mkdir', { params: ['-p', '/home/testuser/.config/syncthing'] });
    });

    it('should chown the main .config dir to the running user', async () => {
      await syncthingService.configureDirectories();

      sinon.assert.calledWithExactly(runCmdStub, 'chown', { runAsRoot: true, params: ['testuser:testuser', '/home/testuser/.config'] });
    });

    it('should chown the syncthing dir to the running user', async () => {
      await syncthingService.configureDirectories();

      sinon.assert.calledWithExactly(runCmdStub, 'chown', { runAsRoot: true, params: ['testuser:testuser', '/home/testuser/.config/syncthing'] });
    });
  });

  describe('systemPause / systemResume endpoint paths', () => {
    // Contract: pause posts to /rest/system/pause, resume posts to /rest/system/resume.
    // Resume is load-bearing for stuck-folder recovery (device pause/resume nudge): a
    // resume that actually pauses would wedge the device permanently.
    let fakePost;
    const deviceId = 'AEYDK6D-2U3U5AI-MEDDSIE-5WC7F0K-FDLAOJQ-24AFG44-Z2B749L-BOUX3QM';

    beforeEach(() => {
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
      sinon.stub(fs, 'readFile').resolves(syncthingFixtures.configFile);
      fakePost = sinon.fake.resolves({ data: '' });
      sinon.stub(axios, 'create').returns({ post: fakePost });
    });

    afterEach(async () => {
      await syncthingService.syncthingController().abort();
      syncthingService.getAxiosCache().reset();
      sinon.restore();
    });

    it('systemPause posts to /rest/system/pause with the device', async () => {
      await syncthingService.systemPause(deviceId);
      sinon.assert.calledOnce(fakePost);
      expect(fakePost.firstCall.args[0]).to.equal(`/rest/system/pause?device=${deviceId}`);
    });

    it('systemResume posts to /rest/system/resume with the device', async () => {
      await syncthingService.systemResume(deviceId);
      sinon.assert.calledOnce(fakePost);
      expect(fakePost.firstCall.args[0]).to.equal(`/rest/system/resume?device=${deviceId}`);
    });

    it('systemResume posts to /rest/system/resume for all devices when none given', async () => {
      await syncthingService.systemResume();
      sinon.assert.calledOnce(fakePost);
      expect(fakePost.firstCall.args[0]).to.equal('/rest/system/resume');
    });
  });

  describe('stopSyncthing tests', () => {
    let runCmdStub;
    let infoSpy;
    let errorSpy;

    beforeEach(() => {
      runCmdStub = sinon.stub(serviceHelper, 'runCommand');
      infoSpy = sinon.spy(log, 'info');
      errorSpy = sinon.spy(log, 'error');
    });

    afterEach(async () => {
      await syncthingService.syncthingController().abort();
      syncthingService.getAxiosCache().reset();
      sinon.restore();
    });

    it('should return immediately if controller aborted already', async () => {
      const stc = syncthingService.syncthingController();

      // we lock the controller first, so that when we call abort, it doesn't immediately resolve
      // and create a new abortController, in this test it isn't strictly necessary but in real world,
      // it would be
      await stc.lock.enable();

      const promise = stc.abort();

      await syncthingService.stopSyncthing();

      expect(stc.aborted).to.be.true;
      sinon.assert.notCalled(runCmdStub);

      stc.lock.disable();
      await promise;
    });

    const TERM = { runAsRoot: true, logError: false, params: HOST_SYNCTHING };
    const KILL = { runAsRoot: true, logError: false, params: ['-KILL', ...HOST_SYNCTHING] };
    // pgrep answers running until `exitAfter` checks have been made.
    const syncthingExitsAfter = (exitAfter) => {
      let checks = 0;
      runCmdStub.callsFake(async (cmd) => {
        if (cmd !== 'pgrep') return {};
        checks += 1;
        return { stdout: checks <= exitAfter ? '1234' : '' };
      });
    };

    it('signals nothing when syncthing is not running', async () => {
      syncthingExitsAfter(0);

      await syncthingService.stopSyncthing();

      sinon.assert.calledOnceWithExactly(runCmdStub, 'pgrep', { runAsRoot: true, params: HOST_SYNCTHING, logError: false });
    });

    it('returns once syncthing exits after SIGTERM, sending no SIGKILL', async () => {
      const clock = sinon.useFakeTimers();
      // Running at the first check and for the next ten seconds of the wait.
      syncthingExitsAfter(1 + 40);

      let returned = false;
      const promise = syncthingService.stopSyncthing().then(() => { returned = true; });
      await clock.tickAsync(9000);
      expect(returned, 'returned while syncthing was still running').to.equal(false);
      await clock.tickAsync(2000);
      await promise;

      sinon.assert.calledWithExactly(infoSpy, 'Stopping syncthing service gracefully');
      sinon.assert.calledWithExactly(runCmdStub, 'pkill', TERM);
      sinon.assert.neverCalledWith(runCmdStub, 'pkill', KILL);
      sinon.assert.notCalled(errorSpy);
    });

    it('sends SIGKILL to a syncthing still running fifteen seconds after SIGTERM, and returns once it has exited', async () => {
      const clock = sinon.useFakeTimers();
      // Running through the whole SIGTERM wait, then gone after one check of the SIGKILL wait.
      syncthingExitsAfter(1 + 61 + 1);
      const warnSpy = sinon.spy(log, 'warn');

      const promise = syncthingService.stopSyncthing();
      await clock.tickAsync(14000);
      sinon.assert.neverCalledWith(runCmdStub, 'pkill', KILL);
      await clock.tickAsync(2000);
      await promise;

      sinon.assert.callOrder(
        runCmdStub.withArgs('pkill', TERM),
        runCmdStub.withArgs('pkill', KILL),
      );
      sinon.assert.calledWithMatch(warnSpy, /still running 15s after SIGTERM; sending SIGKILL/);
      sinon.assert.neverCalledWith(runCmdStub, 'kill');
    });

    it('stops the host\'s syncthing and leaves an app container\'s running', async () => {
      const clock = sinon.useFakeTimers();
      const host = hostAndContainerSyncthing();
      runCmdStub.callsFake(host.runCommand);

      const promise = syncthingService.stopSyncthing().then(() => null, (error) => error);
      await clock.tickAsync(25000);
      const error = await promise;

      expect(error).to.equal(null);
      expect(host.alive()).to.deep.equal(['5150']);
      sinon.assert.neverCalledWith(runCmdStub, 'pkill', KILL);
    });

    it('throws when syncthing is still running after SIGKILL, so nothing is started beside it', async () => {
      const clock = sinon.useFakeTimers();
      syncthingExitsAfter(Infinity);

      const promise = syncthingService.stopSyncthing().then(() => null, (error) => error);
      await clock.tickAsync(25000);
      const error = await promise;

      expect(error?.message).to.match(/still running 5s after SIGKILL; not starting another/);
      sinon.assert.calledWithExactly(runCmdStub, 'pkill', KILL);
    });
  });
  describe('runSyncthingSentinel tests', () => {
    const deviceId = 'AEYDK6D-2U3U5AI-MEDDSIE-5WC7F0K-FDLAOJQ-24AFG44-Z2B749L-BOUX3QM';

    let fakeMeta;
    let fakeGet;
    let runCmdStub;
    let fakeConfigOptions;
    let fakeConfigDefaults;
    let fakeConfigFolders;
    let fakeGuiConfig;
    let fakePerformRequest;
    let fakeRestartRequired;
    let spawnStub;
    let infoSpy;
    let unrefStub;

    beforeEach(() => {
      infoSpy = sinon.spy(log, 'info');
      unrefStub = sinon.stub();
      runCmdStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
      spawnStub = sinon.stub(childProcess, 'spawn').returns({ unref: unrefStub });
      sinon.stub(os, 'homedir').returns('/home/testuser');
      sinon.stub(process, 'cwd').returns('/home/testuser/flux');
      // for getSynchingApiKey
      sinon.stub(fs, 'readFile').resolves().resolves(syncthingFixtures.configFile);
      // the apps folder the launch asks the propagation of
      sinon.stub(fs, 'stat').resolves({});
      // the numeric id tables the sentinel writes
      sinon.stub(fs, 'mkdir').resolves();
      sinon.stub(fs, 'writeFile').resolves();
      // syncthing's key is in its home, unless a test says otherwise
      sinon.stub(fs, 'access').resolves();
      syncthingService.setNumericIdTablesChecked(false);
      // no collateral yet: the identity record is left for a later pass
      sinon.stub(generalService, 'obtainNodeCollateralInformation').rejects(new Error('daemon not answering'));
      syncthingService.resetIdentityState();

      fakeMeta = sinon.stub().resolves({
        status: 'success', data: `var metadata = {"authenticated":true,"deviceID":"${deviceId}","deviceIDShort":"AEYDK6D"};\n`,
      });

      // we use these so we can skip doing work in the adjustSyncthing function
      fakeConfigOptions = sinon.stub().rejects(Error('Test fakeConfigOptions Error'));
      fakeConfigDefaults = sinon.stub().rejects(Error('Test fakeConfigDefaults Error'));
      fakeConfigFolders = sinon.stub().rejects(Error('Test fakeConfigFolders Error'));
      fakeGuiConfig = sinon.stub().rejects(Error('Test fakeGuiConfig Error'));
      fakeRestartRequired = sinon.stub().rejects(Error('Test fakeRestartRequired Error'));

      fakeGet = sinon.fake(async (reqPath) => {
        if (reqPath === '/meta.js') {
          return fakeMeta();
        } if (reqPath === '/rest/noauth/health') {
          return { status: 'success', data: { status: 'OK' } };
        } if (reqPath === '/rest/system/ping') {
          return { status: 'success', data: { ping: 'pong' } };
        } if (reqPath === '/rest/config/options') {
          // use this as a counter
          return fakeConfigOptions();
        } if (reqPath === '/rest/config/defaults/folder') {
          // use this as a counter
          return fakeConfigDefaults();
        } if (reqPath === '/rest/config/folders') {
          // use this as a counter
          return fakeConfigFolders();
        } if (reqPath === '/rest/config/gui') {
          // use this as a counter
          return fakeGuiConfig();
        } if (reqPath === '/rest/config/restart-required') {
          // use this as a counter
          return fakeRestartRequired();
        }
        return { data: 'Intentional failure' };
      });
      fakePerformRequest = { get: fakeGet };
      sinon.stub(axios, 'create').returns(fakePerformRequest);
    });

    afterEach(async () => {
      await syncthingService.syncthingController().abort();
      syncthingService.getAxiosCache().reset();
      sinon.restore();
    });

    // The declaration has to be made BY the sentinel, or unmeasured becomes a
    // place a broken node hides: nothing else stamps it, so a sentinel that
    // stopped calling this would leave health permanently without a verdict.
    it('declares that it is now measuring syncthing, before anything can block', async () => {
      syncthingService.setSyncthingUnmeasured();
      expect(
        syncthingService.healthState(),
        'fixture: no measurement yet',
      ).to.equal(syncthingService.SYNCTHING_HEALTH.UNMEASURED);

      // Deliberately not awaited: the declaration is the first statement, so it
      // has already happened by the time this call yields. That is the property
      // - a legacy node with no syncthing binary never leaves the wait below it,
      // and a stamp placed after that wait would never be reached on the one
      // node whose syncthing is actually broken.
      const started = syncthingService.startSyncthingSentinel();

      const restore = advanceMonotonic(5 * 60 * 1000 + 1);
      try {
        expect(
          syncthingService.healthState(),
          'the sentinel never took the question on, so silence could never become a fault',
        ).to.equal(syncthingService.SYNCTHING_HEALTH.UNHEALTHY);
      } finally {
        restore();
        await syncthingService.stopSyncthingSentinel();
        await started.catch(() => {});
      }
    });

    // Boot asks more than once: startFluxFunctions retries itself every 15s
    // after a throw. A second declaration would restart the window each time,
    // so a node whose syncthing never answered would sit in unmeasured - which
    // refuses nobody - for as long as boot kept failing.
    it('takes the question on once, so a retrying boot cannot restart the window', async function () {
      // The first start runs a full sentinel pass, whose repair path sleeps.
      this.timeout(30000);
      syncthingService.setSyncthingUnmeasured();

      const started = syncthingService.startSyncthingSentinel();

      const restore = advanceMonotonic(5 * 60 * 1000 + 1);
      try {
        const retried = syncthingService.startSyncthingSentinel();

        expect(
          syncthingService.healthState(),
          'boot asked again and the window started over, so silence never became a fault',
        ).to.equal(syncthingService.SYNCTHING_HEALTH.UNHEALTHY);

        await retried.catch(() => {});
      } finally {
        restore();
        await syncthingService.stopSyncthingSentinel();
        await started.catch(() => {});
      }
    });

    it('notes what syncthing\'s listener is on a pass that fails', async () => {
      syncthingService.setListenerState(null);
      fs.mkdir.rejects(new Error('EACCES: permission denied'));
      const told = sinon.stub();
      syncthingService.onListenerStateKnown(told);

      try {
        const ms = await syncthingService.runSyncthingSentinel();

        expect(ms, 'the pass failed').to.equal(2 * config.syncthing.sentinelIntervalMs);
        sinon.assert.calledOnce(told);
      } finally {
        syncthingService.setListenerState(null);
      }
    });

    it('goes on with its pass when the identity could not be replaced, and logs that once', async () => {
      syncthingService.resetIdentityState();
      runCmdStub.withArgs('rm').resolves({ error: new Error('Operation not permitted') });
      const errors = sinon.spy(log, 'error');
      syncthingService.requestIdentityRegeneration('test');
      try {
        expect(await syncthingService.runSyncthingSentinel(), 'the pass went on').to.equal(config.syncthing.sentinelIntervalMs);
        expect(await syncthingService.runSyncthingSentinel()).to.equal(config.syncthing.sentinelIntervalMs);

        expect(runCmdStub.withArgs('rm').callCount, 'tried on each pass').to.equal(2);
        sinon.assert.calledOnce(errors.withArgs(sinon.match('Syncthing identity not replaced')));
      } finally {
        syncthingService.resetIdentityState();
      }
    });

    it('goes on with its pass when the identity record could not be written, and writes it on the next', async () => {
      syncthingService.resetIdentityState();
      generalService.obtainNodeCollateralInformation.resolves({ txhash: 'a'.repeat(64), txindex: 0 });
      const recordWrite = fs.writeFile.withArgs(sinon.match((file) => path.basename(file) === 'flux-identity.json'));
      recordWrite.onFirstCall().rejects(new Error('ENOSPC: no space left on device'));
      recordWrite.resolves();
      try {
        expect(await syncthingService.runSyncthingSentinel(), 'the pass went on').to.equal(config.syncthing.sentinelIntervalMs);
        sinon.assert.calledOnce(fakeConfigOptions);

        await syncthingService.runSyncthingSentinel();
        await syncthingService.runSyncthingSentinel();
        expect(recordWrite.callCount, 'written once more, and then left').to.equal(2);
      } finally {
        syncthingService.resetIdentityState();
      }
    });

    it('never asks syncthing whether a restart is required', async () => {
      // requiresRestart is a one-way latch FluxOS cannot set: it is written only
      // for auditEnabled/auditFile, which FluxOS never touches. So a true here is
      // always something else's, set hours earlier and never cleared - and this
      // runs every eight minutes, so acting on it restarts the daemon on every
      // pass until syncthing's own supervisor gives up and leaves it down.
      await syncthingService.runSyncthingSentinel();

      sinon.assert.notCalled(fakeRestartRequired);
    });

    it('should call adjustSyncthing on the first iteration', async () => {
      const ms = await syncthingService.runSyncthingSentinel();
      expect(ms).to.equal(60000);
      sinon.assert.callCount(fakeConfigOptions, 1);
    });

    it('should call adjustSyncthing every eight runs under normal conditions', async () => {
      const DEFAULT_WAIT = 60000;

      const clock = sinon.useFakeTimers();

      const stc = syncthingService.syncthingController();

      stc.startLoop(syncthingService.runSyncthingSentinel);

      // allow first iteration to run (counter starts at 0, is at 1 after it's run)
      await clock.tickAsync(10);

      // we are using fakeConfigOptions as a proxy for adjustSynthing function.
      sinon.assert.callCount(fakeConfigOptions, 1);
      expect(stc.loopCount).to.equal(1);

      // allow some more iterations to run
      await clock.tickAsync(4 * DEFAULT_WAIT);

      // assert adjustSynthing hasn't been called again
      sinon.assert.callCount(fakeConfigOptions, 1);
      expect(stc.loopCount).to.equal(5);

      // go to 8th iteration
      await clock.tickAsync(4 * DEFAULT_WAIT);
      sinon.assert.callCount(fakeConfigOptions, 2);

      // runSyncthingSentinel resets the loopCount to 0
      expect(stc.loopCount).to.equal(1);

      await stc.abort();
    });

    it('should stop syncthing if there is a problem with the service', async () => {
      const clock = sinon.useFakeTimers();

      // simulate syncthing error
      fakeMeta.rejects(Error('Fake Meta Error'));

      // fake syncthing running then not running
      let pgrepCalls = 0;
      runCmdStub.callsFake(async (cmd) => {
        if (cmd === 'pgrep' && !pgrepCalls) {
          pgrepCalls += 1;
          return { stdout: 'syncthing is running' };
        }
        if (cmd === 'pgrep') return { stdout: '' };
        return { error: null };
      });

      const promise = syncthingService.runSyncthingSentinel();
      await clock.tickAsync(6000);
      await promise;

      sinon.assert.calledWithExactly(runCmdStub, 'pkill', { runAsRoot: true, logError: false, params: HOST_SYNCTHING });
    });

    it('should install syncthing if there is a problem with the service', async () => {
      const clock = sinon.useFakeTimers();

      // simulate syncthing error
      fakeMeta.rejects(Error('Fake Meta Error'));

      // fake syncthing not running
      runCmdStub.callsFake(async (cmd) => {
        if (cmd === 'pgrep') {
          return { stdout: '' };
        } if (cmd === 'syncthing') {
          return { stdout: '' };
        }
        return { error: null };
      });

      const promise = syncthingService.runSyncthingSentinel();
      await clock.tickAsync(5000);
      await promise;

      sinon.assert.calledWithExactly(infoSpy, 'Installing Syncthing...');
      sinon.assert.calledWithExactly(runCmdStub, '/home/testuser/flux/helpers/installSyncthing.sh');
      sinon.assert.calledWithExactly(infoSpy, 'Syncthing installed');
    });

    it('should configure syncthing permissions if there is a problem with the service', async () => {
      const clock = sinon.useFakeTimers();

      // simulate syncthing error
      fakeMeta.rejects(Error('Fake Meta Error'));

      // fake syncthing not running
      runCmdStub.callsFake(async (cmd) => {
        if (cmd === 'pgrep') {
          return { stdout: '' };
        } if (cmd === 'syncthing') {
          return { stdout: 'syncthing installed' };
        } if (cmd === 'findmnt') {
          return { stdout: '{"filesystems":[{"target":"/","propagation":"shared"}]}' };
        }
        return { error: null };
      });

      const promise = syncthingService.runSyncthingSentinel();
      await clock.tickAsync(5000);
      await promise;

      // already tested this, this is just to make sure that configureDirectories is called
      sinon.assert.calledWithExactly(runCmdStub, 'mkdir', { params: ['-p', '/home/testuser/.config/syncthing'] });
    });

    it('should spawn a new syncthing process if there is a problem with the service', async () => {
      const clock = sinon.useFakeTimers();

      const expected = 'sudo nohup unshare --mount --propagation slave '
        + `sh -c '${LAUNCH_SCRIPT}' `
        + "syncthing '/home/testuser/.config/syncthing/numeric-ids/passwd' '/home/testuser/.config/syncthing/numeric-ids/group' "
        + "'/home/testuser/.config/syncthing/numeric-ids/host-etc' "
        + "--logfile '/home/testuser/.config/syncthing/syncthing.log' --logflags=3 --log-max-old-files=2 --log-max-size=26214400 "
        + "--allow-newer-config --no-browser --paused --home '/home/testuser/.config/syncthing' >/dev/null 2>&1 </dev/null &";
      // const expectedParams = [
      //   'syncthing',
      //   '--logfile',
      //   '/home/testuser/.config/syncthing/syncthing.log',
      //   '--logflags=3',
      //   '--log-max-old-files=2',
      //   '--log-max-size=26214400',
      //   '--allow-newer-config',
      //   '--no-browser',
      //   '--home',
      //   '/home/testuser/.config/syncthing',
      // ];

      // const expectedOptions = { detached: true, stdio: 'ignore' };
      const expectedOptions = { shell: true };

      // simulate syncthing error
      fakeMeta.rejects(Error('Fake Meta Error'));

      // fake syncthing not running
      runCmdStub.callsFake(async (cmd) => {
        if (cmd === 'pgrep') {
          return { stdout: '' };
        } if (cmd === 'syncthing') {
          return { stdout: 'syncthing installed' };
        } if (cmd === 'findmnt') {
          return { stdout: '{"filesystems":[{"target":"/","propagation":"shared"}]}' };
        }
        return { error: null };
      });

      const promise = syncthingService.runSyncthingSentinel();
      await clock.tickAsync(5000);
      await promise;

      sinon.assert.calledWithExactly(spawnStub, expected, expectedOptions);
      // sinon.assert.calledOnce(unrefStub);

      expect(
        chownedPaths(runCmdStub),
        'the user has to own ~/.config to create the syncthing dir inside it',
      ).to.include('/home/testuser/.config');
    });

    it('records the identity syncthing is about to generate before it starts it', async () => {
      const clock = sinon.useFakeTimers();
      fakeMeta.rejects(Error('Fake Meta Error'));
      fs.access.rejects(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      generalService.obtainNodeCollateralInformation.resolves({ txhash: 'a'.repeat(64), txindex: 0 });
      runCmdStub.callsFake(async (cmd) => {
        if (cmd === 'pgrep') return { stdout: '' };
        if (cmd === 'syncthing') return { stdout: 'syncthing installed' };
        if (cmd === 'findmnt') return { stdout: '{"filesystems":[{"target":"/","propagation":"shared"}]}' };
        return { error: null };
      });

      const promise = syncthingService.runSyncthingSentinel();
      await clock.tickAsync(5000);
      await promise;

      const recorded = fs.writeFile.getCalls().find((call) => path.basename(call.args[0]) === 'flux-identity.json');
      expect(JSON.parse(recorded.args[1])).to.deep.equal({ collateral: `${'a'.repeat(64)}:0`, generatedOnThisNode: true });
      expect(recorded.calledBefore(spawnStub.firstCall)).to.equal(true);
    });

    // SYNCTHING_PATH relocates syncthing's home, and every step of the repair
    // path has to agree with the config read about where that is. They did not:
    // the read honoured the variable while mkdir and the spawn built
    // ~/.config/syncthing directly, so an operator who set it had FluxOS start a
    // daemon in one directory and take the api key out of another install's
    // config.xml. Every authenticated call to its own syncthing then fails, and
    // the repair path cannot fix it because repairing means spawning into the
    // same wrong directory again.
    it('creates, spawns into and reads one directory when syncthing is relocated', async () => {
      const relocated = '/dat/usr/lib/syncthing';
      process.env.SYNCTHING_PATH = relocated;
      const clock = sinon.useFakeTimers();

      fakeMeta.rejects(Error('Fake Meta Error'));
      runCmdStub.callsFake(async (cmd) => {
        if (cmd === 'pgrep') return { stdout: '' };
        if (cmd === 'syncthing') return { stdout: 'syncthing installed' };
        if (cmd === 'findmnt') return { stdout: '{"filesystems":[{"target":"/","propagation":"shared"}]}' };
        return { error: null };
      });

      try {
        const promise = syncthingService.runSyncthingSentinel();
        await clock.tickAsync(5000);
        await promise;

        sinon.assert.calledWithExactly(runCmdStub, 'mkdir', { params: ['-p', relocated] });
        sinon.assert.calledWithMatch(spawnStub, `--home '${relocated}' `);
        sinon.assert.calledWithMatch(fs.readFile, `${relocated}/config.xml`);

        const chowned = chownedPaths(runCmdStub);
        expect(chowned, 'the relocated dir is the one the user has to own').to.include(relocated);
        expect(
          chowned,
          'nothing is created in ~/.config now, and following the path to its parent would chown whatever the operator named',
        ).to.not.include('/home/testuser/.config');
      } finally {
        delete process.env.SYNCTHING_PATH;
        clock.restore();
      }
    });

    describe('a syncthing that resolves owners against anything but the numeric id tables', () => {
      const TABLES = '/home/testuser/.config/syncthing/numeric-ids';
      // What `pgrep -x syncthing` answers, and the device:inode stat reads for
      // the tables and then for each process's passwd and group.
      let pids;
      let seen;
      let publishStub;
      let countStub;
      let errorStub;

      const identities = () => ['8:100', '8:101', ...seen].join('\n');

      beforeEach(() => {
        pids = '4242\n';
        seen = ['8:100', '8:101'];
        publishStub = sinon.stub(fluxEventBus, 'publish');
        countStub = sinon.stub(fluxEventBus, 'count');
        errorStub = sinon.stub(log, 'error');
        syncthingService.setOwnersByNumberAnnounced(false);
        runCmdStub.callsFake(async (cmd, options) => {
          if (cmd === 'pgrep' && options.params[0] === '-x') return { stdout: pids };
          if (cmd === 'pgrep') return { stdout: '' };
          // A stopped syncthing exits; a launch brings one back (below).
          if (cmd === 'pkill') {
            pids = '';
            return { error: null };
          }
          if (cmd === 'stat') return { stdout: identities() };
          if (cmd === 'syncthing') return { stdout: 'syncthing installed' };
          if (cmd === 'findmnt') return { stdout: '{"filesystems":[{"target":"/","propagation":"shared"}]}' };
          return { error: null };
        });
      });

      afterEach(() => {
        syncthingService.setOwnersByNumberAnnounced(false);
      });

      const tableReads = () => fs.readFile.getCalls().filter((call) => String(call.args[0]).startsWith(`${TABLES}/`));

      it('checks the tables on the first pass, and writes both where either differs', async () => {
        const { passwdTable, groupTable } = numericIdTables;
        fs.readFile.withArgs(`${TABLES}/passwd`, 'utf8').resolves(passwdTable());
        fs.readFile.withArgs(`${TABLES}/group`, 'utf8').resolves('stale');

        await syncthingService.runSyncthingSentinel();

        sinon.assert.calledWith(fs.mkdir, TABLES, { recursive: true });
        sinon.assert.calledTwice(fs.writeFile);
        sinon.assert.calledWithExactly(fs.writeFile, `${TABLES}/passwd`, passwdTable());
        sinon.assert.calledWithExactly(fs.writeFile, `${TABLES}/group`, groupTable());
        sinon.assert.calledWithExactly(countStub, 'syncthing:idTablesChecked', 'start');
      });

      it('leaves the tables as they are when both are already right', async () => {
        const { passwdTable, groupTable } = numericIdTables;
        fs.readFile.withArgs(`${TABLES}/passwd`, 'utf8').resolves(passwdTable());
        fs.readFile.withArgs(`${TABLES}/group`, 'utf8').resolves(groupTable());

        await syncthingService.runSyncthingSentinel();

        expect(tableReads().length, 'the first pass reads both tables').to.equal(2);
        sinon.assert.notCalled(fs.writeFile);
      });

      it('reads the tables on no later pass while syncthing runs with them', async () => {
        await syncthingService.runSyncthingSentinel();
        expect(tableReads().length, 'fixture: the first pass reads both tables').to.equal(2);
        sinon.assert.calledWith(publishStub, 'syncthing:ownersByNumber');

        await syncthingService.runSyncthingSentinel();
        await syncthingService.runSyncthingSentinel();

        expect(tableReads().length).to.equal(2);
        sinon.assert.calledOnceWithExactly(countStub.withArgs('syncthing:idTablesChecked'), 'syncthing:idTablesChecked', 'start');
        sinon.assert.calledThrice(countStub.withArgs('syncthing:supervisionPass'));
      });

      it('checks the tables again before a later launch, and writes them where they differ', async () => {
        const clock = sinon.useFakeTimers();
        const { passwdTable, groupTable } = numericIdTables;
        fs.readFile.withArgs(`${TABLES}/passwd`, 'utf8').resolves(passwdTable());
        fs.readFile.withArgs(`${TABLES}/group`, 'utf8').resolves(groupTable());
        await syncthingService.runSyncthingSentinel();
        expect(tableReads().length, 'fixture: the first pass reads both tables').to.equal(2);
        sinon.assert.notCalled(spawnStub);
        sinon.assert.notCalled(fs.writeFile);

        fs.readFile.withArgs(`${TABLES}/group`, 'utf8').rejects(new Error('ENOENT'));
        seen = ['8:7', '8:101'];
        spawnStub.callsFake(() => {
          seen = ['8:100', '8:101'];
          pids = '4242\n';
          return { unref: unrefStub };
        });
        const promise = syncthingService.runSyncthingSentinel();
        await clock.tickAsync(5000);
        await promise;

        expect(tableReads().length, 'both tables read again for the launch').to.equal(4);
        sinon.assert.calledWithExactly(fs.writeFile, `${TABLES}/group`, groupTable());
        sinon.assert.callOrder(fs.writeFile, spawnStub);
        sinon.assert.calledWithExactly(countStub, 'syncthing:idTablesChecked', 'launch');
      });

      it('checks the tables once on a first pass that launches syncthing', async () => {
        const clock = sinon.useFakeTimers();
        fakeMeta.rejects(Error('Fake Meta Error'));

        const promise = syncthingService.runSyncthingSentinel();
        await clock.tickAsync(5000);
        await promise;

        sinon.assert.calledOnce(spawnStub);
        expect(tableReads().length).to.equal(2);
        sinon.assert.calledOnceWithExactly(countStub.withArgs('syncthing:idTablesChecked'), 'syncthing:idTablesChecked', 'start');
      });

      it('announces a syncthing whose every process has the tables as its passwd and group, and leaves it running', async () => {
        await syncthingService.runSyncthingSentinel();

        sinon.assert.calledWithExactly(runCmdStub, 'stat', {
          runAsRoot: true,
          params: ['-L', '-c', '%d:%i', `${TABLES}/passwd`, `${TABLES}/group`, '/proc/4242/root/etc/passwd', '/proc/4242/root/etc/group'],
          logError: false,
        });
        sinon.assert.notCalled(spawnStub);
        sinon.assert.calledWith(publishStub, 'syncthing:ownersByNumber');
      });

      it('replaces a syncthing that answers but resolves the host\'s names, and announces the new one that has the tables', async () => {
        const clock = sinon.useFakeTimers();
        seen = ['8:7', '8:101'];
        spawnStub.callsFake(() => {
          seen = ['8:100', '8:101'];
          pids = '4242\n';
          return { unref: unrefStub };
        });

        const promise = syncthingService.runSyncthingSentinel();
        await clock.tickAsync(5000);
        await promise;

        sinon.assert.calledWith(publishStub, 'syncthing:namesVisible');
        sinon.assert.calledOnce(spawnStub);
        sinon.assert.calledWithMatch(spawnStub, `sudo nohup unshare --mount --propagation slave sh -c '${LAUNCH_SCRIPT}' syncthing '${TABLES}/passwd' '${TABLES}/group' '${TABLES}/host-etc' --logfile `);
        sinon.assert.calledWith(publishStub, 'syncthing:ownersByNumber');
        expect(publishStub.firstCall.args[0], 'the old one is reported before the replacement is announced').to.equal('syncthing:namesVisible');
      });

      it('reads every syncthing process, so one bound to anything else among several is replaced', async () => {
        const clock = sinon.useFakeTimers();
        pids = '11\n12\n';
        seen = ['8:100', '8:101', '8:100', '8:9'];

        const promise = syncthingService.runSyncthingSentinel();
        await clock.tickAsync(5000);
        await promise;

        sinon.assert.calledWithMatch(runCmdStub, 'stat', {
          params: ['-L', '-c', '%d:%i', `${TABLES}/passwd`, `${TABLES}/group`,
            '/proc/11/root/etc/passwd', '/proc/11/root/etc/group', '/proc/12/root/etc/passwd', '/proc/12/root/etc/group'],
        });
        sinon.assert.calledOnce(spawnStub);
        sinon.assert.neverCalledWith(publishStub, 'syncthing:ownersByNumber');
      });

      it('takes a passwd bound in place of the group as bound to the wrong file', async () => {
        const clock = sinon.useFakeTimers();
        seen = ['8:101', '8:100'];

        const promise = syncthingService.runSyncthingSentinel();
        await clock.tickAsync(5000);
        await promise;

        sinon.assert.calledOnce(spawnStub);
      });

      it('leaves the host\'s syncthing alone when an app container runs a syncthing that sees its own names', async () => {
        runCmdStub.callsFake(hostAndContainerSyncthing().runCommand);

        await syncthingService.runSyncthingSentinel();

        sinon.assert.neverCalledWith(runCmdStub, 'pkill');
        sinon.assert.notCalled(spawnStub);
        sinon.assert.calledWith(publishStub, 'syncthing:ownersByNumber');
      });

      it('leaves a running syncthing alone when what it sees cannot be read', async () => {
        runCmdStub.callsFake(async (cmd, options) => {
          if (cmd === 'pgrep' && options.params[0] === '-x') return { stdout: pids };
          if (cmd === 'stat') return { error: new Error('No such file or directory') };
          return { error: null };
        });

        await syncthingService.runSyncthingSentinel();

        sinon.assert.notCalled(spawnStub);
        sinon.assert.notCalled(publishStub);
      });

      it('starts no syncthing with the host\'s names, and says why, when the namespace cannot be made', async () => {
        const clock = sinon.useFakeTimers();
        fakeMeta.rejects(Error('Fake Meta Error'));
        let unshareOptions = null;
        runCmdStub.callsFake(async (cmd, options) => {
          if (cmd === 'pgrep') return { stdout: '' };
          if (cmd === 'syncthing') return { stdout: 'syncthing installed' };
          if (cmd === 'findmnt') return { stdout: '{"filesystems":[{"target":"/","propagation":"shared"}]}' };
          if (cmd === 'unshare') {
            unshareOptions = options;
            return { error: new Error('unshare: unshare failed: Operation not permitted') };
          }
          return { error: null };
        });

        const promise = syncthingService.runSyncthingSentinel();
        await clock.tickAsync(5000);
        await promise;

        sinon.assert.calledOnce(spawnStub);
        expect(unshareOptions, 'the reason is asked by trying the first mount alone').to.deep.equal({
          runAsRoot: true,
          params: ['--mount', '--propagation', 'slave', 'mount', '--rbind', '/etc', `${TABLES}/host-etc`],
          logError: false,
        });
        sinon.assert.calledWithExactly(countStub, 'syncthing:launchFailed');
        sinon.assert.calledWithMatch(errorStub, /Syncthing did not start with the numeric id tables: unshare: unshare failed: Operation not permitted/);
        sinon.assert.neverCalledWith(publishStub, 'syncthing:ownersByNumber');
      });

      // A mount findmnt reads with the propagation given, and how mount answers a
      // request to make it shared: by changing it, or by refusing.
      const appsMount = ({ propagation, makeShared }) => {
        let current = propagation;
        runCmdStub.callsFake(async (cmd, opts) => {
          if (cmd === 'pgrep') return { stdout: '' };
          if (cmd === 'syncthing') return { stdout: 'syncthing installed' };
          if (cmd === 'findmnt') return { stdout: JSON.stringify({ filesystems: [{ target: '/srv', propagation: current }] }) };
          if (cmd === 'mount' && opts.params[0] === '--make-shared') {
            if (!makeShared) return { error: new Error('mount: /srv: permission denied') };
            current = 'shared';
          }
          return { error: null };
        });
      };

      it('makes the mount that holds the app volumes shared when it is not, and starts syncthing', async () => {
        const clock = sinon.useFakeTimers();
        fakeMeta.rejects(Error('Fake Meta Error'));
        appsMount({ propagation: 'private', makeShared: true });

        const promise = syncthingService.runSyncthingSentinel();
        await clock.tickAsync(5000);
        await promise;

        sinon.assert.calledWithMatch(runCmdStub, 'mount', { runAsRoot: true, params: ['--make-shared', '/srv'] });
        sinon.assert.calledWithExactly(countStub, 'syncthing:appVolumesMountShared');
        sinon.assert.calledOnce(spawnStub);
        sinon.assert.neverCalledWithMatch(errorStub, /not shared/);
      });

      it('leaves a mount that is already shared as it is', async () => {
        const clock = sinon.useFakeTimers();
        fakeMeta.rejects(Error('Fake Meta Error'));
        appsMount({ propagation: 'shared', makeShared: true });

        const promise = syncthingService.runSyncthingSentinel();
        await clock.tickAsync(5000);
        await promise;

        sinon.assert.neverCalledWithMatch(runCmdStub, 'mount');
        sinon.assert.neverCalledWith(countStub, 'syncthing:appVolumesMountShared');
        sinon.assert.calledOnce(spawnStub);
      });

      it('starts no syncthing when the mount that holds the app volumes cannot be made shared', async () => {
        fakeMeta.rejects(Error('Fake Meta Error'));
        appsMount({ propagation: 'private,slave', makeShared: false });

        await syncthingService.runSyncthingSentinel();

        sinon.assert.calledWithMatch(runCmdStub, 'mount', { params: ['--make-shared', '/srv'] });
        sinon.assert.notCalled(spawnStub);
        sinon.assert.calledWithExactly(countStub, 'syncthing:launchFailed');
        sinon.assert.calledWithMatch(errorStub, /propagates as 'private,slave', not shared, so app volumes mounted after syncthing starts would never reach it/);
      });

      it('announces each new syncthing process, once', async () => {
        syncthingService.setOwnersByNumberAnnounced(true);
        await syncthingService.runSyncthingSentinel();
        sinon.assert.notCalled(publishStub);

        await syncthingService.stopSyncthing();
        // The next syncthing process, already running when the pass reads it.
        pids = '4343\n';
        await syncthingService.runSyncthingSentinel();
        await syncthingService.runSyncthingSentinel();

        sinon.assert.calledOnce(publishStub);
        sinon.assert.calledWith(publishStub, 'syncthing:ownersByNumber');
      });
    });
  });

  describe('folder ownership is written only while syncthing resolves owners against the numeric id tables', () => {
    let fakeInstance;
    let countStub;
    // What `pgrep -x syncthing` and the device:inode stat answer with at the write.
    let pids;
    let identities;

    beforeEach(() => {
      fakeInstance = {
        put: sinon.stub().resolves({ data: {} }),
        patch: sinon.stub().resolves({ data: {} }),
        delete: sinon.stub().resolves({ data: {} }),
      };
      const cache = syncthingService.getAxiosCache();
      cache.axiosInstance = fakeInstance;
      cache.syncthingApiKey = 'testkey';
      cache.lastUpdate = Date.now();
      countStub = sinon.stub(fluxEventBus, 'count');
      pids = '4242\n';
      identities = '8:100\n8:101\n64:5\n64:6\n';
      sinon.stub(serviceHelper, 'runCommand').callsFake(async (cmd) => {
        if (cmd === 'pgrep') return { stdout: pids };
        if (cmd === 'stat') return { stdout: identities };
        return { error: null };
      });
    });

    afterEach(() => {
      syncthingService.setOwnersByNumberAnnounced(false);
      syncthingService.getAxiosCache().reset();
      sinon.restore();
    });

    it('refuses a folder list that turns ownership on for any folder while syncthing resolves the host\'s names, and sends nothing', async () => {
      const response = await syncthingService.adjustConfigFolders('put', [
        { id: 'fluxa_app', type: 'receiveonly' },
        { id: 'fluxb_app', type: 'sendreceive', syncOwnership: true },
      ]);

      expect(response.status).to.equal('error');
      expect(response.data.message).to.equal('Folder ownership is not written until syncthing resolves owners against the numeric id tables');
      sinon.assert.notCalled(fakeInstance.put);
      sinon.assert.calledWithExactly(countStub, 'syncthing:ownershipWriteRefused');
    });

    it('refuses a patch that turns ownership on while no syncthing runs', async () => {
      pids = '';

      const response = await syncthingService.adjustConfigFolders('patch', { type: 'sendreceive', syncOwnership: true }, 'fluxa_app');

      expect(response.status).to.equal('error');
      sinon.assert.notCalled(fakeInstance.patch);
    });

    it('reads the running syncthing at the write, so an earlier announcement cannot let ownership through', async () => {
      syncthingService.setOwnersByNumberAnnounced(true);

      const response = await syncthingService.adjustConfigFolders('put', [{ id: 'fluxb_app', syncOwnership: true }]);

      expect(response.status).to.equal('error');
      sinon.assert.notCalled(fakeInstance.put);
    });

    it('still demotes, pauses and deletes while syncthing resolves the host\'s names', async () => {
      const demote = await syncthingService.adjustConfigFolders('patch', { type: 'receiveonly' }, 'fluxa_app');
      const pause = await syncthingService.adjustConfigFolders('patch', { paused: true }, 'fluxa_app');
      const remove = await syncthingService.adjustConfigFolders('delete', undefined, 'fluxa_app');

      expect([demote.status, pause.status, remove.status]).to.deep.equal(['success', 'success', 'success']);
      sinon.assert.calledTwice(fakeInstance.patch);
      sinon.assert.calledOnce(fakeInstance.delete);
      sinon.assert.notCalled(countStub);
    });

    it('writes ownership while every syncthing process has the tables as its passwd and group', async () => {
      identities = '8:100\n8:101\n8:100\n8:101\n';

      const response = await syncthingService.adjustConfigFolders('put', [
        { id: 'fluxb_app', type: 'sendreceive', syncOwnership: true },
      ]);

      expect(response.status).to.equal('success');
      sinon.assert.calledOnce(fakeInstance.put);
    });

    it('writes ownership while an app container runs a syncthing that sees its own names', async () => {
      serviceHelper.runCommand.callsFake(hostAndContainerSyncthing().runCommand);

      const response = await syncthingService.adjustConfigFolders('put', [
        { id: 'fluxb_app', type: 'sendreceive', syncOwnership: true },
      ]);

      expect(response.status).to.equal('success');
      sinon.assert.calledOnce(fakeInstance.put);
    });
  });

  describe('collectSyncthingMetrics error surfacing', () => {
    // Syncthing's /rest/system/error buffer is cumulative for the daemon's
    // lifetime, and the daemon outlives FluxOS restarts. The collector must
    // treat each entry as an occurrence: log its content, clear the buffer,
    // and report unhealthy only for the pass the errors arrived in - never
    // re-count history every cycle as a bare number.
    let fakeInstance;
    let logErrorStub;
    let logWarnStub;
    let routes;

    const route = (urlpath, data) => { routes[urlpath] = data; };

    beforeEach(() => {
      routes = {};
      fakeInstance = {
        get: sinon.stub().callsFake((urlpath) => (urlpath in routes
          ? Promise.resolve({ data: routes[urlpath] })
          : Promise.reject(new Error(`no route for ${urlpath}`)))),
        post: sinon.stub().resolves({ data: 'ok' }),
      };
      const cache = syncthingService.getAxiosCache();
      cache.axiosInstance = fakeInstance;
      cache.syncthingApiKey = 'testkey';
      cache.lastUpdate = Date.now();
      logErrorStub = sinon.stub(log, 'error');
      logWarnStub = sinon.stub(log, 'warn');
      sinon.stub(log, 'info');
      route('/rest/noauth/health', { status: 'OK' });
      route('/rest/system/status', { uptime: 1 });
      route('/rest/system/connections', { connections: {} });
      route('/rest/stats/folder', {});
      route('/rest/stats/device', {});
      route('/rest/config/folders', []);
      route('/rest/system/error', { errors: [] });
    });

    afterEach(() => {
      syncthingService.getAxiosCache().reset();
      sinon.restore();
    });

    it('drains the system error buffer: each message to the error log, buffer cleared, unhealthy for the pass', async () => {
      route('/rest/system/error', {
        errors: [
          { when: '2026-07-30T14:52:50Z', message: 'Failed to auto-accept folder due to path conflict (folder.id=fluxwp_x)' },
          { when: '2026-07-30T15:40:03Z', message: 'database is corrupted' },
        ],
      });

      const metrics = await syncthingService.collectSyncthingMetrics();

      expect(metrics.overall.healthy).to.equal(false);
      expect(logErrorStub.args.some((a) => String(a[0]).includes('path conflict'))).to.equal(true);
      expect(logErrorStub.args.some((a) => String(a[0]).includes('database is corrupted'))).to.equal(true);
      expect(fakeInstance.post.calledWith('/rest/system/error/clear')).to.equal(true);
      // the health summary names what happened rather than carrying a bare count
      expect(metrics.overall.issues.some((issue) => issue.includes('system error'))).to.equal(true);
    });

    it('an empty buffer stays healthy, logs nothing, and is not cleared', async () => {
      const metrics = await syncthingService.collectSyncthingMetrics();

      expect(metrics.overall.healthy).to.equal(true);
      expect(logErrorStub.called).to.equal(false);
      expect(fakeInstance.post.called).to.equal(false);
    });

    it('a failed clear is labeled as such and the pass still completes', async () => {
      route('/rest/system/error', { errors: [{ when: '2026-08-02T10:00:00Z', message: 'boom' }] });
      fakeInstance.post.rejects(new Error('connection refused'));

      const metrics = await syncthingService.collectSyncthingMetrics();

      expect(metrics.overall.healthy).to.equal(false);
      expect(logWarnStub.args.some((a) => String(a[0]).includes('clear'))).to.equal(true);
    });

    it('folder errors log their file-level causes, capped with a remainder line', async () => {
      route('/rest/config/folders', [{ id: 'fluxwp_app', label: 'fluxwp_app' }]);
      route('/rest/db/status?folder=fluxwp_app', {
        state: 'idle', globalBytes: 10, inSyncBytes: 10, pullErrors: 7, errors: 0,
      });
      route('/rest/folder/errors?folder=fluxwp_app', {
        errors: Array.from({ length: 7 }, (unused, i) => ({ path: `file-${i}`, error: `cause-${i}` })),
      });

      const metrics = await syncthingService.collectSyncthingMetrics();

      expect(metrics.errors.folder.fluxwp_app.pullErrors).to.equal(7);
      expect(logErrorStub.args.some((a) => String(a[0]).includes('file-0') && String(a[0]).includes('cause-0'))).to.equal(true);
      expect(logErrorStub.args.some((a) => String(a[0]).includes('file-4'))).to.equal(true);
      expect(logErrorStub.args.some((a) => String(a[0]).includes('file-5'))).to.equal(false);
      expect(logErrorStub.args.some((a) => String(a[0]).includes('2 further'))).to.equal(true);
    });
  });
  describe('syncthing\'s listener for its peers', () => {
    let status;
    let originalApiPort;
    let statusAsks;

    beforeEach(() => {
      originalApiPort = process.env.FLUX_APIPORT;
      process.env.FLUX_APIPORT = '16127';
      syncthingService.setListenerState(null);
      syncthingService.setSyncthingUnmeasured();
      statusAsks = 0;
      sinon.stub(serviceHelper, 'runCommand').resolves({ error: null });
      sinon.stub(fs, 'readFile').resolves(syncthingFixtures.configFile);
      sinon.stub(axios, 'create').returns({
        get: sinon.fake(async (reqPath) => {
          if (reqPath !== '/rest/system/status') throw new Error(`unexpected ${reqPath}`);
          statusAsks += 1;
          if (!status) throw new Error('connect ECONNREFUSED 127.0.0.1:8384');
          return { data: status };
        }),
      });
    });

    afterEach(async () => {
      if (originalApiPort === undefined) delete process.env.FLUX_APIPORT;
      else process.env.FLUX_APIPORT = originalApiPort;
      syncthingService.setListenerState(null);
      syncthingService.setSyncthingUnmeasured();
      syncthingService.getAxiosCache().reset();
      await syncthingService.syncthingController().abort();
      sinon.restore();
    });

    const listener = (error) => ({ connectionServiceStatus: { 'tcp://:16129': { error, lanAddresses: ['tcp://:16129'] } } });
    const known = async () => {
      const told = sinon.stub();
      syncthingService.onListenerStateKnown(told);
      await syncthingService.noteListenerState();
      return told;
    };

    it('is listening once its listener on two above the api port reports no error', async () => {
      status = listener(null);

      sinon.assert.calledOnceWithExactly(await known(), syncthingService.SYNCTHING_LISTENER.LISTENING);
    });

    it('cannot listen when that listener reports an error, which it does when it cannot bind', async () => {
      status = listener('listen tcp :16129: bind: address already in use');

      sinon.assert.calledOnceWithExactly(await known(), syncthingService.SYNCTHING_LISTENER.CANNOT_LISTEN);
    });

    it('cannot listen when syncthing answers with no listener on that port', async () => {
      status = { connectionServiceStatus: { 'tcp://0.0.0.0:22000': { error: null } } };

      sinon.assert.calledOnceWithExactly(await known(), syncthingService.SYNCTHING_LISTENER.CANNOT_LISTEN);
    });

    it('is not running when syncthing does not answer and its health says it is down', async () => {
      status = null;
      syncthingService.setSyncthingRunningState(false);

      sinon.assert.calledOnceWithExactly(await known(), syncthingService.SYNCTHING_LISTENER.NOT_RUNNING);
    });

    it('is not yet known while syncthing does not answer and is not yet judged down', async () => {
      status = null;
      syncthingService.noteMeasurementStarted();

      sinon.assert.notCalled(await known());
    });

    it('is told once, and asks syncthing no more once known', async () => {
      status = listener(null);
      const told = await known();

      await syncthingService.noteListenerState();

      sinon.assert.calledOnce(told);
      expect(statusAsks).to.equal(1);
    });

    it('tells a listener at once when it is already known', () => {
      syncthingService.setListenerState(syncthingService.SYNCTHING_LISTENER.CANNOT_LISTEN);
      const told = sinon.stub();

      syncthingService.onListenerStateKnown(told);

      sinon.assert.calledOnceWithExactly(told, syncthingService.SYNCTHING_LISTENER.CANNOT_LISTEN);
    });
  });
  describe('syncthing identity', () => {
    const DEVICE = 'XKLMVJA-M56FRX2-LYRDLST-PQJVEHG-I5C7A3B-YQJPOFB-2ROTI3S-4FIH6AL';
    const OTHER_DEVICE = 'OD2POVH-2QWEHYY-AKI6AU2-ZUEQLXY-MTGOIG7-PE57QHU-INYFY5C-QTNOPQ5';
    const COLLATERAL = { txhash: 'a'.repeat(64), txindex: 0 };
    const OWN = `${'a'.repeat(64)}:0`;
    const ELSEWHERE = `${'b'.repeat(64)}:1`;
    const record = (deviceId, collateral) => JSON.stringify({ deviceId, collateral });
    let runCmdStub;
    let readFileStub;
    let writeFileStub;
    let publishStub;
    let collateralStub;

    beforeEach(() => {
      syncthingService.resetIdentityState();
      runCmdStub = sinon.stub(serviceHelper, 'runCommand').resolves({ error: null, stdout: '' });
      readFileStub = sinon.stub(fs, 'readFile');
      writeFileStub = sinon.stub(fs, 'writeFile').resolves();
      publishStub = sinon.stub(fluxEventBus, 'publish');
      collateralStub = sinon.stub(generalService, 'obtainNodeCollateralInformation').resolves(COLLATERAL);
    });

    afterEach(async () => {
      syncthingService.resetIdentityState();
      await syncthingService.syncthingController().abort();
      sinon.restore();
    });

    const removedKeys = () => runCmdStub.getCalls()
      .filter((call) => call.args[0] === 'rm')
      .map((call) => call.args[1].params.slice(1).map((file) => path.basename(file)));

    describe('the record of the node an identity was made for', () => {
      it('is written when there is none', async () => {
        readFileStub.rejects(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        await syncthingService.checkIdentityRecord(DEVICE);
        sinon.assert.calledOnce(writeFileStub);
        expect(path.basename(writeFileStub.firstCall.args[0])).to.equal('flux-identity.json');
        expect(JSON.parse(writeFileStub.firstCall.args[1])).to.deep.equal({ deviceId: DEVICE, collateral: OWN });
      });

      it('is left as it is when it matches', async () => {
        readFileStub.resolves(record(DEVICE, OWN));
        await syncthingService.checkIdentityRecord(DEVICE);
        sinon.assert.notCalled(writeFileStub);
      });

      it('replaces an identity made for another collateral that syncthing still runs', async () => {
        readFileStub.resolves(record(DEVICE, ELSEWHERE));
        await syncthingService.checkIdentityRecord(DEVICE);
        sinon.assert.notCalled(writeFileStub);

        await syncthingService.regenerateIdentity();
        expect(removedKeys()).to.deep.equal([['key.pem'], ['cert.pem']]);
        sinon.assert.calledWithMatch(publishStub, 'syncthing:identityRegenerated', { reason: sinon.match(ELSEWHERE) });
      });

      it('records an identity syncthing has already replaced, and replaces nothing', async () => {
        readFileStub.resolves(record(OTHER_DEVICE, ELSEWHERE));
        await syncthingService.checkIdentityRecord(DEVICE);
        expect(JSON.parse(writeFileStub.firstCall.args[1])).to.deep.equal({ deviceId: DEVICE, collateral: OWN });
        expect(syncthingService.requestIdentityRegeneration('test'), 'nothing was pending, so a request is taken up').to.equal(true);
      });

      it('waits, recording nothing, until the collateral can be read', async () => {
        readFileStub.resolves(record(DEVICE, ELSEWHERE));
        collateralStub.rejects(new Error('daemon not ready'));
        await syncthingService.checkIdentityRecord(DEVICE);
        sinon.assert.notCalled(writeFileStub);
        sinon.assert.notCalled(readFileStub);

        collateralStub.resolves(COLLATERAL);
        readFileStub.resolves(record(DEVICE, OWN));
        await syncthingService.checkIdentityRecord(DEVICE);
        sinon.assert.calledOnce(readFileStub);
      });

      it('waits for syncthing to give its device ID', async () => {
        await syncthingService.checkIdentityRecord(null);
        sinon.assert.notCalled(collateralStub);
      });

      it('is checked once per process, and again after a replacement', async () => {
        readFileStub.resolves(record(DEVICE, OWN));
        await syncthingService.checkIdentityRecord(DEVICE);
        await syncthingService.checkIdentityRecord(DEVICE);
        sinon.assert.calledOnce(readFileStub);

        syncthingService.requestIdentityRegeneration('test');
        await syncthingService.regenerateIdentity();
        readFileStub.resolves(record(DEVICE, OWN));
        await syncthingService.checkIdentityRecord(OTHER_DEVICE);
        expect(JSON.parse(writeFileStub.lastCall.args[1])).to.deep.equal({ deviceId: OTHER_DEVICE, collateral: OWN });
      });
    });

    describe('an identity syncthing generates on this node', () => {
      const absent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      const generation = JSON.stringify({ collateral: OWN, generatedOnThisNode: true });
      let accessStub;

      beforeEach(() => { accessStub = sinon.stub(fs, 'access').rejects(absent()); });

      it('is recorded as generated on this node before syncthing starts with no key', async () => {
        await syncthingService.recordIdentityGeneration();
        expect(path.basename(accessStub.firstCall.args[0])).to.equal('key.pem');
        expect(path.basename(writeFileStub.firstCall.args[0])).to.equal('flux-identity.json');
        expect(writeFileStub.firstCall.args[1]).to.equal(generation);
      });

      it('is not one with a key in place, nor one whose key could not be looked for', async () => {
        accessStub.resolves();
        await syncthingService.recordIdentityGeneration();
        accessStub.rejects(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
        await syncthingService.recordIdentityGeneration();
        sinon.assert.notCalled(writeFileStub);
      });

      it('is not recorded while the collateral is not known, as an image may be taken then', async () => {
        collateralStub.rejects(new Error('daemon not ready'));
        await syncthingService.recordIdentityGeneration();
        sinon.assert.notCalled(writeFileStub);
      });

      it('is recorded as generated on this node once the collateral is known, by the process that started syncthing', async () => {
        readFileStub.rejects(absent());
        collateralStub.rejects(new Error('daemon not ready'));
        await syncthingService.recordIdentityGeneration();
        await syncthingService.checkIdentityRecord(DEVICE);
        sinon.assert.notCalled(writeFileStub);

        collateralStub.resolves(COLLATERAL);
        await syncthingService.checkIdentityRecord(DEVICE);

        expect(JSON.parse(writeFileStub.firstCall.args[1])).to.deep.equal({ deviceId: DEVICE, collateral: OWN, generatedOnThisNode: true });
      });

      it('is said of no identity found in place after it', async () => {
        readFileStub.rejects(absent());
        await syncthingService.recordIdentityGeneration();
        await syncthingService.checkIdentityRecord(DEVICE);
        syncthingService.requestIdentityRegeneration('test');
        await syncthingService.regenerateIdentity(); // checked again from here

        accessStub.resolves(); // a key is in place as syncthing starts
        await syncthingService.recordIdentityGeneration();
        await syncthingService.checkIdentityRecord(OTHER_DEVICE);

        expect(JSON.parse(writeFileStub.lastCall.args[1])).to.deep.equal({ deviceId: OTHER_DEVICE, collateral: OWN });
      });

      it('leaves syncthing to start when it could not be recorded', async () => {
        writeFileStub.rejects(new Error('ENOSPC'));
        await syncthingService.recordIdentityGeneration();
      });

      it('is recorded whole once syncthing gives its device ID', async () => {
        readFileStub.resolves(generation);
        await syncthingService.checkIdentityRecord(DEVICE);
        expect(JSON.parse(writeFileStub.firstCall.args[1])).to.deep.equal({ deviceId: DEVICE, collateral: OWN, generatedOnThisNode: true });
      });

      it('is not claimed from the record of another node, nor from that of another identity', async () => {
        readFileStub.resolves(JSON.stringify({ collateral: ELSEWHERE, generatedOnThisNode: true }));
        await syncthingService.checkIdentityRecord(DEVICE);
        syncthingService.resetIdentityState();
        readFileStub.resolves(JSON.stringify({ deviceId: OTHER_DEVICE, collateral: OWN, generatedOnThisNode: true }));
        await syncthingService.checkIdentityRecord(DEVICE);
        writeFileStub.getCalls().forEach((call) => {
          expect(JSON.parse(call.args[1])).to.deep.equal({ deviceId: DEVICE, collateral: OWN });
        });
        expect(writeFileStub.callCount).to.equal(2);
      });

      it('is known as generated on this node from its own record alone', async () => {
        readFileStub.resolves(JSON.stringify({ deviceId: DEVICE, collateral: OWN, generatedOnThisNode: true }));
        expect(await syncthingService.identityGeneratedOnThisNode(DEVICE)).to.equal(true);
        expect(await syncthingService.identityGeneratedOnThisNode(OTHER_DEVICE)).to.equal(false);
        readFileStub.resolves(record(DEVICE, OWN));
        expect(await syncthingService.identityGeneratedOnThisNode(DEVICE)).to.equal(false);
        readFileStub.resolves(JSON.stringify({ deviceId: DEVICE, collateral: ELSEWHERE, generatedOnThisNode: true }));
        expect(await syncthingService.identityGeneratedOnThisNode(DEVICE), 'the record of the node it was copied from').to.equal(false);
        readFileStub.rejects(absent());
        expect(await syncthingService.identityGeneratedOnThisNode(DEVICE)).to.equal(false);
      });
    });

    describe('replacing the identity', () => {
      const commands = () => runCmdStub.getCalls().map((call) => call.args[0]);
      const refuseToRemove = (file, message) => runCmdStub
        .withArgs('rm', sinon.match({ params: sinon.match((params) => path.basename(params[1]) === file) }))
        .resolves({ error: new Error(message) });

      it('removes its key pair as root, then stops syncthing', async () => {
        syncthingService.requestIdentityRegeneration('test');
        await syncthingService.regenerateIdentity();
        expect(commands().indexOf('pgrep'), 'syncthing is looked for once the keys have gone').to.be.above(commands().lastIndexOf('rm'));
        expect(removedKeys()).to.deep.equal([['key.pem'], ['cert.pem']]);
        expect(runCmdStub.getCalls().find((call) => call.args[0] === 'rm').args[1].runAsRoot).to.equal(true);
      });

      it('leaves syncthing and its certificate alone when the key cannot be removed, and is still to be made', async () => {
        refuseToRemove('key.pem', 'Operation not permitted');
        syncthingService.requestIdentityRegeneration('test');

        const error = await syncthingService.regenerateIdentity().catch((err) => err);

        expect(error.message).to.equal('Operation not permitted');
        expect(commands()).to.deep.equal(['rm']);
        refuseToRemove('key.pem', 'again');
        const again = await syncthingService.regenerateIdentity().catch((err) => err);
        expect(again.message, 'tried again').to.equal('again');
      });

      it('a try that failed does not start the six hours', async () => {
        refuseToRemove('key.pem', 'Operation not permitted');
        syncthingService.requestIdentityRegeneration('first');
        await syncthingService.regenerateIdentity().catch(() => {});

        expect(syncthingService.requestIdentityRegeneration('second')).to.equal(true);
      });

      it('an identity that came with a copy is asked to be replaced on every pass until it is', async () => {
        readFileStub.resolves(record(DEVICE, ELSEWHERE));
        await syncthingService.checkIdentityRecord(DEVICE);
        await syncthingService.checkIdentityRecord(DEVICE);
        sinon.assert.calledTwice(readFileStub);
      });

      it('replaces it at most once in six hours, whatever asks', async () => {
        expect(syncthingService.requestIdentityRegeneration('first')).to.equal(true);
        await syncthingService.regenerateIdentity();
        expect(syncthingService.requestIdentityRegeneration('second')).to.equal(false);

        const restore = advanceMonotonic(6 * 60 * 60 * 1000 + 1);
        try {
          expect(syncthingService.requestIdentityRegeneration('third')).to.equal(true);
        } finally {
          restore();
        }
      });
    });
  });
});
