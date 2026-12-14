/*
 * A node reads each block when fluxd announces it, not at its own next poll: it
 * follows hashblockheight where fluxd publishes it, hashblock where fluxd publishes
 * only that, and polls where fluxd publishes neither. The explorer processes the
 * block it read and the node list follows it, and a node that missed announcements,
 * through a gap in their sequence or a restarted publisher, reads fluxd again.
 *
 * A block that comes inside the node list's fetch interval is read when the interval
 * ends, once for every block inside it, for the newest.
 *
 * A node reads fluxd's height unasked only once in POLL_MS, and the explorer looks
 * for a block only when that height is read, so a block read inside READ_MS of being
 * made was read because it was announced. Node 1 is told fluxd publishes both block topics, node 2 hashblock
 * only, node 0 neither. The property is each node's alone, so the fleet does not
 * peer.
 *
 * The daemon stub's publisher stands in for fluxd's; the topics FluxOS has fluxd
 * publish on a legacy node are written to flux.conf, which no harness node runs
 * fluxd from, and are covered by the unit suite.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock, getState } from '../framework/daemon-control.js';
import { dropZmqMessages, restartZmqPublisher } from '../framework/fluxd-control.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { loadSharedConfig } from '../framework/coupled-knobs.js';

const POLLING = 0;
const HEIGHT_TOPIC = 1;
const HASH_TOPIC = 2;
const POLL_MS = 600000;
const READ_MS = 5000;
const LIST_FETCH_INTERVAL_MS = loadSharedConfig().networkState.minFetchIntervalMs;

describe('a node reads each block when fluxd announces it', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];

  // The node's read of `height`, after `afterId`, inside READ_MS.
  function readOf(i, height, afterId) {
    return node(i).waitForEvent('daemon:polled', (d) => d.height === height, READ_MS, { afterId });
  }

  // A block every announced node reads. A subscription takes a moment to reach the
  // publisher, which sends nothing to a subscriber it has not heard from yet, so
  // blocks are made until each node has read one.
  async function blockReadBy(nodes, label) {
    await waitFor(async () => {
      const marks = nodes.map((i) => node(i).getLastEventId());
      const { currentHeight } = await advanceBlock();
      await Promise.all(nodes.map((i, k) => readOf(i, currentHeight, marks[k])));
      return true;
    }, { timeout: 60000, interval: 0, label });
  }

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      awaitPolicy: false,
      credentialNodes: [POLLING, HEIGHT_TOPIC, HASH_TOPIC],
      zmqTopics: { [HEIGHT_TOPIC]: ['hashblock', 'hashblockheight'], [HASH_TOPIC]: ['hashblock'] },
      configOverrides: {
        daemon: { subscriptions: { silenceThresholdMs: POLL_MS } },
        fluxapps: { daemonInfoIntervalMs: POLL_MS },
      },
    });
    // Each node has read fluxd's height once, at boot, before it subscribes.
    await Promise.all([POLLING, HEIGHT_TOPIC, HASH_TOPIC].map((i) => node(i).waitForEvent('daemon:polled', () => true, 300000)));
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('follows the block topic its fluxd publishes, and polls where it publishes none', async function () {
    this.timeout(60000);
    const followed = async (i) => (await node(i).waitForEvent('daemon:blockNotifications', () => true, 30000)).data.topic;

    expect(await Promise.all([POLLING, HEIGHT_TOPIC, HASH_TOPIC].map(followed))).to.deep.equal([null, 'hashblockheight', 'hashblock']);
  });

  it('reads a block as fluxd announces it, on hashblockheight and on hashblock', async function () {
    this.timeout(90000);
    await blockReadBy([HEIGHT_TOPIC, HASH_TOPIC], 'each announced node reads a block within READ_MS of it being made');
    const marks = [HEIGHT_TOPIC, HASH_TOPIC].map((i) => node(i).getLastEventId());

    const { currentHeight } = await advanceBlock();

    await Promise.all([HEIGHT_TOPIC, HASH_TOPIC].map((i, k) => readOf(i, currentHeight, marks[k])));
  });

  it('processes the block it read, and reads the node list after it', async function () {
    this.timeout(60000);
    // An explorer catching up after boot processes block after block without a
    // wait. Once the list is read for the chain's tip it has processed every block,
    // so only the read of the next one can wake it.
    const { currentHeight: tip } = await getState();
    await node(HEIGHT_TOPIC).waitForEvent('networkstate:updated', (d) => d.blockHeight === tip, READ_MS + LIST_FETCH_INTERVAL_MS);
    const mark = node(HEIGHT_TOPIC).getLastEventId();

    const { currentHeight } = await advanceBlock();

    // The list is read for the block once the explorer has processed it, or when the
    // list's fetch interval ends if the block came inside it.
    const read = await readOf(HEIGHT_TOPIC, currentHeight, mark);
    await node(HEIGHT_TOPIC).waitForEvent(
      'networkstate:updated',
      (d) => d.blockHeight === currentHeight,
      READ_MS + LIST_FETCH_INTERVAL_MS,
      { afterId: read.id },
    );
  });

  it('reads the node list once for blocks inside its fetch interval, for the newest of them', async function () {
    this.timeout(60000);
    const mark = node(HEIGHT_TOPIC).getLastEventId();
    const { currentHeight: opening } = await advanceBlock();
    const listed = await node(HEIGHT_TOPIC).waitForEvent('networkstate:updated', (d) => d.blockHeight === opening, READ_MS + LIST_FETCH_INTERVAL_MS, { afterId: mark });

    // Both blocks are processed inside the interval that began with the read for `opening`.
    const { currentHeight: first } = await advanceBlock();
    await node(HEIGHT_TOPIC).waitForEvent('networkstate:deferred', (d) => d.blockHeight === first, READ_MS, { afterId: listed.id });
    const { currentHeight: second } = await advanceBlock();
    await node(HEIGHT_TOPIC).waitForEvent('networkstate:deferred', (d) => d.blockHeight === second, READ_MS, { afterId: listed.id });

    const read = await node(HEIGHT_TOPIC).waitForEvent('networkstate:updated', () => true, READ_MS + LIST_FETCH_INTERVAL_MS, { afterId: listed.id });
    expect(read.data.blockHeight).to.equal(second);
  });

  it('reads fluxd again when an announcement it should have had never came', async function () {
    this.timeout(60000);
    const mark = node(HEIGHT_TOPIC).getLastEventId();

    await dropZmqMessages('hashblockheight', 1);
    const { currentHeight } = await advanceBlock();

    await node(HEIGHT_TOPIC).waitForEvent('daemon:resync', (d) => d.topic === 'hashblockheight' && d.reason === 'message_gap', READ_MS, { afterId: mark });
    await readOf(HEIGHT_TOPIC, currentHeight, mark);
  });

  it('reads fluxd again when it reconnects to a restarted publisher, and reads the blocks after', async function () {
    this.timeout(120000);
    const marks = [HEIGHT_TOPIC, HASH_TOPIC].map((i) => node(i).getLastEventId());

    await restartZmqPublisher();

    await Promise.all([HEIGHT_TOPIC, HASH_TOPIC].map((i, k) => node(i).waitForEvent(
      'daemon:resync',
      (d) => d.reason === 'reconnected',
      30000,
      { afterId: marks[k] },
    )));
    await blockReadBy([HEIGHT_TOPIC, HASH_TOPIC], 'each announced node reads blocks from the restarted publisher');
  });
});
