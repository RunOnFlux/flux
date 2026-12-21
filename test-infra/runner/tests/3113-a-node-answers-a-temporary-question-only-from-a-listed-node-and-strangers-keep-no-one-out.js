/*
 * A node judges the opener of a temporary connection before it completes the handshake. It opens
 * one only for a proof signed by a listed node, for this node, about now; it holds as many as it
 * may, closing the oldest of whoever holds the most for the next; and no number of strangers keeps
 * a listed node's question from being answered.
 *
 * The suite dials the node as another node would, from a routable address, with proofs it signs
 * with the fleet's keys. Each refusal is read from the HTTP answer and from the node's own record
 * of the temporary connections it holds; a proof that opens one is the canary beside them.
 *
 * hashSyncEphemeralInboundMax is 4 here, so a handful of connections fills it. For the last case
 * the subject and the node it asks are parted, so the subject's search (hashSyncMaxRounds 0: the
 * temporary round alone) has that one node to ask, which strangers are flooding. Those that forge
 * a signature are fewer than the proofs a node checks at once (16): that many kept busy would have
 * the node answer 503 to everyone, and the subject ask again at the next block.
 *
 * Five nodes: 5 dialers, 2 peers each way, the floor a submission needs. Nothing is submitted
 * through index 0 or asserted on it.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { nodeKey, userKey } from '../framework/keys.js';
import { nodeOutpoint } from '../framework/seed-helper.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { fluxosPid } from '../framework/container.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import {
  dialTemporary, proofFor, forgedProofFor, resetWhileJudged, flood,
} from '../framework/temporary-connection.js';
import {
  ASK_NO_PEER, submitWithheld, payWithheld, partNodes,
} from '../framework/missing-message.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 3;
const ASKED = 2;
const SUBMITTER = 1;
const MOST_HELD = 4;
const HASH_SYNC_CHECKPOINT = 'hashSync:beforeSelect';
const MAX_CONNECTIONS = 4000;
// Outside the two minutes a proof is good for, either side, by more than two clocks here differ.
const STALE_MS = 130000;

describe('a temporary question is taken only from a listed node', function () {
  let env;
  let asked;
  let pid;
  const opened = [];
  dumpLogsOnFailure(() => env);

  const held = async () => (await asked.getTestState('peers')).temporaryInbound;
  const dial = async (options) => {
    const answer = await dialTemporary(asked, options);
    if (answer.ws) opened.push(answer.ws);
    return answer;
  };
  const refused = async (options, reason) => {
    const { status, reason: given } = await dial(options);
    expect({ status, reason: given }).to.deep.equal({ status: 403, reason });
    expect(await held(), 'temporary connections held').to.deep.equal([]);
  };
  // The key of the fleet's n-th node, 1-based: any listed node may ask.
  const listed = (n) => nodeKey(n);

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
          hashSyncMaxRounds: 0,
          hashSyncEphemeralInboundMax: MOST_HELD,
        },
      },
    });
    await bootAndPeer(env);
    await stopTicker();
    asked = env.clients[ASKED];
    pid = await fluxosPid(asked.container);
  });

  afterEach(async function () {
    this.timeout(60000);
    opened.splice(0).forEach((ws) => ws.terminate());
    if (asked) await waitFor(async () => (await held()).length === 0, { timeout: 30000, interval: 200, label: 'the suite\'s connections are gone' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('opens one for a listed node\'s proof', async () => {
    const { status } = await dial({ proof: await proofFor(ASKED, listed(5)) });
    expect(status).to.equal(101);
    expect(await held()).to.have.length(1);
  });

  it('refuses one with no proof, on either peer route and however its path is written', async () => {
    await refused({}, 'no-proof');
    await refused({ path: '/ws/flux' }, 'no-proof');
    await refused({ path: '/ws/FLUX/16127' }, 'no-proof');
    await refused({ proof: 'bm90IGEgcHJvb2Y' }, 'no-proof');
  });

  it('refuses a listed key named by one that does not hold it', async () => {
    await refused({ proof: await forgedProofFor(ASKED, listed(5)) }, 'unproven');
  });

  it('refuses a proof whose key is no listed node\'s', async () => {
    await refused({ proof: await proofFor(ASKED, userKey()) }, 'unproven');
  });

  it('refuses a proof made for another node', async () => {
    await refused({ proof: await proofFor(ASKED, listed(5), { to: nodeOutpoint(SUBJECT) }) }, 'not-for-this-node');
  });

  it('refuses a proof signed long ago, far ahead, or at no time', async () => {
    await refused({ proof: await proofFor(ASKED, listed(5), { at: Date.now() - STALE_MS }) }, 'proof-time');
    await refused({ proof: await proofFor(ASKED, listed(5), { at: Date.now() + STALE_MS }) }, 'proof-time');
    await refused({ proof: await proofFor(ASKED, listed(5), { at: 'now' }) }, 'no-proof');
  });

  it('refuses a port no node serves on', async () => {
    await refused({ path: '/ws/flux/22', proof: await proofFor(ASKED, listed(5)) }, 'port-not-allowed');
  });

  it('goes on running when openers are gone before they are judged', async function () {
    this.timeout(120000);
    await resetWhileJudged(asked, await proofFor(ASKED, listed(5)), 100);
    await resetWhileJudged(asked, await forgedProofFor(ASKED, listed(5)), 100);

    expect((await dial({ proof: await proofFor(ASKED, listed(4)) })).status, 'the node answers the next').to.equal(101);
    expect(await fluxosPid(asked.container), 'FluxOS exited and was started again').to.equal(pid);
  });

  it('closes the oldest of the signer holding the most to take one more', async function () {
    this.timeout(60000);
    const open = async (n) => {
      const connection = await dial({ proof: await proofFor(ASKED, listed(n)) });
      expect(connection.status, `node ${n}'s connection`).to.equal(101);
      return connection;
    };
    const first = await open(1);
    const many = [await open(5), await open(5), await open(5)];
    expect(await held(), 'fixture: as many as it may hold').to.have.length(MOST_HELD);

    const second = await open(2);
    await waitFor(() => many[0].closed() !== null, { timeout: 10000, interval: 100, label: 'the oldest of the one holding most is closed' });
    const third = await open(3);
    await waitFor(() => many[1].closed() !== null, { timeout: 10000, interval: 100, label: 'its next is closed' });
    expect([first, second, third, many[2]].map((c) => c.closed()), 'the others').to.deep.equal([null, null, null, null]);

    // Now each is another node's: the oldest of them all goes.
    const fourth = await open(4);
    await waitFor(() => first.closed() !== null, { timeout: 10000, interval: 100, label: 'the oldest of all is closed' });
    expect([...many.slice(0, 2), first].map((c) => c.closed())).to.deep.equal([MAX_CONNECTIONS, MAX_CONNECTIONS, MAX_CONNECTIONS]);
    expect([second, third, fourth, many[2]].map((c) => c.closed())).to.deep.equal([null, null, null, null]);
    expect(await held()).to.have.length(MOST_HELD);
  });

  it('answers a listed node\'s question while strangers flood it', async function () {
    this.timeout(600000);
    const subject = env.clients[SUBJECT];
    const holding = subject.getLastEventId();
    await subject.holdCheckpoint(HASH_SYNC_CHECKPOINT);
    const hash = await submitWithheld(env, { name: `e2eflooded${Date.now()}`, submitter: SUBMITTER, without: [SUBJECT] });
    await payWithheld(env, hash, { without: [SUBJECT] });
    await partNodes(env, SUBJECT, ASKED);
    await driveUntil(subject, () => subject.getEventBuffer().some((e) => e.id > holding
      && e.event === 'checkpoint:held' && e.data.name === HASH_SYNC_CHECKPOINT), { blocks: 5, label: 'a hash sync held on the subject' });

    const silent = flood(asked, { lanes: 200 });
    const forging = flood(asked, { lanes: 6, proof: await forgedProofFor(ASKED, listed(5)) });
    try {
      await waitFor(() => (silent.answers[403] ?? 0) > 200 && (forging.answers[403] ?? 0) > 6, {
        timeout: 60000, interval: 100, label: 'the node refuses the strangers',
      });
      const asking = subject.getLastEventId();
      await subject.releaseCheckpoint(HASH_SYNC_CHECKPOINT);
      const round = (await subject.waitForEvent('hashSync:ephemeralRound', () => true, 120000, { afterId: asking })).data;

      expect(round.asked).to.deep.equal([`${asked.ip}:16127`]);
      expect(round).to.include({ requested: 1, unresolved: 0 });
      expect(await dbClient(SUBJECT + 1).holdsPermanentMessage(hash)).to.equal(true);
    } finally {
      await Promise.all([silent.stop(), forging.stop()]);
    }
    expect([silent.answers[101], forging.answers[101]], 'strangers let in').to.deep.equal([undefined, undefined]);
    expect(await fluxosPid(asked.container), 'FluxOS exited and was started again').to.equal(pid);
  });
});
