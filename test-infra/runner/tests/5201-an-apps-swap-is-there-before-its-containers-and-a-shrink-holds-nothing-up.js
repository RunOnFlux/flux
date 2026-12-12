/*
 * The app swap pool covers every installed component before any of its containers
 * exists, follows the components an update drops, and a chunk being switched off
 * holds up no install, update or removal.
 *
 * One node keeps the pool as an Arcane host does: /dat an XFS mount and no
 * container marker (createTestEnv swapPoolNodes). Its defaultSwap is 1, so each
 * component needs one 1 GiB chunk: a two-component app is two chunks, the update
 * dropping a component one, and the switch-off held at swapPool:beforeSwapoff
 * leaves a chunk on disk, switched on and no longer counted, while the next
 * install grows past it under a name of its own. A reboot is the kernel's swap
 * state gone and the apps' containers stopped: FluxOS restarted on a node whose
 * chunks are switched off and whose app container is down, with a partial chunk
 * left as a stopped FluxOS leaves one.
 *
 * The chunks are swap devices of the host's kernel, so the suite runs only with
 * E2E_HOST_KERNEL=1, alone on its host: SUITE_GLOB='tests/5201-*.js'
 * E2E_HOST_KERNEL=1. No case puts the host under memory pressure, so how long a
 * swapoff of pages in use takes, and the kernel refusing one, are out of reach.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import {
  execInContainer, crashFluxos, releaseFluxos, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, startTicker, stopTicker } from '../framework/daemon-control.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const POOL = '/dat/app-swap';
const BEFORE_CONTAINERS = 'install:beforeContainers';
const BEFORE_SWAPOFF = 'swapPool:beforeSwapoff';
// installOnNodes pins an app to the node it names, so the node's own spawner
// installs a removed app again; held, the pool counts only what a case installs.
const BEFORE_SPAWN = 'spawner:beforeInstall';

describe('an app\'s swap is there before its containers, and a shrink holds nothing up', function () {
  let env;
  let node;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const twoParts = `e2eswapa${stamp}`;
  const onePart = `e2eswapb${stamp}`;
  let appA;
  let appB;

  const sh = async (command) => execInContainer(node.container, command);
  const chunk = (n) => `${POOL}/chunk-${String(n).padStart(4, '0')}.swap`;
  const poolFiles = async () => (await sh(`ls ${POOL} 2>/dev/null; true`)).stdout.split('\n').map((l) => l.trim()).filter(Boolean).sort();
  const activeChunks = async () => (await sh(`swapon --show=NAME --noheadings | grep '^${POOL}/'; true`)).stdout.split('\n').map((l) => l.trim()).filter(Boolean).sort();
  const containersOf = async (app) => (await sh(`docker ps -a --format '{{.Names}}' | grep '_${app}$'; true`)).stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const covered = (afterId, pred = () => true) => node.waitForEvent('appSwapPool:covered', pred, 120000, { afterId });
  const component = (app, name) => ({
    name,
    description: `${name} of the swap pool app`,
    repotag: `${REGISTRY_REPO_HOST}/${app}:v1`,
    ports: [],
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts: [80],
    containerData: '/tmp',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });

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
    await bootAndPeer(env);

    expect((await sh('findmnt -n -o FSTYPE --mountpoint /dat')).stdout.trim(), '/dat on the pool node').to.equal('xfs');
    expect((await sh('test -e /.dockerenv && echo present; true')).stdout.trim(), 'the container marker').to.equal('');
    // The canary: the pool runs on this node at all - boot reconciled it, with nothing installed.
    await covered(0, (data) => data.needGb === 0);

    await Promise.all([pushTestApp(twoParts, 'v1', 'testapp'), pushTestApp(onePart, 'v1', 'testapp')]);
    appA = await buildSeedableApp({
      env, name: twoParts, instances: 1, compose: [component(twoParts, 'web'), component(twoParts, 'db')],
    });
    appB = await buildSeedableApp({
      env, name: onePart, instances: 1, compose: [component(onePart, 'web')],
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
    // A chunk still switched on would hold the node's loop device on the host.
    if (node) {
      await restoreStartConfig(node.container).catch(() => {});
      await sh(`for f in ${POOL}/chunk-*.swap; do swapoff "$f" 2>/dev/null; done; true`);
    }
    await env?.teardown();
  });

  it('covers an app\'s components with switched-on swap before any of its containers exists', async function () {
    this.timeout(300000);
    const mark = node.getLastEventId();
    await node.holdCheckpoint(BEFORE_CONTAINERS, twoParts);
    const installing = installOnNodes(env, appA, [SUBJECT], { timeout: 240000 });
    await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_CONTAINERS && data.key === twoParts, 180000, { afterId: mark });

    const event = await covered(mark, (data) => data.needGb === 2);
    expect(event.data.added).to.deep.equal(['chunk-0000.swap', 'chunk-0001.swap']);
    expect(await activeChunks(), 'chunks switched on while the install is held').to.deep.equal([chunk(0), chunk(1)]);
    expect(await containersOf(twoParts), 'containers created before the pool covered them').to.deep.equal([]);

    await node.releaseCheckpoint(BEFORE_CONTAINERS, twoParts);
    await installing;
    expect((await containersOf(twoParts)).length).to.equal(2);
  });

  it('gives back the chunk of a component an update drops, though no component is installed again', async function () {
    this.timeout(1500000);
    const updated = await buildSeedableUpdate(appA, (spec) => {
      spec.compose = [spec.compose[0]];
    });
    await deliverApp(env, updated, [SUBJECT]);
    const mark = node.getLastEventId();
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

    await covered(mark, (data) => data.needGb === 1 && data.added.length === 0);
    await node.waitForEvent('appSwapPool:chunkRemoved', () => true, 120000, { afterId: mark });
    expect(await poolFiles()).to.have.length(1);
    expect(await activeChunks()).to.have.length(1);
  });

  it('removes an app and installs the next while a chunk it no longer needs is still being switched off', async function () {
    this.timeout(420000);
    const [kept] = await poolFiles();
    await node.holdCheckpoint(BEFORE_SPAWN, twoParts);
    const mark = node.getLastEventId();
    await node.holdCheckpoint(BEFORE_SWAPOFF);
    const auth = await authenticate(node.url, fluxTeamKey());
    await node.removeAppLocally(twoParts, auth.zelidauth);
    await node.waitForEvent('app:removed', (data) => data.name === twoParts, 120000, { afterId: mark });
    await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_SWAPOFF && data.key === kept, 60000, { afterId: mark });

    await deliverApp(env, appB, [SUBJECT]);
    await installOnNodes(env, appB, [SUBJECT], { timeout: 240000 });
    const grown = await covered(mark, (data) => data.needGb === 1 && data.added.length === 1);
    expect(grown.data.added, 'a new chunk beside the one leaving').to.not.include(kept);
    expect(await activeChunks(), 'the leaving chunk is still on').to.include(`${POOL}/${kept}`);
    expect(node.getEventBuffer().some((e) => e.id > mark && e.event === 'appSwapPool:chunkRemoved'), 'switched off while held').to.equal(false);

    await node.releaseCheckpoint(BEFORE_SWAPOFF);
    const removed = await node.waitForEvent('appSwapPool:chunkRemoved', () => true, 120000, { afterId: mark });
    expect(removed.data.name).to.equal(kept);
    expect(await activeChunks()).to.deep.equal([`${POOL}/${grown.data.added[0]}`]);
  });

  it('after a reboot switches its chunks on before it starts an app, and clears a chunk left part made', async function () {
    this.timeout(420000);
    const [onDisk] = await poolFiles();
    const mark = node.getLastEventId();
    await crashFluxos(node.container, { hold: true });
    await patchConfigAtNextStart(node.container, { testCheckpointsHeldAtStart: [BEFORE_SPAWN] });
    const down = await sh([
      'set -e',
      `docker stop $(docker ps --format '{{.Names}}' | grep '_${onePart}$')`,
      `for f in ${POOL}/chunk-*.swap; do swapoff "$f"; done`,
      `fallocate -l 64M ${POOL}/chunk-0009.swap.part`,
    ].join('\n'));
    expect(down.exitCode, `the reboot's state: ${down.stderr}`).to.equal(0);
    expect(await activeChunks(), 'chunks the kernel holds before FluxOS starts').to.deep.equal([]);
    await releaseFluxos(node.container);

    const pass = await covered(mark, (data) => data.needGb === 1);
    const started = await node.waitForEvent('reconciler:actuated', (data) => data.identifier === `web_${onePart}` && ['started', 'recreated'].includes(data.action), 240000, { afterId: mark });
    expect(pass.id, 'the pool covered before the app started').to.be.below(started.id);
    expect(await activeChunks()).to.deep.equal([`${POOL}/${onDisk}`]);
    expect(await poolFiles(), 'the partial chunk').to.deep.equal([onDisk]);
    await waitFor(async () => (await containersOf(onePart)).length === 1, { timeout: 60000, label: 'the app runs again' });
  });
});
