const chai = require('chai');
const sinon = require('sinon');
const fs = require('fs').promises;
const config = require('config');

const { expect } = chai;

const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const resourceQueryService = require('../../ZelBack/src/services/appQuery/resourceQueryService');
const appSwapPoolService = require('../../ZelBack/src/services/appLifecycle/appSwapPoolService');
const admissionControl = require('../../ZelBack/src/services/utils/admissionControl');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');

const { POOL_DIR, GB } = appSwapPoolService;
const SWAP = config.fluxapps.defaultSwap;
const COMPONENT = SWAP * GB;
const MAX_AREAS = config.fluxapps.swapPoolMaxAreas;
const RESERVE = config.lockedSystemResources.extrahdd * GB;
const chunkPath = (i) => `${POOL_DIR}/chunk-${String(i).padStart(4, '0')}.swap`;

describe('appSwapPoolService tests', () => {
  let savedFluxosPath;

  beforeEach(() => {
    savedFluxosPath = process.env.FLUXOS_PATH;
    appSwapPoolService.resetSupportCache();
  });

  afterEach(async () => {
    await appSwapPoolService.whenShrunk();
    if (savedFluxosPath === undefined) delete process.env.FLUXOS_PATH;
    else process.env.FLUXOS_PATH = savedFluxosPath;
    appSwapPoolService.resetSupportCache();
    sinon.restore();
  });

  /**
   * Components installed, as appsResources counts them, one answer per call;
   * the last answer repeats.
   */
  function installed(...counts) {
    const stub = sinon.stub(resourceQueryService, 'appsResources');
    counts.forEach((c, i) => {
      const [components, unreadable] = Array.isArray(c) ? c : [c, []];
      const answer = { status: 'success', data: { componentsLocked: components, unreadable } };
      if (i === counts.length - 1) stub.resolves(answer);
      else stub.onCall(i).resolves(answer);
    });
    return stub;
  }

  /**
   * A promise held until `release`, and one that resolves once something waits on it.
   */
  function gate() {
    let release;
    let reached;
    const held = new Promise((resolve) => { release = resolve; });
    const waiting = new Promise((resolve) => { reached = resolve; });
    return {
      held, release, reached, waiting,
    };
  }

  /**
   * An Arcane host with /dat on `fsType`, outside a container unless
   * `inContainer`: chunk files by size, which of them are switched on, `others`
   * swap areas that are not the pool's, the kernel's limit, commands in
   * `failing` answering an error, swapon refused for `refuseSwapon`, and a
   * command in `hold` waiting on its gate.
   */
  function host({
    fsType = 'xfs', inContainer = false, files = [], active = files.map((_, i) => i), others = 1,
    failing = [], refuseSwapon = [], dir = 'present', hold = {},
  } = {}) {
    process.env.FLUXOS_PATH = '/dat/usr/lib/fluxos';
    sinon.stub(fs, 'access').callsFake(async (p) => {
      if (inContainer && p === '/.dockerenv') return;
      throw new Error('ENOENT');
    });
    const disk = new Map(files.map((bytes, i) => [chunkPath(i), bytes]));
    const on = new Set(active.map(chunkPath));
    const otherAreas = Array.from({ length: others }, (_, i) => `/dat/swapfile-${i}`);
    sinon.stub(fs, 'readdir').callsFake(async () => {
      if (dir === 'missing') throw Object.assign(new Error('no such directory'), { code: 'ENOENT' });
      if (dir === 'unreadable') throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return [...disk.keys()].map((f) => f.slice(POOL_DIR.length + 1)).concat('unrelated.txt');
    });
    sinon.stub(fs, 'stat').callsFake(async (p) => ({ size: disk.get(p) }));
    const ok = { error: null, stdout: '' };
    const runCommand = sinon.stub(serviceHelper, 'runCommand').callsFake(async (cmd, opts = {}) => {
      const params = opts.params || [];
      const fail = (why) => ({ error: new Error(`${cmd} ${why}`), stdout: '' });
      if (failing.includes(cmd)) return fail('refused');
      if (hold[cmd]) {
        hold[cmd].reached();
        await hold[cmd].held;
      }
      switch (cmd) {
        case 'findmnt': return { error: null, stdout: `${fsType}\n` };
        case 'swapon':
          if (params.includes('--show=NAME')) return { error: null, stdout: [...otherAreas, ...on].join('\n') };
          if (refuseSwapon.includes(params[0])) return fail('refused');
          if (otherAreas.length + on.size >= MAX_AREAS) return fail('Operation not permitted');
          on.add(params[0]);
          return ok;
        case 'swapoff': on.delete(params[0]); return ok;
        case 'fallocate': disk.set(params[2], Number(params[1])); return ok;
        case 'mv': disk.set(params[2], disk.get(params[1])); disk.delete(params[1]); return ok;
        case 'rm': disk.delete(params[1]); return ok;
        default: return ok;
      }
    });
    return { runCommand, disk, on };
  }

  const calls = (runCommand, cmd) => runCommand.getCalls().filter((c) => c.args[0] === cmd);
  const swapons = (runCommand) => calls(runCommand, 'swapon').filter((c) => !c.args[1].params.includes('--show=NAME'));
  const callOn = (runCommand, cmd, p) => calls(runCommand, cmd).find((c) => c.args[1].params.includes(p));
  const sizes = (disk) => Object.fromEntries([...disk].map(([p, b]) => [p.slice(POOL_DIR.length + 1), b]));

  /**
   * Every switch-off, and the reconcile that follows each, run to the end.
   */
  async function settle() {
    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await appSwapPoolService.whenShrunk();
      // eslint-disable-next-line no-await-in-loop
      await appSwapPoolService.reconcile();
    }
  }

  describe('poolSupported', () => {
    it('is false on a node that is not Arcane, without asking the host anything', async () => {
      const { runCommand } = host();
      delete process.env.FLUXOS_PATH;

      expect(await appSwapPoolService.poolSupported()).to.equal(false);
      sinon.assert.notCalled(runCommand);
    });

    it('is false inside a container, whatever /dat is', async () => {
      const { runCommand } = host({ inContainer: true });

      expect(await appSwapPoolService.poolSupported()).to.equal(false);
      sinon.assert.notCalled(runCommand);
    });

    it('is false when /dat is not XFS', async () => {
      host({ fsType: 'ext4' });

      expect(await appSwapPoolService.poolSupported()).to.equal(false);
    });

    it('is true on an Arcane host with /dat on XFS, and asks the host once', async () => {
      const { runCommand } = host();

      expect(await appSwapPoolService.poolSupported()).to.equal(true);
      expect(await appSwapPoolService.poolSupported()).to.equal(true);
      expect(calls(runCommand, 'findmnt')).to.have.length(1);
      expect(calls(runCommand, 'findmnt')[0].args[1].params).to.deep.equal(['-n', '-o', 'FSTYPE', '--mountpoint', '/dat']);
    });
  });

  describe('computeNeed', () => {
    it('is the swap each component paid for, in bytes, times the components installed', async () => {
      installed(5);

      expect(await appSwapPoolService.computeNeed()).to.deep.equal({ needBytes: 5 * COMPONENT, complete: true });
    });

    it('is incomplete when an installed app could not be read', async () => {
      installed([1, ['sealed']]);

      expect(await appSwapPoolService.computeNeed()).to.deep.equal({ needBytes: COMPONENT, complete: false });
    });
  });

  describe('doReconcile', () => {
    it('does nothing on a node without a pool', async () => {
      const { runCommand } = host({ fsType: 'ext4' });
      const appsResources = sinon.stub(resourceQueryService, 'appsResources');

      await appSwapPoolService.doReconcile();

      expect(runCommand.getCalls().map((c) => c.args[0])).to.deep.equal(['findmnt']);
      sinon.assert.notCalled(appsResources);
    });

    it('creates the pool directory private to root', async () => {
      installed(0);
      const { runCommand } = host();

      await appSwapPoolService.doReconcile();

      expect(calls(runCommand, 'mkdir')[0].args[1].params).to.deep.equal(['-p', POOL_DIR]);
      expect(calls(runCommand, 'chmod')[0].args[1].params).to.deep.equal(['700', POOL_DIR]);
    });

    it('grows by one chunk of exactly the shortfall, formatted before it is named, and switches it on', async () => {
      installed(3);
      const { runCommand, disk, on } = host();

      await appSwapPoolService.doReconcile();

      expect(calls(runCommand, 'fallocate').map((c) => c.args[1].params)).to.deep.equal([
        ['-l', String(3 * COMPONENT), `${chunkPath(0)}.part`],
      ]);
      expect(calls(runCommand, 'mkswap')[0].calledBefore(calls(runCommand, 'mv')[0])).to.equal(true);
      expect(sizes(disk)).to.deep.equal({ 'chunk-0000.swap': 3 * COMPONENT });
      expect(on.has(chunkPath(0))).to.equal(true);
      calls(runCommand, 'fallocate').forEach((c) => expect(c.args[1].runAsRoot).to.equal(true));
    });

    it('grows from nothing when the pool directory does not exist', async () => {
      installed(1);
      const { runCommand } = host({ dir: 'missing' });

      await appSwapPoolService.doReconcile();

      expect(calls(runCommand, 'fallocate').map((c) => c.args[1].params[2])).to.deep.equal([`${chunkPath(0)}.part`]);
    });

    it('creates no chunk when the pool directory cannot be read', async () => {
      installed(1);
      const { runCommand } = host({ dir: 'unreadable' });

      let failed;
      await appSwapPoolService.doReconcile().catch((error) => { failed = error; });

      expect(failed?.code).to.equal('EACCES');
      expect(calls(runCommand, 'fallocate')).to.have.length(0);
    });

    it('removes a chunk whose creation failed part way, so it is never switched on', async () => {
      installed(1);
      const { runCommand, disk } = host({ failing: ['mkswap'] });

      await appSwapPoolService.doReconcile().catch(() => {});

      expect(calls(runCommand, 'rm').map((c) => c.args[1].params)).to.deep.equal([['-f', `${chunkPath(0)}.part`]]);
      expect(calls(runCommand, 'mv')).to.have.length(0);
      expect(swapons(runCommand)).to.have.length(0);
      expect(disk.size).to.equal(0);
    });

    it('removes a chunk left part made by a FluxOS that stopped, before anything else', async () => {
      installed(1);
      const { runCommand, disk } = host();
      disk.set(`${chunkPath(0)}.part`, COMPONENT);

      await appSwapPoolService.doReconcile();

      const rm = calls(runCommand, 'rm');
      expect(rm[0].args[1].params).to.deep.equal(['-f', `${chunkPath(0)}.part`]);
      expect(rm[0].calledBefore(calls(runCommand, 'fallocate')[0])).to.equal(true);
      expect(sizes(disk)).to.deep.equal({ 'chunk-0000.swap': COMPONENT });
    });

    it('switches on the chunks on disk when the installed apps cannot be counted', async () => {
      sinon.stub(resourceQueryService, 'appsResources').rejects(new Error('database unavailable'));
      const { runCommand } = host({ files: [COMPONENT, COMPONENT], active: [] });

      let failed;
      await appSwapPoolService.doReconcile().catch((error) => { failed = error; });

      expect(failed?.message).to.equal('database unavailable');
      expect(swapons(runCommand).map((c) => c.args[1].params[0])).to.deep.equal([chunkPath(0), chunkPath(1)]);
      expect(calls(runCommand, 'fallocate')).to.have.length(0);
    });

    it('leaves an exact pool as it is, switching on a chunk a reboot left off', async () => {
      installed(3);
      const { runCommand } = host({ files: [COMPONENT, 2 * COMPONENT], active: [0] });

      await appSwapPoolService.doReconcile();

      expect(swapons(runCommand).map((c) => c.args[1].params[0])).to.deep.equal([chunkPath(1)]);
      expect(calls(runCommand, 'fallocate')).to.have.length(0);
      expect(calls(runCommand, 'swapoff')).to.have.length(0);
    });

    it('with no swap area to spare, merges the smallest chunk with the shortfall, the new chunk on before the old goes', async () => {
      // The other areas leave the pool 3 of the kernel's; the last is kept for a merge.
      installed(4);
      const { runCommand, disk } = host({ files: [COMPONENT, 2 * COMPONENT], others: MAX_AREAS - 3 });

      await appSwapPoolService.doReconcile();
      await settle();

      expect(calls(runCommand, 'fallocate').map((c) => c.args[1].params)).to.deep.equal([
        ['-l', String(2 * COMPONENT), `${chunkPath(2)}.part`],
      ]);
      expect(callOn(runCommand, 'swapon', chunkPath(2)).calledBefore(callOn(runCommand, 'swapoff', chunkPath(0)))).to.equal(true);
      expect(sizes(disk)).to.deep.equal({ 'chunk-0001.swap': 2 * COMPONENT, 'chunk-0002.swap': 2 * COMPONENT });
    });

    it('gives nothing back for a merge whose new chunk the kernel will not switch on', async () => {
      installed(4);
      const { runCommand, disk } = host({ files: [COMPONENT, 2 * COMPONENT], others: MAX_AREAS - 3, refuseSwapon: [chunkPath(2)] });

      await appSwapPoolService.doReconcile();
      await appSwapPoolService.whenShrunk();

      expect(calls(runCommand, 'swapoff')).to.have.length(0);
      expect(sizes(disk)).to.deep.equal({ 'chunk-0000.swap': COMPONENT, 'chunk-0001.swap': 2 * COMPONENT });
    });

    it('makes no merge while a chunk is still being switched off, and grows once that ends', async () => {
      // Exact, then one chunk given back and held mid switch-off, then a component more.
      installed(2, 1, 2);
      const swapoff = gate();
      const { runCommand, disk } = host({ files: [COMPONENT, COMPONENT], others: MAX_AREAS - 3, hold: { swapoff } });

      await appSwapPoolService.reconcile();
      await appSwapPoolService.reconcile();
      try {
        await appSwapPoolService.reconcile();
        expect(calls(runCommand, 'fallocate'), 'a merge beside a chunk switching off').to.have.length(0);
      } finally {
        swapoff.release();
      }
      await settle();

      expect(calls(runCommand, 'fallocate')).to.have.length(1);
      expect([...disk.values()].reduce((a, b) => a + b, 0)).to.equal(2 * COMPONENT);
    });

    it('makes no merge whose replaced chunk is larger than the system reserve', async () => {
      const big = RESERVE + COMPONENT;
      installed((2 * big) / COMPONENT + 1);
      const { runCommand } = host({ files: [big, big], others: MAX_AREAS - 3 });

      const outcome = await appSwapPoolService.doReconcile();

      expect(calls(runCommand, 'fallocate')).to.have.length(0);
      expect(outcome.short).to.equal('merging would hold more than the system reserve');
    });

    it('gives back the chunks that fit the surplus, largest first, each switched off before it is deleted', async () => {
      installed(1);
      const { runCommand, disk } = host({ files: [COMPONENT, 2 * COMPONENT, 3 * COMPONENT] });

      await appSwapPoolService.doReconcile();
      await appSwapPoolService.whenShrunk();

      expect(calls(runCommand, 'swapoff').map((c) => c.args[1].params[0])).to.deep.equal([chunkPath(2), chunkPath(1)]);
      calls(runCommand, 'rm').forEach((rm) => {
        expect(callOn(runCommand, 'swapoff', rm.args[1].params[1]).calledBefore(rm)).to.equal(true);
      });
      expect(sizes(disk)).to.deep.equal({ 'chunk-0000.swap': COMPONENT });
    });

    it('replaces the smallest chunk larger than a remainder with one exact chunk, the new one on first', async () => {
      installed(1);
      const { runCommand, disk } = host({ files: [2 * COMPONENT] });

      await appSwapPoolService.doReconcile();
      await settle();

      expect(calls(runCommand, 'fallocate').map((c) => c.args[1].params[1])).to.deep.equal([String(COMPONENT)]);
      expect(callOn(runCommand, 'swapon', chunkPath(1)).calledBefore(callOn(runCommand, 'swapoff', chunkPath(0)))).to.equal(true);
      expect(sizes(disk)).to.deep.equal({ 'chunk-0001.swap': COMPONENT });
    });

    it('replaces nothing in a pass that gives chunks back, and replaces the remainder after', async () => {
      // 2 + 1.5 components for a need of 1: the 2 goes, then the 1.5 is replaced by a 1.
      installed(1);
      const { runCommand, disk } = host({ files: [2 * COMPONENT, 1.5 * COMPONENT] });

      await appSwapPoolService.doReconcile();
      expect(calls(runCommand, 'fallocate'), 'a replace beside a give-back').to.have.length(0);
      await settle();

      expect(sizes(disk)).to.deep.equal({ 'chunk-0002.swap': COMPONENT });
    });

    it('replaces nothing when the new chunk would hold more than the system reserve', async () => {
      const remain = RESERVE + COMPONENT;
      installed(remain / COMPONENT);
      const { runCommand } = host({ files: [2 * remain] });

      await appSwapPoolService.doReconcile();

      expect(calls(runCommand, 'fallocate')).to.have.length(0);
      expect(calls(runCommand, 'swapoff')).to.have.length(0);
    });

    it('removes every chunk when no app is installed', async () => {
      installed(0);
      const { disk } = host({ files: [COMPONENT, COMPONENT] });

      await appSwapPoolService.doReconcile();
      await settle();

      expect(disk.size).to.equal(0);
    });

    it('keeps a chunk the kernel will not switch off', async () => {
      installed(0);
      const { runCommand, disk } = host({ files: [COMPONENT], failing: ['swapoff'] });

      await appSwapPoolService.doReconcile();
      await appSwapPoolService.whenShrunk();

      expect(calls(runCommand, 'swapoff').length).to.be.greaterThan(0);
      expect(calls(runCommand, 'rm')).to.have.length(0);
      expect(disk.size).to.equal(1);
    });

    it('never shrinks on a need it could not fully count', async () => {
      installed([0, ['sealed']]);
      const { runCommand } = host({ files: [COMPONENT, COMPONENT] });

      await appSwapPoolService.doReconcile();

      expect(calls(runCommand, 'swapoff')).to.have.length(0);
    });

    it('deletes a new chunk the kernel will not switch on', async () => {
      installed(1);
      const { disk } = host({ refuseSwapon: [chunkPath(0)] });

      await appSwapPoolService.doReconcile();

      expect(disk.size).to.equal(0);
    });
  });

  describe('reconcile', () => {
    it('resolves when the reconcile fails, and the next call still runs', async () => {
      host();
      const appsResources = sinon.stub(resourceQueryService, 'appsResources');
      appsResources.onFirstCall().rejects(new Error('database down'));
      appsResources.onSecondCall().resolves({ status: 'success', data: { componentsLocked: 0, unreadable: [] } });

      await appSwapPoolService.reconcile();
      await appSwapPoolService.reconcile();

      sinon.assert.calledTwice(appsResources);
    });

    it('runs one call after the other', async () => {
      host();
      const order = [];
      const first = gate();
      const appsResources = sinon.stub(resourceQueryService, 'appsResources');
      appsResources.onFirstCall().callsFake(async () => {
        order.push('first start');
        await first.held;
        order.push('first end');
        return { status: 'success', data: { componentsLocked: 0, unreadable: [] } };
      });
      appsResources.onSecondCall().callsFake(async () => {
        order.push('second start');
        return { status: 'success', data: { componentsLocked: 0, unreadable: [] } };
      });

      const one = appSwapPoolService.reconcile();
      const two = appSwapPoolService.reconcile();
      await new Promise((resolve) => { setImmediate(resolve); });
      first.release();
      await Promise.all([one, two]);

      expect(order).to.deep.equal(['first start', 'first end', 'second start']);
    });

    it('resolves once the pool covers the need, while a chunk given back is still being switched off', async () => {
      installed(0);
      const swapoff = gate();
      const { runCommand } = host({ files: [COMPONENT], hold: { swapoff } });

      try {
        await appSwapPoolService.reconcile();
        await swapoff.waiting;

        expect(calls(runCommand, 'rm'), 'deleted before it was switched off').to.have.length(0);
      } finally {
        swapoff.release();
      }
      await appSwapPoolService.whenShrunk();
      expect(calls(runCommand, 'rm').map((c) => c.args[1].params[1])).to.deep.equal([chunkPath(0)]);
    });

    it('counts no chunk being switched off, and grows past it under a name of its own', async () => {
      installed(0, 1);
      const swapoff = gate();
      const { runCommand } = host({ files: [COMPONENT], hold: { swapoff } });

      try {
        await appSwapPoolService.reconcile();
        await appSwapPoolService.reconcile();

        expect(calls(runCommand, 'fallocate').map((c) => c.args[1].params[2])).to.deep.equal([`${chunkPath(1)}.part`]);
      } finally {
        swapoff.release();
      }
    });

    it('counts a chunk again once the kernel will not switch it off', async () => {
      installed(0, 1);
      const { runCommand, disk } = host({ files: [COMPONENT], failing: ['swapoff'] });

      await appSwapPoolService.reconcile();
      await settle();

      expect(calls(runCommand, 'fallocate'), 'grew past a chunk that still covers the need').to.have.length(0);
      expect(disk.size).to.equal(1);
    });

    it('reconciles again each time a chunk given back is deleted', async () => {
      const appsResources = installed(0);
      host({ files: [COMPONENT] });

      await appSwapPoolService.reconcile();
      await appSwapPoolService.whenShrunk();
      await appSwapPoolService.reconcile();

      sinon.assert.calledThrice(appsResources);
    });
  });

  describe('the end of an operation that reserved room', () => {
    afterEach(() => {
      admissionControl.clear();
      operationRegistry.clear();
    });

    const turns = async (done) => {
      for (let i = 0; i < 200 && !done(); i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    };

    // What an install that failed leaves: its row is gone, and the reconcile at the
    // row's delete still counted its reservation.
    it('gives back the swap only the reservation was counted for', async () => {
      const { disk } = host({ files: [COMPONENT] });
      installed(0);
      const token = operationRegistry.acquire('failed', 'install', 'test');
      await admissionControl.admit('failed', async () => {}, async () => ({
        cpu: 1, ram: 1, hdd: 1, components: 1,
      }));

      operationRegistry.release('failed', token);
      await turns(() => disk.size === 0);

      expect(sizes(disk)).to.deep.equal({});
    });

    it('leaves the pool alone for an operation that reserved nothing', async () => {
      host({ files: [COMPONENT] });
      const appsResources = installed(0);

      operationRegistry.release('app', operationRegistry.acquire('app', 'backup', 'test'));
      await turns(() => appsResources.called);

      sinon.assert.notCalled(appsResources);
    });
  });

  describe('heldBeyondPaid', () => {
    it('is nothing for an exact pool', async () => {
      installed(2);
      host({ files: [2 * COMPONENT] });

      await appSwapPoolService.doReconcile();

      expect(appSwapPoolService.heldBeyondPaid(2 * COMPONENT)).to.equal(0);
    });

    it('counts a chunk given back until it is deleted', async () => {
      installed(1);
      const swapoff = gate();
      host({ files: [COMPONENT, COMPONENT], hold: { swapoff } });

      try {
        await appSwapPoolService.reconcile();
        expect(appSwapPoolService.heldBeyondPaid(COMPONENT)).to.equal(COMPONENT);
      } finally {
        swapoff.release();
      }
      await appSwapPoolService.whenShrunk();
      expect(appSwapPoolService.heldBeyondPaid(COMPONENT)).to.equal(0);
    });

    it('counts the chunk a replace makes beside the one it replaces, from before it is on disk', async () => {
      installed(1);
      const fallocate = gate();
      host({ files: [2 * COMPONENT], hold: { fallocate } });

      const run = appSwapPoolService.reconcile();
      await fallocate.waiting;
      try {
        // One component paid: the chunk being made serves it, so the two-component
        // chunk it replaces is held beyond.
        expect(appSwapPoolService.heldBeyondPaid(COMPONENT)).to.equal(2 * COMPONENT);
      } finally {
        fallocate.release();
      }
      await run;
    });

    it('counts capacity beyond what is paid', async () => {
      installed([1, ['sealed']]);
      host({ files: [2 * COMPONENT] });

      await appSwapPoolService.doReconcile();

      expect(appSwapPoolService.heldBeyondPaid(COMPONENT)).to.equal(COMPONENT);
    });

    it('is nothing on a node without a pool', () => {
      expect(appSwapPoolService.heldBeyondPaid(5 * COMPONENT)).to.equal(0);
    });
  });
});
