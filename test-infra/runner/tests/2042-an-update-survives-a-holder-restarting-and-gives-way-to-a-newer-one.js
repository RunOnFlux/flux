// weight: heavy
/*
 * An update survives a holder restarting before its slot, and gives way to a newer update that
 * arrives before the holders still due to switch have switched.
 *
 * Four holders, one component, so the two halves switch a block apart. Blocks are mined one at a
 * time, so a step can be taken between the first half's switch and the second half's slot.
 *
 * - Restart: once the first half runs the update, a holder of the second half is restarted. What
 *   it owes is derived again at boot: it prepares the update and switches in a slot of its half.
 * - A newer update: once the first half runs the first update, a second is stored. The second
 *   half switches once, to the second update; the first half switches again, to the second.
 *   Never every instance is down at once.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { driveFleetUntil } from '../framework/fleet-chain.js';
import {
  rolloutComponent, installForRollout, markEvents, appEvents, installedHash, driveUntilInstalled,
} from '../framework/update-rollout.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDERS = [1, 2, 3, 4];
const ALL = [0, ...HOLDERS];

describe('an update survives a holder restarting and gives way to a newer one', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 5 });
    await bootAndPeer(env);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  // Delivers the update and mines until every holder has prepared it, then until the half whose
  // slot comes first runs it.
  async function untilFirstHalfRuns(appName, updated, mark) {
    await deliverApp(env, updated, HOLDERS);
    await driveFleetUntil(env, async () => HOLDERS.every((i) => appEvents(env, i, 'update:ready', appName, mark).some((d) => d.hash === updated.hash)), {
      blocks: 4, label: 'every holder prepares the update',
    });
    const readyOf = (i) => appEvents(env, i, 'update:ready', appName, mark).find((d) => d.hash === updated.hash);
    const firstSlot = Math.min(...HOLDERS.map((i) => readyOf(i).switchAt));
    const firstHalf = HOLDERS.filter((i) => readyOf(i).switchAt === firstSlot);
    const secondHalf = HOLDERS.filter((i) => readyOf(i).switchAt !== firstSlot);
    expect([firstHalf.length, secondHalf.length], 'the holders in each half').to.deep.equal([2, 2]);
    await driveFleetUntil(env, async () => (await Promise.all(firstHalf.map((i) => installedHash(i, appName)))).every((h) => h === updated.hash), {
      blocks: 4, label: 'the first half runs the update',
    });
    expect(await Promise.all(secondHalf.map((i) => installedHash(i, appName))), 'canary: the second half had not switched yet').to.not.include(updated.hash);
    return { firstHalf, secondHalf };
  }

  it('switches a holder restarted before its slot, in a slot of its own half', async function () {
    this.timeout(1200000);
    const appName = `e2erestart${stamp}`;
    const app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2'],
    });
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    const mark = markEvents(env, ALL);
    const { secondHalf } = await untilFirstHalfRuns(appName, updated, mark);
    const [restarted] = secondHalf;

    await env.restartNode(restarted);
    const afterRestart = markEvents(env, [restarted]);
    await driveUntilInstalled(env, {
      appName, holders: HOLDERS, hash: updated.hash, blocks: 30,
    });

    const ready = appEvents(env, restarted, 'update:ready', appName, afterRestart).find((d) => d.hash === updated.hash);
    const switched = appEvents(env, restarted, 'update:switching', appName, afterRestart).find((d) => d.hash === updated.hash);
    expect(ready, 'the restarted holder prepared the update again after it started').to.not.equal(undefined);
    expect(switched, 'the restarted holder switched after it started').to.not.equal(undefined);
    expect((switched.height - ready.height) % (2 * ready.gap), 'it switched in a slot of its own half').to.equal(ready.half * ready.gap);
    expect(switched.height - ready.readyAt, 'it waited past its half\'s first slot').to.be.below(2 * ready.gap);
  });

  it('switches the second half once, to a newer update stored before its slot, and never has every instance down', async function () {
    this.timeout(1200000);
    const appName = `e2enewer${stamp}`;
    const app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2', 'v3'],
    });
    const first = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    const mark = markEvents(env, ALL);
    const { firstHalf, secondHalf } = await untilFirstHalfRuns(appName, first, mark);

    const second = await buildSeedableUpdate(first, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v3'); });
    await deliverApp(env, second, HOLDERS);
    const downTogether = await driveUntilInstalled(env, {
      appName, holders: HOLDERS, hash: second.hash, blocks: 12,
    });

    expect(downTogether, 'blocks at which no holder ran the app').to.deep.equal([]);
    const switchedTo = (i) => appEvents(env, i, 'update:switching', appName, mark).map((d) => d.hash);
    secondHalf.forEach((i) => expect(switchedTo(i), `second-half holder ${i} switched to the first update`).to.deep.equal([second.hash]));
    firstHalf.forEach((i) => expect(switchedTo(i), `first-half holder ${i}`).to.deep.equal([first.hash, second.hash]));
  });
});
