/*
 * A strict app with synced data keeps every copy outside its region until a copy
 * inside it holds the data, and then all of them leave.
 *
 * Two holders of a g: app wanting two, pinned to DE, on three nodes. The table moves
 * both holders and the third node to FR: nothing in the region can take the app. Each
 * holder judges itself misplaced on passes of turns it owns, counts no copy in DE
 * staying, and keeps the app; the app keeps both its copies and its data.
 *
 * The table then places the third node in DE. It takes the app, its syncthing pulls
 * the data, and each holder outside DE, counting that copy as staying and holding the
 * data, leaves. Strict: none waits for a second copy in DE.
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
const NODES = 3;
const HOLDERS = 2;
const PIN = ['acEU_DE'];
const TICKING_NODE = 0;

describe('5001: a strict synced app keeps its copies until its region holds the data', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2estrict${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  let holders;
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
    root = (await getFolderConfig(env.clients[holders[0]], folder)).path;
    await waitFor(async () => (await Promise.all(holders.map((i) => readPath(env.clients[i], `${root}/appdata/placed.txt`))))
      .every((content) => content !== null), {
      timeout: 180000, interval: 3000, label: 'both holders have the data',
    });

    // Every node to FR: the app's region has no node at all.
    await publishLocationTable(env, { domains: 1, countryByIp: toFr([...holders, free]) });
    await stopTicker();
  });

  afterTeardown(async function () {
    await resetLocationTable(env);
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('keeps both copies while nothing in its region can hold the app', async function () {
    this.timeout(1200000);
    const marks = env.clients.map((client) => client.getLastEventId());
    // A holder judged on the second pass of a turn it owns: on a pass that could
    // have let it go by turn.
    const judgedInOwnTurn = (i) => events(i, 'giveUp:considered', (d) => d.appName === appName && d.reason === 'MISPLACED'
      && d.code !== 'AWAITING_TURN', marks[i]).length > 0;
    // eslint-disable-next-line no-restricted-syntax
    for (const holder of holders) {
      // eslint-disable-next-line no-await-in-loop
      await driveTurnsOwnedBy(env, holders, holder, async () => judgedInOwnTurn(holder)
        || !(await installedInstanceIndices(env, appName)).includes(holder), { turns: 3, label: `node ${holder} judged in a turn it owns` });
    }

    holders.forEach((i) => {
      const decided = events(i, 'giveUp:considered', (d) => d.appName === appName && d.reason === 'MISPLACED', marks[i]);
      expect(decided.filter((e) => e.data.giveUp), `node ${i} decided to stay on every pass`).to.be.empty;
    });
    expect(await installedInstanceIndices(env, appName), 'both copies stay').to.have.members(holders);
    holders.forEach((i) => {
      const counted = events(i, 'giveUp:counted', (d) => d.appName === appName, marks[i]);
      expect(counted, `node ${i} counted the copies that stay`).to.not.be.empty;
      expect(counted.at(-1).data).to.deep.include({ needed: 1, staying: [] });
    });
    expect(await Promise.all(holders.map((i) => readPath(env.clients[i], `${root}/appdata/placed.txt`))), 'the data stays on both')
      .to.deep.equal(['placed', 'placed']);
  });

  it('takes the app in its region once a node there has room, and the copies outside it leave', async function () {
    this.timeout(1200000);
    const marks = env.clients.map((client) => client.getLastEventId());
    await publishLocationTable(env, { domains: 1, countryByIp: toFr(holders) });

    await driveUntil(env.clients[free], async () => (await installedInstanceIndices(env, appName)).includes(free), {
      timeoutMs: 600000, label: 'the node in the region took the app',
    });
    await driveUntil(env.clients[free], async () => (await readPath(env.clients[free], `${root}/appdata/placed.txt`)) !== null, {
      timeoutMs: 300000, label: 'the data reached the node in the region',
    });
    await driveUntil(env.clients[free], async () => (await installedInstanceIndices(env, appName)).every((i) => i === free), {
      blocks: 6 * GIVE_UP_PERIOD_BLOCKS, label: 'both copies outside the region left',
    });

    holders.forEach((i) => {
      const counted = events(i, 'giveUp:counted', (d) => d.appName === appName && d.staying.length > 0, marks[i]);
      expect(counted, `node ${i} left counting a copy that stays`).to.not.be.empty;
      expect(counted.at(-1).data.staying.map((address) => address.split(':')[0])).to.deep.equal([subnet.nodeIp(free + 1)]);
    });
    expect(await readPath(env.clients[free], `${root}/appdata/placed.txt`)).to.equal('placed');
  });
});
