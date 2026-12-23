/*
 * While the app swap pool still holds a chunk it has given back, a new install is
 * admitted against that disk and refused when it leaves no room, and admitted once
 * the chunk is gone; an update and a hard redeploy of an app the node runs are not
 * refused for it, and the app is kept.
 *
 * One pool node (createTestEnv swapPoolNodes), defaultSwap 1 and
 * hddFileSystemMinimum 2: a component is counted at its hdd + 3 GB, and its swap is
 * 1 GB of the pool. The node has U = 16 GB for apps (a cumulus benchmark of 240 GB,
 * x 0.95, less extrahdd 212). R (hdd 1) and P (three components of hdd 1) install.
 * The switch-off is held (swapPool:beforeSwapoff), so a chunk given back stays on
 * disk:
 * - P removed, 3 GB held: R's update to hdd 13 takes 16 of 16, with nothing else
 *   installed. Counted with the held 3 GB there would be 13.
 * - R, now the whole of the node, redeployed hard: its own row is gone when it is
 *   installed again, and its own chunk and the held 3 GB are still on disk.
 * - R removed too, 4 GB held: Q (hdd 10, 13 counted) is checked against 12 and
 *   refused; once both chunks are gone, against 16, and admitted.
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
const ROOM_FOR_16_GB = { lockedSystemResources: { hdd: 0, extrahdd: 212 } };

describe('a new install waits for the disk the swap pool is giving back, and an app the node runs does not', function () {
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
      nodeConfigOverrides: { [SUBJECT]: { fluxapps: { defaultSwap: 1 }, ...ROOM_FOR_16_GB } },
    });
    node = env.clients[SUBJECT];
    pool = swapPool(node);
    await bootAndPeer(env);
    await pool.covered(0, (data) => data.needBytes === 0);
    expect((await node.get('/benchmark/getbenchmarks')).data.ssd, 'the benchmarked disk the room is cut from').to.equal(BENCHMARKED_SSD);

    await Promise.all(Object.values(names).map((n) => pushTestApp(n, 'v1', 'testapp')));
    const compose = {
      r: [poolComponent(names.r, 'web')],
      p: ['web', 'db', 'worker'].map((name) => poolComponent(names.p, name)),
      q: [poolComponent(names.q, 'web', { hdd: 10 })],
    };
    await Promise.all(Object.entries(names).map(async ([key, name]) => {
      apps[key] = await buildSeedableApp({
        env, name, instances: 1, compose: compose[key],
      });
    }));
    await installOnNodes(env, apps.r, [SUBJECT], { timeout: 240000 });
    await installOnNodes(env, apps.p, [SUBJECT], { timeout: 240000 });
    expect(total(await pool.files()), 'a chunk each for R and P').to.equal(4 * GB);

    await node.holdCheckpoint(BEFORE_SWAPOFF);
    const mark = await remove(names.p);
    await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_SWAPOFF, 60000, { afterId: mark });
    expect(total(await pool.files()), 'P\'s chunk given back and held on disk').to.equal(4 * GB);
  });

  afterTeardown(async function () {
    this.timeout(120000);
    if (pool) await pool.stopAndSwitchOff();
    await env?.teardown();
  });

  it('takes an update that grows an app into the room the pool still holds, keeping the app', async function () {
    this.timeout(1500000);
    const updated = await buildSeedableUpdate(apps.r, (spec) => {
      spec.compose[0].hdd = 13;
    });
    await deliverApp(env, updated, [SUBJECT]);
    const mark = node.getLastEventId();
    await stopTicker();
    try {
      await driveUntil(node, async () => {
        const res = await node.getInstalledApps();
        return (res.data ?? []).some((a) => a.name === names.r && a.hash === updated.hash);
      }, { blocks: 108, label: 'the node takes R\'s update to hdd 13' });
    } finally {
      await startTicker();
    }
    expect(node.getEventBuffer().some((e) => e.id > mark && e.event === 'appSwapPool:chunkRemoved'), 'the given-back chunk was still held').to.equal(false);
  });

  it('installs an app again that a hard redeploy removed, into the room it already had', async function () {
    this.timeout(600000);
    const mark = node.getLastEventId();
    const auth = await authenticate(node.url, fluxTeamKey());
    await node.redeployApp(names.r, auth.zelidauth, { force: true });
    const rebuilt = await node.waitForEvent('app:rebuilt', (data) => data.name === names.r, 300000, { afterId: mark });
    expect(rebuilt.data.outcome).to.equal('installed');
    expect(await holds(names.r)).to.equal(true);
    expect(total(await pool.files()), 'R\'s chunk kept and P\'s still held').to.equal(4 * GB);
  });

  it('refuses a new install while the pool holds the disk it needs, and admits it once that disk is free', async function () {
    this.timeout(900000);
    await remove(names.r);
    expect(total(await pool.files()), 'both chunks still on disk').to.equal(4 * GB);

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
