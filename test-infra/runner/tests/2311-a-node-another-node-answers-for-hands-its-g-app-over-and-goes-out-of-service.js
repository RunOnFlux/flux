// weight: heavy
/*
 * A node whose listed address leads to another Flux node hands the g: app it runs to a
 * holder the network can reach, with everything the app wrote, and goes out of service once
 * it holds nothing. Until it is empty it keeps serving the app and is not out of service.
 *
 * Two nodes behind one router with their forwards crossed are each listed at the other's
 * address. The one running the app is reached by nobody there, so FDM names no primary for
 * the app, and a holder asking the listed address what runs there is answered by the other
 * node and cannot rule a running copy out. Neither the election nor a standby can therefore
 * move the app: the node itself has to stop it, prove it held elsewhere and leave.
 *
 * Three holders of an app wanting three, on five nodes. The holder running it is crossed
 * with one of the two nodes that do not hold it, by listing each at the other's address; the
 * fifth node is free to take the gap. FDM is told of no primary throughout, which is what it
 * answers for a holder that does not serve the app at its listed address. The window the
 * verdict must hold for (24 h) is compressed to two checks.
 *
 * Real syncthing, because the property is that the save made by the stop reaches the node
 * that takes over. The crossed node's syncthing reaches the other holders by dialling them,
 * as it does behind such a router.
 *
 * Not here: a crossed node holding no app, and the release once it is confirmed at an
 * address that reaches it (2309); an attempt that cannot prove the app held (2310).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { listAppContainers, restartFluxos } from '../framework/container.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import {
  bootAndPeer, installedInstanceIndices, seedSpawnerApp, waitForInstanceCount,
} from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import {
  driveUntil, setNodeAddress, startTicker, stopTicker,
} from '../framework/daemon-control.js';
import { clearMaster, resetFdm } from '../framework/fdm-control.js';
import { getFolderConfig, isDaemonUp, readPath } from '../framework/syncthing-real.js';
import { allowFromNow } from '../framework/time-budget.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PASS_PERIOD_BLOCKS, PASS_MS, RESIDENTIAL_PACING } from '../framework/residential-fleet.js';
import { turnHoldersOf, nextOwnedTurn, turnOf } from '../framework/handback-turns.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 5;
const HOLDERS = 3;
const FINAL_SAVE = 'final.sav';
const TURN_MS = RESIDENTIAL_PACING.handbackTurnMs;
// A finding counts for two check intervals: long enough for two passes to two peers.
const CHECK_INTERVAL_MS = 30000;
const SETTLE_MS = 2 * CHECK_INTERVAL_MS;
const DOS_PREFIX = 'Another Flux node answers at the address the node list holds for this node';

// The availability check's waits, compressed: a pass every few seconds, each to a random peer.
const APPS_PORT_CHECK = {
  timeoutsMs: {
    default: 8000, error: 5000, failure: 1000, dos: 300000, appError: 5000,
  },
  thresholds: { dos: 100, portsHighEdge: 3, portsLowEdge: 1 },
};

function ownedTurnEndsInMs(node, holders) {
  const { turn } = nextOwnedTurn({
    holders: turnHoldersOf(holders),
    owners: turnHoldersOf([node]),
    turnMs: TURN_MS,
    fromMs: (turnOf(Date.now(), TURN_MS) + 1) * TURN_MS,
  });
  return Math.max(0, (turn + 1) * TURN_MS - Date.now()) + (2 * PASS_MS);
}

describe('2311: a crossed node running a g: app', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2ecrossed${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const folder = `flux${identifier}`;
  let crossed;
  let partner;
  let others;
  let free;
  let root;
  let anchors;
  let removedAt;

  const addr = (i) => `${env.clients[i].ip}:16127`;
  const withPort = (address) => (address && !address.includes(':') ? `${address}:16127` : address);
  const running = async (i) => (await listAppContainers(env.clients[i].container))
    .some((c) => c.name.includes(appName) && c.status?.startsWith('Up'));
  const eventOn = (i, name, afterId, predicate = () => true) => env.clients[i].getEventBuffer()
    .find((e) => e.id > afterId && e.event === name && predicate(e.data ?? {}));
  const startedOn = (i) => eventOn(i, 'reconciler:actuated', anchors[i], (d) => d.identifier === identifier && d.action === 'started');
  const dosMessage = async (i) => (await env.clients[i].getDOSState()).data?.dosMessage ?? '';

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      syncthing: 'binary',
      configOverrides: {
        fluxapps: {
          appsPortCheck: APPS_PORT_CHECK,
          listedAddressCheckIntervalMs: CHECK_INTERVAL_MS,
          listedAddressSettleMs: SETTLE_MS,
          listedAddressEvacuationIntervalMs: RESIDENTIAL_PACING.residentialEvacuationIntervalMs,
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: TURN_MS,
        },
      },
    });
    await bootAndPeer(env);
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));

    await clearMaster(appName);
    await pushTestApp(appName, 'v1', appName, { user: 1000 });
    await seedSpawnerApp(env, await buildSeedableApp({
      env,
      name: appName,
      instances: HOLDERS,
      compose: [{
        name: appName,
        description: 'g: component',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: ['WRITE_FILE=/appdata/placed.txt', 'WRITE_CONTENT=placed', `WRITE_ON_SIGNAL=/appdata/${FINAL_SAVE}`],
        commands: [],
        containerPorts: [80],
        containerData: 'g:/appdata',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    }));
    await waitForInstanceCount(env, appName, HOLDERS, { timeout: 300000 });
    const holders = await installedInstanceIndices(env, appName);
    await waitFor(async () => (await Promise.all(holders.map(running))).filter(Boolean).length === 1, {
      timeout: 300000, interval: 3000, label: 'one holder runs the app',
    });
    crossed = holders[(await Promise.all(holders.map(running))).indexOf(true)];
    others = holders.filter((i) => i !== crossed);
    [partner, free] = [...Array(NODES).keys()].filter((i) => !holders.includes(i)).reverse();
    root = (await getFolderConfig(env.clients[crossed], folder)).path;
    await waitFor(async () => (await Promise.all(holders.map((i) => readPath(env.clients[i], `${root}/appdata/placed.txt`))))
      .every((content) => content !== null), {
      timeout: 180000, interval: 3000, label: 'every holder has the app\'s data',
    });

    anchors = env.clients.map((client) => client.getLastEventId());
    await setNodeAddress(env.clients[crossed].ip, addr(partner));
    await setNodeAddress(env.clients[partner].ip, addr(crossed));
    await waitFor(async () => {
      const [a, b] = await Promise.all([crossed, partner].map(async (i) => withPort((await env.clients[i].get('/daemon/getfluxnodestatus')).data?.ip)));
      return a === addr(partner) && b === addr(crossed);
    }, { timeout: 120000, interval: 2000, label: 'the chain listing each at the other\'s address' });
    await Promise.all([crossed, partner].map((i) => restartFluxos(env.clients[i].container)));
  });

  afterTeardown(async function () {
    this.timeout(120000);
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('is found answered for by the other node and takes no new app, and goes on serving the one it runs', async function () {
    this.timeout(420000);
    const client = env.clients[crossed];
    const verdict = await client.waitForEvent('listedAddress:decided', (d) => d.verdict === 'answeredByAnother', 300000, { afterId: anchors[crossed] });
    expect(verdict.data).to.include({ listed: addr(partner) });
    expect(verdict.data.answeredAs).to.deep.equal([addr(crossed)]);
    await client.waitForEvent('placementHold:set', (d) => d.owner === 'listedAddress', 60000, { afterId: anchors[crossed] });

    expect(await running(crossed), 'the app still runs').to.equal(true);
    expect(await dosMessage(crossed), 'out of service while it holds an app').to.not.include(DOS_PREFIX);
    expect((await installedInstanceIndices(env, appName)).includes(crossed), 'the app is still installed').to.equal(true);
  });

  it('hands the app over once the window is served, and no holder starts it before', async function () {
    allowFromNow(this, 900000);
    const client = env.clients[crossed];
    await client.waitForEvent('listedAddress:staging', (d) => d.staging === 'EVACUATE', 300000, { afterId: anchors[crossed] });
    await stopTicker();
    const waitMs = ownedTurnEndsInMs(crossed + 1, [crossed, ...others].map((i) => i + 1));
    // The blocks stop once the attempt has begun: a removal decided a whole pass ago is
    // left to a later turn.
    await driveUntil(client, async () => Boolean(eventOn(
      crossed,
      'reconciler:desiredChanged',
      anchors[crossed],
      (d) => d.identifier === identifier && d.reason === 'leavingCopy',
    )), { timeoutMs: waitMs, label: 'the node stops the app to hand it back' });
    others.forEach((i) => expect(startedOn(i), `node ${i} started the app beside the crossed node`).to.equal(undefined));
    expect(eventOn(crossed, 'giveUp:safety', anchors[crossed], (d) => d.appName === appName && d.code === 'NO_PRIMARY_NAMED')?.data.reason)
      .to.equal('EVACUATION');

    removedAt = await client.waitForEvent('app:removed', (d) => d.name === appName, 240000, { afterId: anchors[crossed] });
    const attempt = eventOn(crossed, 'giveUp:attempt', anchors[crossed], (d) => d.appName === appName);
    expect(attempt.data.proven, 'proven held elsewhere').to.equal(true);
    expect(attempt.id, 'proven before the removal').to.be.below(removedAt.id);

    await waitFor(async () => (await Promise.all(others.map(running))).some(Boolean), {
      timeout: 180000, interval: 1000, label: 'a holder the network reaches took the app over',
    });
    const states = await Promise.all(others.map(running));
    expect(states.filter(Boolean).length, 'holders running the app').to.equal(1);
    expect(await readPath(env.clients[others[states.indexOf(true)]], `${root}/appdata/${FINAL_SAVE}`), 'the save the stop made, on the node that took over')
      .to.not.equal(null);
  });

  it('goes out of service once it holds nothing, saying why', async function () {
    this.timeout(240000);
    expect(removedAt, 'the test above handed nothing over').to.not.equal(undefined);
    await startTicker();
    await waitFor(async () => (await dosMessage(crossed)).includes(DOS_PREFIX), {
      timeout: 180000, interval: 2000, label: 'the empty node out of service for its listed address',
    });
    expect((await env.clients[crossed].getDOSState()).data.dosState).to.be.at.least(100);
    expect((await env.clients[crossed].installedApps()).data.map((app) => app.name)).to.not.include(appName);
  });

  it('is replaced by the free node, not by itself or the node it is crossed with', async function () {
    this.timeout(420000);
    await waitFor(async () => (await installedInstanceIndices(env, appName)).length === HOLDERS, {
      timeout: 360000, interval: 3000, label: 'the app back at its count',
    });
    expect(await installedInstanceIndices(env, appName)).to.have.members([...others, free]);
  });
});
