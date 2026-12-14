/*
 * While fluxd announces its blocks a node reads fluxd's height once for each, and at
 * no other time. When nothing is announced for SILENCE_MS the node reads the height
 * itself, and every INTERVAL_MS from then until a block is announced again, so a
 * block whose announcement was lost, a fluxd that stopped announcing and one that
 * never publishes the topic it is set to are all read. A fluxd that stops is noticed
 * when the connection to its publisher drops, without waiting out the silence. The
 * explorer, which keeps no time of its own, processes a block on whichever read finds
 * it, and takes up a chain its fluxd was behind on once fluxd is synced.
 *
 * SILENCE_MS is five INTERVAL_MS, so a read comes plainly from one or the other. Node
 * 0 is told of hashblockheight, which the stub publishes. Node 1 is told of hashblock
 * only, which the stub is muted on throughout. Node 2 is told of nothing, and its
 * reads, INTERVAL_MS apart, measure the time the other nodes let pass. The property
 * is each node's alone, so the fleet does not peer.
 */
import {
  describe, it, before, after, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock, getState, setDaemonBehind } from '../framework/daemon-control.js';
import {
  muteZmqTopic, restartZmqPublisher, startFluxd, stopFluxd, stopZmqPublisher,
} from '../framework/fluxd-control.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const ANNOUNCED = 0;
const NEVER_PUBLISHED = 1;
const POLLING = 2;
const INTERVAL_MS = 4000;
const SILENCE_MS = 5 * INTERVAL_MS;
// What a read takes to come, process a block and reach the runner.
const SLACK_MS = 3000;
// isDaemonSynced: fluxd is synced within five blocks of its headers.
const BLOCKS_BEHIND = 6;

describe('fluxd\'s height is read for each block announced, and by the node itself only when announcements stop', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];
  const readsSince = (i, afterId) => node(i).getEventBuffer()
    .filter((e) => e.event === 'daemon:polled' && e.id > afterId);
  const nextRead = (i, afterId, timeout) => node(i).waitForEvent('daemon:polled', () => true, timeout, { afterId });
  const readOf = (i, height, afterId, timeout) => node(i).waitForEvent('daemon:polled', (d) => d.height === height, timeout, { afterId });
  const modeAfter = (i, mode, afterId, timeout) => node(i).waitForEvent('daemon:heightMode', (d) => d.mode === mode, timeout, { afterId });
  const processed = (i, height, afterId, timeout) => node(i).waitForEvent('block:processed', (d) => d.height === height, timeout, { afterId });

  // Lets `count` intervals pass, by the reads of the node that reads on nothing else.
  async function intervalsPass(count) {
    for (let i = 0; i <= count; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await nextRead(POLLING, node(POLLING).getLastEventId(), INTERVAL_MS + SLACK_MS);
    }
  }

  // Makes a block and resolves once the announced node has read and processed it.
  async function announcedBlock() {
    const mark = node(ANNOUNCED).getLastEventId();
    const { currentHeight } = await advanceBlock();
    const read = await readOf(ANNOUNCED, currentHeight, mark, SLACK_MS);
    await processed(ANNOUNCED, currentHeight, mark, SLACK_MS);
    return { height: currentHeight, read };
  }

  // A subscription takes a moment to reach the publisher, so blocks are made until one
  // is read as it is announced: twice running, which INTERVAL_MS alone does not do.
  async function announcing() {
    await waitFor(async () => {
      await announcedBlock();
      await announcedBlock();
      return true;
    }, { timeout: 90000, interval: 0, label: 'the announced node reads two blocks running as they are announced' });
  }

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      awaitPolicy: false,
      credentialNodes: [ANNOUNCED, NEVER_PUBLISHED, POLLING],
      zmqTopics: { [ANNOUNCED]: ['hashblockheight'], [NEVER_PUBLISHED]: ['hashblock'] },
      configOverrides: {
        daemon: { subscriptions: { silenceThresholdMs: SILENCE_MS } },
        fluxapps: { daemonInfoIntervalMs: INTERVAL_MS },
      },
    });
    await muteZmqTopic('hashblock');
    await Promise.all([ANNOUNCED, NEVER_PUBLISHED, POLLING].map((i) => node(i).waitForEvent('explorer:ready', () => true, 300000)));
    const followed = async (i) => (await node(i).waitForEvent('daemon:blockNotifications', () => true, 30000)).data.topic;
    expect(await Promise.all([ANNOUNCED, NEVER_PUBLISHED, POLLING].map(followed))).to.deep.equal(['hashblockheight', 'hashblock', null]);
  });

  // A case that fails part way leaves the announced node announced to.
  afterEach(async function () {
    await muteZmqTopic('hashblockheight', false);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('reads the height once for each block while blocks are announced, however long between them', async function () {
    this.timeout(240000);
    await announcing();
    const mark = node(ANNOUNCED).getLastEventId();
    const pollingMark = node(POLLING).getLastEventId();

    const heights = [];
    for (let i = 0; i < 4; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      heights.push((await announcedBlock()).height);
      // eslint-disable-next-line no-await-in-loop
      await intervalsPass(2);
    }

    expect(readsSince(ANNOUNCED, mark).map((e) => e.data.height)).to.deep.equal(heights);
    expect(readsSince(POLLING, pollingMark).length, 'reads by the node nothing is announced to').to.be.at.least(2 * heights.length);
  });

  it('reads the height itself once nothing has been announced for the silence, then each interval until a block is announced', async function () {
    this.timeout(240000);
    await announcing();
    await muteZmqTopic('hashblockheight');
    const last = node(ANNOUNCED).getLastEventId();
    const quietFrom = Date.now();
    const { currentHeight: unannounced } = await advanceBlock();

    const silent = await readOf(ANNOUNCED, unannounced, last, SILENCE_MS + SLACK_MS);
    const waitedMs = Date.now() - quietFrom;
    expect(readsSince(ANNOUNCED, last)[0].id, 'the first read after the last announced block').to.equal(silent.id);
    expect(waitedMs).to.be.at.least(SILENCE_MS - SLACK_MS);
    await processed(ANNOUNCED, unannounced, last, SLACK_MS);
    await modeAfter(ANNOUNCED, 'polling', last, SLACK_MS);

    // Still nothing announced: the height is read each interval.
    const { currentHeight: second } = await advanceBlock();
    await readOf(ANNOUNCED, second, silent.id, INTERVAL_MS + SLACK_MS);
    await processed(ANNOUNCED, second, silent.id, SLACK_MS);

    await muteZmqTopic('hashblockheight', false);
    const resumed = node(ANNOUNCED).getLastEventId();
    const { read } = await announcedBlock();
    await modeAfter(ANNOUNCED, 'announced', resumed, SLACK_MS);
    // The gap in the sequence and the announced block each ask for a read.
    await intervalsPass(1);
    const settled = readsSince(ANNOUNCED, read.id).at(-1)?.id ?? read.id;
    await assertNoEvent(node(ANNOUNCED), 'daemon:polled', () => true, 2 * INTERVAL_MS, { afterId: settled });
  });

  it('reads the height each interval from a fluxd that never publishes the topic it is set to', async function () {
    this.timeout(120000);
    for (let i = 0; i < 3; i += 1) {
      const mark = node(NEVER_PUBLISHED).getLastEventId();
      // eslint-disable-next-line no-await-in-loop
      const { currentHeight } = await advanceBlock();
      // eslint-disable-next-line no-await-in-loop
      await readOf(NEVER_PUBLISHED, currentHeight, mark, INTERVAL_MS + SLACK_MS);
      // eslint-disable-next-line no-await-in-loop
      await processed(NEVER_PUBLISHED, currentHeight, mark, SLACK_MS);
    }
    expect(node(NEVER_PUBLISHED).getEventBuffer().filter((e) => e.event === 'daemon:heightMode'), 'the node left polling').to.have.length(0);
  });

  it('processes no block while its fluxd is behind, and goes on from where it was once fluxd is synced', async function () {
    this.timeout(180000);
    const { currentHeight: held } = await getState();
    await waitFor(() => readsSince(POLLING, 0).some((e) => e.data.height === held), { timeout: INTERVAL_MS + SLACK_MS, interval: 200, label: 'the polling node reads the tip' });
    await processed(POLLING, held, 0, SLACK_MS);

    await setDaemonBehind(node(POLLING).ip, held);
    const mark = node(POLLING).getLastEventId();
    let tip;
    for (let i = 0; i < BLOCKS_BEHIND; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      ({ currentHeight: tip } = await advanceBlock());
    }
    await node(POLLING).waitForEvent('daemon:polled', (d) => d.height === held && d.headers === tip, INTERVAL_MS + SLACK_MS, { afterId: mark });
    await assertNoEvent(node(POLLING), 'block:processed', () => true, 2 * INTERVAL_MS, { afterId: mark });

    await setDaemonBehind(node(POLLING).ip, null);
    const read = await readOf(POLLING, tip, mark, INTERVAL_MS + SLACK_MS);
    await processed(POLLING, tip, read.id, SLACK_MS);
  });

  it('notices a fluxd that stopped when the connection to its publisher drops, and one that is back at its next read', async function () {
    this.timeout(180000);
    await announcing();
    const mark = node(ANNOUNCED).getLastEventId();

    // The publisher stays gone, so no reconnection asks for a read.
    await stopFluxd(node(ANNOUNCED));
    await stopZmqPublisher();

    // Well inside the silence, which is what a node that saw only the missing blocks waits out.
    const unreachable = await node(ANNOUNCED).waitForEvent('daemon:unreachable', () => true, INTERVAL_MS, { afterId: mark });
    await modeAfter(ANNOUNCED, 'polling', mark, SLACK_MS);

    await startFluxd(node(ANNOUNCED));
    await restartZmqPublisher();
    await node(ANNOUNCED).waitForEvent('daemon:recovered', () => true, INTERVAL_MS + SLACK_MS, { afterId: unreachable.id });
    await announcing();
  });
});
