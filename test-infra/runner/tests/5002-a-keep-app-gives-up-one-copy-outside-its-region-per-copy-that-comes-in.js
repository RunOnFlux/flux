/*
 * A keep app with synced data gives up one copy outside its region for each copy that
 * comes into it, and holds its instance count throughout.
 *
 * Three holders of a g: app wanting three, pinned to DE, described geolocationMode:keep,
 * on four nodes. The table moves two holders and the fourth node to FR, leaving one
 * holder in DE. Each moved holder judges itself misplaced on passes of turns it owns,
 * counts two other copies staying - the other moved holder and the one in DE - against
 * the three it needs, and keeps the app.
 *
 * The table then places the fourth node in DE. It takes the app, its syncthing pulls
 * the data, and one moved holder leaves, counting three copies staying. The other moved
 * holder stays: without it the app would hold two.
 *
 * Real syncthing: a copy counts as holding the data only when this node's syncthing
 * has it connected and complete.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { getSubnetConfig, REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import {
  bootAndPeer, installedInstanceIndices, seedSpawnerApp, waitForInstanceCount,
} from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { followPrimary, resetFdm } from '../framework/fdm-control.js';
import { getFolderConfig, isDaemonUp, readPath } from '../framework/syncthing-real.js';
import { publishLocationTable, resetLocationTable, waitForLocationTableEverywhere } from '../framework/location-table.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PASS_PERIOD_BLOCKS, GIVE_UP_PERIOD_BLOCKS, RESIDENTIAL_PACING } from '../framework/residential-fleet.js';
import { driveTurnsOwnedBy } from '../framework/app-turns.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const NODES = 4;
const HOLDERS = 3;
const PIN = ['acEU_DE'];
const TICKING_NODE = 0;

describe('5002: a keep app gives up one copy outside its region per copy that comes in', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2ekeep${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  let holders;
  let moved;
  let stays;
  let free;
  let root;

  const events = (i, name, pred, afterId) => env.clients[i].getEventBuffer()
    .filter((e) => e.id > afterId && e.event === name && pred(e.data ?? {}));
  const toFr = (indices) => Object.fromEntries(indices.map((i) => [subnet.nodeIp(i + 1), 'FR']));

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
          handbackTurnMs: RESIDENTIAL_PACING.handbackTurnMs,
        },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await waitForLocationTableEverywhere(env);

    await followPrimary(appName, { nodes: env.clients.map((c) => new URL(c.url).host), gNames: [folder] });
    await pushTestApp(appName, 'v1', appName, { user: 1000 });
    await seedSpawnerApp(env, await buildSeedableApp({
      env,
      name: appName,
      instances: HOLDERS,
      geolocation: PIN,
      description: 'geolocationMode:keep',
      compose: [{
        name: appName,
        description: 'g: component',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: ['WRITE_FILE=/appdata/placed.txt', 'WRITE_CONTENT=placed'],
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
    free = [...Array(NODES).keys()].find((i) => !holders.includes(i));
    expect(free, 'one node does not hold the app').to.be.a('number');
    [stays] = holders;
    moved = holders.slice(1);
    root = (await getFolderConfig(env.clients[stays], folder)).path;
    await waitFor(async () => (await Promise.all(holders.map((i) => readPath(env.clients[i], `${root}/appdata/placed.txt`))))
      .every((content) => content !== null), {
      timeout: 180000, interval: 3000, label: 'every holder has the data',
    });

    await publishLocationTable(env, { domains: 1, countryByIp: toFr([...moved, free]) });
    await stopTicker();
  });

  afterTeardown(async function () {
    await resetLocationTable(env);
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('keeps every copy while its region holds only one', async function () {
    this.timeout(1200000);
    const marks = env.clients.map((client) => client.getLastEventId());
    const judgedInOwnTurn = (i) => events(i, 'giveUp:considered', (d) => d.appName === appName && d.reason === 'MISPLACED'
      && d.code !== 'AWAITING_TURN', marks[i]).length > 0;
    // eslint-disable-next-line no-restricted-syntax
    for (const holder of moved) {
      // eslint-disable-next-line no-await-in-loop
      await driveTurnsOwnedBy(env, holders, holder, async () => judgedInOwnTurn(holder)
        || !(await installedInstanceIndices(env, appName)).includes(holder), { turns: 3, label: `node ${holder} judged in a turn it owns` });
    }

    moved.forEach((i) => {
      const decided = events(i, 'giveUp:considered', (d) => d.appName === appName && d.reason === 'MISPLACED', marks[i]);
      expect(decided.filter((e) => e.data.giveUp), `node ${i} decided to stay on every pass`).to.be.empty;
    });
    expect(await installedInstanceIndices(env, appName), 'every copy stays').to.have.members(holders);
    moved.forEach((i) => {
      const counted = events(i, 'giveUp:counted', (d) => d.appName === appName, marks[i]);
      expect(counted, `node ${i} counted the copies that stay`).to.not.be.empty;
      expect(counted.at(-1).data.needed).to.equal(HOLDERS);
      expect(counted.at(-1).data.staying.length, `node ${i} counted the other two copies`).to.equal(2);
    });
  });

  it('gives up one copy outside its region once a copy comes in, and keeps the other', async function () {
    this.timeout(1200000);
    await publishLocationTable(env, { domains: 1, countryByIp: toFr(moved) });

    await driveUntil(env.clients[free], async () => (await installedInstanceIndices(env, appName)).includes(free), {
      timeoutMs: 600000, label: 'the node now in the region took the app',
    });
    await driveUntil(env.clients[free], async () => (await readPath(env.clients[free], `${root}/appdata/placed.txt`)) !== null, {
      timeoutMs: 300000, label: 'the data reached it',
    });
    await driveUntil(env.clients[free], async () => (await installedInstanceIndices(env, appName)).length === HOLDERS, {
      blocks: 6 * GIVE_UP_PERIOD_BLOCKS, label: 'one copy outside the region left',
    });

    // Passes enough for the other to have gone, had it been free to.
    await driveUntil(env.clients[free], async () => false, { blocks: 4 * GIVE_UP_PERIOD_BLOCKS, label: 'passes after the first departure' })
      .catch(() => {});
    const now = await installedInstanceIndices(env, appName);
    expect(now, 'the instance count holds').to.have.lengthOf(HOLDERS);
    expect(now).to.include.members([stays, free]);
    expect(moved.filter((i) => now.includes(i)), 'exactly one copy outside the region stays').to.have.lengthOf(1);
  });
});
