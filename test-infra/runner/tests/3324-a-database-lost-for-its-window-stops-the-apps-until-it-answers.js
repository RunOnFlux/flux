/*
 * A node whose database does not answer for database.lossConfirmMs stops its apps,
 * and runs them again once the database answers. The database is lost on the first
 * call it does not answer, and from FluxOS's start until it first answers; back on the
 * first command it answers. Answering again within the window, it stops nothing.
 *
 * The fleet shares one mongod, made to hold every command (mongo-control) while it
 * goes on answering the driver's heartbeats, so a call fails only when its bound
 * (callTimeoutMs, 10 s here) runs out. lossConfirmMs is 30 s here: the database is
 * lost about 10 s into a hold, and the apps stopped about 30 s after that. A hold
 * shorter than the window takes nothing down (3301).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, seedSimpleApp } from '../framework/reconciler-suite.js';
import { holdCommands, releaseCommands } from '../framework/mongo-control.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { assertNoEvent, waitForUp, waitForDown } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const CALL_TIMEOUT_MS = 10 * 1000;
const MAINTENANCE_CALL_TIMEOUT_MS = 20 * 1000;
const LOSS_CONFIRM_MS = 30 * 1000;
// A call held from the start of a hold fails within its bound and the retry of a read.
const LOST_WITHIN_MS = 3 * CALL_TIMEOUT_MS + 15000;
// The hold mongod applies: longer than any case holds for, so each case releases it.
const HOLD_MS = 10 * 60 * 1000;

describe('a database lost for its window stops the apps until it answers', function () {
  let env;
  let held = false;
  dumpLogsOnFailure(() => env);
  const appName = `e2edbloss${Date.now()}`;
  let holder;

  async function hold() {
    await holdCommands(HOLD_MS);
    held = true;
  }
  async function release() {
    await releaseCommands();
    held = false;
  }

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      configOverrides: {
        database: {
          callTimeoutMs: CALL_TIMEOUT_MS,
          maintenanceCallTimeoutMs: MAINTENANCE_CALL_TIMEOUT_MS,
          lossConfirmMs: LOSS_CONFIRM_MS,
        },
      },
    });
    await bootAndPeer(env);
    const { index } = await seedSimpleApp(env, appName);
    holder = env.clients[index];
    await waitForUp(holder, appName, 'the app is up');
  });

  afterTeardown(async function () {
    if (held) await releaseCommands().catch(() => {});
    await env?.teardown();
  });

  it('stops nothing when the database answers within lossConfirmMs', async function () {
    this.timeout(LOST_WITHIN_MS + LOSS_CONFIRM_MS + 120000);
    const mark = holder.getLastEventId();

    await hold();
    try {
      await holder.waitForEvent('database:lost', () => true, LOST_WITHIN_MS, { afterId: mark });
    } finally {
      await release();
    }

    const back = await holder.waitForEvent('database:back', () => true, 60000, { afterId: mark });
    expect(back.data.appsStopped, 'the apps were stopped').to.equal(false);
    await assertNoEvent(holder, 'database:lossConfirmed', () => true, LOSS_CONFIRM_MS + 15000, { afterId: mark });
    await waitForUp(holder, appName, 'the app runs');
  });

  it('stops its apps once the database has not answered for lossConfirmMs, and runs them again once it answers', async function () {
    this.timeout(LOST_WITHIN_MS + LOSS_CONFIRM_MS + 300000);
    const mark = holder.getLastEventId();

    await hold();
    try {
      const lost = await holder.waitForEvent('database:lost', () => true, LOST_WITHIN_MS, { afterId: mark });
      const lostAt = Date.now();
      await holder.waitForEvent('database:lossConfirmed', () => true, LOSS_CONFIRM_MS + 30000, { afterId: lost.id });
      expect(Date.now() - lostAt, 'stopped before lossConfirmMs had passed').to.be.at.least(LOSS_CONFIRM_MS - 3000);
      await waitForDown(holder, appName, 'the app is stopped', { timeout: 60000 });
    } finally {
      await release();
    }

    const back = await holder.waitForEvent('database:back', () => true, 60000, { afterId: mark });
    expect(back.data.appsStopped, 'the apps were stopped').to.equal(true);
    await waitForUp(holder, appName, 'the app runs again', { timeout: 180000 });
  });

  it('stops its apps when the database does not answer from FluxOS\'s start, and runs them once it answers', async function () {
    this.timeout(LOST_WITHIN_MS + LOSS_CONFIRM_MS + 420000);
    const mark = holder.getLastEventId();
    await crashFluxos(holder.container, { hold: true });

    await hold();
    try {
      await releaseFluxos(holder.container, { readyTimeoutMs: 180000 });
      await holder.waitForEvent('database:lossConfirmed', () => true, LOST_WITHIN_MS + LOSS_CONFIRM_MS + 60000, { afterId: mark });
      await waitForDown(holder, appName, 'the app is stopped', { timeout: 60000 });
    } finally {
      await release();
    }

    await holder.waitForEvent('database:back', (d) => d.appsStopped === true, 120000, { afterId: mark });
    await waitForUp(holder, appName, 'the app runs again', { timeout: 240000 });
  });
});
