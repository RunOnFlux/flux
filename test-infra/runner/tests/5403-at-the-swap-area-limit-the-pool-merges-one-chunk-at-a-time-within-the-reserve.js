/*
 * With no swap area to spare, the app swap pool merges its smallest chunk with an
 * install's shortfall into one new chunk, switched on before the smallest is
 * given back; it starts no merge while a chunk is still being switched off, and
 * makes it once that chunk is gone; and it makes no merge whose replaced chunk
 * is larger than the system reserve (lockedSystemResources.extrahdd), leaving the
 * shortfall to the host swapfile while the install goes ahead.
 *
 * The pool node's fluxapps.swapPoolMaxAreas is the host's swap areas plus 3: the
 * pool has 3 areas, 2 in steady state and the last for a merge. defaultSwap is 1,
 * so every app here (one component) pays for 1 GB. Two apps take the two areas;
 * the third merges. A held switch-off (swapPool:beforeSwapoff) keeps a merge's
 * replaced chunk on, filling all 3 areas, for the case that must find no area to
 * merge into. The reserve case restarts FluxOS with extrahdd 1, below the 2 GB the
 * smallest chunk has by then.
 *
 * The chunks are swap areas of the host's kernel: E2E_HOST_KERNEL=1, alone on its
 * host, whose swap areas are read before the fleet boots.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  crashFluxos, releaseFluxos, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { waitForBootSettled } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  GB, BEFORE_SWAPOFF, chunkName, hostSwapAreas, poolComponent, swapPool, total,
} from '../framework/swap-pool.js';

const SUBJECT = 1;

describe('at the swap area limit the pool merges one chunk at a time, within the reserve', function () {
  let env;
  let node;
  let pool;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const names = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => `e2eswm${k}${stamp}`);
  const apps = [];

  const install = async (i) => {
    const mark = node.getLastEventId();
    await installOnNodes(env, apps[i], [SUBJECT], { timeout: 240000 });
    return pool.covered(mark, (data) => data.needBytes === (i + 1) * GB);
  };

  before(async function () {
    if (process.env.E2E_HOST_KERNEL !== '1') this.skip();
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      swapPoolNodes: [SUBJECT],
      nodeConfigOverrides: { [SUBJECT]: { fluxapps: { defaultSwap: 1, swapPoolMaxAreas: hostSwapAreas() + 3 } } },
    });
    node = env.clients[SUBJECT];
    pool = swapPool(node);
    await bootAndPeer(env);
    await pool.covered(0, (data) => data.needBytes === 0);

    await Promise.all(names.map((n) => pushTestApp(n, 'v1', 'testapp')));
    apps.push(...await Promise.all(names.map((name) => buildSeedableApp({
      env, name, instances: 1, compose: [poolComponent(name, 'web')],
    }))));
  });

  afterEach(async function () {
    if (node) await node.releaseCheckpoint(BEFORE_SWAPOFF);
  });

  afterTeardown(async function () {
    this.timeout(120000);
    if (node) {
      await restoreStartConfig(node.container).catch(() => {});
      await pool.stopAndSwitchOff();
    }
    await env?.teardown();
  });

  it('merges the smallest chunk with a third app\'s swap, the new chunk on before the smallest goes', async function () {
    this.timeout(900000);
    expect((await install(0)).data.added).to.deep.equal([chunkName(0)]);
    expect((await install(1)).data.added).to.deep.equal([chunkName(1)]);

    const mark = node.getLastEventId();
    await node.holdCheckpoint(BEFORE_SWAPOFF);
    const pass = await install(2);
    expect(pass.data.added, 'one chunk of the smallest and the shortfall').to.deep.equal([chunkName(2)]);
    expect(pass.data.given).to.deep.equal([chunkName(0)]);
    expect((await pool.files())[chunkName(2)]).to.equal(2 * GB);
    const held = await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_SWAPOFF && data.key === chunkName(0), 60000, { afterId: mark });
    const on = await node.waitForEvent('appSwapPool:chunkOn', (data) => data.name === chunkName(2), 60000, { afterId: mark });
    expect(on.id, 'the merged chunk on before the smallest\'s switch-off began').to.be.below(held.id);
    expect(await pool.active(), 'the merged chunk on while the smallest is still on').to.deep.equal([chunkName(0), chunkName(1), chunkName(2)]);

    await node.releaseCheckpoint(BEFORE_SWAPOFF);
    await pool.removed(mark, (data) => data.name === chunkName(0));
    expect(await pool.files()).to.deep.equal({ [chunkName(1)]: GB, [chunkName(2)]: 2 * GB });
  });

  it('merges nothing while a chunk is still being switched off, and merges once it is gone', async function () {
    this.timeout(900000);
    const mark = node.getLastEventId();
    await node.holdCheckpoint(BEFORE_SWAPOFF);
    const merged = await install(3);
    expect(merged.data.added).to.deep.equal([chunkName(3)]);
    expect(merged.data.given).to.deep.equal([chunkName(1)]);
    await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_SWAPOFF && data.key === chunkName(1), 60000, { afterId: mark });

    const held = await install(4);
    expect(held.data.added, 'a merge beside a chunk switching off').to.deep.equal([]);
    expect(held.data.short).to.equal('a chunk is still being switched off');
    expect((await pool.containersOf(names[4])).length, 'the install went ahead').to.equal(1);

    await node.releaseCheckpoint(BEFORE_SWAPOFF);
    const merged2 = await pool.covered(mark, (data) => data.needBytes === 5 * GB && data.added.length === 1, 240000);
    expect(merged2.data.capacityBytes, 'the merge made once the switch-off ended').to.equal(5 * GB);
    expect(merged2.data.short).to.equal(null);
    await pool.removed(mark, (data) => data.name === merged2.data.given[0]);
    expect(total(await pool.files())).to.equal(5 * GB);
    expect(await pool.active()).to.have.length(2);
  });

  it('makes no merge whose replaced chunk is larger than the system reserve, and installs the app', async function () {
    this.timeout(600000);
    const before = await pool.files();
    const mark = node.getLastEventId();
    await crashFluxos(node.container, { hold: true });
    await patchConfigAtNextStart(node.container, { lockedSystemResources: { extrahdd: 1 } });
    await releaseFluxos(node.container);
    await waitForBootSettled(node, 240000, { afterId: mark });
    await pool.covered(mark, (data) => data.needBytes === 5 * GB);

    const pass = await install(5);
    expect(pass.data.short).to.equal('merging would hold more than the system reserve');
    expect(pass.data.capacityBytes).to.equal(5 * GB);
    expect(await pool.files(), 'no chunk made or given back').to.deep.equal(before);
    expect((await pool.containersOf(names[5])).length, 'the install went ahead').to.equal(1);
  });
});
