// weight: heavy
/*
 * An app whose owner re-pins it to other nodes is handed back by the nodes it held, one holder at a
 * time, and the last only once a node the pin names holds its data.
 *
 * An update naming other nodes is declined: each old holder keeps running the app at the
 * specification it has, and the give-up pass hands it back as UNSUITED in a turn it owns, only
 * while the app is at its count, and only once a connected peer holds each synced folder in full.
 * The first old holder to leave opens a gap the spawner fills on a named node; that node syncs the
 * volume from the old holder still there, which then leaves.
 *
 * Real syncthing on every node. An r: app wanting two instances runs on nodes 1 and 2 (indices 0
 * and 1), with a marker written into its volume on node 1 and synced to node 2. The update pins it
 * to node 3 and 4's collaterals. Syncthing between the named nodes and the old holders is cut
 * until the last old holder has refused to leave for want of a full copy elsewhere, so that
 * refusal is what keeps the data. It is then held once its removal is decided and before it
 * starts, and a named node's copy is read while the last old one still stands. The node that takes
 * the gap the last old holder leaves is the other named node, whose copy is not yet complete.
 *
 * The second half pins it to a collateral no node holds: the first old holder leaves, and the other
 * keeps the app, which nowhere else can take.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableApp, buildSeedableUpdate, nodeOutpoint } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes, installedInstanceIndices } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { driveUntil, stopTicker, startTicker } from '../framework/daemon-control.js';
import { isDaemonUp, isFolderSynced, readPath } from '../framework/syncthing-real.js';
import { blockTraffic, unblockTraffic } from '../framework/container.js';
import { folderVolumeRoot, seedFolderFile } from '../framework/volume-fixture.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import {
  PASS_PERIOD_BLOCKS, PASS_MS, RESIDENTIAL_PACING, departureWaitMs,
} from '../framework/residential-fleet.js';
import { waitFor } from '../framework/wait.js';
import { allowFromNow } from '../framework/time-budget.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 4;
const SYNCTHING_PORT = 16127 + 2;
const OLD = [0, 1];
const NAMED = [2, 3];
// in appdata, where the folder carries it to the other holders: the top folder of a volume takes no new entry
const MARKER = 'appdata/repin-marker';
// A hand-back decided and let through by its safety gate, its removal not started.
const BEFORE_REMOVAL = 'giveUp:beforeRemoval';
// Placing the app on a named node and syncing its volume, after the first old holder has left.
const REFILL_MS = 600000;

describe('2053: an app pinned elsewhere is handed back one holder at a time', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const client = (i) => env.clients[i];
  let cut = false;
  const cutSync = async (on) => {
    await Promise.all(NAMED.map((i) => (on ? blockTraffic : unblockTraffic)(client(i).container, OLD.map((o) => client(o).ip), SYNCTHING_PORT)));
    cut = on;
  };

  const eventsOf = (i, name, appName, afterId, predicate = () => true) => client(i).getEventBuffer()
    .filter((e) => e.id > afterId && e.event === name && (e.data?.appName ?? e.data?.name) === appName && predicate(e.data));
  const gaveUp = (d) => d.reason === 'UNSUITED' && d.giveUp === true;

  // An r: app wanting two instances, installed on the old holders, with a marker in its volume on
  // node 1 that node 2 holds too.
  async function syncedApp(name) {
    await pushTestApp(name, 'v1', 'repin');
    const app = await buildSeedableApp({
      env,
      name,
      instances: 2,
      nodes: [],
      compose: [{
        name,
        description: 'repinned',
        repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: 'r:/appdata',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    const folder = `flux${name}_${name}`;
    await installOnNodes(env, app, OLD, { timeout: 300000 });
    const text = `written on node 1 before the re-pin ${Date.now()}`;
    await seedFolderFile(client(OLD[0]).container, folder, MARKER, text);
    await waitFor(async () => (await readPath(client(OLD[1]), `${folderVolumeRoot(folder)}/${MARKER}`)) === text, {
      timeout: 300000, interval: 3000, label: 'node 2 holds node 1\'s marker',
    });
    await waitFor(async () => (await client(OLD[0]).getAppLocations(name)).data?.length === 2, {
      timeout: 120000, interval: 2000, label: 'both old holders announced',
    });
    return { app, folder, text };
  }

  async function repin(app, nodes) {
    const updated = await buildSeedableUpdate(app, (spec) => { spec.nodes = nodes; });
    const mark = env.clients.map((c) => c.getLastEventId());
    await deliverApp(env, updated, [...Array(NODES).keys()]);
    return { updated, mark };
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 2,
          minIncoming: 1,
          // The give-up pass hangs off the last block of a burst; a cached height refreshed at
          // 1:1 with the block can keep the pass from landing.
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: RESIDENTIAL_PACING.handbackTurnMs,
        },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await startTicker();
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing up on node ${i}`,
    })));
  });

  afterTeardown(async function () {
    if (cut) await cutSync(false).catch(() => {});
    await Promise.all((env?.clients ?? []).map((c) => c.releaseAllCheckpoints().catch(() => {})));
    await startTicker().catch(() => {});
    await env?.teardown();
  });

  it('declines the update on the old holders, which hand the app back one at a time, the last once a named node holds its data', async function () {
    this.timeout(3600000);
    const appName = `e2erepin${Date.now()}`;
    const { app, folder, text } = await syncedApp(appName);
    await cutSync(true);
    const { updated, mark } = await repin(app, NAMED.map((i) => nodeOutpoint(i)));
    await stopTicker();

    for (const i of OLD) {
      // eslint-disable-next-line no-await-in-loop
      await client(i).waitForEvent('app:updateDeclined', (d) => d.name === appName && d.hash === updated.hash, 300000, { afterId: mark[i] });
    }
    expect((await installedInstanceIndices(env, appName)).sort(), 'the old holders keep running it').to.deep.equal(OLD);

    // The first old holder leaves in a turn it owns.
    const waitMs = departureWaitMs(OLD.map((i) => i + 1), NODES, env);
    allowFromNow(this, waitMs + 2 * REFILL_MS + waitMs);
    let first = null;
    await driveUntil(OLD.map(client), async () => {
      const holders = await installedInstanceIndices(env, appName);
      first = OLD.find((i) => eventsOf(i, 'giveUp:considered', appName, mark[i], gaveUp).length && !holders.includes(i)) ?? null;
      return first !== null;
    }, { timeoutMs: waitMs, label: 'an old holder hands the app back' });
    const last = OLD.find((i) => i !== first);
    const afterFirst = env.clients.map((c) => c.getLastEventId());

    // A named node takes the gap and cannot sync: the last old holder is at its count again and
    // refuses to leave, no connected peer holding the data in full.
    const noFullPeer = () => eventsOf(last, 'giveUp:safety', appName, afterFirst[last], (d) => d.safe === false && d.code === 'NO_SYNCED_PEER');
    await driveUntil(env.clients, async () => noFullPeer().length > 0, {
      timeoutMs: REFILL_MS + waitMs, label: 'the last old holder refuses to leave while no named node holds the data',
    });
    expect(await installedInstanceIndices(env, appName), 'the last old holder still holds it').to.include(last);
    await client(last).holdCheckpoint(BEFORE_REMOVAL, appName);
    await cutSync(false);

    // A named node syncs the volume from the old holder still there, which leaves once it has.
    await driveUntil(env.clients, async () => client(last).getEventBuffer().some((e) => e.id > afterFirst[last]
      && e.event === 'checkpoint:held' && e.data?.name === BEFORE_REMOVAL && e.data?.key === appName), {
      timeoutMs: 2 * REFILL_MS + waitMs, label: 'the last old holder decides to hand the app back',
    });
    const holders = await installedInstanceIndices(env, appName);
    expect(holders, 'the last old holder still holds it').to.include(last);
    const complete = await Promise.all(NAMED.map(async (i) => holders.includes(i)
      && await isFolderSynced(client(i), folder)
      && (await readPath(client(i), `${folderVolumeRoot(folder)}/${MARKER}`)) === text));
    const keeper = NAMED.find((i, at) => complete[at]) ?? null;
    expect(keeper, 'a named node holds the volume\'s data in full before the last old copy leaves').to.not.equal(null);

    await client(last).releaseCheckpoint(BEFORE_REMOVAL, appName);
    await driveUntil(env.clients, async () => !(await installedInstanceIndices(env, appName)).includes(last), {
      timeoutMs: waitMs, label: 'the last old holder hands the app back',
    });
    expect(await installedInstanceIndices(env, appName), 'the named node keeps the app').to.include(keeper);
    expect(await isFolderSynced(client(keeper), folder), 'the named node\'s copy is complete').to.equal(true);
    expect(await readPath(client(keeper), `${folderVolumeRoot(folder)}/${MARKER}`)).to.equal(text);
  });

  it('keeps the app on the last old holder while no node the pin names can take it', async function () {
    const appName = `e2erepinnowhere${Date.now()}`;
    await startTicker();
    const { app } = await syncedApp(appName);
    const { mark } = await repin(app, [`${'ab'.repeat(32)}:0`]);
    await stopTicker();

    const waitMs = departureWaitMs(OLD.map((i) => i + 1), NODES, env);
    allowFromNow(this, waitMs + (6 * PASS_MS) + 120000);
    let first = null;
    await driveUntil(OLD.map(client), async () => {
      const holders = await installedInstanceIndices(env, appName);
      first = OLD.find((i) => eventsOf(i, 'giveUp:considered', appName, mark[i], gaveUp).length && !holders.includes(i)) ?? null;
      return first !== null;
    }, { timeoutMs: waitMs, label: 'an old holder hands the app back' });
    const last = OLD.find((i) => i !== first);
    const afterFirst = client(last).getLastEventId();

    await driveUntil(client(last), async () => eventsOf(last, 'giveUp:considered', appName, afterFirst).length >= 3, {
      timeoutMs: 6 * PASS_MS, label: 'the last old holder judges the app three times',
    });
    // The first judgement can still count the holder that left, which its list has not yet dropped.
    const judged = eventsOf(last, 'giveUp:considered', appName, afterFirst);
    expect(judged.every((e) => e.data.giveUp === false), JSON.stringify(judged.map((e) => e.data))).to.equal(true);
    expect(judged.slice(-2).every((e) => e.data.code === 'BELOW_INSTANCE_COUNT'), JSON.stringify(judged.map((e) => e.data))).to.equal(true);
    expect(await installedInstanceIndices(env, appName)).to.deep.equal([last]);
  });
});
