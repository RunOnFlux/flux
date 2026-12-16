// weight: heavy
/*
 * An update reaches every holder of an app from the event that stores it, a minority of them at a
 * time, so an app whose instances keep a quorum among themselves keeps it; a change that restarts
 * nothing reaches every holder at once; and each holder announces the version it runs as soon as
 * it has it.
 *
 * Three holders, one component: a quorum of three survives one down, not two. Each holder ranks
 * itself by sha256(update hash + address) and takes a group by its rank; three holders are three
 * groups of one. With one component changed a slot is 30 s, and the slots take the groups in turn
 * from the update block's chain timestamp. A block is mined every 5 s meanwhile, and how many
 * holders run the app is sampled every 250 ms.
 *
 * A switch that overruns its slot keeps the next group up: the first holder to go down for a
 * second update is held down, at its teardown, until the next group's slot has passed, and no
 * other holder goes down meanwhile; once it is back the others go.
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
import { driveFleetUntil, mineFleetBlock } from '../framework/fleet-chain.js';
import { dbClient } from '../framework/db-client.js';
import { socketAddr } from '../framework/state-events.js';
import { untilUpdated, slotOf, SLOT_MS_PER_COMPONENT } from '../framework/update-rollout.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const OBSERVER = 0;
const HOLDERS = [1, 2, 3];
// A minority of three.
const MOST_DOWN = 1;
// Each group's slot after the pull, a slot apart, and the switch.
const ROLLOUT_MS = 240000;
const ANNOUNCED_WITHIN_MS = 5000;

describe('an update reaches a minority of an app\'s holders at a time', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const appName = `e2eminority${stamp}`;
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
    env = await createTestEnv({ hookCtx: this, nodes: 4 });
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
  let latest;
  let ready;
  let switching;
  let downTogether;
  let mostDown = 0;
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
      const up = await Promise.all(HOLDERS.map(async (i) => {
        if (!seen[i].installed && await installedHash(i) === updated.hash) seen[i].installed = Date.now();
        if (!seen[i].heard && (await observer.appLocationAt(appName, socketAddr(i + 1)))?.hash === updated.hash) seen[i].heard = Date.now();
        return isAppContainerRunning(client(i).container, appName, 'web');
      }));
      mostDown = Math.max(mostDown, up.filter((u) => !u).length);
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

  it('never has more than a minority of the holders down at once', function () {
    expect(mostDown, 'the most holders down at once').to.be.at.most(MOST_DOWN);
    expect(downTogether.map((at) => new Date(at).toISOString()), 'times at which no holder ran the app').to.deep.equal([]);
  });

  it('puts each holder in a group of its own, switching in its group\'s first slot after it is ready', function () {
    expect(HOLDERS.map((i) => ready[i].groups), 'the groups each holder counts').to.deep.equal(HOLDERS.map(() => HOLDERS.length));
    expect(new Set(HOLDERS.map((i) => ready[i].group)).size, 'a group of its own for each holder').to.equal(HOLDERS.length);
    expect(new Set(HOLDERS.map((i) => ready[i].startsAt)).size, 'every holder times its slots from the same block time').to.equal(1);
    HOLDERS.forEach((i) => {
      const {
        gap, group, groups, switchAt, readyAt, startsAt, alone,
      } = ready[i];
      expect(gap, 'one component changed').to.equal(SLOT_MS_PER_COMPONENT);
      expect(alone, `holder ${i} counted itself the only holder`).to.equal(false);
      expect((switchAt - startsAt) % (groups * gap), `holder ${i}'s slot belongs to group ${group}`).to.equal(group * gap);
      expect(switchAt, `holder ${i} switches in its group's first slot after it is ready`).to.be.at.least(readyAt);
      expect(switchAt - readyAt, `holder ${i} waited past its group's first slot`).to.be.below(groups * gap);
      const { slot, intoSlotMs } = slotOf(ready[i], switching[i]);
      expect(startsAt + slot * gap, `holder ${i} switched in the slot it booked`).to.equal(switchAt);
      expect(intoSlotMs, `holder ${i} switched inside its slot`).to.be.below(gap);
    });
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
    latest = described;

    const settled = HOLDERS.map((i) => events(i, 'update:settled', before).find((e) => e.data.hash === described.hash)?.data.kind);
    expect(settled, 'each holder settled the change without a switch').to.deep.equal(HOLDERS.map(() => 'applied'));
    expect(HOLDERS.flatMap((i) => events(i, 'update:switching', before)), 'a holder switched for a change that restarts nothing').to.deep.equal([]);
    expect(await Promise.all(HOLDERS.map((i) => getAppContainerId(client(i).container, appName, 'web'))), 'a container was replaced').to.deep.equal(containers);
  });

  it('keeps the next group up while a switch that overran its slot is still down', async function () {
    this.timeout(1200000);
    await pushTestApp(appName, 'v3', 'v3');
    const next = await buildSeedableUpdate(latest, (spec) => { spec.compose[0] = component('v3'); });
    const before = marks();
    // A checkpoint:held event names the checkpoint and carries the app as its key.
    const heldAt = (i) => client(i).getEventBuffer().some((e) => e.id > before[i] && e.event === 'checkpoint:held'
      && e.data?.name === 'update:afterTeardown' && e.data?.key === appName);
    const down = async () => (await Promise.all(HOLDERS.map((i) => isAppContainerRunning(client(i).container, appName, 'web')))).filter((up) => !up).length;
    let mostDownSeen = 0;
    let minedAt = Date.now();
    // Mines a block every 5 s until the condition holds, noting the most holders down at once.
    const mineUntil = (condition, label, timeout) => waitFor(async () => {
      mostDownSeen = Math.max(mostDownSeen, await down());
      if (await condition()) return true;
      if (Date.now() - minedAt >= 5000) {
        await mineFleetBlock(env, { label });
        minedAt = Date.now();
      }
      return false;
    }, { timeout, interval: 250, label });

    await Promise.all(HOLDERS.map((i) => client(i).holdCheckpoint('update:afterTeardown', appName)));
    try {
      await deliverApp(env, next, HOLDERS);
      await mineUntil(() => HOLDERS.some(heldAt), 'a holder goes down for the update', ROLLOUT_MS);
      const first = HOLDERS.find(heldAt);
      const { switchAt, gap } = events(first, 'update:ready', before).find((e) => e.data.hash === next.hash).data;
      const refused = () => HOLDERS.filter((i) => i !== first)
        .flatMap((i) => events(i, 'update:asked', before).map((e) => e.data))
        .filter((d) => d.hash === next.hash && !d.go);
      // Held down past its own slot and the next group's.
      await mineUntil(async () => mostDownSeen > MOST_DOWN || (Date.now() > switchAt + 2 * gap + 5000 && refused().length > 0), 'the next group\'s slot passes with the first holder still down', ROLLOUT_MS);

      expect(mostDownSeen, 'the most holders down at once while one overran its slot').to.be.at.most(MOST_DOWN);
      expect(refused().length, 'canary: another holder asked in its slot and was held').to.be.at.least(1);
    } finally {
      await Promise.all(HOLDERS.map((i) => client(i).releaseCheckpoint('update:afterTeardown', appName).catch(() => {})));
    }
    await mineUntil(async () => (await Promise.all(HOLDERS.map(installedHash))).every((hash) => hash === next.hash)
      && await down() === 0, 'every holder runs the update', 2 * ROLLOUT_MS);
    expect(mostDownSeen, 'the most holders down at once through the update').to.be.at.most(MOST_DOWN);
  });
});
