import { createRequire } from 'module';
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceHarnessClock } from '../framework/harness-clock.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import {
  waitForDaemonReady, waitForConfirmed, waitForHeard, waitFor, assertNoEvent,
} from '../framework/wait.js';
import {
  advanceBlock, enableRpcFailure, disableAllRpcFailure,
  removeFromNodeList, resetNodeList, driveUntil, stopTicker, getState, setLastConfirmed,
  setDaemonBehind, clearDaemonBehind,
} from '../framework/daemon-control.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const require = createRequire(import.meta.url);
const {
  BLOCK_MS, CONFIRMATION_EXPIRY_BLOCKS, SLOW_BLOCKS_MARGIN,
} = require('../../../ZelBack/src/services/utils/chainFacts.js');
// The longest a confirmation outlives fluxd's answer that reports it, in seconds.
const CONFIRMED_FOR_S = ((CONFIRMATION_EXPIRY_BLOCKS + SLOW_BLOCKS_MARGIN) * BLOCK_MS) / 1000;

describe('Confirmation service: CONFIRMED detection', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({ hookCtx: this, nodes: 1, tickerAutostart: false });
    await waitForDaemonReady(env.clients[0]);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should detect confirmed status via poll', async function () {
    this.timeout(30000);
    const event = await waitForConfirmed(env.clients[0], true, 20000);
    expect(event.event).to.equal('confirmed:back');
  });
});

describe('Confirmation service: node list removal → message capability lost', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, tickerAutostart: false });
    await Promise.all(env.clients.map((c) => waitForDaemonReady(c)));
    await Promise.all(env.clients.map((c) => waitForConfirmed(c, true, 30000)));
    await bootAndPeer(env);
    await stopTicker();
    await waitForHeard(env.clients[0], true, 30000);
  });

  afterTeardown(async function () {
    await resetNodeList();
    await env?.teardown();
  });

  // The node reads the list from its own cache, which a block refreshes at most
  // once per throttle window, so the removal reaches it on a later block.
  it('should lose message capability when removed from deterministic list', async function () {
    this.timeout(150000);
    const node = env.clients[0];
    const afterId = node.getLastEventId();
    await removeFromNodeList(node.ip);
    const listRead = () => node.waitForEvent('networkstate:updated', (d) => d.nodes === env.clients.length - 1, 1, { afterId })
      .then(() => true, () => false);
    await driveUntil(node, listRead, { timeoutMs: 90000, label: 'the node read the list without itself' });
    await advanceBlock();
    const event = await waitForHeard(node, false, 20000);
    expect(event.event).to.equal('heard:lost');
  });
});

describe('Confirmation service: RPC failure windows', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(120000);
    // a fast stale window: this describe exercises that flow directly (the fleet
    // default is stall-proof and would take minutes here)
    env = await createTestEnv({
      hookCtx: this,
      nodes: 1,
      tickerAutostart: false,
      configOverrides: { confirmation: { daemonStaleMs: 10000 } },
    });
    await waitForDaemonReady(env.clients[0]);
    await waitForConfirmed(env.clients[0], true, 30000);
  });

  afterEach(async function () {
    this.timeout(10000);
    await disableAllRpcFailure();
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should preserve confirmation within stale window', async function () {
    this.timeout(15000);
    await enableRpcFailure(env.clients[0].ip);
    await new Promise((r) => setTimeout(r, 5000));
    const events = env.clients[0].getEventBuffer()
      .filter((e) => e.event === 'confirmed:lost');
    expect(events.length, 'confirmation should be preserved within stale window').to.equal(0);
  });

  it('should detect daemon stale beyond stale window', async function () {
    this.timeout(30000);
    await enableRpcFailure(env.clients[0].ip);
    await waitFor(
      () => env.nodeHasLog(0, 'Daemon unreachable for') && env.nodeHasLog(0, 'stale'),
      { timeout: 20000, interval: 2000, label: 'daemon stale detection' },
    );
  });

  // fluxd's expiry is CONFIRMATION_EXPIRY_BLOCKS of 30 s from the node's last
  // confirmation, and FluxOS adds SLOW_BLOCKS_MARGIN: one confirmed a block short of
  // both ago expires 30 s on.
  it('should lose confirmation once fluxd stays silent past the node\'s confirmation expiry', async function () {
    this.timeout(120000);
    const client = env.clients[0];
    const { currentHeight } = await getState();
    await setLastConfirmed(client.ip, currentHeight - (CONFIRMATION_EXPIRY_BLOCKS + SLOW_BLOCKS_MARGIN - 1));
    const answered = await client.getDecisionCount('confirmation:polled', 'status', 'CONFIRMED');
    await waitFor(async () => (await client.getDecisionCount('confirmation:polled', 'status', 'CONFIRMED')) > answered, {
      timeout: 30000, interval: 500, label: 'fluxd answers with the old confirmation',
    });
    const mark = client.getLastEventId();
    await enableRpcFailure(client.ip);
    await assertNoEvent(client, 'confirmed:lost', () => true, 20000, { afterId: mark });
    const event = await waitForConfirmed(client, false, 60000, { afterId: mark });
    expect(event.event).to.equal('confirmed:lost');
  });

  it('should recover confirmation when RPC becomes available', async function () {
    this.timeout(30000);
    await disableAllRpcFailure();
    const event = await waitForConfirmed(env.clients[0], true, 20000);
    expect(event.event).to.equal('confirmed:back');
  });
});

// A FluxOS started while fluxd is behind the chain has no height to time the network's
// expiry of the node from. fluxd answering CONFIRMED still bounds it: the network
// holds no confirmation longer than CONFIRMED_FOR_S past the answer, so a fluxd that
// then never answers again ends the confirmation there.
describe('Confirmation service: fluxd silent after answering only while behind the chain', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(180000);
    env = await createTestEnv({
      hookCtx: this, nodes: 1, tickerAutostart: false, harnessClock: true,
    });
    await waitForDaemonReady(env.clients[0]);
    await waitForConfirmed(env.clients[0], true, 30000);
  });

  afterTeardown(async function () {
    await disableAllRpcFailure().catch(() => {});
    await clearDaemonBehind(env?.clients[0]?.ip).catch(() => {});
    await env?.teardown();
  });

  it('ends the confirmation CONFIRMED_FOR_S after fluxd\'s last answer when FluxOS never had the chain\'s height', async function () {
    this.timeout(300000);
    const client = env.clients[0];
    const { currentHeight } = await getState();
    const restarted = client.getLastEventId();
    await setDaemonBehind(client.ip, currentHeight - 100);
    await crashFluxos(client.container, { hold: true });
    await releaseFluxos(client.container);
    await client.waitForEvent('daemon:polled', (d) => d.headers - d.height > 5, 60000, { afterId: restarted });
    await waitForConfirmed(client, true, 60000, { afterId: restarted });

    const silent = client.getLastEventId();
    await enableRpcFailure(client.ip);
    await advanceHarnessClock(CONFIRMED_FOR_S - 120, { mine: false });
    await assertNoEvent(client, 'confirmed:lost', () => true, 20000, { afterId: silent });
    await advanceHarnessClock(240, { mine: false });
    const event = await waitForConfirmed(client, false, 60000, { afterId: silent });
    expect(event.event).to.equal('confirmed:lost');
  });
});
