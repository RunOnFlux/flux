/*
 * A block that arrives inside the node list's fetch interval waits for it to end.
 * When a newer block's read starts in the meantime, that read covers the waiting
 * block too: the waiting block is not read again, and no list is reported for it
 * after the newer one.
 *
 * The node is held where the waiting block has waited out the interval and has
 * not yet decided whether to read (checkpoint networkState:beforeDeferredRead).
 * The newer block arrives while it is held, once the interval has ended, and is
 * read at once. The node follows fluxd's announcements and POLL_MS is long, so the
 * only reads are the ones the suite's blocks cause.
 */
import { describe, it, before, after } from 'mocha';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock } from '../framework/daemon-control.js';
import { waitFor, assertNoEvent } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { loadSharedConfig } from '../framework/coupled-knobs.js';

const NODE = 0;
const BEFORE_DEFERRED_READ = 'networkState:beforeDeferredRead';
const POLL_MS = 600000;
const READ_MS = 5000;
const LIST_FETCH_INTERVAL_MS = loadSharedConfig().networkState.minFetchIntervalMs;

describe('a block a newer node list read has covered is not read again', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = () => env.clients[NODE];

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 1,
      awaitPolicy: false,
      credentialNodes: [NODE],
      zmqTopics: { [NODE]: ['hashblock', 'hashblockheight'] },
      configOverrides: {
        daemon: { subscriptions: { silenceThresholdMs: POLL_MS } },
        fluxapps: { daemonInfoIntervalMs: POLL_MS },
      },
    });
    await node().waitForEvent('explorer:ready', () => true, 300000);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('reads the newer block, and not the one that waited', async function () {
    this.timeout(180000);

    // A block whose list is read, so the next block lands inside the interval. A
    // subscription takes a moment to reach the publisher, so blocks are made
    // until one is read.
    let listed;
    await waitFor(async () => {
      const mark = node().getLastEventId();
      const { currentHeight } = await advanceBlock();
      listed = await node().waitForEvent('networkstate:updated', (d) => d.blockHeight === currentHeight, READ_MS + LIST_FETCH_INTERVAL_MS, { afterId: mark });
      return true;
    }, { timeout: 90000, interval: 0, label: 'a block whose node list is read' });

    await node().holdCheckpoint(BEFORE_DEFERRED_READ);
    const { currentHeight: waiting } = await advanceBlock();
    await node().waitForEvent('networkstate:deferred', (d) => d.blockHeight === waiting, READ_MS, { afterId: listed.id });
    await node().waitForEvent('checkpoint:held', (d) => d.name === BEFORE_DEFERRED_READ, READ_MS + LIST_FETCH_INTERVAL_MS, { afterId: listed.id });

    const { currentHeight: newer } = await advanceBlock();
    const read = await node().waitForEvent('networkstate:updated', (d) => d.blockHeight === newer, READ_MS, { afterId: listed.id });
    await node().releaseCheckpoint(BEFORE_DEFERRED_READ);

    await assertNoEvent(node(), 'networkstate:updated', () => true, READ_MS + LIST_FETCH_INTERVAL_MS, { afterId: read.id });
  });
});
