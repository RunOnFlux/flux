// weight: heavy
/*
 * At most a minority of a quorum app's holders are down at once, and a holder stuck down counts:
 * of a three-instance app's holders whose description carries `quorum:true`, while one is stuck down for an update the other two keep the app
 * running, and they update once it is back.
 *
 * The fleet is the network whose floor is the release that brings app neighbours (`release`),
 * with production's location expiries: a holder that is down keeps its location as long as a real
 * one does, so it stays a listed holder throughout.
 * Three holders of a one-component app make three groups of one; the cap is max(1, floor(2 / 2))
 * = 1. The first holder to go down for the update has its FluxOS killed and held as it goes, and
 * its app stopped: its "down" stands in every table and no "up" follows. Past its window the
 * budget no longer counts it, so what holds the others is the cap, which each says when it
 * refuses. Held for two cycles and a turn, then let back. A turn is 45 s; three groups take 135 s
 * a cycle. Whether each holder runs the app is sampled every 500 ms throughout.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import {
  isAppContainerRunning, crashFluxos, releaseFluxos, stopAppContainer,
} from '../framework/container.js';
import {
  installForRollout, rolloutComponent, markEvents, appEvents, hasUpdated, ROLLOUT_BLOCK_MS,
} from '../framework/update-rollout.js';
import { mineFleetBlock } from '../framework/fleet-chain.js';
import { APP_NEIGHBOURS_RELEASE, appTurnsConfig, turnTimingOf } from '../framework/group-turns.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDERS = [1, 2, 3];
const TURNS = appTurnsConfig({ quietMs: 15000 });
const FLEET_CONFIG = { fluxapps: { ...TURNS.fluxapps, ...PRODUCTION_LOCATION_EXPIRIES } };
const TIMING = turnTimingOf(1, TURNS.fluxapps.appTurns);
const CYCLE_MS = HOLDERS.length * TIMING.turnMs;
const HOLD_MS = 2 * CYCLE_MS + TIMING.turnMs;
const CAP_REFUSAL = 'the cap on holders down is reached';

describe('a holder stuck down holds the other holders of a three-instance app up', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2estuck${Date.now()}`;
  let app;
  let updated;
  let mark;
  let stuck;
  let others;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, release: APP_NEIGHBOURS_RELEASE, configOverrides: FLEET_CONFIG,
    });
    await bootAndPeer(env);
    app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2'], description: 'a quorum app, quorum:true',
    });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  const wentFor = (i) => appEvents(env, i, 'update:turn', appName, mark).some((e) => e.hash === updated.hash && e.go);

  it('keeps the other two holders running while the first to go is stuck down', async function () {
    this.timeout(CYCLE_MS + HOLD_MS + 240000);
    updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    mark = markEvents(env, HOLDERS);
    await deliverApp(env, updated, HOLDERS);
    let minedAt = Date.now();
    await waitFor(async () => {
      stuck = HOLDERS.find(wentFor);
      if (stuck !== undefined) return true;
      if (Date.now() - minedAt >= ROLLOUT_BLOCK_MS) {
        await mineFleetBlock(env, { label: `while ${appName} rolls out` });
        minedAt = Date.now();
      }
      return false;
    }, { timeout: CYCLE_MS + 180000, interval: 250, label: 'a holder goes down for the update' });
    await crashFluxos(env.clients[stuck].container, { hold: true });
    await stopAppContainer(env.clients[stuck].container, appName, rolloutComponent(appName, 'v1').name).catch(() => {});
    others = HOLDERS.filter((i) => i !== stuck);

    const until = Date.now() + HOLD_MS;
    const downAt = [];
    minedAt = Date.now();
    await waitFor(async () => {
      const running = await Promise.all(others.map((i) => isAppContainerRunning(env.clients[i].container, appName)));
      if (running.some((r) => !r)) downAt.push({ at: Date.now(), running });
      if (Date.now() - minedAt >= ROLLOUT_BLOCK_MS) {
        await mineFleetBlock(env, { indices: [0, ...others], label: `while ${stuck} is stuck` });
        minedAt = Date.now();
      }
      return Date.now() >= until;
    }, { timeout: HOLD_MS + 60000, interval: 500, label: `holding while ${stuck} is stuck` });
    expect(downAt, `moments holders ${others} did not run the app while ${stuck} was stuck`).to.deep.equal([]);
    expect(others.filter(wentFor), 'holders that went down beside the stuck one').to.deep.equal([]);
  });

  it('says the cap is what held each of them', function () {
    others.forEach((i) => {
      const refusals = appEvents(env, i, 'update:turn', appName, mark).filter((e) => e.hash === updated.hash && !e.go).map((e) => e.why);
      expect(refusals, `holder ${i}'s refusals`).to.include(CAP_REFUSAL);
    });
  });

  it('updates every holder, one down at a time, once the stuck holder is back', async function () {
    this.timeout(3 * CYCLE_MS + 360000);
    await releaseFluxos(env.clients[stuck].container);
    let mostDown = 0;
    let minedAt = Date.now();
    await waitFor(async () => {
      const running = await Promise.all(HOLDERS.map((i) => isAppContainerRunning(env.clients[i].container, appName)));
      mostDown = Math.max(mostDown, running.filter((r) => !r).length);
      if (HOLDERS.every((i) => hasUpdated(env, i, appName, updated.hash))) return true;
      if (Date.now() - minedAt >= ROLLOUT_BLOCK_MS) {
        await mineFleetBlock(env, { label: `while ${appName} rolls out` });
        minedAt = Date.now();
      }
      return false;
    }, { timeout: 3 * CYCLE_MS + 180000, interval: 500, label: `${appName} updated on every holder` });
    expect(mostDown, 'most holders down at once').to.be.at.most(1);
  });
});
