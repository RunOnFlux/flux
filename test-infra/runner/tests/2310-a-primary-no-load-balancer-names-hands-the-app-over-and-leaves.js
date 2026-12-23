// weight: heavy
/*
 * A node running a g: app that FDM names no primary for hands the app back: it stops the
 * app, proves a peer holds everything it wrote, and leaves in the same pass, and a holder
 * takes the app over with the save its stop made. A node that cannot prove it keeps the
 * app and serves it again, and no other holder starts it meanwhile.
 *
 * FDM names a primary by checking each holder at its listed address, so a running holder
 * that does not answer there is never named: FDM keeps answering, and names nobody. Here
 * FDM is told of no primary for the app at any point. Three holders of an app wanting
 * three, on four nodes, all in DE until the table moves the running one to FR, which gives
 * that node a reason to leave (MISPLACED).
 *
 * The unproven attempt is held between its stop and its scan while syncthing, and only
 * syncthing, is cut between the node and the other holders. They still reach its FluxOS, so
 * what keeps them from starting the app is its answer that it holds it.
 *
 * Real syncthing, because the property is that the save made by the stop reaches the node
 * that takes over.
 *
 * Not here: FDM that cannot be reached, which keeps the app where it is (2107); and a node
 * whose listed address leads to another node, where the other holders cannot ask it either.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { getSubnetConfig, REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import {
  blockTraffic, execInContainer, listAppContainers, unblockTraffic,
} from '../framework/container.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import {
  bootAndPeer, installedInstanceIndices, seedSpawnerApp, waitForInstanceCount,
} from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, startTicker, stopTicker } from '../framework/daemon-control.js';
import { clearMaster, resetFdm } from '../framework/fdm-control.js';
import { getFolderConfig, isDaemonUp, readPath } from '../framework/syncthing-real.js';
import { allowFromNow } from '../framework/time-budget.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PASS_PERIOD_BLOCKS, PASS_MS, RESIDENTIAL_PACING } from '../framework/residential-fleet.js';
import {
  turnHoldersOf, nextOwnedTurn, turnOf,
} from '../framework/handback-turns.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const NODES = 4;
const HOLDERS = 3;
const FINAL_SAVE = 'final.sav';
const SYNCTHING_PORT = 16127 + 2;
const BEFORE_SCAN = 'leavingCopy:beforeScan';
const TURN_MS = RESIDENTIAL_PACING.handbackTurnMs;
const PROOF_WAIT_MS = 30000;

// To the end of the next turn `node` owns. A holder acts on the second pass of a turn
// it owns, and the turn under way may have room for one.
function ownedTurnEndsInMs(node, holders) {
  const { turn } = nextOwnedTurn({
    holders: turnHoldersOf(holders),
    owners: turnHoldersOf([node]),
    turnMs: TURN_MS,
    fromMs: (turnOf(Date.now(), TURN_MS) + 1) * TURN_MS,
  });
  return Math.max(0, (turn + 1) * TURN_MS - Date.now()) + (2 * PASS_MS);
}

describe('2310: a primary no load balancer names', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eunnamed${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const folder = `flux${identifier}`;
  let leaver;
  let others;
  let free;
  let root;
  let cut = false;

  const running = async (i) => (await listAppContainers(env.clients[i].container))
    .some((c) => c.name.includes(appName) && c.status?.startsWith('Up'));
  const eventOn = (i, name, afterId, predicate = () => true) => env.clients[i].getEventBuffer()
    .find((e) => e.id > afterId && e.event === name && predicate(e.data ?? {}));
  const ofApp = (data) => data.appName === appName;
  const marks = () => env.clients.map((client) => client.getLastEventId());
  const finalSave = (i) => readPath(env.clients[i], `${root}/appdata/${FINAL_SAVE}`);
  const heldAnswers = () => Promise.all(others.map((i) => env.clients[i].getDecisionCount('masterSlave:decision', identifier, 'heldOnPeer')));

  const cutSync = async (on) => {
    await (on ? blockTraffic : unblockTraffic)(env.clients[leaver].container, others.map((i) => env.clients[i].ip), SYNCTHING_PORT);
    cut = on;
  };

  // The blocks stop once the attempt has begun: a removal decided a whole pass ago is
  // left to a later turn.
  const driveToAttempt = async (from) => {
    const waitMs = ownedTurnEndsInMs(leaver + 1, [leaver, ...others].map((i) => i + 1));
    await driveUntil(env.clients[leaver], async () => Boolean(eventOn(
      leaver,
      'reconciler:desiredChanged',
      from,
      (d) => d.identifier === identifier && d.reason === 'leavingCopy',
    )), { timeoutMs: waitMs, label: 'the node stops the app to hand it back' });
  };

  const publishTable = async (body) => {
    const response = await fetch(`${env.stubControl}/iplocation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.ok, 'the stub accepted the publication').to.equal(true);
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      syncthing: 'binary',
      tickerAutostart: false,
      locationTable: { domains: 1 },
      nodeConfigOverrides: { 0: { policy: { refreshIntervalMs: 15000 } } },
      configOverrides: {
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: TURN_MS,
        },
        syncthing: { leavingCopyWaitMs: PROOF_WAIT_MS },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await waitFor(async () => {
      const trees = await Promise.all(env.clients.map((client) => client.get('/apps/placementlocations').catch(() => null)));
      return trees.every((tree) => tree?.status === 'success' && tree.data.tableAvailable === true && tree.data.unresolved === 0);
    }, { timeout: 120000, interval: 3000, label: 'every node holds the location table' });

    await clearMaster(appName);
    await pushTestApp(appName, 'v1', appName, { user: 1000 });
    await seedSpawnerApp(env, await buildSeedableApp({
      env,
      name: appName,
      instances: HOLDERS,
      geolocation: ['acEU_DE'],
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
    leaver = holders[(await Promise.all(holders.map(running))).indexOf(true)];
    others = holders.filter((i) => i !== leaver);
    free = [...Array(NODES).keys()].find((i) => !holders.includes(i));
    root = (await getFolderConfig(env.clients[leaver], folder)).path;
    await waitFor(async () => (await Promise.all(holders.map((i) => readPath(env.clients[i], `${root}/appdata/placed.txt`))))
      .every((content) => content !== null), {
      timeout: 180000, interval: 3000, label: 'every holder has the app\'s data',
    });

    const beforeMove = marks();
    await publishTable({ domains: 1, countryByIp: { [subnet.nodeIp(leaver + 1)]: 'FR' } });
    await Promise.all(env.clients.map((client, i) => client.waitForEvent(
      'ipLocation:tableInstalled',
      () => true,
      240000,
      { afterId: beforeMove[i] },
    )));
    await stopTicker();
  });

  afterTeardown(async function () {
    await Promise.all((env?.clients ?? []).map((client) => client.releaseAllCheckpoints().catch(() => {})));
    if (cut) await cutSync(false).catch(() => {});
    await fetch(`${env?.stubControl}/iplocation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domains: 1 }),
    }).catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('keeps the app and serves it again when no peer can be shown to hold it, and no other holder starts it', async function () {
    allowFromNow(this, ownedTurnEndsInMs(leaver + 1, [leaver, ...others].map((i) => i + 1)) + 420000);
    const from = marks();
    const client = env.clients[leaver];
    await client.holdCheckpoint(BEFORE_SCAN, folder);
    try {
      await driveToAttempt(from[leaver]);
      const verdict = eventOn(leaver, 'giveUp:safety', from[leaver], ofApp);
      expect(verdict.data).to.include({ safe: false, code: 'NO_PRIMARY_NAMED', reason: 'MISPLACED' });
      await waitFor(async () => (await client.holdCheckpoint(BEFORE_SCAN, folder)).parked
        .some((entry) => entry.name === BEFORE_SCAN && entry.key === folder), {
        timeout: 60000, interval: 500, label: 'the attempt between its stop and its scan',
      });
      expect(await running(leaver), 'the attempt stopped the app').to.equal(false);
      await cutSync(true);
      const answersBefore = await heldAnswers();
      await client.releaseAllCheckpoints();

      await waitFor(() => eventOn(leaver, 'giveUp:attempt', from[leaver], ofApp), {
        timeout: PROOF_WAIT_MS + 60000, interval: 1000, label: 'the attempt ended',
      });
      expect(eventOn(leaver, 'giveUp:attempt', from[leaver], ofApp).data).to.include({ proven: false, code: 'COPY_NOT_HELD' });
      const answersAfter = await heldAnswers();
      expect(answersAfter.every((count, n) => count > answersBefore[n]), 'every other holder asked, and was told the app is held').to.equal(true);

      await waitFor(() => running(leaver), { timeout: 120000, interval: 2000, label: 'the node serving the app again' });
      others.forEach((i) => expect(eventOn(i, 'reconciler:actuated', from[i], (d) => d.identifier === identifier
        && d.action === 'started'), `node ${i} started the app`).to.equal(undefined));
      expect(await finalSave(leaver), 'the save the stop made').to.not.equal(null);
      expect((await installedInstanceIndices(env, appName)).includes(leaver), 'the node kept the app').to.equal(true);
    } finally {
      await client.releaseAllCheckpoints();
      if (cut) await cutSync(false);
    }
  });

  it('hands the app over in one pass, with the save its stop made', async function () {
    allowFromNow(this, ownedTurnEndsInMs(leaver + 1, [leaver, ...others].map((i) => i + 1)) + 600000);
    // The save the first stop made is taken off every copy, so one found later is this stop's.
    await waitFor(async () => (await Promise.all(others.map(finalSave))).every((content) => content !== null), {
      timeout: 240000, interval: 2000, label: 'sync restored: the first stop\'s save on every holder',
    });
    const removal = await execInContainer(env.clients[leaver].container, `rm "${root}/appdata/${FINAL_SAVE}"`);
    expect(removal.exitCode, removal.output).to.equal(0);
    await waitFor(async () => (await Promise.all(others.map(finalSave))).every((content) => content === null), {
      timeout: 120000, interval: 2000, label: 'the first stop\'s save gone from every holder',
    });

    const from = marks();
    await driveToAttempt(from[leaver]);
    const removed = await env.clients[leaver].waitForEvent('app:removed', (d) => d.name === appName, 180000, { afterId: from[leaver] });
    const attempts = env.clients[leaver].getEventBuffer().filter((e) => e.id > from[leaver] && e.event === 'giveUp:attempt' && ofApp(e.data));
    expect(attempts.map(({ data }) => data.proven), 'one attempt, proven').to.deep.equal([true]);
    expect(attempts[0].id, 'proven before the removal').to.be.below(removed.id);
    expect(eventOn(leaver, 'giveUp:standDown', from[leaver], ofApp), 'waited on an election').to.equal(undefined);

    await waitFor(async () => (await Promise.all(others.map(running))).some(Boolean), {
      timeout: 180000, interval: 1000, label: 'another holder took the app over',
    });
    const states = await Promise.all(others.map(running));
    expect(states.filter(Boolean).length, 'holders running the app').to.equal(1);
    expect(await finalSave(others[states.indexOf(true)]), 'the save the stop made, on the node that took over').to.not.equal(null);
  });

  it('is replaced by the free node its location allows', async function () {
    this.timeout(420000);
    await startTicker();
    await waitFor(async () => {
      const now = await installedInstanceIndices(env, appName);
      return now.length === HOLDERS && now.includes(free) && !now.includes(leaver);
    }, { timeout: 360000, interval: 3000, label: 'the free node took the gap' });
  });
});
