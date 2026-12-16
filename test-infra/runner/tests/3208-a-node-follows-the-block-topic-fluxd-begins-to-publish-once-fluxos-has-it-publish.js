/*
 * A node follows the block topic fluxd publishes once FluxOS has had fluxd publish
 * its topics, without a restart of FluxOS, and from then on reads each block as it
 * is announced.
 *
 * Every node boots held at the step that has fluxd publish its topics.
 * - An Arcane node beside a fluxd that reports no topic: the stub is then told to
 *   report both block topics, and the step is released.
 * - Two legacy nodes that run fluxd as a legacy node does: FluxOS reads the topics
 *   from flux.conf, and the step rewrites it and restarts zelcash.service, which
 *   binds the node's publisher afresh. One starts with flux.conf as the released
 *   FluxOS writes it, hashblock among the topics this one drops; the other with no
 *   zmqpub setting at all.
 *
 * POLL_MS is long enough that a block read inside READ_MS of being made was read
 * because it was announced.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock } from '../framework/daemon-control.js';
import { setZmqTopics } from '../framework/fluxd-control.js';
import { setFluxdConfKey } from '../framework/fluxd-conf.js';
import { execInContainer } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const ARCANE = 0;
const RELEASED_CONF = 1;
const NO_TOPICS = 2;
const BEFORE_PUBLISHES = 'fluxd:beforePublishes';
const POLL_MS = 600000;
const READ_MS = 5000;
const LOCAL_PUBLISHER = 'tcp://127.0.0.1:16123';
const RELEASED_TOPICS = ['hashtx', 'hashblock', 'rawblock', 'rawtx', 'sequence'];
const PUBLISHED_TOPICS = ['hashblock', 'hashblockheight', 'chainreorg', 'fluxnodestatus', 'fluxnodelistdelta'];

describe('a node follows the block topic fluxd begins to publish', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];
  const lastOf = (i, name) => node(i).getEventBuffer().filter((e) => e.event === name).at(-1)?.data;

  async function inNode(i, command) {
    const r = await execInContainer(node(i).container, command);
    if (r.exitCode !== 0) throw new Error(`${command}: ${r.output}`);
    return r.stdout.trim();
  }
  const fluxosStarted = (i) => inNode(i, 'systemctl show fluxos.service -p ExecMainStartTimestampMonotonic --value');
  const zmqSettings = async (i) => (await inNode(i, 'grep -E "^zmqpub" "$FLUXD_CONFIG_PATH" || true'))
    .split('\n').filter(Boolean).sort();

  // Makes blocks until node `i` is announced after `afterId` (a subscription takes a
  // moment to reach the publisher, which sends nothing to a subscriber it has not
  // heard from yet), then reads the next block as it is announced.
  async function announcedAgain(i, afterId) {
    await waitFor(async () => {
      await advanceBlock();
      await node(i).waitForEvent('daemon:heightMode', (d) => d.mode === 'announced', READ_MS, { afterId });
      return true;
    }, { timeout: 90000, interval: 0, label: `node ${i} announced` });
    const before = node(i).getLastEventId();
    const { currentHeight } = await advanceBlock();
    await node(i).waitForEvent('daemon:polled', (d) => d.height === currentHeight, READ_MS, { afterId: before });
  }

  before(async function () {
    this.timeout(480000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      awaitPolicy: false,
      credentialNodes: [ARCANE],
      legacyNodes: [RELEASED_CONF, NO_TOPICS],
      legacyFluxdNodes: [RELEASED_CONF, NO_TOPICS],
      fluxosHeldNodes: [RELEASED_CONF],
      configOverrides: {
        testCheckpointsHeldAtStart: [BEFORE_PUBLISHES],
        daemon: { subscriptions: { silenceThresholdMs: POLL_MS } },
        fluxapps: { daemonInfoIntervalMs: POLL_MS },
      },
    });
    for (const topic of RELEASED_TOPICS) {
      // eslint-disable-next-line no-await-in-loop
      await setFluxdConfKey(node(RELEASED_CONF).container, `zmqpub${topic}`, LOCAL_PUBLISHER);
    }
    await inNode(RELEASED_CONF, 'systemctl restart zelcash.service');
    await env.releaseNode(RELEASED_CONF);
    await Promise.all([ARCANE, RELEASED_CONF, NO_TOPICS].map((i) => node(i).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_PUBLISHES, 300000)));
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('polls on an Arcane node whose fluxd reports no block topic', async function () {
    this.timeout(30000);
    expect(lastOf(ARCANE, 'daemon:blockNotifications'), 'the node looked for a block topic').to.deep.equal({ topic: null });
    expect(lastOf(ARCANE, 'daemon:heightMode'), 'the node left polling').to.equal(undefined);
  });

  it('follows the topic on the Arcane node once fluxd publishes it, and reads each block as it is announced', async function () {
    this.timeout(180000);
    await setZmqTopics(node(ARCANE).ip, ['hashblock', 'hashblockheight']);
    const mark = node(ARCANE).getLastEventId();
    await node(ARCANE).releaseCheckpoint(BEFORE_PUBLISHES);

    const followed = await node(ARCANE).waitForEvent('daemon:blockNotifications', () => true, 60000, { afterId: mark });
    expect(followed.data.topic).to.equal('hashblockheight');
    await node(ARCANE).waitForEvent('daemon:subscriptionsStarted', (d) => d.topics.includes('hashblockheight'), 60000, { afterId: mark });
    await announcedAgain(ARCANE, mark);
  });

  it('follows hashblock from boot on a legacy node with the topics the released FluxOS writes', async function () {
    this.timeout(120000);
    expect(lastOf(RELEASED_CONF, 'daemon:blockNotifications')).to.deep.equal({ topic: 'hashblock' });
    await announcedAgain(RELEASED_CONF, 0);
  });

  it('has fluxd publish the new topics on that node, and is announced again at the next block after fluxd restarts', async function () {
    this.timeout(180000);
    const started = await fluxosStarted(RELEASED_CONF);
    const mark = node(RELEASED_CONF).getLastEventId();
    await node(RELEASED_CONF).releaseCheckpoint(BEFORE_PUBLISHES);

    await node(RELEASED_CONF).waitForEvent('daemon:heightMode', (d) => d.mode === 'polling', 60000, { afterId: mark });
    await announcedAgain(RELEASED_CONF, mark);
    expect(await zmqSettings(RELEASED_CONF)).to.deep.equal(PUBLISHED_TOPICS.map((t) => `zmqpub${t}=${LOCAL_PUBLISHER}`).sort());
    expect(await fluxosStarted(RELEASED_CONF), 'FluxOS was restarted').to.equal(started);
  });

  it('polls on a legacy node with no zmqpub setting', async function () {
    this.timeout(30000);
    expect(lastOf(NO_TOPICS, 'daemon:blockNotifications')).to.deep.equal({ topic: null });
    expect(lastOf(NO_TOPICS, 'daemon:heightMode'), 'the node left polling').to.equal(undefined);
  });

  it('has fluxd publish the topics on that node, follows hashblockheight once fluxd is back, and reads each block as it is announced', async function () {
    this.timeout(180000);
    const started = await fluxosStarted(NO_TOPICS);
    const mark = node(NO_TOPICS).getLastEventId();
    await node(NO_TOPICS).releaseCheckpoint(BEFORE_PUBLISHES);

    const followed = await node(NO_TOPICS).waitForEvent('daemon:blockNotifications', () => true, 60000, { afterId: mark });
    expect(followed.data.topic).to.equal('hashblockheight');
    await node(NO_TOPICS).waitForEvent('daemon:subscriptionsStarted', (d) => d.topics.includes('hashblockheight'), 60000, { afterId: mark });
    await announcedAgain(NO_TOPICS, mark);
    expect(await zmqSettings(NO_TOPICS)).to.deep.equal(PUBLISHED_TOPICS.map((t) => `zmqpub${t}=${LOCAL_PUBLISHER}`).sort());
    expect(await fluxosStarted(NO_TOPICS), 'FluxOS was restarted').to.equal(started);
  });
});
