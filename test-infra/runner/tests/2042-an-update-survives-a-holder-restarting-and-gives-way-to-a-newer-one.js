// weight: heavy
/*
 * An update survives a holder restarting before its slot, and gives way to a newer update that
 * arrives before the holders still due to switch have switched.
 *
 * Four holders, one component, so a slot is 30 s and the halves' slots alternate from the update
 * block's chain timestamp.
 *
 * - Restart: once every holder has booked its slot, a holder of the half whose slot comes second
 *   is restarted before it switches. What it owes is derived again at boot: it prepares the update
 *   and switches in a slot of its half.
 * - A newer update: once the first half has begun switching to the first update, a second is
 *   stored. The second half switches once, to the second update; the first half switches again,
 *   to the second. Never every instance is down at once.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { waitFor } from '../framework/wait.js';
import {
  rolloutComponent, installForRollout, markEvents, appEvents, untilUpdated, slotOf,
} from '../framework/update-rollout.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDERS = [1, 2, 3, 4];
const ALL = [0, ...HOLDERS];
// Locations that outlive a holder's restart, so it comes back to the app it holds.
const LOCATION_TTL_S = 600;
const PREPARED_MS = 120000;
// A restart, then its half's next slot and the switch.
const AFTER_RESTART_MS = 300000;
// The newer update's two halves, a slot apart, and the switches.
const ROLLOUT_MS = 240000;

describe('an update survives a holder restarting and gives way to a newer one', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 5, configOverrides: { fluxapps: { locationTtlS: LOCATION_TTL_S } } });
    await bootAndPeer(env);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  // Delivers the update and waits until every holder has booked its slot. The first half is the
  // half whose earliest slot comes first.
  async function untilPrepared(appName, updated, mark) {
    await deliverApp(env, updated, HOLDERS);
    const readyOf = (i) => appEvents(env, i, 'update:ready', appName, mark).find((d) => d.hash === updated.hash);
    await waitFor(() => HOLDERS.every(readyOf), { timeout: PREPARED_MS, interval: 500, label: 'every holder prepares the update' });
    const halves = [0, 1].map((half) => HOLDERS.filter((i) => readyOf(i).half === half));
    expect(halves.map((half) => half.length), 'the holders in each half').to.deep.equal([2, 2]);
    const earliest = (half) => Math.min(...half.map((i) => readyOf(i).switchAt));
    const [firstHalf, secondHalf] = earliest(halves[0]) < earliest(halves[1]) ? halves : [halves[1], halves[0]];
    return { firstHalf, secondHalf, readyOf };
  }

  it('switches a holder restarted before its slot, in a slot of its own half', async function () {
    this.timeout(1200000);
    const appName = `e2erestart${stamp}`;
    const app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2'],
    });
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    const mark = markEvents(env, ALL);
    const { secondHalf } = await untilPrepared(appName, updated, mark);
    const [restarted] = secondHalf;

    expect(appEvents(env, restarted, 'update:switching', appName, mark), 'canary: the holder switched before its restart').to.deep.equal([]);
    await env.restartNode(restarted);
    const afterRestart = markEvents(env, [restarted]);
    await untilUpdated(env, {
      appName, holders: HOLDERS, hash: updated.hash, withinMs: AFTER_RESTART_MS,
    });

    const ready = appEvents(env, restarted, 'update:ready', appName, afterRestart).find((d) => d.hash === updated.hash);
    const switched = appEvents(env, restarted, 'update:switching', appName, afterRestart).find((d) => d.hash === updated.hash);
    expect(ready, 'the restarted holder prepared the update again after it started').to.not.equal(undefined);
    expect(switched, 'the restarted holder switched after it started').to.not.equal(undefined);
    const { slot } = slotOf(ready, switched);
    expect(slot % 2, 'it switched in a slot of its own half').to.equal(ready.half);
    expect(ready.switchAt - ready.readyAt, 'it waited past its half\'s first slot').to.be.below(2 * ready.gap);
    expect(ready.startsAt + slot * ready.gap, 'it switched in the slot it booked').to.equal(ready.switchAt);
  });

  it('switches the second half once, to a newer update stored before its slot, and never has every instance down', async function () {
    this.timeout(1200000);
    const appName = `e2enewer${stamp}`;
    const app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2', 'v3'],
    });
    const first = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    const mark = markEvents(env, ALL);
    const { firstHalf, secondHalf } = await untilPrepared(appName, first, mark);
    const switchingTo = (i, hash) => appEvents(env, i, 'update:switching', appName, mark).some((d) => d.hash === hash);
    await waitFor(() => firstHalf.every((i) => switchingTo(i, first.hash)), {
      timeout: PREPARED_MS, interval: 250, label: 'the first half begins switching to the first update',
    });

    const second = await buildSeedableUpdate(first, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v3'); });
    await deliverApp(env, second, HOLDERS);
    const downTogether = await untilUpdated(env, {
      appName, holders: HOLDERS, hash: second.hash, withinMs: ROLLOUT_MS,
    });

    expect(downTogether.map((at) => new Date(at).toISOString()), 'times at which no holder ran the app').to.deep.equal([]);
    const switchedTo = (i) => appEvents(env, i, 'update:switching', appName, mark).map((d) => d.hash);
    secondHalf.forEach((i) => expect(switchedTo(i), `second-half holder ${i} switched to the first update`).to.deep.equal([second.hash]));
    firstHalf.forEach((i) => expect(switchedTo(i), `first-half holder ${i}`).to.deep.equal([first.hash, second.hash]));
  });
});
