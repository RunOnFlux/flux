// weight: heavy
/*
 * A holder of an app whose description carries `waitHealthy:true` tells the other holders it is
 * up only once its components pass their Docker health checks, so the next holder does not go down
 * while it is still starting: through an update, never more than one holder out of service.
 *
 * The fleet is the network whose floor is the release that brings app neighbours (`release`), on
 * one harness clock.
 * Three holders of a one-component app make three groups of one. Both images declare a HEALTHCHECK
 * that passes 28 s after the container starts (test-app HEALTHY_AFTER_MS). A turn is 45 s: an open
 * part of 30 s with its late-start point 20 s in, then a quiet part. A holder's down counts until
 * the next turn's late-start point, 65 s after its own turn began; one that went as late as the end
 * of its open part is healthy within it. The update is delivered 18 s into a turn, so the first
 * holder goes no earlier than that, and each later one, refused at its turn's start, at its
 * late-start point: each is still starting when the next turn opens. Told "up" at its start, the
 * next holder would go then beside it; told "up" once healthy, the next holder is refused and goes
 * at its own late-start point. Out of service is a container not running or not
 * healthy, sampled every 500 ms through the update.
 *
 * Out of reach: a health check slower than a holder's window. Past its window a holder holds
 * nobody unless the app also keeps a quorum (2073).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { appContainerHealth } from '../framework/container.js';
import {
  installForRollout, rolloutComponent, markEvents, appEvents, untilUpdated,
} from '../framework/update-rollout.js';
import {
  APP_NEIGHBOURS_RELEASE, appTurnsConfig, turnTimingOf, groupSchedule,
} from '../framework/group-turns.js';
import { waitFor } from '../framework/wait.js';
import { advanceHarnessClock, harnessNow } from '../framework/harness-clock.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDERS = [1, 2, 3];
const TURNS = appTurnsConfig({ quietMs: 15000 });
const TIMING = turnTimingOf(1, TURNS.fluxapps.appTurns);
const CYCLE_MS = HOLDERS.length * TIMING.turnMs;
const HEALTHY_AFTER_MS = 28000;
// How long docker takes from a holder's switch to its new container running, at most.
const START_MS = 5000;
const OPEN_MS = TIMING.turnMs - TIMING.quietMs;
// How far into a turn the update is delivered: no holder goes earlier in a turn than this.
const DELIVERED_AT_MS = 18000;
const COMPONENT = 'web';

describe('a holder of an app that waits for health is up only once its health check passes', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2ehealthy${Date.now()}`;
  const component = (tag) => rolloutComponent(appName, tag, { environmentParameters: [`HEALTHY_AFTER_MS=${HEALTHY_AFTER_MS}`] });
  const healthOf = () => Promise.all(HOLDERS.map((i) => appContainerHealth(env.clients[i].container, appName, COMPONENT)));
  let app;
  let updated;
  let mark;
  let mostOut = 0;

  before(async function () {
    this.timeout(900000);
    expect(Math.min(TIMING.lateMs, DELIVERED_AT_MS) + HEALTHY_AFTER_MS, 'each holder is still starting when the next turn opens')
      .to.be.above(TIMING.turnMs);
    expect(DELIVERED_AT_MS, 'the update lands in a turn\'s open part').to.be.below(OPEN_MS);
    expect(OPEN_MS + START_MS + HEALTHY_AFTER_MS, 'a holder that went at the end of its open part is healthy within its window')
      .to.be.below(TIMING.turnMs + TIMING.lateMs);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, release: APP_NEIGHBOURS_RELEASE, configOverrides: TURNS, harnessClock: true,
    });
    await bootAndPeer(env);
    app = await installForRollout(env, {
      appName,
      holders: HOLDERS,
      compose: [component('v1')],
      tags: ['v1', 'v2'],
      description: 'an app whose holders wait for health, waitHealthy:true',
      healthcheck: { intervalMs: 1000 },
    });
    await waitFor(async () => (await healthOf()).every((health) => health === 'healthy'), {
      timeout: HEALTHY_AFTER_MS + 60000, interval: 1000, label: 'every holder healthy before the update',
    });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('updates every holder within three cycles of turns', async function () {
    this.timeout(3 * CYCLE_MS + 300000);
    updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = component('v2'); });
    mark = markEvents(env, HOLDERS);
    let settled = false;
    const sampling = waitFor(async () => {
      const health = await healthOf();
      mostOut = Math.max(mostOut, health.filter((h) => h !== 'healthy').length);
      return settled;
    }, { timeout: 3 * CYCLE_MS + 300000, interval: 500, label: 'each holder\'s health through the update' });
    const turn = groupSchedule.turnAt(harnessNow(), HOLDERS.length, TIMING);
    const target = turn.startsAt + DELIVERED_AT_MS > harnessNow() ? turn.startsAt + DELIVERED_AT_MS : turn.endsAt + DELIVERED_AT_MS;
    await advanceHarnessClock(Math.ceil((target - harnessNow()) / 1000), { nodes: env.clients });
    await deliverApp(env, updated, HOLDERS);
    await untilUpdated(env, {
      appName, holders: HOLDERS, hash: updated.hash, withinMs: 3 * CYCLE_MS + 180000,
    });
    await waitFor(async () => (await healthOf()).every((health) => health === 'healthy'), {
      timeout: HEALTHY_AFTER_MS + 60000, interval: 1000, label: 'every holder healthy after the update',
    });
    settled = true;
    await sampling;
  });

  it('refuses a holder whose turn opens while the one before is still starting', function () {
    const refused = HOLDERS.flatMap((i) => appEvents(env, i, 'update:turn', appName, mark))
      .filter((e) => e.hash === updated.hash && !e.go && e.why === 'the budget is spent');
    expect(refused, 'refusals while a holder before was still down').to.not.deep.equal([]);
  });

  it('never has more than one holder out of service at once', function () {
    expect(mostOut, 'most holders not running or not healthy at once').to.be.at.most(1);
  });
});
