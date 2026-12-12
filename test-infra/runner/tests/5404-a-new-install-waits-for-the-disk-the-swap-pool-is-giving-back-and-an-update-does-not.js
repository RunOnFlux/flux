/*
 * While the app swap pool still holds a chunk it has given back, a new install is
 * admitted against that disk and refused when it leaves no room, and admitted once
 * the chunk is gone; an update is checked without it, as an update refused there
 * removes an app the node runs.
 *
 * One pool node (createTestEnv swapPoolNodes), defaultSwap 1 and
 * hddFileSystemMinimum 2: an app's disk check compares its own hdd with the room
 * left by every other app's hdd + 3 GB, and its swap is one 1 GB chunk per
 * component. The node has U = 10 GB for apps (a cumulus benchmark of 240 GB,
 * x 0.95, less extrahdd 218). R (hdd 1) and P (hdd 1) install. The switch-off is
 * held (swapPool:beforeSwapoff), so a chunk given back stays on disk:
 * - P removed, 1 GB held: R's update to hdd 10 is checked against U = 10 with
 *   nothing else installed. It fits; counted with the held 1 GB it would be 9,
 *   refused, and R removed.
 * - R removed too, 2 GB held: Q (hdd 9) is checked against 10 - 2 = 8 and
 *   refused; once both chunks are gone, against 10, and admitted.
 * A removal frees an app's hdd + 3 GB at once, more than the 1 GB chunk the pool
 * still holds, so only an app growing into that room can tell the difference.
 *
 * The chunks are swap areas of the host's kernel: E2E_HOST_KERNEL=1, alone on its host.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes, installSeededOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { waitFor } from '../framework/wait.js';
import { dbClient } from '../framework/db-client.js';
import { driveUntil, startTicker, stopTicker } from '../framework/daemon-control.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  GB, BEFORE_SWAPOFF, poolComponent, swapPool, total,
} from '../framework/swap-pool.js';

const SUBJECT = 1;
// installOnNodes pins an app to the node, so its spawner installs a removed app
// again; held, the pool and the disk count only what a case installs.
const BEFORE_SPAWN = 'spawner:beforeInstall';
const BENCHMARKED_SSD = 240;
const ROOM_FOR_10_GB = { lockedSystemResources: { hdd: 0, extrahdd: 218 } };

describe('a new install waits for the disk the swap pool is giving back, and an update does not', function () {
  let env;
  let node;
  let pool;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const names = { r: `e2eswdr${stamp}`, p: `e2eswdp${stamp}`, q: `e2eswdq${stamp}` };
  const apps = {};

  const remove = async (name) => {
    await node.holdCheckpoint(BEFORE_SPAWN, name);
    const mark = node.getLastEventId();
    const auth = await authenticate(node.url, fluxTeamKey());
    await node.removeAppLocally(name, auth.zelidauth);
    await node.waitForEvent('app:removed', (data) => data.name === name, 120000, { afterId: mark });
    return mark;
  };
  // From the node's own table: /apps/installedapps answers from a 30 s cache.
  const holds = async (name) => (await dbClient(SUBJECT + 1).localApps()).some((a) => a.name === name);

  before(async function () {
    if (process.env.E2E_HOST_KERNEL !== '1') this.skip();
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      swapPoolNodes: [SUBJECT],
      nodeConfigOverrides: { [SUBJECT]: { fluxapps: { defaultSwap: 1 }, ...ROOM_FOR_10_GB } },
    });
    node = env.clients[SUBJECT];
    pool = swapPool(node);
    await bootAndPeer(env);
    await pool.covered(0, (data) => data.needBytes === 0);
    expect((await node.get('/benchmark/getbenchmarks')).data.ssd, 'the benchmarked disk the room is cut from').to.equal(BENCHMARKED_SSD);

    await Promise.all(Object.values(names).map((n) => pushTestApp(n, 'v1', 'testapp')));
    const hdd = { r: 1, p: 1, q: 9 };
    await Promise.all(Object.entries(names).map(async ([key, name]) => {
      apps[key] = await buildSeedableApp({
        env, name, instances: 1, compose: [poolComponent(name, 'web', { hdd: hdd[key] })],
      });
    }));
    await installOnNodes(env, apps.r, [SUBJECT], { timeout: 240000 });
    await installOnNodes(env, apps.p, [SUBJECT], { timeout: 240000 });
    expect(total(await pool.files()), 'one chunk each for R and P').to.equal(2 * GB);

    await node.holdCheckpoint(BEFORE_SWAPOFF);
    const mark = await remove(names.p);
    await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_SWAPOFF, 60000, { afterId: mark });
    expect(total(await pool.files()), 'P\'s chunk given back and held on disk').to.equal(2 * GB);
  });

  afterTeardown(async function () {
    this.timeout(120000);
    if (pool) await pool.stopAndSwitchOff();
    await env?.teardown();
  });

  it('takes an update that grows an app into the room the pool still holds, keeping the app', async function () {
    this.timeout(1500000);
    const updated = await buildSeedableUpdate(apps.r, (spec) => {
      spec.compose[0].hdd = 10;
    });
    await deliverApp(env, updated, [SUBJECT]);
    const mark = node.getLastEventId();
    await stopTicker();
    try {
      await driveUntil(node, async () => {
        const res = await node.getInstalledApps();
        return (res.data ?? []).some((a) => a.name === names.r && a.hash === updated.hash);
      }, { blocks: 108, label: 'the node takes R\'s update to hdd 10' });
    } finally {
      await startTicker();
    }
    expect(node.getEventBuffer().some((e) => e.id > mark && e.event === 'appSwapPool:chunkRemoved'), 'the given-back chunk was still held').to.equal(false);
  });

  it('refuses a new install while the pool holds the disk it needs, and admits it once that disk is free', async function () {
    this.timeout(900000);
    await remove(names.r);
    expect(total(await pool.files()), 'both chunks still on disk').to.equal(2 * GB);

    let refusal = null;
    await installOnNodes(env, apps.q, [SUBJECT], { timeout: 120000 }).catch((error) => { refusal = error; });
    expect(refusal?.message, 'Q admitted into disk the pool still holds').to.match(/Insufficient space/);
    expect(await holds(names.q)).to.equal(false);

    const mark = node.getLastEventId();
    await node.releaseCheckpoint(BEFORE_SWAPOFF);
    await waitFor(async () => total(await pool.files()) === 0, { timeout: 180000, label: 'both chunks switched off and deleted' });
    await installSeededOnNodes(env, apps.q, [SUBJECT], { timeout: 240000 });
    expect(await holds(names.q)).to.equal(true);
    await pool.covered(mark, (data) => data.needBytes === GB && data.capacityBytes === GB);
  });
});
