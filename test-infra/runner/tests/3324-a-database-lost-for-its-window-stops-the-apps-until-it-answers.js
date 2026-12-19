/*
 * A node whose local database does not answer for the absence grace (absenceGraceS)
 * stops its apps, and runs them again once the database answers and the app database
 * is current: synced, and holding every app message the node took. The localDatabase gate closes on the first call the database does
 * not answer, and is closed from FluxOS's start until it first answers; it opens on
 * the first command answered. Answering again within the grace, it stops nothing.
 * Restarted with the database not answering, boot removes nothing. Stopping its apps,
 * the node withdraws its announcements (fluxnodesigterm), and its peers take the
 * withdrawal once their own database answers; running them again, it announces them at
 * once, renewing the records the withdrawal shortened.
 *
 * The fleet shares one mongod, made to hold every command (mongo-control) while it
 * goes on answering the driver's heartbeats, so a call fails only when its bound
 * (callTimeoutMs, 10 s here) runs out. absenceGraceS is 30 s in the fleet: the gate
 * closes about 10 s into a hold, and the apps are stopped about 30 s after that. A hold
 * shorter than the window takes nothing down (3301).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, seedSimpleApp } from '../framework/reconciler-suite.js';
import { holdCommands, releaseCommands } from '../framework/mongo-control.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import {
  assertNoEvent, waitFor, waitForUp, waitForDown,
} from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const CALL_TIMEOUT_MS = 10 * 1000;
const MAINTENANCE_CALL_TIMEOUT_MS = 20 * 1000;
// test-infra/config/shared.js fluxapps.absenceGraceS.
const LOSS_CONFIRM_MS = 30 * 1000;
const LOCATION_TTL_S = 300;
// Where a gate's grace has run out and it has not yet confirmed its loss (fluxEventBus).
const GRACE_RAN_OUT = 'gate:beforeLossConfirmed';
// A call held from the start of a hold fails within its bound and the retry of a read.
const LOST_WITHIN_MS = 3 * CALL_TIMEOUT_MS + 15000;
// An address without its port.
const bare = (address) => String(address).split(':')[0];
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
        },
        // A record outlives the loss, as it does in production (125 minutes against
        // the 7-minute grace): the node announces nothing while its database is lost.
        fluxapps: { locationTtlS: LOCATION_TTL_S },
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

  // The app database current now: synced, and holding every app message the node took.
  const appDatabaseCurrent = (timeout) => waitFor(async () => (await holder.getTestState('orchestrator'))?.appDatabase === true, {
    timeout, interval: 2000, label: 'the app database is current',
  });

  // The grace's confirmation is held from before the hold until the database answers,
  // so a release that takes longer than the grace still lands inside it.
  it('stops nothing when the database answers within the absence grace', async function () {
    this.timeout(LOST_WITHIN_MS + LOSS_CONFIRM_MS + 120000);
    const mark = holder.getLastEventId();

    await holder.holdCheckpoint(GRACE_RAN_OUT, 'localDatabase');
    try {
      await hold();
      try {
        await holder.waitForEvent('localDatabase:lost', () => true, LOST_WITHIN_MS, { afterId: mark });
      } finally {
        await release();
      }
      await holder.waitForEvent('localDatabase:back', () => true, 60000, { afterId: mark });
    } finally {
      await holder.releaseCheckpoint(GRACE_RAN_OUT, 'localDatabase');
    }

    await assertNoEvent(holder, 'localDatabase:lossConfirmed', () => true, 5000, { afterId: mark });
    await waitForUp(holder, appName, 'the app runs');
  });

  it('stops its apps once the database has not answered for the absence grace, and runs them again once the app database is current', async function () {
    this.timeout(LOST_WITHIN_MS + LOSS_CONFIRM_MS + 300000);
    const mark = holder.getLastEventId();
    const peers = env.clients.filter((client) => client !== holder);
    const peerMarks = peers.map((peer) => peer.getLastEventId());

    await hold();
    try {
      const lost = await holder.waitForEvent('localDatabase:lost', () => true, LOST_WITHIN_MS, { afterId: mark });
      const lostAt = Date.now();
      await holder.waitForEvent('localDatabase:lossConfirmed', () => true, LOSS_CONFIRM_MS + 30000, { afterId: lost.id });
      expect(Date.now() - lostAt, 'stopped before the absence grace had passed').to.be.at.least(LOSS_CONFIRM_MS - 3000);
      await waitForDown(holder, appName, 'the app is stopped', { timeout: 60000 });
    } finally {
      await release();
    }

    const back = await holder.waitForEvent('localDatabase:back', () => true, 60000, { afterId: mark });
    // Every node's database is the one held, so a peer takes the withdrawal once its
    // own answers (heldAppMessages).
    await Promise.any(peers.map((peer, i) => peer.waitForEvent(
      'network:sigterm',
      (d) => bare(d.ip) === holder.ip,
      120000,
      { afterId: peerMarks[i] },
    ))).catch(() => expect.fail('no peer took the node\'s withdrawal of its announcements'));
    await appDatabaseCurrent(180000);
    await waitForUp(holder, appName, 'the app runs again', { timeout: 180000 });
    // The withdrawal shortened the app's records to the absence grace: the node renews
    // them by announcing at once, not at its next cycle.
    await holder.waitForEvent('app:running', (d) => (d.apps ?? []).some((a) => a.name === appName), LOSS_CONFIRM_MS, { afterId: back.id });
  });

  it('stops its apps when the database does not answer from FluxOS\'s start, and runs them once it answers', async function () {
    this.timeout(LOST_WITHIN_MS + LOSS_CONFIRM_MS + 420000);
    const mark = holder.getLastEventId();
    await crashFluxos(holder.container, { hold: true });

    await hold();
    try {
      await releaseFluxos(holder.container, { readyTimeoutMs: 180000 });
      await holder.waitForEvent('localDatabase:lossConfirmed', () => true, LOST_WITHIN_MS + LOSS_CONFIRM_MS + 60000, { afterId: mark });
      await waitForDown(holder, appName, 'the app is stopped', { timeout: 60000 });
    } finally {
      await release();
    }

    await holder.waitForEvent('localDatabase:back', () => true, 120000, { afterId: mark });
    await appDatabaseCurrent(240000);
    await waitForUp(holder, appName, 'the app runs again', { timeout: 240000 });
  });
});
