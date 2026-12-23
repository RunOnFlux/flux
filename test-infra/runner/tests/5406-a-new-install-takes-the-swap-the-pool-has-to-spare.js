// weight: heavy
/*
 * A new install takes the swap the pool has to spare, and is not refused the disk
 * that swap is on.
 *
 * One pool node (createTestEnv swapPoolNodes) with defaultSwap 1 and
 * hddFileSystemMinimum 2: a component of hdd 1 is counted at 4 GB, 1 of it swap. The
 * node has 12 GB for apps (a cumulus benchmark of 240 GB, x 0.95, less hdd 215 and
 * extrahdd 1). STAYS, two components, and LEAVES, one, fill it.
 *
 * The node then starts with no chunk on disk, as a node does on its first start with a
 * pool, and makes one chunk of 3 GB for all three components. A chunk is replaced only
 * by one no larger than extrahdd, 1 GB here, so once LEAVES is removed its 1 GB stays
 * in the chunk. ARRIVES, the same size as LEAVES, needs 4 of the 4 GB STAYS leaves, its
 * swap being the 1 GB to spare. Charged for that as well, it would have 3.
 *
 * Disk the pool cannot give the arriving app, a chunk being switched off, is 5404's.
 * The chunks are swap areas of the host's kernel: E2E_HOST_KERNEL=1, alone on its host.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { releaseFluxos } from '../framework/container.js';
import { dbClient } from '../framework/db-client.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  GB, POOL, chunkName, poolComponent, swapPool,
} from '../framework/swap-pool.js';

const SUBJECT = 1;
const BEFORE_SPAWN = 'spawner:beforeInstall';
const ROOM_FOR_12_GB = { lockedSystemResources: { hdd: 215, extrahdd: 1 } };

describe('5406: a new install takes the swap the pool has to spare', function () {
  let env;
  let node;
  let pool;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const names = { stays: `e2estays${stamp}`, leaves: `e2eleaves${stamp}`, arrives: `e2earrives${stamp}` };
  const apps = {};
  const oneChunk = { [chunkName(0)]: 3 * GB };

  before(async function () {
    if (process.env.E2E_HOST_KERNEL !== '1') this.skip();
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      swapPoolNodes: [SUBJECT],
      nodeConfigOverrides: { [SUBJECT]: { fluxapps: { defaultSwap: 1 }, ...ROOM_FOR_12_GB } },
    });
    node = env.clients[SUBJECT];
    pool = swapPool(node);
    await bootAndPeer(env);
    await pool.covered(0, (data) => data.needBytes === 0);

    await Promise.all(Object.values(names).map((name) => pushTestApp(name, 'v1', 'testapp')));
    const parts = { stays: ['web', 'db'], leaves: ['web'], arrives: ['web'] };
    await Promise.all(Object.entries(names).map(async ([key, name]) => {
      apps[key] = await buildSeedableApp({
        env, name, instances: 1, compose: parts[key].map((part) => poolComponent(name, part)),
      });
    }));
    await installOnNodes(env, apps.stays, [SUBJECT], { timeout: 240000 });
    await installOnNodes(env, apps.leaves, [SUBJECT], { timeout: 240000 });

    const stopped = node.getLastEventId();
    await pool.stopAndSwitchOff();
    await pool.sh(`rm -f ${POOL}/chunk-*.swap`);
    await releaseFluxos(node.container, { readyTimeoutMs: 180000 });
    await node.waitForEvent('boot:settled', () => true, 240000, { afterId: stopped });
    expect(await pool.files(), 'one chunk made for every component').to.deep.equal(oneChunk);
  });

  afterTeardown(async function () {
    this.timeout(120000);
    await node?.releaseAllCheckpoints().catch(() => {});
    if (pool) await pool.stopAndSwitchOff();
    await env?.teardown();
  });

  it('on a node the app then fills, with no chunk made for it', async function () {
    this.timeout(600000);
    await node.holdCheckpoint(BEFORE_SPAWN, names.leaves);
    const mark = node.getLastEventId();
    const auth = await authenticate(node.url, fluxTeamKey());
    await node.removeAppLocally(names.leaves, auth.zelidauth);
    await node.waitForEvent('app:removed', (data) => data.name === names.leaves, 120000, { afterId: mark });
    const spare = await pool.covered(mark, (data) => data.needBytes === 2 * GB);
    expect(spare.data.capacityBytes, 'the removed component\'s swap stays in the chunk').to.equal(3 * GB);

    const removed = node.getLastEventId();
    await installOnNodes(env, apps.arrives, [SUBJECT], { timeout: 240000 });
    expect(await dbClient(SUBJECT + 1).localAppNames()).to.include(names.arrives);
    const covered = await pool.covered(removed, (data) => data.needBytes === 3 * GB);
    expect(covered.data.added).to.deep.equal([]);
    expect(await pool.files(), 'the chunk there was').to.deep.equal(oneChunk);
  });
});
