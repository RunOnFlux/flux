// weight: heavy
/*
 * An update survives a holder restarting before its slot, and gives way to a newer update that
 * arrives before the holders still due to switch have switched.
 *
 * Four holders, one component: four groups of one, so a slot is 30 s and the groups' slots come
 * in turn from the update block's chain timestamp.
 *
 * - Restart: once every holder has booked its slot, the holder whose slot comes last is restarted
 *   before it switches. What it owes is derived again at boot: it prepares the update and switches
 *   in a slot of its group.
 * - A newer update: once the first group has begun switching to the first update, a second is
 *   stored. Every later group switches once, to the second update; the first group switches again,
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
// A restart, then its group's next slot and the switch.
const AFTER_RESTART_MS = 360000;
// The newer update's groups, a slot apart, and the switches.
const ROLLOUT_MS = 300000;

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

  // Delivers the update and waits until every holder has booked its slot. The holders come in
  // the order their slots do: four groups of one.
  async function untilPrepared(appName, updated, mark) {
    await deliverApp(env, updated, HOLDERS);
    const readyOf = (i) => appEvents(env, i, 'update:ready', appName, mark).find((d) => d.hash === updated.hash);
    await waitFor(() => HOLDERS.every(readyOf), { timeout: PREPARED_MS, interval: 500, label: 'every holder prepares the update' });
    expect(HOLDERS.map((i) => readyOf(i).groups), 'the groups each holder counts').to.deep.equal(HOLDERS.map(() => HOLDERS.length));
    expect(new Set(HOLDERS.map((i) => readyOf(i).group)).size, 'a group of its own for each holder').to.equal(HOLDERS.length);
    const inOrder = [...HOLDERS].sort((a, b) => readyOf(a).switchAt - readyOf(b).switchAt);
    return { first: inOrder[0], later: inOrder.slice(1), readyOf };
  }

  it('switches a holder restarted before its slot, in a slot of its own group', async function () {
    this.timeout(1200000);
    const appName = `e2erestart${stamp}`;
    const app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2'],
    });
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    const mark = markEvents(env, ALL);
    const { later } = await untilPrepared(appName, updated, mark);
    const restarted = later[later.length - 1];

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
    expect(slot % ready.groups, 'it switched in a slot of its own group').to.equal(ready.group);
    expect(ready.switchAt - ready.readyAt, 'it waited past its group\'s first slot').to.be.below(ready.groups * ready.gap);
    expect(ready.startsAt + slot * ready.gap, 'it switched in the slot it booked').to.equal(ready.switchAt);
  });

  it('switches every later group once, to a newer update stored before its slot, and never has every instance down', async function () {
    this.timeout(1200000);
    const appName = `e2enewer${stamp}`;
    const app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2', 'v3'],
    });
    const first = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    const mark = markEvents(env, ALL);
    const { first: firstHolder, later } = await untilPrepared(appName, first, mark);
    const switchingTo = (i, hash) => appEvents(env, i, 'update:switching', appName, mark).some((d) => d.hash === hash);
    await waitFor(() => switchingTo(firstHolder, first.hash), {
      timeout: PREPARED_MS, interval: 250, label: 'the first group begins switching to the first update',
    });

    const second = await buildSeedableUpdate(first, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v3'); });
    await deliverApp(env, second, HOLDERS);
    const downTogether = await untilUpdated(env, {
      appName, holders: HOLDERS, hash: second.hash, withinMs: ROLLOUT_MS,
    });

    expect(downTogether.map((at) => new Date(at).toISOString()), 'times at which no holder ran the app').to.deep.equal([]);
    const switchedTo = (i) => appEvents(env, i, 'update:switching', appName, mark).map((d) => d.hash);
    later.forEach((i) => expect(switchedTo(i), `later holder ${i} switched to the first update`).to.deep.equal([second.hash]));
    expect(switchedTo(firstHolder), `first holder ${firstHolder}`).to.deep.equal([first.hash, second.hash]);
  });
});
