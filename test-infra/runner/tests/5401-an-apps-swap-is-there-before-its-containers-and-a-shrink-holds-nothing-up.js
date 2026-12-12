/*
 * The app swap pool holds exactly the swap an app's components paid for before
 * any of its containers exists, follows the components an update drops, and a
 * chunk being switched off holds up no install, update or removal.
 *
 * One node keeps the pool as an Arcane host does: /dat an XFS mount and no
 * container marker (createTestEnv swapPoolNodes). Its defaultSwap is 1, so each
 * component pays for 1 GB: a two-component app is one chunk of exactly 2 GB, and
 * the update dropping a component replaces it with one of 1 GB, switched on
 * before the 2 GB one goes. The switch-off held at swapPool:beforeSwapoff leaves a
 * chunk on disk, switched on and no longer counted, while the next install grows
 * past it under a name of its own. A reboot is the kernel's swap state gone and
 * the apps' containers stopped: FluxOS restarted on a node whose chunks are
 * switched off and whose app container is down, with a partial chunk left as a
 * stopped FluxOS leaves one.
 *
 * The chunks are swap areas of the host's kernel, so the suite runs only with
 * E2E_HOST_KERNEL=1, alone on its host. No case puts the host under memory
 * pressure, so how long a swapoff of pages in use takes, and the kernel refusing
 * one, are out of reach.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import {
  crashFluxos, releaseFluxos, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, startTicker, stopTicker } from '../framework/daemon-control.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  POOL, GB, BEFORE_SWAPOFF, chunkName, poolComponent, swapPool,
} from '../framework/swap-pool.js';

const SUBJECT = 1;
const BEFORE_CONTAINERS = 'install:beforeContainers';
// installOnNodes pins an app to the node it names, so the node's own spawner
// installs a removed app again; held, the pool counts only what a case installs.
const BEFORE_SPAWN = 'spawner:beforeInstall';

describe('an app\'s swap is there before its containers, and a shrink holds nothing up', function () {
  let env;
  let node;
  let pool;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const twoParts = `e2eswapa${stamp}`;
  const onePart = `e2eswapb${stamp}`;
  let appA;
  let appB;

  before(async function () {
    if (process.env.E2E_HOST_KERNEL !== '1') this.skip();
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      swapPoolNodes: [SUBJECT],
      nodeConfigOverrides: { [SUBJECT]: { fluxapps: { defaultSwap: 1 } } },
    });
    node = env.clients[SUBJECT];
    pool = swapPool(node);
    await bootAndPeer(env);

    expect((await pool.sh('findmnt -n -o FSTYPE --mountpoint /dat')).stdout.trim(), '/dat on the pool node').to.equal('xfs');
    expect((await pool.sh('test -e /.dockerenv && echo present; true')).stdout.trim(), 'the container marker').to.equal('');
    // The canary: the pool runs on this node at all - boot reconciled it, with nothing installed.
    await pool.covered(0, (data) => data.needBytes === 0);

    await Promise.all([pushTestApp(twoParts, 'v1', 'testapp'), pushTestApp(onePart, 'v1', 'testapp')]);
    appA = await buildSeedableApp({
      env, name: twoParts, instances: 1, compose: [poolComponent(twoParts, 'web'), poolComponent(twoParts, 'db')],
    });
    appB = await buildSeedableApp({
      env, name: onePart, instances: 1, compose: [poolComponent(onePart, 'web')],
    });
  });

  // Each case's own holds go; the spawner's stays, as releasing it resumes a spawn
  // already parked there.
  afterEach(async function () {
    if (!node) return;
    await node.releaseCheckpoint(BEFORE_CONTAINERS, twoParts);
    await node.releaseCheckpoint(BEFORE_SWAPOFF);
  });

  afterTeardown(async function () {
    this.timeout(120000);
    if (node) {
      await restoreStartConfig(node.container).catch(() => {});
      await pool.stopAndSwitchOff();
    }
    await env?.teardown();
  });

  it('holds exactly an app\'s components\' swap, switched on, before any of its containers exists', async function () {
    this.timeout(300000);
    const mark = node.getLastEventId();
    await node.holdCheckpoint(BEFORE_CONTAINERS, twoParts);
    const installing = installOnNodes(env, appA, [SUBJECT], { timeout: 240000 });
    await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_CONTAINERS && data.key === twoParts, 180000, { afterId: mark });

    const event = await pool.covered(mark, (data) => data.needBytes === 2 * GB);
    expect(event.data.added).to.deep.equal([chunkName(0)]);
    expect(await pool.files(), 'one chunk of exactly what the two components paid').to.deep.equal({ [chunkName(0)]: 2 * GB });
    expect(await pool.active(), 'switched on while the install is held').to.deep.equal([chunkName(0)]);
    expect(await pool.containersOf(twoParts), 'containers created before the pool covered them').to.deep.equal([]);

    await node.releaseCheckpoint(BEFORE_CONTAINERS, twoParts);
    await installing;
    expect((await pool.containersOf(twoParts)).length).to.equal(2);
  });

  it('replaces the chunk when an update drops a component, the smaller one on before the larger goes', async function () {
    this.timeout(1500000);
    const updated = await buildSeedableUpdate(appA, (spec) => {
      spec.compose = [spec.compose[0]];
    });
    await deliverApp(env, updated, [SUBJECT]);
    const mark = node.getLastEventId();
    await node.holdCheckpoint(BEFORE_SWAPOFF);
    // The only advancer while the reinstall pass is driven: see suite 85.
    await stopTicker();
    try {
      await driveUntil(node, async () => {
        const res = await node.getInstalledApps();
        return (res.data ?? []).some((a) => a.name === twoParts && a.hash === updated.hash);
      }, { blocks: 108, label: 'the node takes the update dropping a component' });
    } finally {
      await startTicker();
    }

    const pass = await pool.covered(mark, (data) => data.needBytes === GB);
    expect(pass.data.added, 'one chunk of exactly the component kept').to.deep.equal([chunkName(1)]);
    expect(pass.data.given).to.deep.equal([chunkName(0)]);
    const held = await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_SWAPOFF && data.key === chunkName(0), 60000, { afterId: mark });
    const on = await node.waitForEvent('appSwapPool:chunkOn', (data) => data.name === chunkName(1), 60000, { afterId: mark });
    expect(on.id, 'the new chunk on before the old one\'s switch-off began').to.be.below(held.id);
    expect(await pool.active(), 'the new chunk on while the old one is still on').to.deep.equal([chunkName(0), chunkName(1)]);

    await node.releaseCheckpoint(BEFORE_SWAPOFF);
    await pool.removed(mark, (data) => data.name === chunkName(0));
    expect(await pool.files()).to.deep.equal({ [chunkName(1)]: GB });
    expect(await pool.active()).to.deep.equal([chunkName(1)]);
  });

  it('removes an app and installs the next while a chunk it no longer needs is still being switched off', async function () {
    this.timeout(420000);
    const kept = chunkName(1);
    await node.holdCheckpoint(BEFORE_SPAWN, twoParts);
    const mark = node.getLastEventId();
    await node.holdCheckpoint(BEFORE_SWAPOFF);
    const auth = await authenticate(node.url, fluxTeamKey());
    await node.removeAppLocally(twoParts, auth.zelidauth);
    await node.waitForEvent('app:removed', (data) => data.name === twoParts, 120000, { afterId: mark });
    await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_SWAPOFF && data.key === kept, 60000, { afterId: mark });

    await installOnNodes(env, appB, [SUBJECT], { timeout: 240000 });
    const grown = await pool.covered(mark, (data) => data.needBytes === GB && data.added.length === 1);
    expect(grown.data.added, 'a new chunk beside the one leaving').to.deep.equal([chunkName(2)]);
    expect(await pool.active(), 'the leaving chunk is still on').to.include(kept);
    expect(node.getEventBuffer().some((e) => e.id > mark && e.event === 'appSwapPool:chunkRemoved'), 'switched off while held').to.equal(false);

    await node.releaseCheckpoint(BEFORE_SWAPOFF);
    await pool.removed(mark, (data) => data.name === kept);
    expect(await pool.files()).to.deep.equal({ [chunkName(2)]: GB });
    expect(await pool.active()).to.deep.equal([chunkName(2)]);
  });

  it('after a reboot switches its chunks on before it starts an app, and clears a chunk left part made', async function () {
    this.timeout(420000);
    const onDisk = await pool.files();
    const mark = node.getLastEventId();
    await crashFluxos(node.container, { hold: true });
    await patchConfigAtNextStart(node.container, { testCheckpointsHeldAtStart: [BEFORE_SPAWN] });
    const down = await pool.sh([
      'set -e',
      `docker stop $(docker ps --format '{{.Names}}' | grep '_${onePart}$')`,
      `for f in ${POOL}/chunk-*.swap; do swapoff "$f"; done`,
      `fallocate -l 64M ${POOL}/chunk-0009.swap.part`,
    ].join('\n'));
    expect(down.exitCode, `the reboot's state: ${down.stderr}`).to.equal(0);
    expect(await pool.active(), 'chunks the kernel holds before FluxOS starts').to.deep.equal([]);
    await releaseFluxos(node.container);

    const pass = await pool.covered(mark, (data) => data.needBytes === GB);
    const started = await node.waitForEvent('reconciler:actuated', (data) => data.identifier === `web_${onePart}` && ['started', 'recreated'].includes(data.action), 240000, { afterId: mark });
    expect(pass.id, 'the pool covered before the app started').to.be.below(started.id);
    expect(await pool.active()).to.deep.equal(Object.keys(onDisk));
    expect(await pool.files(), 'the partial chunk').to.deep.equal(onDisk);
    await waitFor(async () => (await pool.containersOf(onePart)).length === 1, { timeout: 60000, label: 'the app runs again' });
  });
});
