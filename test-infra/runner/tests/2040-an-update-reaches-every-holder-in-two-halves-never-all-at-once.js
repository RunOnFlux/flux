// weight: heavy
/*
 * An update reaches every holder of an app from the event that stores it, in two halves, so
 * never every instance is down at once; a change that restarts nothing reaches every holder at
 * once; and each holder announces the version it runs as soon as it has it.
 *
 * Four holders, one component. Each holder ranks itself by sha256(update hash + address): even
 * ranks are half A, odd ranks half B. With one component changed a slot is 30 s, and slots
 * alternate A, B from the update block's chain timestamp. A block is mined every 5 s meanwhile,
 * and whether any holder runs the app is sampled every 500 ms. While one half switches, the other
 * runs.
 *
 * The announcement is read on a node that does not hold the app: it lists each holder at the new
 * version within 5 s of that holder's update, where the timed announcement comes every 30 s.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getAppContainerId, isAppContainerRunning } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { stopTicker } from '../framework/daemon-control.js';
import { driveFleetUntil } from '../framework/fleet-chain.js';
import { dbClient } from '../framework/db-client.js';
import { socketAddr } from '../framework/state-events.js';
import { untilUpdated, slotOf, SLOT_MS_PER_COMPONENT } from '../framework/update-rollout.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const OBSERVER = 0;
const HOLDERS = [1, 2, 3, 4];
// Half A's next slot after the pull, half B's after it, and the switch.
const ROLLOUT_MS = 180000;
const ANNOUNCED_WITHIN_MS = 5000;

describe('an update reaches every holder in two halves, never all at once', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const appName = `e2ehalves${stamp}`;
  const client = (i) => env.clients[i];
  const installedHash = async (i) => (await dbClient(i + 1).localApp(appName))?.hash ?? null;
  const events = (i, name, mark) => client(i).getEventBuffer()
    .filter((e) => e.id > mark[i] && e.event === name && e.data?.name === appName);
  const marks = () => Object.fromEntries(HOLDERS.map((i) => [i, client(i).getLastEventId()]));
  const component = (tag, description = 'one component') => ({
    name: 'web',
    description,
    repotag: `${REGISTRY_REPO_HOST}/${appName}:${tag}`,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });

  let app;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 5 });
    await bootAndPeer(env);
    await pushTestApp(appName, 'v1', 'v1');
    await pushTestApp(appName, 'v2', 'v2');
    app = await buildSeedableApp({
      env, name: appName, instances: HOLDERS.length, compose: [component('v1')],
    });
    await installOnNodes(env, app, HOLDERS);
    await waitFor(async () => (await Promise.all(HOLDERS.map((i) => getAppContainerId(client(i).container, appName, 'web')))).every(Boolean), {
      timeout: 240000, interval: 2000, label: 'every holder runs the app',
    });
    // Every holder ranks itself among the others: each is listed on every node.
    await waitFor(async () => (await Promise.all(HOLDERS.map(async (i) => (await dbClient(i + 1).getAppLocations(appName)).length)))
      .every((n) => n === HOLDERS.length), { timeout: 120000, interval: 2000, label: 'every holder listed on every holder' });
    await stopTicker();
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  let updated;
  let ready;
  let switching;
  let downTogether;
  let mark;
  // per holder: when its installed row first held the update, and when the observer first listed
  // it at the update
  const seen = {};

  it('switches every holder to an update within a few slots of it being stored', async function () {
    this.timeout(600000);
    updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = component('v2'); });
    mark = marks();
    HOLDERS.forEach((i) => { seen[i] = { installed: null, heard: null }; });
    const observer = dbClient(OBSERVER + 1);
    let watching = true;
    const watched = waitFor(async () => {
      await Promise.all(HOLDERS.map(async (i) => {
        if (!seen[i].installed && await installedHash(i) === updated.hash) seen[i].installed = Date.now();
        if (!seen[i].heard && (await observer.appLocationAt(appName, socketAddr(i + 1)))?.hash === updated.hash) seen[i].heard = Date.now();
      }));
      return !watching || HOLDERS.every((i) => seen[i].heard);
    }, { timeout: 600000, interval: 250, label: 'the observer hears every holder at the update' });
    await deliverApp(env, updated, HOLDERS);
    const running = async () => (await Promise.all(HOLDERS.map((i) => isAppContainerRunning(client(i).container, appName, 'web')))).filter(Boolean).length;
    downTogether = await untilUpdated(env, {
      appName, holders: HOLDERS, hash: updated.hash, withinMs: ROLLOUT_MS,
    });
    await waitFor(async () => await running() === HOLDERS.length, { timeout: 120000, interval: 2000, label: 'every holder runs the update' });
    await waitFor(() => HOLDERS.every((i) => seen[i].heard), { timeout: 60000, interval: 500, label: 'the observer hears every holder at the update' })
      .finally(() => { watching = false; });
    await watched;
    ready = Object.fromEntries(HOLDERS.map((i) => [i, events(i, 'update:ready', mark).find((e) => e.data.hash === updated.hash)?.data]));
    switching = Object.fromEntries(HOLDERS.map((i) => [i, events(i, 'update:switching', mark).find((e) => e.data.hash === updated.hash)?.data]));
    expect(Object.values(ready).every(Boolean), `every holder prepared the update: ${JSON.stringify(ready)}`).to.equal(true);
  });

  it('puts the holders in two halves, each switching in its own half\'s first slot after it is ready', function () {
    const halves = HOLDERS.map((i) => ready[i].half);
    expect(halves.filter((h) => h === 0), 'half A').to.have.length(2);
    expect(halves.filter((h) => h === 1), 'half B').to.have.length(2);
    expect(new Set(HOLDERS.map((i) => ready[i].startsAt)).size, 'every holder times its slots from the same block time').to.equal(1);
    HOLDERS.forEach((i) => {
      const {
        gap, half, switchAt, readyAt, startsAt, alone,
      } = ready[i];
      expect(gap, 'one component changed').to.equal(SLOT_MS_PER_COMPONENT);
      expect(alone, `holder ${i} counted itself the only holder`).to.equal(false);
      expect((switchAt - startsAt) % (2 * gap), `holder ${i}'s slot belongs to half ${half}`).to.equal(half * gap);
      expect(switchAt, `holder ${i} switches in its half's first slot after it is ready`).to.be.at.least(readyAt);
      expect(switchAt - readyAt, `holder ${i} waited past its half's first slot`).to.be.below(2 * gap);
      const { slot, intoSlotMs } = slotOf(ready[i], switching[i]);
      expect(startsAt + slot * gap, `holder ${i} switched in the slot it booked`).to.equal(switchAt);
      expect(intoSlotMs, `holder ${i} switched inside its slot`).to.be.below(gap);
    });
  });

  it('never has every instance down at once', function () {
    expect(downTogether.map((at) => new Date(at).toISOString()), 'times at which no holder ran the app').to.deep.equal([]);
    const times = (half) => HOLDERS.filter((i) => ready[i].half === half).map((i) => switching[i].at);
    expect(Math.max(...times(0)) < Math.min(...times(1)) || Math.max(...times(1)) < Math.min(...times(0)),
      `the halves switched apart: A ${times(0)}, B ${times(1)}`).to.equal(true);
  });

  it('announces the version each holder runs as soon as it runs it', function () {
    const late = HOLDERS.filter((i) => seen[i].heard - seen[i].installed > ANNOUNCED_WITHIN_MS)
      .map((i) => ({ holder: i, afterMs: seen[i].heard - seen[i].installed }));
    expect(late, 'holders the observer listed at the update only later').to.deep.equal([]);
  });

  it('applies a change that restarts nothing on every holder at once', async function () {
    this.timeout(300000);
    const containers = await Promise.all(HOLDERS.map((i) => getAppContainerId(client(i).container, appName, 'web')));
    const described = await buildSeedableUpdate(updated, (spec) => { spec.description = `${spec.description} again`; });
    const before = marks();
    await deliverApp(env, described, HOLDERS);
    await driveFleetUntil(env, async () => (await Promise.all(HOLDERS.map(installedHash))).every((hash) => hash === described.hash), {
      blocks: 2, label: 'every holder writes the change',
    });

    const settled = HOLDERS.map((i) => events(i, 'update:settled', before).find((e) => e.data.hash === described.hash)?.data.kind);
    expect(settled, 'each holder settled the change without a switch').to.deep.equal(HOLDERS.map(() => 'applied'));
    expect(HOLDERS.flatMap((i) => events(i, 'update:switching', before)), 'a holder switched for a change that restarts nothing').to.deep.equal([]);
    expect(await Promise.all(HOLDERS.map((i) => getAppContainerId(client(i).container, appName, 'web'))), 'a container was replaced').to.deep.equal(containers);
  });
});
