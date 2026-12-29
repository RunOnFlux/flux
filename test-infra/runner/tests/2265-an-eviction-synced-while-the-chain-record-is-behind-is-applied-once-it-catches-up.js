/*
 * An eviction a node hears of in a state sync is applied, also when the node cannot judge it yet.
 *
 * A node judges an eviction against its record of where the chain has moved each node, which its
 * explorer writes block by block. Its node list is fetched from fluxd apart from that, so the list
 * can be a block ahead of the record, and until the record is there a node that moved cannot be
 * told from one that left. A sync tells of an eviction once.
 *
 * The joiner's explorer is held before a block, and the list fetch it put off at the block before
 * reads the chain with that block. The joiner then syncs from peers that hold two evictions: one
 * made after its node's last report, and one made before.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { dbClient } from '../framework/db-client.js';
import { apprunningEvent, evictedEvent, socketAddr } from '../framework/state-events.js';
import { startTicker, stopTicker } from '../framework/daemon-control.js';
import { bootAndPeer, holdRecordBehindList } from '../framework/reconciler-suite.js';
import { waitFor, waitForDaemonReady, waitForConfirmed } from '../framework/wait.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const RUNNING = [0, 1, 2, 3, 4];
const JOINER = 5;
// 1-based, as the event builders and dbClient take them.
const EVICTED_NODE = 3;
const RETURNED_NODE = 4;

describe('an eviction synced while the chain record is behind is applied once it catches up', function () {
  let env;
  let joiner;
  let release;
  let evictedAt;
  dumpLogsOnFailure(() => env);

  const rowsOf = async (nodeNum) => (await dbClient(JOINER + 1).getAppLocationsByIp(socketAddr(nodeNum))).map((row) => row.name);
  const evictionsOf = (nodeNum) => dbClient(JOINER + 1).getAppStateEvents({ ip: socketAddr(nodeNum), type: 'evicted' });

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 6,
      deferredNodes: 1,
      tickerAutostart: false,
      // The peers the joiner asks have to be able to answer a state sync.
      syncedNodes: RUNNING,
      configOverrides: { fluxapps: PRODUCTION_LOCATION_EXPIRIES },
    });
    await bootAndPeer(env);

    // Booted apart from its peers, so its first sync comes after the hold.
    await env.holdOutPendingNode(JOINER, RUNNING);
    joiner = await env.startNode(JOINER);
    await waitForDaemonReady(joiner);
    await waitForConfirmed(joiner, true, 30000);
    release = await holdRecordBehindList(joiner);

    const now = Date.now();
    evictedAt = now - 60_000;
    const events = [
      await apprunningEvent({ nodeNum: EVICTED_NODE, apps: ['evictedapp'], broadcastedAt: now - 120_000 }),
      evictedEvent({ nodeNum: EVICTED_NODE, createdAt: evictedAt }),
      evictedEvent({ nodeNum: RETURNED_NODE, createdAt: now - 120_000 }),
      await apprunningEvent({ nodeNum: RETURNED_NODE, apps: ['returnedapp'], broadcastedAt: now - 60_000 }),
    ];
    await Promise.all(RUNNING.map((i) => dbClient(i + 1).seedAppStateEvents(events.map((event) => ({ ...event })))));

    const beforeSync = joiner.getLastEventId();
    await env.healPartition([JOINER], RUNNING);
    await env.startDiscovery([JOINER]);
    await joiner.waitForEvent('ephemeralSync:peerComplete', (d) => d.syncType === 'apprunning', 120000, { afterId: beforeSync });
  });

  afterEach(async function () {
    // The last case releases it; a case that fails must not leave it to the teardown.
    if (this.currentTest.state === 'failed') await release?.().catch(() => {});
  });

  afterTeardown(async function () {
    await startTicker().catch(() => {});
    await env?.teardown();
  });

  it('judges no eviction while the record is behind the node list', async function () {
    this.timeout(30000);
    expect(await rowsOf(EVICTED_NODE), 'the rows of the evicted node').to.deep.equal(['evictedapp']);
    expect(await evictionsOf(EVICTED_NODE), 'evictions recorded of it').to.have.length(0);
  });

  it('applies them once the explorer records the block', async function () {
    this.timeout(120000);
    await stopTicker();
    await release();
    await waitFor(async () => (await evictionsOf(EVICTED_NODE)).length === 1 && (await evictionsOf(RETURNED_NODE)).length === 1, {
      timeout: 60000, interval: 500, label: 'the joiner records both evictions',
    });
    await waitFor(async () => (await rowsOf(EVICTED_NODE)).length === 0, {
      timeout: 30000, interval: 500, label: 'the rows of the evicted node are gone',
    });

    const [eviction] = await evictionsOf(EVICTED_NODE);
    expect(eviction.createdAt.getTime(), 'when the eviction was made').to.equal(evictedAt);
    expect(await rowsOf(RETURNED_NODE), 'the rows of the node that came back after its eviction').to.deep.equal(['returnedapp']);
  });
});
