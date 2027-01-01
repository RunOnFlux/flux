const { expect } = require('chai');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sinon = require('sinon');
const config = require('config');
const proxyquire = require('proxyquire');
const { runsPrograms } = require('./realCommands');
const nodeDosState = require('../../ZelBack/src/services/nodeDosState');

runsPrograms(__filename, ['flux-cpuverifyd']);

// The program is a real child process: a script that writes down each run and
// answers what the test left for it, one line per run, the last line standing.
describe('cpuVerifyService', () => {
  const HOUR = 60 * 60 * 1000;
  let dir;
  let program;
  let service;
  let stored;
  let containers;
  let installed;
  let arriving;
  let holds;
  let startApps;
  let clock;
  let gate;
  let log;

  const script = (body) => fs.writeFileSync(program, `#!/bin/sh\necho "$@" >> ${dir}/runs\n${body}\n`, { mode: 0o755 });
  const WRONG = '{"result":"wrong","rounds":1000,"wrong":7,"cpus":[{"cpu":0,"wrong":0},{"cpu":3,"wrong":7}]}';
  const PASS = '{"result":"pass","rounds":1000,"wrong":0,"cpus":[{"cpu":0,"wrong":0},{"cpu":3,"wrong":0}]}';
  const exits = (...codes) => {
    fs.writeFileSync(`${dir}/codes`, `${codes.join('\n')}\n`);
    script(`n=$(wc -l < ${dir}/runs); c=$(sed -n "\${n}p" ${dir}/codes); [ -n "$c" ] || c=$(tail -1 ${dir}/codes)
if [ "$c" = 0 ]; then echo '${PASS}'; elif [ "$c" = 1 ]; then echo '${WRONG}'; fi
exit "$c"`);
  };
  const runs = () => (fs.existsSync(`${dir}/runs`) ? fs.readFileSync(`${dir}/runs`, 'utf8').trim().split('\n') : []);

  const load = () => {
    gate = proxyquire('../../ZelBack/src/services/utils/containerStartGate', {});
    service = proxyquire('../../ZelBack/src/services/cpuVerifyService', {
      config: { ...config, cpuVerify: { ...config.cpuVerify, program, killAfterMs: 1000 } },
      '../lib/log': log,
      './dbHelper': {
        databaseConnection: () => ({ db: () => ({}) }),
        findOneInDatabase: sinon.stub().callsFake(async () => stored),
        updateOneInDatabase: sinon.stub().callsFake(async (db, collection, query, { $set }) => {
          if (stored instanceof Error) throw stored;
          stored = { ...$set };
        }),
      },
      './dockerService': { dockerListContainers: sinon.stub().callsFake(async () => containers) },
      './fluxNetworkHelper': {
        PlacementHoldOwner: { CPU: 'cpu' },
        setPlacementHold: (owner, reason) => holds.set(owner, reason),
        clearPlacementHold: (owner) => holds.delete(owner),
      },
      './utils/containerStartGate': gate,
      './utils/operationRegistry': { listArriving: () => arriving },
    });
    return service;
  };
  const boot = async () => {
    load().start({ installedApps: async () => installed, startApps });
    await service.whenFirstChecked();
  };
  // The next check on the timer. Real child processes run inside a faked clock, so
  // the wait is on the program's own record of its runs.
  const next = async (ms) => {
    const before = service.getSummary();
    const checked = runs().length;
    await clock.tickAsync(ms);
    for (let i = 0; i < 400 && runs().length === checked; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    await gate.start('settle', async () => {}).catch(() => {});
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    return before;
  };
  const outOfService = () => nodeDosState.isStickyDosHeldBy(nodeDosState.StickyDosOwner.CPU);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpuverify-'));
    program = path.join(dir, 'flux-cpuverifyd');
    stored = null;
    containers = [];
    installed = { status: 'success', data: [{ name: 'appone' }] };
    arriving = [];
    holds = new Map();
    startApps = sinon.stub().resolves();
    log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 1800000000000 });
  });

  afterEach(() => {
    service?.stop();
    nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.CPU);
    clock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does nothing on a node without the program', async () => {
    await boot();

    expect(service.getSummary()).to.deep.equal({ state: 'unavailable', bad: false, cpus: [] });
    expect(gate.refusedBecause()).to.equal(null);
    expect(holds.size).to.equal(0);
    expect(outOfService()).to.equal(false);
  });

  it('runs the program once for its length when it passes, and holds the node to nothing', async () => {
    exits(0);

    await boot();

    expect(runs()).to.deep.equal(['--seconds 2 --json']);
    expect(service.getSummary()).to.deep.equal({ state: 'passed', bad: false, cpus: [] });
    expect(gate.refusedBecause()).to.equal(null);
  });

  it('never runs while an app container does', async () => {
    exits(1);
    containers = [{ Names: ['/fluxweb_appone'] }];

    await boot();

    expect(runs()).to.deep.equal([]);
    expect(service.getSummary().state).to.equal('unchecked');
    expect(service.isBad()).to.equal(false);
  });

  it('runs beside a container that is no app\'s', async () => {
    exits(0);
    containers = [{ Names: ['/watchtower'] }];

    await boot();

    expect(runs()).to.have.lengthOf(1);
  });

  it('takes one wrong result for nothing when the run after it passes', async () => {
    exits(1, 0);

    await boot();

    expect(runs()).to.have.lengthOf(2);
    expect(service.isBad()).to.equal(false);
  });

  it('holds the node once it is wrong twice: no start, no new app, and in service while it holds apps', async () => {
    exits(1);

    await boot();

    expect(runs()).to.have.lengthOf(2);
    expect(service.getSummary()).to.deep.equal({ state: 'failed', bad: true, cpus: [3] });
    expect(gate.refusedBecause()).to.include('CPU 3');
    expect(holds.get('cpu')).to.include('CPU 3');
    expect(outOfService(), 'out of service removes every app the node holds').to.equal(false);
    expect(stored).to.include({ bad: true, passes: 0 });
  });

  it('refuses a start that waited for the check that found the CPU bad', async () => {
    exits(1);
    let listed;
    containers = new Promise((resolve) => { listed = resolve; });
    load().start({ installedApps: async () => installed, startApps });
    await new Promise((resolve) => { setImmediate(resolve); });
    const startContainer = sinon.stub().resolves();
    const asked = gate.start('web_appone', startContainer).then(() => null, (error) => error);
    listed([]);

    expect((await asked)?.message).to.include('CPU 3');
    sinon.assert.notCalled(startContainer);
    await service.whenFirstChecked();
  });

  it('goes out of service once it holds no app', async () => {
    exits(1);
    installed = { status: 'success', data: [] };

    await boot();

    expect(outOfService()).to.equal(true);
  });

  it('stays in service while an app is arriving, or when its apps cannot be read', async () => {
    exits(1);
    installed = { status: 'success', data: [] };
    arriving = ['apptwo'];
    await boot();
    expect(outOfService(), 'with an app arriving').to.equal(false);

    arriving = [];
    installed = { status: 'error' };
    await next(10 * 60 * 1000);
    expect(outOfService(), 'with its apps unread').to.equal(false);
  });

  [
    ['that could not run', 'exit 2'],
    ['that crashed', 'kill -SEGV $$'],
    ['that hangs', 'exec sleep 30'],
  ].forEach(([name, body]) => {
    it(`reads nothing into a check ${name}`, async () => {
      script(body);
      clock.restore();

      await boot();

      expect(service.getSummary()).to.deep.equal({ state: 'inconclusive', bad: false, cpus: [] });
      expect(gate.refusedBecause()).to.equal(null);
    });
  });

  it('checks a good node again after six hours', async () => {
    exits(0);
    await boot();

    await next(6 * HOUR - 1000);
    expect(runs()).to.have.lengthOf(1);
    await next(1000);
    expect(runs()).to.have.lengthOf(2);
  });

  it('returns a bad node after three passes in a row, ten minutes apart, and has its apps started', async () => {
    exits(1, 1, 0);
    installed = { status: 'success', data: [] };
    await boot();
    expect(outOfService()).to.equal(true);

    await next(10 * 60 * 1000);
    await next(10 * 60 * 1000);
    expect(service.isBad(), 'after two passes').to.equal(true);
    sinon.assert.notCalled(startApps);

    await next(10 * 60 * 1000);

    expect(service.isBad(), 'after three').to.equal(false);
    expect(gate.refusedBecause()).to.equal(null);
    expect(holds.size).to.equal(0);
    expect(outOfService()).to.equal(false);
    expect(stored).to.include({ bad: false });
    sinon.assert.calledOnce(startApps);
  });

  it('starts the count again at a wrong result', async () => {
    exits(1, 1, 0, 0, 1, 1, 0, 0, 0);
    await boot();

    await next(10 * 60 * 1000);
    await next(10 * 60 * 1000);
    await next(10 * 60 * 1000);
    expect(stored).to.include({ bad: true, passes: 0 });
    await next(10 * 60 * 1000);
    await next(10 * 60 * 1000);
    expect(service.isBad(), 'two passes since').to.equal(true);
    await next(10 * 60 * 1000);
    expect(service.isBad()).to.equal(false);
  });

  it('keeps the count through a check that gave no answer', async () => {
    exits(1, 1, 0, 2, 0, 0);
    await boot();

    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await next(10 * 60 * 1000);
    }
    expect(service.isBad(), 'two passes and a check with no answer').to.equal(true);
    await next(10 * 60 * 1000);

    expect(service.isBad()).to.equal(false);
  });

  it('goes on checking every ten minutes for the hour after it returned, then every six hours', async () => {
    exits(1, 1, 0);
    await boot();
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await next(10 * 60 * 1000);
    }
    expect(service.isBad()).to.equal(false);
    const returned = runs().length;

    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await next(10 * 60 * 1000);
    }
    expect(runs().length - returned, 'in the hour').to.equal(6);
    await next(HOUR);
    expect(runs().length - returned, 'in the hour after it').to.equal(6);
  });

  it('holds a node by the verdict it stored, before its first check and after a pass', async () => {
    exits(0);
    stored = {
      bad: true, passes: 0, cpus: [5], since: 1790000000000, returnedAt: null,
    };
    containers = new Promise(() => {});
    load().start({ installedApps: async () => installed, startApps });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(gate.refusedBecause(), 'before the first check').to.include('CPU 5');
    service.stop();

    containers = [];
    await boot();

    expect(service.isBad(), 'one pass is not three').to.equal(true);
    expect(stored.passes).to.equal(1);
    expect(gate.refusedBecause()).to.include('CPU 5');
  });

  it('is held all the same when the verdict cannot be stored, and stores it at the next check', async () => {
    exits(1, 1, 2);
    stored = new Error('db down');
    // what is read back is an error object, spread into nothing
    await boot();
    expect(service.isBad()).to.equal(true);
    expect(gate.refusedBecause()).to.not.equal(null);

    stored = null;
    await next(10 * 60 * 1000);

    expect(stored).to.include({ bad: true });
  });

  it('holds a bad node when docker does not answer', async () => {
    exits(0);
    stored = {
      bad: true, passes: 0, cpus: [], since: 1790000000000, returnedAt: null,
    };
    containers = Promise.reject(new Error('docker did not answer'));

    await boot();

    expect(runs()).to.deep.equal([]);
    expect(gate.refusedBecause()).to.not.equal(null);
    expect(holds.has('cpu')).to.equal(true);
  });

  it('ends the verdict on a node that no longer has the program', async () => {
    stored = {
      bad: true, passes: 1, cpus: [5], since: 1790000000000, returnedAt: null,
    };

    await boot();

    expect(service.isBad()).to.equal(false);
    expect(gate.refusedBecause()).to.equal(null);
    sinon.assert.calledOnce(startApps);
  });

  it('answers /flux/cpu with the last check and the verdict', async () => {
    exits(1);
    await boot();
    const res = { json: sinon.stub() };

    service.cpuAPI({}, res);

    const { status, data } = res.json.firstCall.args[0];
    expect(status).to.equal('success');
    expect(data).to.deep.equal({
      state: 'failed',
      bad: true,
      cpus: [3],
      checkedAt: '2027-01-15T08:00:00.000Z',
      detail: '7 of 1000 results were wrong',
      badSince: '2027-01-15T08:00:00.000Z',
      passes: 0,
      passesToReturn: 3,
    });
  });
});
