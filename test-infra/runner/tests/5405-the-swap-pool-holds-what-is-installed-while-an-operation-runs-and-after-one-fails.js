// weight: heavy
/*
 * The app swap pool holds the swap of what is installed, while an operation is
 * between two specifications and after one fails.
 *
 * One pool node (createTestEnv swapPoolNodes) with defaultSwap 1, so a component's
 * swap is 1 GB.
 * - FAILING, one component, is delivered, then its tag is pointed at an image for an
 *   architecture the node does not run. Its install writes the row and covers it, is
 *   refused the image, and takes the app down again, all while its reservation
 *   counts: the swap is given back once the install ends.
 * - SHRINKING runs two components, and its update drops one. Held once the dropped
 *   component is down (update:afterTeardown), its row still names both. BESIDE, one
 *   component, installs then: the pool covers 3 GB, two for the row and one for BESIDE,
 *   and 2 GB once the update has written its row.
 *
 * The chunks are swap areas of the host's kernel: E2E_HOST_KERNEL=1, alone on its host.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage, pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { waitFor } from '../framework/wait.js';
import { dbClient } from '../framework/db-client.js';
import { driveUntil, startTicker, stopTicker } from '../framework/daemon-control.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  GB, poolComponent, swapPool, total,
} from '../framework/swap-pool.js';

const SUBJECT = 1;
const BEFORE_SPAWN = 'spawner:beforeInstall';
const AFTER_TEARDOWN = 'update:afterTeardown';

describe('5405: the swap pool holds what is installed, through an update and a failed install', function () {
  let env;
  let node;
  let pool;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const names = { failing: `e2esweps${stamp}`, shrinking: `e2eswesh${stamp}`, beside: `e2eswebe${stamp}` };
  const apps = {};
  const row = (name) => dbClient(SUBJECT + 1).localApp(name);

  before(async function () {
    if (process.env.E2E_HOST_KERNEL !== '1') this.skip();
    this.timeout(900000);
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

    await Promise.all(Object.values(names).map((name) => pushTestApp(name, 'v1', 'testapp')));
    const compose = {
      failing: [poolComponent(names.failing, 'web')],
      shrinking: [poolComponent(names.shrinking, 'web'), poolComponent(names.shrinking, 'db')],
      beside: [poolComponent(names.beside, 'web')],
    };
    await Promise.all(Object.entries(names).map(async ([key, name]) => {
      apps[key] = await buildSeedableApp({
        env, name, instances: 1, compose: compose[key],
      });
    }));
  });

  afterTeardown(async function () {
    this.timeout(120000);
    await node?.releaseAllCheckpoints().catch(() => {});
    if (pool) await pool.stopAndSwitchOff();
    await env?.teardown();
  });

  it('gives back the swap of an app whose install failed', async function () {
    this.timeout(420000);
    await node.holdCheckpoint(BEFORE_SPAWN, names.failing);
    await deliverApp(env, apps.failing, [SUBJECT]);
    await pushImage(names.failing, 'v1', 'another architecture', { architecture: 's390x' });

    const mark = node.getLastEventId();
    const auth = await authenticate(node.url, fluxTeamKey());
    await node.installAppLocally(names.failing, auth.zelidauth);
    const outcome = await node.waitForEvent('app:installOutcome', (data) => data.name === names.failing, 240000, { afterId: mark });
    expect(outcome.data.outcome, 'the install got past its admission and failed').to.equal('failed');
    expect(await row(names.failing), 'the failed app\'s row').to.equal(null);
    await pool.covered(mark, (data) => data.needBytes === GB && data.added.length === 1);

    await waitFor(async () => total(await pool.files()) === 0, {
      timeout: 90000, interval: 1000, label: 'the failed app\'s chunk switched off and deleted',
    });
  });

  it('covers both components of an app whose update drops one until its row names one', async function () {
    this.timeout(1500000);
    await installOnNodes(env, apps.shrinking, [SUBJECT], { timeout: 240000 });
    const updated = await buildSeedableUpdate(apps.shrinking, (spec) => {
      spec.compose = [spec.compose[0]];
    });
    const mark = node.getLastEventId();
    await node.holdCheckpoint(AFTER_TEARDOWN, names.shrinking);
    await deliverApp(env, updated, [SUBJECT]);
    const held = () => node.getEventBuffer().some((e) => e.id > mark && e.event === 'checkpoint:held'
      && e.data.name === AFTER_TEARDOWN && e.data.key === names.shrinking);
    await stopTicker();
    try {
      await driveUntil(node, async () => held(), { blocks: 108, label: 'the update is held once the dropped component is down' });
    } finally {
      await startTicker();
    }
    expect((await row(names.shrinking)).hash, 'the row before the update writes it').to.equal(apps.shrinking.hash);

    const beside = node.getLastEventId();
    await installOnNodes(env, apps.beside, [SUBJECT], { timeout: 240000 });
    const reconciles = node.getEventBuffer().filter((e) => e.id > beside && e.event === 'appSwapPool:covered');
    expect(reconciles, 'reconciles since the app beside was asked for').to.not.be.empty;
    expect(reconciles.at(-1).data.needBytes, 'both components the row names, and the app beside').to.equal(3 * GB);
    expect(total(await pool.files()), 'the swap on disk for them').to.equal(3 * GB);

    const released = node.getLastEventId();
    await node.releaseCheckpoint(AFTER_TEARDOWN, names.shrinking);
    await pool.covered(released, (data) => data.needBytes === 2 * GB, 240000);
    expect((await row(names.shrinking)).hash).to.equal(updated.hash);
    await waitFor(async () => total(await pool.files()) === 2 * GB, {
      timeout: 90000, interval: 1000, label: 'the dropped component\'s swap given back',
    });
  });
});
