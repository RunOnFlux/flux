/*
 * A node whose fluxd announces no block at boot follows the block topic fluxd
 * publishes once FluxOS has had fluxd publish its topics, without a restart of
 * FluxOS, and from then on reads each block as it is announced.
 *
 * The node boots held at the step that has fluxd publish its topics, polling,
 * beside a fluxd that reports none. The stub is then told to report both block
 * topics, as fluxd does when it comes back on a rewritten flux.conf, and the step
 * is released. POLL_MS is long enough that a block read inside READ_MS of being
 * made was read because it was announced.
 *
 * No harness node runs fluxd from flux.conf, so the rewrite and fluxd's restart
 * themselves are covered by the unit suite.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock } from '../framework/daemon-control.js';
import { setZmqTopics } from '../framework/fluxd-control.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const NODE = 0;
const BEFORE_PUBLISHES = 'fluxd:beforePublishes';
const POLL_MS = 600000;
const READ_MS = 5000;

describe('a node follows the block topic fluxd begins to publish', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = () => env.clients[NODE];
  const lastOf = (name) => node().getEventBuffer().filter((e) => e.event === name).at(-1)?.data;

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 1,
      awaitPolicy: false,
      credentialNodes: [NODE],
      configOverrides: {
        testCheckpointsHeldAtStart: [BEFORE_PUBLISHES],
        daemon: { subscriptions: { silenceThresholdMs: POLL_MS } },
        fluxapps: { daemonInfoIntervalMs: POLL_MS },
      },
    });
    await node().waitForEvent('checkpoint:held', (d) => d.name === BEFORE_PUBLISHES, 300000);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('polls while fluxd announces no block', async function () {
    this.timeout(30000);
    expect(lastOf('daemon:blockNotifications'), 'the node looked for a block topic').to.deep.equal({ topic: null });
    expect(lastOf('daemon:heightMode'), 'the node left polling').to.equal(undefined);
  });

  it('follows the topic once fluxd publishes it, and reads each block as it is announced', async function () {
    this.timeout(180000);
    await setZmqTopics(node().ip, ['hashblock', 'hashblockheight']);
    const mark = node().getLastEventId();
    await node().releaseCheckpoint(BEFORE_PUBLISHES);

    const followed = await node().waitForEvent('daemon:blockNotifications', () => true, 60000, { afterId: mark });
    expect(followed.data.topic).to.equal('hashblockheight');
    await node().waitForEvent('daemon:subscriptionsStarted', (d) => d.topics.includes('hashblockheight'), 60000, { afterId: mark });

    // A subscription takes a moment to reach the publisher, which sends nothing to a
    // subscriber it has not heard from yet, so blocks are made until one is read.
    await waitFor(async () => {
      const before = node().getLastEventId();
      const { currentHeight } = await advanceBlock();
      await node().waitForEvent('daemon:polled', (d) => d.height === currentHeight, READ_MS, { afterId: before });
      return true;
    }, { timeout: 60000, interval: 0, label: 'a block read as it is announced' });
    await node().waitForEvent('daemon:heightMode', (d) => d.mode === 'announced', READ_MS, { afterId: mark });
  });
});
