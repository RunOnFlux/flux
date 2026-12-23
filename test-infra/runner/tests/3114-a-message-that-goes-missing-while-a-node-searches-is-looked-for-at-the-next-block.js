/*
 * A node looks for one set of missing messages at a time. A message that goes missing while it
 * does, too late to be asked for, is looked for at the next block once that search is over, and
 * is not counted as asked for: counted, it would wait out the ladder's first 100 blocks.
 *
 * A search waits hashSyncSettleMs for answers, a minute here, so the block that pays the second
 * message comes inside it whatever the box's load; the events' order proves it did. The first
 * message is one no node holds, so the search runs its full wait. Twice: beside a running node's
 * search, and beside the first one a node makes as it starts (held at hashSync:beforeSelect until
 * the node has peers to ask).
 *
 * hashSyncMaxRounds 1: one round of peers. The subject holds a connection to every other node, so
 * its temporary round has nobody to ask, and nobody is asked for what goes missing during the wait.
 * Its payment blocks ask no peer themselves (ASK_NO_PEER).
 *
 * Five nodes, every one peering with every other. Nothing is submitted through index 0 or asserted
 * on it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { advanceBlock, driveUntil, stopTicker } from '../framework/daemon-control.js';
import {
  crashFluxos, releaseFluxos, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import {
  ASK_NO_PEER, submitWithheld, payWithheld, requestsFrom, neverHeld,
} from '../framework/missing-message.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 3;
const SUBMITTER = 1;
const OTHERS = [0, 1, 2, 4];
const SEARCH_WAIT_MS = 60000;
const HASH_SYNC_CHECKPOINT = 'hashSync:beforeSelect';
// The block after the search, and one more; the ladder's first wait is 100.
const LOOKED_FOR_WITHIN_BLOCKS = 2;

describe('a message that goes missing while a node searches', function () {
  let env;
  let subject;
  const subjectDb = () => dbClient(SUBJECT + 1);
  dumpLogsOnFailure(() => env);

  const marksOf = () => env.clients.map((client) => client.getLastEventId());
  const asked = (marks) => OTHERS.some((i) => requestsFrom(env.clients[i], subject, marks[i]) > 0);
  const decisionsSince = (afterId) => subject.getEventBuffer()
    .filter((e) => e.id > afterId && e.event === 'hashSync:backoff')
    .flatMap((e) => e.data.decisions.map((decision) => ({ ...decision, id: e.id })));
  const askable = async () => (await subject.getTestState('peers')).inbound.filter((peer) => peer.alive).length;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      nodeConfigOverrides: { [SUBJECT]: ASK_NO_PEER },
      configOverrides: { fluxapps: { hashSyncMaxRounds: 1, hashSyncSettleMs: SEARCH_WAIT_MS, hashSyncBufferMs: SEARCH_WAIT_MS } },
    });
    await bootAndPeer(env);
    await stopTicker();
    subject = env.clients[SUBJECT];
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is stored within the next blocks of a running node\'s search', async function () {
    this.timeout(600000);
    const late = await submitWithheld(env, { name: `e2elate${Date.now()}`, submitter: SUBMITTER, without: [SUBJECT] });
    const first = neverHeld();
    const marks = marksOf();
    await advanceBlock(first);
    await driveUntil(subject, () => asked(marks), { blocks: 5, label: 'the subject asks for the first message' });

    await payWithheld(env, late, { without: [SUBJECT] });
    const paid = subject.getLastEventId();
    expect(decisionsSince(marks[SUBJECT]), 'fixture: the search was over before the payment').to.deep.equal([]);
    const recorded = await subjectDb().appHashRecord(late);

    await waitFor(() => decisionsSince(paid).length > 0, { timeout: 2 * SEARCH_WAIT_MS + 60000, interval: 500, label: 'the search ends' });
    expect(decisionsSince(paid).find((d) => d.hash === first), 'the message it asked for').to.include({ counted: true });
    const after = await subjectDb().appHashRecord(late);
    expect(after.syncAttempts, 'an attempt counted for a message nobody was asked for').to.equal(0);
    expect(after.nextRetryHeight, 'due later than the next block').to.be.at.most(recorded.height + LOOKED_FOR_WITHIN_BLOCKS);

    await driveUntil(subject, () => subjectDb().holdsPermanentMessage(late), {
      blocks: LOOKED_FOR_WITHIN_BLOCKS, label: 'the late message stored',
    }).catch(async (error) => {
      // The search the last block started may still be waiting for the answer.
      await waitFor(() => subjectDb().holdsPermanentMessage(late), { timeout: 30000, interval: 500, label: error.message });
    });
  });

  it('is looked for within the next blocks of the search a node starts with', async function () {
    this.timeout(900000);
    const first = neverHeld();
    const late = neverHeld();
    await crashFluxos(subject.container, { hold: true });
    await subjectDb().seedAppHash(first, env.initialHeight, false);
    await patchConfigAtNextStart(subject.container, { testCheckpointsHeldAtStart: [HASH_SYNC_CHECKPOINT] });
    const marks = marksOf();
    try {
      await releaseFluxos(subject.container);
      await waitFor(async () => await askable() >= 2, { timeout: 300000, interval: 1000, label: 'the subject has two peers to ask' });
      await driveUntil(subject, () => subject.getEventBuffer().some((e) => e.id > marks[SUBJECT]
        && e.event === 'checkpoint:held' && e.data.name === HASH_SYNC_CHECKPOINT), { blocks: 20, label: 'the first search held' });
      expect(subject.getEventBuffer().some((e) => e.id > marks[SUBJECT] && e.event === 'hashSync:complete'),
        'fixture: this is the search the node starts with').to.equal(false);
      await subject.releaseCheckpoint(HASH_SYNC_CHECKPOINT);
    } finally {
      await restoreStartConfig(subject.container);
    }
    await waitFor(() => asked(marks), { timeout: 60000, interval: 200, label: 'the subject asks for the first message' });

    const processed = subject.getLastEventId();
    await advanceBlock(late);
    await subject.waitForEvent('block:processed', () => true, 60000, { afterId: processed });
    const complete = await subject.waitForEvent('hashSync:complete', () => true, 2 * SEARCH_WAIT_MS + 120000, { afterId: marks[SUBJECT] });
    expect(complete.id, 'fixture: the payment came during the first search').to.be.above(processed);
    expect((await subjectDb().appHashRecord(late)).syncAttempts, 'an attempt counted for a message nobody was asked for').to.equal(0);

    const again = marksOf();
    await driveUntil(subject, () => asked(again), { blocks: LOOKED_FOR_WITHIN_BLOCKS + 1, label: 'the subject asks for the late message' });
    const decided = await waitFor(() => decisionsSince(complete.id).some((d) => d.hash === late), {
      timeout: 2 * SEARCH_WAIT_MS + 60000, interval: 500, label: 'the late message looked for',
    }).then(() => decisionsSince(complete.id).find((d) => d.hash === late));
    expect(decided.asked, 'nodes asked for it').to.not.be.empty;
  });
});
