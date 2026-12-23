/*
 * A primary the table moves out of its app's region stops writing, hands everything it
 * wrote to a holder, and leaves - in one pass, whichever holder owns the turn - while a
 * free correctly placed node takes the gap. Three holders of a strict g: app wanting
 * three, on four nodes, all in DE until the table moves the primary to FR.
 *
 * Strict and synced: the moved copy leaves once a copy its region holds stays and holds
 * the data, and the other two holders do. It leaves by its own pass, not a turn of its
 * own, so the case drives a turn one of the other holders owns, and only two passes of
 * it.
 *
 * Real syncthing, because the property is that the final save, made by the stop itself,
 * reaches the node that takes over. The app writes one on SIGTERM.
 *
 * Not here: a primary whose peers cannot take the data, and a placement that cannot be
 * read. Those are unit-tested.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { getSubnetConfig, REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { listAppContainers } from '../framework/container.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import {
  bootAndPeer, installedInstanceIndices, seedSpawnerApp, waitForInstanceCount,
} from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { harnessNow } from '../framework/harness-clock.js';
import { toTurnOwnedBy } from '../framework/app-turns.js';
import { followPrimary, getFdmState, resetFdm } from '../framework/fdm-control.js';
import { getFolderConfig, isDaemonUp, readPath } from '../framework/syncthing-real.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PASS_PERIOD_BLOCKS, GIVE_UP_PERIOD_BLOCKS, RESIDENTIAL_PACING } from '../framework/residential-fleet.js';
import { turnHoldersOf, turnOf, ownsTurn } from '../framework/handback-turns.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const NODES = 4;
const HOLDERS = 3;
const PIN = ['acEU_DE'];
const FINAL_SAVE = 'final.sav';
const TICKING_NODE = 0;
const TURN_MS = RESIDENTIAL_PACING.handbackTurnMs;

describe('a misplaced primary hands the app over and leaves in another holder\'s turn', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2emoved${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  let moved;
  let free;
  let holders;
  let root;

  const running = async (i) => (await listAppContainers(env.clients[i].container))
    .some((c) => c.name.includes(appName) && c.status?.startsWith('Up'));
  const drive = (i, condition, timeoutMs, label) => driveUntil(env.clients[i], condition, { timeoutMs, label });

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
      harnessClock: true,
      tickerAutostart: false,
      locationTable: { domains: 1 },
      nodeConfigOverrides: { [TICKING_NODE]: { policy: { refreshIntervalMs: 15000 } } },
      configOverrides: {
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: TURN_MS,
        },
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

    await followPrimary(appName, { nodes: env.clients.map((c) => new URL(c.url).host), gNames: [folder] });
    await pushTestApp(appName, 'v1', appName, { user: 1000 });
    await seedSpawnerApp(env, await buildSeedableApp({
      env,
      name: appName,
      instances: HOLDERS,
      geolocation: PIN,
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
    holders = await installedInstanceIndices(env, appName);
    await waitFor(async () => (await Promise.all(holders.map(running))).filter(Boolean).length === 1, {
      timeout: 300000, interval: 3000, label: 'one holder is the primary',
    });
    moved = holders[(await Promise.all(holders.map(running))).indexOf(true)];
    await waitFor(async () => (await getFdmState()).following?.[appName]?.served === subnet.nodeIp(moved + 1), {
      timeout: 180000, interval: 3000, label: 'FDM names the primary',
    });
    free = [...Array(NODES).keys()].find((i) => !holders.includes(i));
    root = (await getFolderConfig(env.clients[moved], folder)).path;
    await waitFor(async () => (await Promise.all(holders.map((i) => readPath(env.clients[i], `${root}/appdata/placed.txt`))))
      .every((content) => content !== null), {
      timeout: 180000, interval: 3000, label: 'every holder has the primary\'s data',
    });

    const beforeMove = env.clients.map((client) => client.getLastEventId());
    await publishTable({ domains: 1, countryByIp: { [subnet.nodeIp(moved + 1)]: 'FR' } });
    await Promise.all(env.clients.map((client, i) => client.waitForEvent(
      'ipLocation:tableInstalled',
      () => true,
      240000,
      { afterId: beforeMove[i] },
    )));
    await stopTicker();
  });

  afterTeardown(async function () {
    await fetch(`${env?.stubControl}/iplocation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domains: 1 }),
    }).catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('the moved primary stops, hands its final save over and leaves in a pass of a turn another holder owns', async function () {
    this.timeout(900000);
    const client = env.clients[moved];
    const appHolders = turnHoldersOf(holders.map((i) => i + 1), env);
    const [own] = turnHoldersOf([moved + 1], env);
    await toTurnOwnedBy(env, holders, holders.filter((i) => i !== moved), { turnMs: TURN_MS });
    expect(ownsTurn(appHolders, own, turnOf(harnessNow(), TURN_MS)), 'the moved node owns this turn').to.equal(false);

    const mark = client.getLastEventId();
    const attempt = () => client.getEventBuffer().find((e) => e.id > mark && e.event === 'giveUp:attempt'
      && e.data?.appName === appName);
    await driveUntil(client, async () => attempt() !== undefined, {
      blocks: 2 * GIVE_UP_PERIOD_BLOCKS, label: 'the moved primary starts handing the app back within two passes',
    });
    expect(attempt().data.components, 'the attempt stops the g: component').to.include(`${appName}_${appName}`);
    const turn = client.getEventBuffer().filter((e) => e.event === 'giveUp:turn' && e.data?.appName === appName && e.id < attempt().id).pop();
    expect(turn?.data?.owner, 'the turn the pass ran in').to.not.equal(own.collateral);

    await waitFor(() => client.getEventBuffer().some((e) => e.id > mark && e.event === 'app:removed' && e.data?.name === appName), {
      timeout: 300000, interval: 3000, label: 'the moved node removed the app',
    });
    expect(attempt().data.proven, 'its copy was proven held elsewhere before the removal').to.equal(true);

    const rest = holders.filter((i) => i !== moved);
    await drive(rest[0], async () => (await Promise.all(rest.map(running))).some(Boolean), 300000, 'a holder took over');
    const taker = rest[(await Promise.all(rest.map(running))).indexOf(true)];
    expect(await readPath(env.clients[taker], `${root}/appdata/${FINAL_SAVE}`), 'the new primary holds the final save').to.not.equal(null);
  });

  it('the free correctly placed node takes the gap', async function () {
    this.timeout(600000);
    await drive(free, async () => {
      const now = await installedInstanceIndices(env, appName);
      return now.length === HOLDERS && now.includes(free) && !now.includes(moved);
    }, 300000, 'the free node holds the app in place of the moved one');
    await drive(free, async () => (await readPath(env.clients[free], `${root}/appdata/${FINAL_SAVE}`)) !== null, 180000, 'the data on the free node');
  });
});
