/*
 * The app swap pool holds exactly what every installed component paid for while
 * apps of one, two and three components come and go: each install adds one chunk
 * of exactly its components' swap, a removal gives back exactly that app's chunk,
 * an update adding a component grows the pool by that component alone, and with
 * no app left the pool is empty.
 *
 * One pool node (createTestEnv swapPoolNodes) with defaultSwap 1, so a component
 * pays for 1 GB. The apps' sizes differ, so each chunk names the app it was made
 * for by its size alone: a give-back of the wrong chunk, or a chunk made to any
 * other size, changes the files the cases read. The node's swap areas leave the
 * pool far more than it uses here, so no case merges (suite 5403 does).
 *
 * The chunks are swap areas of the host's kernel: E2E_HOST_KERNEL=1, alone on its host.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { driveUntil, startTicker, stopTicker } from '../framework/daemon-control.js';
import { waitFor } from '../framework/wait.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  GB, BEFORE_SWAPOFF, chunkName, poolComponent, swapPool, total,
} from '../framework/swap-pool.js';

const SUBJECT = 1;
const BEFORE_CONTAINERS = 'install:beforeContainers';
// installOnNodes pins an app to the node, so its spawner installs a removed app
// again; held per app, the pool counts only what a case installs.
const BEFORE_SPAWN = 'spawner:beforeInstall';

describe('the swap pool follows several apps and their components exactly', function () {
  let env;
  let node;
  let pool;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const names = { one: `e2eswp1${stamp}`, two: `e2eswp2${stamp}`, three: `e2eswp3${stamp}` };
  const apps = {};
  const sizesOf = async () => Object.values(await pool.files()).sort((a, b) => a - b);

  const remove = async (name) => {
    await node.holdCheckpoint(BEFORE_SPAWN, name);
    const mark = node.getLastEventId();
    const auth = await authenticate(node.url, fluxTeamKey());
    await node.removeAppLocally(name, auth.zelidauth);
    await node.waitForEvent('app:removed', (data) => data.name === name, 120000, { afterId: mark });
    return mark;
  };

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
    await pool.covered(0, (data) => data.needBytes === 0);

    await Promise.all(Object.values(names).map((n) => pushTestApp(n, 'v1', 'testapp')));
    const parts = { one: ['web'], two: ['web', 'db'], three: ['web', 'db', 'cache'] };
    await Promise.all(Object.entries(names).map(async ([key, name]) => {
      apps[key] = await buildSeedableApp({
        env, name, instances: 1, compose: parts[key].map((c) => poolComponent(name, c)),
      });
    }));
  });

  afterEach(async function () {
    if (!node) return;
    await node.releaseCheckpoint(BEFORE_SWAPOFF);
    await node.releaseCheckpoint(BEFORE_CONTAINERS, names.one);
  });

  afterTeardown(async function () {
    this.timeout(120000);
    if (pool) await pool.stopAndSwitchOff();
    await env?.teardown();
  });

  it('adds one chunk of exactly each app\'s components\' swap as apps of one, two and three components install', async function () {
    this.timeout(900000);
    // eslint-disable-next-line no-restricted-syntax
    for (const key of ['one', 'two', 'three']) {
      const mark = node.getLastEventId();
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, apps[key], [SUBJECT], { timeout: 240000 });
      const want = { one: 1, two: 3, three: 6 }[key] * GB;
      // eslint-disable-next-line no-await-in-loop
      const pass = await pool.covered(mark, (data) => data.needBytes === want);
      expect(pass.data.added, `${key}: one chunk`).to.have.length(1);
      expect(pass.data.capacityBytes, `${key}: capacity`).to.equal(want);
    }
    expect(await sizesOf()).to.deep.equal([GB, 2 * GB, 3 * GB]);
    expect(await pool.active()).to.deep.equal([chunkName(0), chunkName(1), chunkName(2)]);
  });

  it('gives back exactly the removed app\'s chunk, the others untouched', async function () {
    this.timeout(420000);
    const mark = await remove(names.two);

    const pass = await pool.covered(mark, (data) => data.needBytes === 4 * GB);
    expect(pass.data.given, 'the two-component app\'s chunk').to.deep.equal([chunkName(1)]);
    expect(pass.data.added).to.deep.equal([]);
    await pool.removed(mark, (data) => data.name === chunkName(1));
    expect(await pool.files()).to.deep.equal({ [chunkName(0)]: GB, [chunkName(2)]: 3 * GB });
  });

  it('grows by one component\'s swap for an update that adds a component, before that component\'s container', async function () {
    this.timeout(1500000);
    const updated = await buildSeedableUpdate(apps.one, (spec) => {
      spec.compose = [...spec.compose, poolComponent(names.one, 'extra')];
    });
    await deliverApp(env, updated, [SUBJECT]);
    const mark = node.getLastEventId();
    await node.holdCheckpoint(BEFORE_CONTAINERS, names.one);
    await stopTicker();
    try {
      await driveUntil(node, async () => {
        const res = await node.getInstalledApps();
        return (res.data ?? []).some((a) => a.name === names.one && a.hash === updated.hash);
      }, { blocks: 108, label: 'the node takes the update adding a component' });
    } finally {
      await startTicker();
    }

    await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_CONTAINERS && data.key === names.one, 240000, { afterId: mark });
    const pass = await pool.covered(mark, (data) => data.needBytes === 5 * GB);
    expect(pass.data.added).to.have.length(1);
    expect((await pool.files())[pass.data.added[0]], 'the new component\'s swap').to.equal(GB);
    expect(await pool.containersOf(names.one), 'the new component has no container yet').to.have.length(1);

    await node.releaseCheckpoint(BEFORE_CONTAINERS, names.one);
    await node.waitForEvent('app:updated', (data) => data.name === names.one && data.added.includes('extra'), 240000, { afterId: mark });
    expect(await pool.containersOf(names.one), 'both components of the updated app').to.have.length(2);
    expect(total(await pool.files())).to.equal(5 * GB);
  });

  it('empties the pool once no app is left', async function () {
    this.timeout(600000);
    await remove(names.one);
    const mark = await remove(names.three);

    await pool.covered(mark, (data) => data.needBytes === 0);
    await waitFor(async () => Object.keys(await pool.files()).length === 0, { timeout: 180000, label: 'every chunk switched off and deleted' });
    expect(await pool.files()).to.deep.equal({});
    expect(await pool.active()).to.deep.equal([]);
  });
});
