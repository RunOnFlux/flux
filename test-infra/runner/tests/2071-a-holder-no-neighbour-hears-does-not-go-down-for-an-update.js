// weight: heavy
/*
 * A holder of an app goes down for an update only once one of its app neighbours has taken its
 * "down": a holder that answers what is sent to it but whose own sends reach nobody keeps the app
 * running through its turns, and switches once its sends reach a neighbour again.
 *
 * The fleet is the network whose floor is the release that brings app neighbours (`release`).
 * Four holders of a one-component app; from before the app is installed, holder 2 can open no new
 * connection to any other holder's API (its peer connections, open since boot, and the others'
 * connections to it stay up, so it stays in the mesh and keeps answering). Applied any later, a
 * connection holder 2 opened to a neighbour on install is still kept alive when it first sends. Every other holder updates. Holder 2 reaches its group's turn, finds no
 * neighbour took its "down", and keeps its old version running; once its sends are let through
 * it switches in a later turn. A turn is 45 s and four groups take 3 min a cycle.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { isAppContainerRunning, refuseNewConnectionsTo } from '../framework/container.js';
import {
  installForRollout, rolloutComponent, markEvents, appEvents, untilUpdated, hasUpdated,
} from '../framework/update-rollout.js';
import { APP_NEIGHBOURS_RELEASE, appTurnsConfig, turnTimingOf } from '../framework/group-turns.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDERS = [1, 2, 3, 4];
const SILENT = 2;
const HEARD = HOLDERS.filter((i) => i !== SILENT);
const API_PORT = 16127;
const TURNS = appTurnsConfig({ quietMs: 15000 });
const TIMING = turnTimingOf(1, TURNS.fluxapps.appTurns);
const CYCLE_MS = HOLDERS.length * TIMING.turnMs;

describe('a holder no neighbour hears does not go down for an update', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eunheard${Date.now()}`;
  let app;
  let updated;
  let mark;
  const otherIps = () => HEARD.map((i) => env.clients[i].ip);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this, nodes: 5, release: APP_NEIGHBOURS_RELEASE, configOverrides: TURNS,
    });
    await bootAndPeer(env);
    await refuseNewConnectionsTo(env.clients[SILENT].container, otherIps(), API_PORT);
    app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2'],
    });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('updates every holder a neighbour hears', async function () {
    this.timeout(900000);
    updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    mark = markEvents(env, HOLDERS);
    await deliverApp(env, updated, HOLDERS);
    await untilUpdated(env, {
      appName, holders: HOLDERS, nodes: HEARD, hash: updated.hash, withinMs: 2 * CYCLE_MS + 180000,
    });
  });

  it('keeps the app running on the holder no neighbour hears, through its turn', async function () {
    this.timeout(2 * CYCLE_MS + 60000);
    const unheard = (e) => e.hash === updated.hash && !e.go && e.why === 'no neighbour took its down entry';
    await env.clients[SILENT].waitForEvent('update:turn', (d) => d?.name === appName && unheard(d), 2 * CYCLE_MS, { afterId: mark[SILENT] });
    expect(appEvents(env, SILENT, 'update:switching', appName, mark), 'the unheard holder switched').to.deep.equal([]);
    expect(hasUpdated(env, SILENT, appName, updated.hash), 'the unheard holder updated').to.equal(false);
    expect(await isAppContainerRunning(env.clients[SILENT].container, appName), 'the unheard holder runs the app').to.equal(true);
  });

  it('switches once its sends reach a neighbour again', async function () {
    this.timeout(2 * CYCLE_MS + 240000);
    await refuseNewConnectionsTo(env.clients[SILENT].container, otherIps(), API_PORT, { heal: true });
    await untilUpdated(env, {
      appName, holders: HOLDERS, nodes: [SILENT], hash: updated.hash, withinMs: 2 * CYCLE_MS + 180000,
    });
    const went = appEvents(env, SILENT, 'update:turn', appName, mark).find((e) => e.hash === updated.hash && e.go);
    expect(went, 'the holder went in a turn once heard').to.not.equal(undefined);
  });
});
