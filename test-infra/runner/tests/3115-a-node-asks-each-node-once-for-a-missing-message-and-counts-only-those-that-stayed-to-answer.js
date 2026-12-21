/*
 * A node keeps, for each message it is missing, the nodes it asked and got nothing from. Until
 * enough were asked it looks again at every block, of nodes it did not ask; it starts over once
 * there is nobody left to ask; and a node whose connection ended before the wait for its answer
 * was over is not one of them. Once enough were asked the message waits out the ladder's 100 blocks.
 *
 * Enough is 3 here (hashSyncReachedBeforeBackoff). The messages are ones no node holds, so every
 * search ends with nothing found, and each decision names the nodes it counted. The subject is
 * first cut off from all but one node, which it asks at one block, not at the next, and again at
 * the one after; joined to the rest, it asks only them.
 *
 * Its payment blocks ask no peer themselves (ASK_NO_PEER), and no discovery pass reconnects what
 * the suite parts. Five nodes, every one peering with every other; each dials the two after it, so
 * the subject's one node is one that dialled it, which a round of peers asks. Index 0 is asked like
 * the rest and nothing is asserted of its peers.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { advanceBlock, stopTicker } from '../framework/daemon-control.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { ASK_NO_PEER, requestsFrom, neverHeld } from '../framework/missing-message.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 3;
const KEPT = 1;
const CUT = [0, 2, 4];
const OTHERS = [0, 1, 2, 4];
const ENOUGH = 3;
const FIRST_WAIT_BLOCKS = 100;
// Long enough to stop a node inside a round's wait for answers.
const SETTLE_MS = 20000;

describe('the nodes a missing message was asked of', function () {
  let env;
  let subject;
  const subjectDb = () => dbClient(SUBJECT + 1);
  dumpLogsOnFailure(() => env);

  const keyOf = (i) => `${env.clients[i].ip}:16127`;
  const marksOf = () => env.clients.map((client) => client.getLastEventId());
  const requests = (marks) => OTHERS.map((i) => requestsFrom(env.clients[i], subject, marks[i]));
  const decisionFor = (hash, afterId) => subject.getEventBuffer()
    .filter((e) => e.id > afterId && e.event === 'hashSync:backoff')
    .flatMap((e) => e.data.decisions).find((d) => d.hash === hash);
  // Mines one block and waits for what the search it starts decides about the message.
  const search = async (hash) => {
    const marks = marksOf();
    await advanceBlock();
    await waitFor(() => decisionFor(hash, marks[SUBJECT]), { timeout: 180000, interval: 250, label: 'the search a block starts decides' });
    return { ...decisionFor(hash, marks[SUBJECT]), requests: requests(marks) };
  };
  // Pays for a message no node holds, and returns once the subject has recorded the payment.
  const pay = async () => {
    const hash = neverHeld();
    await advanceBlock(hash);
    await waitFor(() => subjectDb().appHashRecord(hash), { timeout: 60000, interval: 200, label: 'the subject records the payment' });
    return hash;
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      nodeConfigOverrides: { [SUBJECT]: ASK_NO_PEER },
      configOverrides: {
        fluxapps: {
          discoveryRetryMs: 24 * 60 * 60 * 1000,
          admissionLinkTarget: 0,
          hashSyncReachedBeforeBackoff: ENOUGH,
          hashSyncEphemeralPeers: 5,
          hashSyncSettleMs: SETTLE_MS,
          hashSyncBufferMs: SETTLE_MS,
        },
      },
    });
    await bootAndPeer(env);
    await stopTicker();
    subject = env.clients[SUBJECT];
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('are asked once each, counted across blocks, and asked again only when nobody else is left', async function () {
    this.timeout(1200000);
    await env.partitionGroups([SUBJECT], CUT);
    const { outbound, inbound } = await subject.getTestState('peers');
    expect([...outbound, ...inbound].map((p) => p.ip), 'fixture: the subject holds one peer').to.deep.equal([env.clients[KEPT].ip]);
    const hash = await pay();
    const only = [0, 1, 0, 0];

    const first = await search(hash);
    expect(first).to.deep.include({ asked: [keyOf(KEPT)], counted: false, requests: only });
    const second = await search(hash);
    expect(second.requests, 'a node asked is asked again at the next block').to.deep.equal([0, 0, 0, 0]);
    expect(second).to.deep.include({ asked: [keyOf(KEPT)], counted: false });
    const third = await search(hash);
    expect(third, 'nobody left to ask, and none is asked again').to.deep.include({ asked: [keyOf(KEPT)], counted: false, requests: only });
    expect((await subjectDb().appHashRecord(hash)).syncAttempts, 'attempts counted').to.equal(0);

    await env.healPartition([SUBJECT], CUT);
    const joined = await search(hash);

    expect(joined.requests, 'requests the nodes were sent once all could be').to.deep.equal([1, 0, 1, 1]);
    expect(joined.asked).to.have.members(OTHERS.map(keyOf));
    expect(joined.counted).to.equal(true);
    const record = await subjectDb().appHashRecord(hash);
    expect(record.syncAttempts).to.equal(1);
    expect(record.nextRetryHeight - (await subjectDb().explorerHeight()), 'blocks until it is asked for again').to.be.within(FIRST_WAIT_BLOCKS, 500);
  });

  it('do not include one that went away before the wait for its answer was over', async function () {
    this.timeout(900000);
    const GONE = 2;
    const gone = env.clients[GONE];
    const hash = await pay();
    const marks = marksOf();
    await advanceBlock();
    await waitFor(() => requestsFrom(gone, subject, marks[GONE]) > 0, { timeout: 120000, interval: 50, label: 'the node that goes away is asked' });
    expect(decisionFor(hash, marks[SUBJECT]), 'fixture: the search was over before the node went').to.equal(undefined);
    const wasAsked = requestsFrom(gone, subject, marks[GONE]);
    await crashFluxos(gone.container, { hold: true });
    try {
      await waitFor(() => decisionFor(hash, marks[SUBJECT]), { timeout: 180000, interval: 250, label: 'the search decides' });
    } finally {
      await releaseFluxos(gone.container);
    }

    expect(wasAsked, 'requests it was sent').to.equal(1);
    const { asked } = decisionFor(hash, marks[SUBJECT]);
    expect(asked, 'the node that went away was counted').to.not.include(keyOf(GONE));
    const stayed = OTHERS.filter((i) => i !== GONE && requestsFrom(env.clients[i], subject, marks[i]) > 0);
    expect(stayed, 'fixture: another node was asked too').to.not.be.empty;
    expect(asked, 'the nodes asked that stayed').to.have.members(stayed.map(keyOf));
  });
});
