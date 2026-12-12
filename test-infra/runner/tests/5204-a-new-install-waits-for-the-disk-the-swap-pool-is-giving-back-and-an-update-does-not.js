/*
 * While the app swap pool still holds a chunk it has given back, a new install is
 * admitted against that disk and refused when it leaves no room, and admitted once
 * the chunk is gone; an update is checked without it, as an update refused there
 * removes an app the node runs.
 *
 * One pool node (createTestEnv swapPoolNodes), defaultSwap 1 and
 * hddFileSystemMinimum 2, so a one-component app of hdd h locks h + 3 GB and its
 * swap is one 1 GB chunk. A held switch-off (swapPool:beforeSwapoff) keeps a
 * given-back chunk on disk. The node is first given room for the fixture (extrahdd
 * 203, as 2003) and installs R (hdd 5) and P (hdd 1). FluxOS then restarts with
 * room for apps of exactly U = 5.5 GB (extrahdd = ssd x 0.95 - U), the switch-off
 * and the spawner held from its start, and P is removed: its chunk is given back
 * and stays on disk:
 * - the update of R (hdd 5) is checked against U - nothing else = 5.5: it fits;
 *   counted with the 1 GB the pool holds it would be 4.5, refused, and R removed;
 * - with R removed too, Q (hdd 5) is checked against U - 2 GB held = 3.5: refused;
 *   with both chunks gone, 5.5: admitted.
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
  GB, BEFORE_SWAPOFF, poolComponent, swapPool, total,
} from '../framework/swap-pool.js';

const SUBJECT = 1;
const BEFORE_SPAWN = 'spawner:beforeInstall';
const ROOM = 5.5;

describe('a new install waits for the disk the swap pool is giving back, and an update does not', function () {
  let env;
  let node;
  let pool;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const names = { r: `e2eswdr${stamp}`, p: `e2eswdp${stamp}`, q: `e2eswdq${stamp}` };
  const apps = {};

  const remove = async (name) => {
    const mark = node.getLastEventId();
    const auth = await authenticate(node.url, fluxTeamKey());
    await node.removeAppLocally(name, auth.zelidauth);
    await node.waitForEvent('app:removed', (data) => data.name === name, 120000, { afterId: mark });
    return mark;
  };
  const holds = async (name) => ((await node.getInstalledApps()).data ?? []).some((a) => a.name === name);

  before(async function () {
    if (process.env.E2E_HOST_KERNEL !== '1') this.skip();
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      swapPoolNodes: [SUBJECT],
      nodeConfigOverrides: {
        [SUBJECT]: { fluxapps: { defaultSwap: 1 }, lockedSystemResources: { hdd: 0, extrahdd: 203 } },
      },
    });
    node = env.clients[SUBJECT];
    pool = swapPool(node);
    await bootAndPeer(env);
    await pool.covered(0, (data) => data.needBytes === 0);

    await Promise.all(Object.values(names).map((n) => pushTestApp(n, 'v1', 'testapp')));
    const hdd = { r: 5, p: 1, q: 5 };
    await Promise.all(Object.entries(names).map(async ([key, name]) => {
      apps[key] = await buildSeedableApp({
        env, name, instances: 1, compose: [poolComponent(name, 'web', { hdd: hdd[key] })],
      });
    }));
    await installOnNodes(env, apps.r, [SUBJECT], { timeout: 240000 });
    await installOnNodes(env, apps.p, [SUBJECT], { timeout: 240000 });
    expect(total(await pool.files()), 'one chunk each for R and P').to.equal(2 * GB);

    const { ssd } = (await node.get('/benchmark/getbenchmarks')).data;
    const mark = node.getLastEventId();
    await crashFluxos(node.container, { hold: true });
    await patchConfigAtNextStart(node.container, {
      lockedSystemResources: { extrahdd: ssd * 0.95 - ROOM },
      testCheckpointsHeldAtStart: [BEFORE_SWAPOFF, BEFORE_SPAWN],
    });
    await releaseFluxos(node.container);
    await remove(names.p);
    const pass = await pool.covered(mark, (data) => data.needBytes === GB && data.given.length === 1);
    await node.waitForEvent('checkpoint:held', (data) => data.name === BEFORE_SWAPOFF, 60000, { afterId: mark });
    expect(pass.data.capacityBytes, 'P\'s chunk given back and held on disk').to.equal(GB);
    expect(total(await pool.files())).to.equal(2 * GB);
  });

  afterTeardown(async function () {
    this.timeout(120000);
    if (node) {
      await node.releaseCheckpoint(BEFORE_SWAPOFF).catch(() => {});
      await restoreStartConfig(node.container).catch(() => {});
      await pool.switchAllOff();
    }
    await env?.teardown();
  });

  it('takes an update in the room the pool still holds, keeping the app', async function () {
    this.timeout(1500000);
    const updated = await buildSeedableUpdate(apps.r, (spec) => {
      spec.compose[0].environmentParameters = ['UPDATED=1'];
    });
    await deliverApp(env, updated, [SUBJECT]);
    const mark = node.getLastEventId();
    await stopTicker();
    try {
      await driveUntil(node, async () => {
        const res = await node.getInstalledApps();
        return (res.data ?? []).some((a) => a.name === names.r && a.hash === updated.hash);
      }, { blocks: 108, label: 'the node takes R\'s update' });
    } finally {
      await startTicker();
    }
    expect(node.getEventBuffer().some((e) => e.id > mark && e.event === 'appSwapPool:chunkRemoved'), 'the given-back chunk is still held').to.equal(false);
  });

  it('refuses a new install while the pool holds the disk it needs, and admits it once that disk is free', async function () {
    this.timeout(900000);
    await remove(names.r);
    await waitFor(async () => !(await holds(names.r)), { timeout: 60000, label: 'R gone from the node' });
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
