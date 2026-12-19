import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  waitForDaemonReady, waitForConfirmed, waitForBlockProcessed,
  waitForExplorerReady, waitForOrchestratorStarted, waitForOrchestratorState,
  waitForPeerThreshold, waitForPeersBelowThreshold,
  waitForSpawnerPaused, waitFor,
} from '../framework/wait.js';
import {
  advanceBlock, startTicker, stopTicker,
  enableRpcFailure, disableAllRpcFailure, clearAllNodeStatus, setDecidedAddress, getJournal,
} from '../framework/daemon-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

async function bootToReady(env) {
  await Promise.all(env.clients.map((c) => waitForDaemonReady(c)));
  await Promise.all(env.clients.map((c) => waitForConfirmed(c, true, 30000)));
  await waitForExplorerReady(env.clients[0]);
  await waitForOrchestratorStarted(env.clients[0]);
  await advanceBlock();
  await waitForBlockProcessed(env.clients[0], () => true, 20000);
  await env.startDiscovery();
  await waitForPeerThreshold(env.clients[0], 120000);
  await startTicker();
  await waitForOrchestratorState(env.clients[0], 'READY', 120000);
  await stopTicker();
}

// FluxOS serves a fluxd answer from its cache for this long (cacheManager's
// daemonGenericCache ttl). An address read inside it gets fluxd's last answer, so
// the peers return only once it has run out, and the read they cause asks the
// silent fluxd; the journal shows it did.
const FLUXD_ANSWER_CACHED_MS = 20000;

// The node's address comes from FluxBench's benchmarks where fluxd decides none, and
// from fluxd where it decides one; fluxd silent says nothing about it either way.
[
  { source: 'FluxBench', decides: false },
  { source: 'fluxd', decides: true },
].forEach(({ source, decides }) => describe(`Compound failures: peer loss + daemon failure during READY, the address from ${source}`, function () {
  let env;
  let address;
  let silentFrom;
  let silentMark;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(300000);
    env = await createTestEnv({ hookCtx: this, nodes: 5, tickerAutostart: false });
    if (decides) {
      const set = await Promise.all(env.clients.map((c) => setDecidedAddress(c.ip, c.ip)));
      expect(set.map((r) => r.decided?.address), `fixture: the stub took each decided address: ${JSON.stringify(set)}`)
        .to.deep.equal(env.clients.map((c) => c.ip));
    }
    await bootToReady(env);
    await waitFor(async () => (await env.clients[0].getTestState('ownAddress'))?.fluxdDecides === decides, {
      timeout: 120000, interval: 1000, label: `fixture: node 0 takes its address from ${source}`,
    });
    ({ address } = await env.clients[0].getTestState('ownAddress'));
    expect(address, 'fixture: node 0 holds an address').to.be.a('string').and.not.equal('');
  });

  afterTeardown(async function () {
    await disableAllRpcFailure();
    await clearAllNodeStatus();
    await env?.teardown();
  });

  it('should enter DEGRADED and pause spawner exactly once', async function () {
    this.timeout(60000);
    silentFrom = Date.now();
    silentMark = env.clients[0].getLastEventId();
    await enableRpcFailure(env.clients[0].ip);
    for (let i = 1; i < env.clients.length; i++) {
      await env.disconnectNode(i);
    }
    await waitForOrchestratorState(env.clients[0], 'DEGRADED', 30000);
    await waitForSpawnerPaused(env.clients[0], 10000);

    const pauseEvents = env.clients[0].getEventBuffer()
      .filter((e) => e.event === 'spawner:paused');
    expect(pauseEvents.length).to.equal(1, 'READINESS_LOST should fire exactly once');
  });

  it('should resync to READY when peers recover with fluxd still silent: its silence says nothing about the node', async function () {
    this.timeout(120000);
    const cachedUntil = silentFrom + FLUXD_ANSWER_CACHED_MS;
    await waitFor(async () => Date.now() > cachedUntil, {
      timeout: FLUXD_ANSWER_CACHED_MS + 5000, interval: 500, label: 'node 0\'s last fluxd answer is out of its cache',
    });
    const mark = env.clients[0].getLastEventId();
    for (let i = 1; i < env.clients.length; i++) {
      await env.reconnectNode(i);
    }
    await waitForOrchestratorState(env.clients[0], 'RESYNCING', 60000, { afterId: mark });
    await startTicker();
    await waitForOrchestratorState(env.clients[0], 'READY', 90000, { afterId: mark });

    const { entries } = await getJournal({ method: 'getnetworkinfo', sourceIp: env.clients[0].ip });
    const asked = entries.filter((e) => e.timestamp > cachedUntil);
    expect(asked, 'canary: node 0 asked the silent fluxd for its address').to.not.have.lengthOf(0);
    const events = env.clients[0].getEventBuffer().filter((e) => e.id > silentMark);
    expect(events.filter((e) => e.event === 'confirmed:lost'), 'fluxd unanswered was read as the node not confirmed').to.have.lengthOf(0);
    expect(events.filter((e) => e.event === 'address:lost'), 'fluxd unanswered took the node\'s address').to.have.lengthOf(0);
    expect((await env.clients[0].getTestState('ownAddress')).address, 'the node holds the address it had').to.equal(address);
  });

  it('should stay READY when fluxd answers again', async function () {
    this.timeout(120000);
    const mark = env.clients[0].getLastEventId();
    const answered = await env.clients[0].getDecisionCount('confirmation:polled', 'status', 'CONFIRMED');
    await disableAllRpcFailure();
    await waitFor(async () => (await env.clients[0].getDecisionCount('confirmation:polled', 'status', 'CONFIRMED')) > answered, {
      timeout: 90000, interval: 500, label: 'fluxd answers the node\'s status again',
    });
    const left = env.clients[0].getEventBuffer()
      .filter((e) => e.id > mark && e.event === 'orchestrator:stateChanged' && e.data.from === 'READY');
    expect(left, 'the node left READY when fluxd answered').to.have.lengthOf(0);
  });
}));

describe('Compound failures: rapid peer oscillation', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(300000);
    env = await createTestEnv({ hookCtx: this, nodes: 5, tickerAutostart: false });
    await bootToReady(env);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should not be stuck in DEGRADED after reconnecting all peers', async function () {
    this.timeout(60000);
    for (let i = 1; i < env.clients.length; i++) {
      await env.disconnectNode(i);
    }
    for (let i = 1; i < env.clients.length; i++) {
      await env.reconnectNode(i);
    }
    for (let i = 1; i < env.clients.length; i++) {
      await env.disconnectNode(i);
    }
    for (let i = 1; i < env.clients.length; i++) {
      await env.reconnectNode(i);
    }

    // Wait for READY or RESYNCING — either means not stuck in DEGRADED
    await waitForOrchestratorState(env.clients[0], 'READY', 30000).catch(() => {});
    const stateEvents = env.clients[0].getEventBuffer()
      .filter((e) => e.event === 'orchestrator:stateChanged');
    const lastState = stateEvents[stateEvents.length - 1];
    expect(['READY', 'RESYNCING']).to.include(lastState.data.to,
      'should not be stuck in DEGRADED with peers connected');
  });
});
