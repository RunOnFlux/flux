/*
 * A node that cannot rebuild the container of a synced app hands the app back, once its
 * rebuild has failed on every rung of the ladder: only while a connected peer holds the data
 * in full, and one holder at a time.
 *
 * Three nodes, apps wanting two, placed by the spawner so that the third may take what a
 * holder gives up. The images are pulled under the registry's second name, which is closed to
 * one node, or answers 503 for one app to every node.
 *
 *   one node cannot pull    a g: standby. Cut off from the primary's syncthing it keeps its
 *                           copy, which nothing shows is held elsewhere; joined again it
 *                           leaves, and the third node takes the app with its data.
 *   no node can pull        both copies of an r: app lose their container. One leaves, and the
 *                           other stays: the third node cannot fill the gap. It is rebuilt and
 *                           runs once the registry answers.
 *
 * Real syncthing, because what lets a holder leave is what its peer holds. The ladder is
 * compressed to twenty seconds; its rungs are unit-tested. What keeps the app until then is 4301's.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { REGISTRY_FAULTS_HOST } from '../framework/subnet-config.js';
import {
  blockTraffic, killAppContainer, listAppContainers, unblockTraffic,
} from '../framework/container.js';
import { closeRegistryApart, openRegistryApart, pushTestApp } from '../framework/registry-helper.js';
import { clearRegistryFaults, setRegistryFault } from '../framework/external-http-control.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import {
  bootAndPeer, installedInstanceIndices, seedSpawnerApp, waitForInstanceCount,
} from '../framework/reconciler-suite.js';
import {
  assertNoEvent, waitFor, waitForReconcileActuated, waitForUp,
} from '../framework/wait.js';
import { driveUntil, startTicker, stopTicker } from '../framework/daemon-control.js';
import { followPrimary, resetFdm } from '../framework/fdm-control.js';
import {
  dropConnections, getFolderConfig, isDaemonUp, readPath,
} from '../framework/syncthing-real.js';
import { allowFromNow } from '../framework/time-budget.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PASS_PERIOD_BLOCKS, PASS_MS, RESIDENTIAL_PACING } from '../framework/residential-fleet.js';
import { nextOwnedTurn, turnHoldersOf, untilOwnedTurnEndsMs } from '../framework/handback-turns.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const INSTANCES = 2;
const SYNCTHING_PORT = 16129;
const TURN_MS = RESIDENTIAL_PACING.handbackTurnMs;
const LADDER_MS = [0, 2000, 3000, 4000, 5000];
// Each try is a refused connection, and the reconciler waits 5 s at least between two.
const LADDER_DONE_MS = 120000;

// To the end of the second turn from now that one of `owners` owns: a holder acts on the second
// pass of its turn, and the turn under way may have room for one.
function ownedTurnEndsInMs(owners, holders) {
  const turns = {
    holders: turnHoldersOf(holders.map((i) => i + 1)), owners: turnHoldersOf(owners.map((i) => i + 1)), turnMs: TURN_MS,
  };
  const first = nextOwnedTurn({ ...turns, fromMs: Date.now() });
  return untilOwnedTurnEndsMs({ ...turns, fromMs: first.startMs + TURN_MS }) + (2 * PASS_MS);
}

describe('an unbuildable synced app is handed back', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const folderOf = (name) => `flux${name}_${name}`;
  const idOf = (name) => `${name}_${name}`;
  const placed = {};

  const running = async (i, name) => (await listAppContainers(env.clients[i].container))
    .some((c) => c.name.includes(name) && c.status?.startsWith('Up'));
  const holdersOf = (name) => installedInstanceIndices(env, name);
  const dataOn = (i, name) => readPath(env.clients[i], `${placed[name].root}/appdata/placed.txt`);
  const eventsOf = (i, name, event, afterId, matches = () => true) => env.clients[i].getEventBuffer()
    .filter((e) => e.event === event && e.id > afterId && e.data.appName === name && matches(e.data));
  const unbuildable = (d) => d.reason === 'UNBUILDABLE';

  const place = async (name, mode) => {
    await pushTestApp(name, 'v1', name, { user: 1000 });
    await seedSpawnerApp(env, await buildSeedableApp({
      env,
      name,
      instances: INSTANCES,
      compose: [{
        name,
        description: `${mode}: component`,
        repotag: `${REGISTRY_FAULTS_HOST}/${name}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: ['WRITE_FILE=/appdata/placed.txt', 'WRITE_CONTENT=placed'],
        commands: [],
        containerPorts: [80],
        containerData: `${mode}:/appdata`,
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    }));
    await waitForInstanceCount(env, name, INSTANCES, { timeout: 300000 });
    const holders = await holdersOf(name);
    const { path } = await getFolderConfig(env.clients[holders[0]], folderOf(name));
    placed[name] = { root: path, holders, free: [...Array(NODES).keys()].find((i) => !holders.includes(i)) };
    await waitFor(async () => (await Promise.all(holders.map((i) => dataOn(i, name)))).every((content) => content === 'placed'), {
      timeout: 240000, interval: 3000, label: `both holders of ${name} have its data`,
    });
    return placed[name];
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: TURN_MS,
          crashBackoffDelaysMs: LADDER_MS,
        },
        syncthing: { leavingCopyWaitMs: 30000 },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
  });

  afterTeardown(async function () {
    await clearRegistryFaults().catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  describe('one node cannot pull', function () {
    const appName = `e2ecannot${stamp}`;
    let primary;
    let standby;
    let peers;
    let mark;

    before(async function () {
      this.timeout(900000);
      await followPrimary(appName, { nodes: env.clients.map((c) => new URL(c.url).host), gNames: [folderOf(appName)] });
      const { holders } = await place(appName, 'g');
      await waitFor(async () => (await Promise.all(holders.map((i) => running(i, appName)))).filter(Boolean).length === 1, {
        timeout: 300000, interval: 3000, label: 'one holder is the primary',
      });
      primary = holders[(await Promise.all(holders.map((i) => running(i, appName)))).indexOf(true)];
      standby = holders.find((i) => i !== primary);
      peers = env.clients.filter((_c, i) => i !== standby);
    });

    after(async function () {
      this.timeout(60000);
      if (standby === undefined) return;
      await unblockTraffic(env.clients[standby].container, peers.map((c) => c.ip), SYNCTHING_PORT);
      await openRegistryApart(env.clients[standby].container);
      await startTicker();
    });

    it('it keeps the app while no connected peer is shown to hold the data', async function () {
      const client = env.clients[standby];
      allowFromNow(this, 420000);
      mark = client.getLastEventId();
      await blockTraffic(client.container, peers.map((c) => c.ip), SYNCTHING_PORT);
      // The free node holds no copy, and is no device of this node's syncthing.
      await dropConnections(client, [env.clients[primary]]);
      await closeRegistryApart(client.container, 'REJECT');
      const removed = await killAppContainer(client.container, appName);
      expect(removed.exitCode, removed.output).to.equal(0);
      await waitForReconcileActuated(client, idOf(appName), 'recreateFailed', 90000, { afterId: mark });
      await assertNoEvent(client, 'app:removed', (d) => d.name === appName, 5000, { afterId: mark });
      await stopTicker();

      await driveUntil(client, async () => eventsOf(standby, appName, 'giveUp:considered', mark, unbuildable).length > 0, {
        timeoutMs: LADDER_DONE_MS, label: 'the standby finds it cannot build the container',
      });
      const failures = client.getEventBuffer().filter((e) => e.event === 'reconciler:actuated' && e.id > mark
        && e.data.identifier === idOf(appName) && e.data.action === 'recreateFailedKept');
      const [found] = eventsOf(standby, appName, 'giveUp:considered', mark, unbuildable);
      expect(failures.filter((e) => e.id < found.id).length, 'rebuilds that failed first').to.be.at.least(LADDER_MS.length);

      const waitMs = ownedTurnEndsInMs([standby], placed[appName].holders);
      allowFromNow(this, waitMs + 120000);
      await driveUntil(client, async () => eventsOf(standby, appName, 'giveUp:safety', mark).length > 0, {
        timeoutMs: waitMs, label: 'the standby asks whether it may leave',
      });
      const verdicts = eventsOf(standby, appName, 'giveUp:safety', mark).map((e) => e.data);
      expect(verdicts.every((d) => d.safe === false && d.code === 'NO_SYNCED_PEER'), JSON.stringify(verdicts)).to.equal(true);
      expect(await holdersOf(appName)).to.include(standby);
      expect(await dataOn(standby, appName), 'the standby\'s copy').to.equal('placed');
    });

    it('it leaves once a peer is, and a node that can pull takes the app with its data', async function () {
      const { holders, free } = placed[appName];
      await unblockTraffic(env.clients[standby].container, peers.map((c) => c.ip), SYNCTHING_PORT);
      const waitMs = ownedTurnEndsInMs([standby], holders) + (2 * TURN_MS);
      allowFromNow(this, waitMs + 540000);
      await driveUntil(env.clients[free], async () => !(await holdersOf(appName)).includes(standby), {
        timeoutMs: waitMs + 120000, label: 'the standby gave the app up',
      });
      const left = eventsOf(standby, appName, 'giveUp:safety', mark).map((e) => e.data).pop();
      expect(left, 'what it left on').to.include({ reason: 'UNBUILDABLE', safe: true, code: 'SYNCED_ELSEWHERE' });
      await driveUntil(env.clients[free], async () => (await holdersOf(appName)).includes(free), {
        timeoutMs: 240000, label: 'the free node took the app',
      });
      await driveUntil(env.clients[free], async () => (await dataOn(free, appName)) === 'placed', {
        timeoutMs: 180000, label: 'the data on the free node',
      });
      expect(await running(primary, appName), 'the primary runs the app').to.equal(true);
    });
  });

  describe('no node can pull', function () {
    const appName = `e2enobody${stamp}`;
    let marks;
    let left;
    let stayed;

    before(async function () {
      this.timeout(900000);
      const { holders } = await place(appName, 'r');
      await waitFor(async () => (await Promise.all(holders.map((i) => running(i, appName)))).every(Boolean), {
        timeout: 240000, interval: 3000, label: 'both copies run',
      });
      marks = env.clients.map((c) => c.getLastEventId());
      await setRegistryFault(appName, { status: 503 });
      await Promise.all(holders.map(async (i) => {
        const removed = await killAppContainer(env.clients[i].container, appName);
        expect(removed.exitCode, removed.output).to.equal(0);
      }));
      await Promise.all(holders.map((i) => waitForReconcileActuated(env.clients[i], idOf(appName), 'recreateFailedKept', 90000, { afterId: marks[i] })));
      await stopTicker();
    });

    it('one holder leaves, and the other keeps the app while nobody fills the gap', async function () {
      const { holders, free } = placed[appName];
      const nodes = holders.map((i) => env.clients[i]);
      allowFromNow(this, LADDER_DONE_MS + 60000);
      await driveUntil(nodes, async () => holders.every((i) => eventsOf(i, appName, 'giveUp:considered', marks[i], unbuildable).length > 0), {
        timeoutMs: LADDER_DONE_MS, label: 'both holders find they cannot build the container',
      });

      const waitMs = ownedTurnEndsInMs(holders, holders);
      allowFromNow(this, waitMs + 360000);
      await driveUntil(nodes, async () => (await holdersOf(appName)).length < INSTANCES, {
        timeoutMs: waitMs + 60000, label: 'one holder gave the app up',
      });
      [stayed] = await holdersOf(appName);
      left = holders.find((i) => i !== stayed);
      expect(eventsOf(left, appName, 'giveUp:attempt', marks[left]).map((e) => e.data.proven), 'the copy that left was proven').to.include(true);

      const afterDeparture = env.clients[stayed].getLastEventId();
      const judged = () => eventsOf(stayed, appName, 'giveUp:considered', afterDeparture, unbuildable).map((e) => e.data);
      // Every turn of a holder alone is its own: it is the count that keeps it.
      await driveUntil(env.clients[stayed], async () => judged().length >= 4, {
        timeoutMs: 8 * PASS_MS, label: 'the other holder judges the app again',
      });
      expect(judged().slice(-3).every((d) => d.giveUp === false && d.code === 'BELOW_INSTANCE_COUNT'), JSON.stringify(judged())).to.equal(true);
      expect(await holdersOf(appName)).to.deep.equal([stayed]);
      expect(await dataOn(stayed, appName), 'the copy that stays').to.equal('placed');
      expect(await running(free, appName), 'the free node cannot pull either').to.equal(false);
    });

    it('the copy that stayed is rebuilt and runs once the registry answers', async function () {
      this.timeout(300000);
      const client = env.clients[stayed];
      const beforeAnswer = client.getLastEventId();
      await clearRegistryFaults();
      await waitForReconcileActuated(client, idOf(appName), 'recreated', 90000, { afterId: beforeAnswer });
      await waitForUp(client, appName, 'the copy that stayed runs');
      expect(await dataOn(stayed, appName)).to.equal('placed');

      // Built again, it has no reason to leave.
      const afterRebuild = client.getLastEventId();
      await driveUntil(client, async () => eventsOf(stayed, appName, 'giveUp:considered', afterRebuild).length >= 2, {
        timeoutMs: 6 * PASS_MS, label: 'the holder judges the app it runs',
      });
      expect(eventsOf(stayed, appName, 'giveUp:considered', afterRebuild).some((e) => unbuildable(e.data))).to.equal(false);
    });
  });
});
