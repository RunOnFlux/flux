/*
 * A node missing more messages than one request carries reads its peers' logs before it asks for
 * them by hash. While it goes on asking at every block, a log read to its end that did not hold
 * them is not read again; a peer that joins has its log read; and a read that fails, at the peer
 * or because this node's own database refuses what it is sent, is made again after 1, 2, 4 …
 * blocks. Asking by hash goes on at every block throughout.
 *
 * The subject asks at every block because it can reach fewer nodes than hashSyncReachedBeforeBackoff,
 * set past the fleet here, and opens no temporary connection. It holds one peer whose log a bulk
 * fetch reads, one that dialled it; the second joins part way. Every block is one search, so a
 * read or none is known for each. Only `find` and `insert` on one collection of one node fail.
 * Index 0 is never asserted on.
 *
 * What a read that finishes after the wait of a hundred blocks does is 3108's.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { advanceBlock, stopTicker } from '../framework/daemon-control.js';
import { failCommands } from '../framework/mongo-control.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { requestsFrom } from '../framework/missing-message.js';
import { buildMessageLog, seedMessageLog, messagesNotKept, peerKey } from '../framework/message-log.js';
import { askablePeers } from '../framework/stub-peer-helper.js';
import { askToBeDialed } from '../framework/peer-topology.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 3;
const PEER = 1;
const JOINS = 2;
const CUT = [0, 2, 4];
const GLOBAL_DB = 'globalzelapps';
const MESSAGES = 'zelappsmessages';
const STAGE = 'zelappsmessagesstaging';
const ANSWER_CHECKPOINT = 'hashRequest:beforeAnswer';
const SEARCH_CHECKPOINT = 'hashSync:beforeSelect';

describe('a node asking for many messages at every block', function () {
  let env;
  let subject;
  let first;
  let second;
  const failing = new Set();
  dumpLogsOnFailure(() => env);

  // Fails the commands until the returned release is called, or the case ends.
  const fail = async (node, collection, command) => {
    const off = await failCommands(node + 1, GLOBAL_DB, collection, { commands: [command] });
    const release = async () => { failing.delete(release); return off(); };
    failing.add(release);
    return release;
  };
  const since = (mark, event) => subject.getEventBuffer().filter((e) => e.id > mark && e.event === event);
  // Starts a search, by a block unless told how, and answers what it did: the log reads it made,
  // and the requests by hash the peer was sent.
  const search = async (start = advanceBlock) => {
    const mark = subject.getLastEventId();
    const peerMark = env.clients[PEER].getLastEventId();
    await start();
    await waitFor(() => since(mark, 'hashSync:backoff').length > 0, { timeout: 180000, interval: 100, label: 'the search a block starts decides' });
    return {
      reads: since(mark, 'hashSync:bulkFetched').flatMap((e) => e.data.peers),
      requests: requestsFrom(env.clients[PEER], subject, peerMark),
    };
  };
  const searches = async (count) => {
    const made = [];
    for (let i = 0; i < count; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      made.push(await search());
    }
    return made;
  };
  const readAt = (made) => made.flatMap(({ reads }, i) => (reads.length ? [i] : []));
  const sum = (made) => made.reduce((total, { requests }) => total + requests, 0);

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          discoveryRetryMs: 24 * 60 * 60 * 1000,
          admissionLinkTarget: 0,
          hashSyncReachedBeforeBackoff: 10,
          hashSyncEphemeralPeers: 0,
        },
      },
    });
    await bootAndPeer(env);
    await stopTicker();
    subject = env.clients[SUBJECT];
    const name = `e2eLogOnce${Date.now()}`;
    first = await buildMessageLog({ env, name: `${name}a`, apps: 10, updates: 59, height: env.initialHeight - 2000 });
    second = await buildMessageLog({ env, name: `${name}b`, apps: 10, updates: 59, height: env.initialHeight - 1200 });
    await env.partitionGroups([SUBJECT], CUT);
    expect(await askablePeers(subject), 'fixture: the peers whose logs it may read').to.deep.equal([peerKey(PEER)]);
  });

  // A case that fails leaves nothing failing or held for the next.
  afterEach(async function () {
    for (const release of [...failing]) {
      // eslint-disable-next-line no-await-in-loop
      await release().catch(() => {});
    }
    await Promise.all((env?.clients ?? []).map((client) => client?.releaseAllCheckpoints().catch(() => {})));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('reads a log that cannot be read again after 1, 2, then 4 blocks, asking by hash meanwhile', async function () {
    this.timeout(900000);
    const release = await fail(PEER, MESSAGES, 'find');
    await dbClient(SUBJECT + 1).seedAppHashes(first.map((m) => ({ ...m.hashEntry, message: false })));

    const made = await searches(8);

    expect(readAt(made), JSON.stringify(made)).to.deep.equal([0, 1, 3, 7]);
    made.flatMap(({ reads }) => reads).forEach((read) => {
      expect(read.peer).to.equal(peerKey(PEER));
      expect(read.error, 'fixture: the read failed').to.be.a('string');
    });
    expect(sum(made.filter(({ reads }) => !reads.length)), 'requests by hash at the blocks no log was read at').to.be.above(0);
    expect(await release(), 'fixture: commands failed at the peer').to.be.above(3);
  });

  it('reads it once more when it can be, and not again once it was read to its end', async function () {
    this.timeout(900000);
    const until = await searches(8);
    expect(readAt(until), JSON.stringify(until)).to.deep.equal([7]);
    const [read] = until[7].reads;
    expect(read.error, 'the read').to.equal(undefined);
    expect(read).to.include({ peer: peerKey(PEER), staged: 0 });

    const later = await searches(6);

    expect(readAt(later), JSON.stringify(later)).to.deep.equal([]);
    expect(sum(later), 'requests by hash').to.be.above(1);
    expect(await dbClient(SUBJECT + 1).appHashRecords({ message: false, syncAttempts: { $gt: 0 } }), 'attempts counted').to.deep.equal([]);
  });

  it('reads the log of a node that joins, once, and not the other again', async function () {
    this.timeout(600000);
    await env.healPartition([SUBJECT], [JOINS]);
    await askToBeDialed(subject, env.clients[JOINS]);
    await waitFor(async () => (await askablePeers(subject)).includes(peerKey(JOINS)), { timeout: 60000, interval: 250, label: 'the second node joins' });

    const made = await searches(4);

    expect(made.map(({ reads }) => reads.map(({ peer }) => peer))).to.deep.equal([[peerKey(JOINS)], [], [], []]);
  });

  it('takes the messages by hash from a node that came to hold them after its log was read', async function () {
    this.timeout(900000);
    await seedMessageLog({ log: first, servers: [PEER] });
    const mark = subject.getLastEventId();

    // With both nodes asked before, one search may find nobody left to ask.
    for (let i = 0; i < 4 && (await messagesNotKept(SUBJECT, first)).length; i += 1) {
      const from = subject.getLastEventId();
      // eslint-disable-next-line no-await-in-loop
      await advanceBlock();
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => since(from, 'hashSync:backoff').length > 0 || !(await messagesNotKept(SUBJECT, first)).length, { timeout: 300000, interval: 1000, label: 'the search ends' });
    }

    // A search ends when answers stop arriving, and the node stores them after that: it says
    // so of each message as it is stored.
    const told = () => new Set(since(mark, 'app:specApplied').map((e) => e.data.hash));
    await waitFor(() => { const stored = told(); return first.every((m) => stored.has(m.hash)); }, { timeout: 120000, interval: 500, label: 'the node says it stored every message' })
      .catch(() => {});

    const notKept = await messagesNotKept(SUBJECT, first);
    expect(notKept, JSON.stringify(notKept.slice(0, 3))).to.deep.equal([]);
    expect(since(mark, 'hashSync:bulkFetched'), 'logs read').to.deep.equal([]);
  });

  it('waits the same when its own database refuses what a log holds, and takes it all once it does not', async function () {
    this.timeout(900000);
    // No answer by hash, so only a log can bring them.
    await Promise.all([PEER, JOINS].map((i) => env.clients[i].holdCheckpoint(ANSWER_CHECKPOINT, subject.ip)));
    await seedMessageLog({ log: second, servers: [PEER, JOINS] });
    const release = await fail(SUBJECT, STAGE, 'insert');
    // The search that took the last message may still be waiting for more, and would look for these
    // past its reading of logs. One held at its start began after it ended.
    const seeded = subject.getLastEventId();
    await subject.holdCheckpoint(SEARCH_CHECKPOINT);
    await dbClient(SUBJECT + 1).seedAppHashes(second.map((m) => ({ ...m.hashEntry, message: false })));
    const held = () => since(seeded, 'checkpoint:held').some((e) => e.data.name === SEARCH_CHECKPOINT);
    await waitFor(async () => { if (!held()) await advanceBlock(); return held(); }, { timeout: 180000, interval: 2000, label: 'a search held at its start' });

    const made = [await search(() => subject.releaseCheckpoint(SEARCH_CHECKPOINT)), ...await searches(3)];

    expect(readAt(made), JSON.stringify(made)).to.deep.equal([0, 1, 3]);
    made.flatMap(({ reads }) => reads).forEach((read) => {
      expect(read.received, 'fixture: the peer sent its log').to.be.above(0);
      expect(read).to.include({ staged: 0 });
      expect(read.error).to.be.a('string');
    });
    expect(await release(), 'fixture: writes refused').to.be.above(3);

    expect(readAt(await searches(3)), 'the rest of the wait').to.deep.equal([]);
    const mark = subject.getLastEventId();
    await advanceBlock();
    await waitFor(() => since(mark, 'hashSync:bulkFetched').length > 0, { timeout: 180000, interval: 250, label: 'the log is read at the end of its wait' });
    expect(since(mark, 'hashSync:bulkFetched')[0].data.processed).to.equal(second.length);
    await waitFor(async () => !(await messagesNotKept(SUBJECT, second)).length, { timeout: 60000, interval: 1000, label: 'every message kept' });
  });
});
