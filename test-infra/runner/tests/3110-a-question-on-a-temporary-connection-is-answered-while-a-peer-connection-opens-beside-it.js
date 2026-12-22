/*
 * A node asking for a message over a temporary connection is answered, and stores the message,
 * when the node it asked opens a peer connection to it while the question is in hand.
 *
 * The asked node dials the asker before the question reaches it, and that dial opens after the
 * question has arrived and before the answer goes out: the order in which a node holding the
 * temporary connection as a peer weighs the two as a crossing pair, keeps its own dial (the
 * lower address dialed it) and closes the connection the question came on. Packet holds and
 * two checkpoints put the events in that order every run:
 *
 *   1. The subject holds no copy of the message: it is withheld from the subject while it
 *      gossips, and the subject's payment block asks no peer for it, as a node holding fewer
 *      peers than minHashSyncPeers does not (12 on mainnet; the subject's is set past the
 *      fleet). Hash sync is held shut on the subject until the round, so nothing else fetches
 *      it.
 *   2. The subject and the asked node hold no connection to each other, and the subject holds
 *      one to every other node, so a temporary round has the asked node, and only it, to ask.
 *      hashSyncMaxRounds 0 sends the subject's hash sync straight to that round.
 *   3. The asked node dials the subject with its opening held at the subject; the round starts
 *      and its question is held at the asked node before the answer; the opening is released
 *      and the dial opens; then the answer is released.
 *
 * hashSyncSettleMs and hashSyncBufferMs are raised so the round waits out the held answer, and
 * wsHandshakeTimeoutMs so the asked node's held dial is retransmitted until it is released, however
 * long the round takes to put its question.
 *
 * Five nodes: 5 dialers, 2 peers each way, the floor a submission needs, and every node peers
 * with every other. Nothing is submitted through index 0 or asserted on it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { appOwnerKey, nodeKey, fluxTeamKey } from '../framework/keys.js';
import {
  buildAppSpec, registerApp, signAppSpec, hashOfSigned,
} from '../framework/app-helper.js';
import {
  advanceBlock, driveUntil, queueAppTx, stopTicker,
} from '../framework/daemon-control.js';
import { relayedToFleet } from '../framework/fleet-chain.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { hold, release } from '../framework/packet-hold.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { authenticate } from '../auth.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 3;
// A lower address than the subject's, so its own dial is the one a crossing pair keeps.
const ASKED = 2;
const SUBMITTER = 1;
const API_PORT = 16127;
const HASH_SYNC_CHECKPOINT = 'hashSync:beforeSelect';
const ANSWER_CHECKPOINT = 'hashRequest:beforeAnswer';
// Bounds on a loaded box: the round reaching the asked node, and the held opening's next
// retransmit after its release (1, 3, 7, 15, 31 s after the dial began).
const QUESTION_HELD_MS = 120000;
const DIAL_OPEN_MS = 90000;

describe('a question on a temporary connection is answered while a peer connection opens beside it', function () {
  let env;
  let subject;
  let asked;
  let hash;
  let round;
  let askedMark;
  dumpLogsOnFailure(() => env);

  const owner = appOwnerKey();
  const name = `e2etempask${Date.now()}`;
  const spec = buildAppSpec({
    name,
    ownerKey: owner,
    instances: 1,
    compose: [{
      name,
      description: 'temporary connection test container',
      repotag: `${REGISTRY_REPO_HOST}/e2e-pause:v1`,
      ports: [],
      domains: [''],
      environmentParameters: [],
      commands: [],
      containerPorts: [80],
      containerData: '/tmp',
      cpu: 0.1,
      ram: 100,
      hdd: 1,
      repoauth: '',
    }],
  });
  const auth = new Map();
  const call = async (client, path) => {
    const res = await fetch(`${client.url}${path}`, { headers: { zelidauth: auth.get(client) } });
    return res.json();
  };
  const heldWith = async (client, other) => {
    const { outbound, inbound } = await client.getTestState('peers');
    return [...outbound, ...inbound].filter((p) => p.ip === other.ip);
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      // Peer once at boot, then never again on its own: the only dial between the subject and
      // the asked node after they part is the one this suite makes.
      nodeConfigOverrides: { [SUBJECT]: { fluxapps: { minHashSyncPeers: 99 } } },
      configOverrides: {
        fluxapps: {
          discoveryRetryMs: 24 * 60 * 60 * 1000,
          admissionLinkTarget: 0,
          hashSyncMaxRounds: 0,
          hashSyncSettleMs: 120000,
          hashSyncBufferMs: 120000,
          wsHandshakeTimeoutMs: 300000,
        },
      },
    });
    await bootAndPeer(env);
    await stopTicker();
    subject = env.clients[SUBJECT];
    asked = env.clients[ASKED];
    for (const client of [subject, asked]) {
      // eslint-disable-next-line no-await-in-loop
      auth.set(client, (await authenticate(client.url, fluxTeamKey())).zelidauth);
    }

    // 1. The subject never receives the message, and nothing but the held hash sync can fetch it.
    const hashSyncHeld = subject.getLastEventId();
    await subject.holdCheckpoint(HASH_SYNC_CHECKPOINT);
    const signed = await signAppSpec(spec, 'fluxappregister', owner);
    hash = hashOfSigned(signed);
    await subject.withholdMessage(hash);
    const result = await registerApp(env.clients[SUBMITTER].url, nodeKey(SUBMITTER + 1), spec, 'fluxappregister', { ownerKey: owner, signed });
    expect(result.status, `registration: ${JSON.stringify(result.data)}`).to.equal('success');
    const others = env.clients.map((c, i) => i).filter((i) => i !== SUBJECT);
    await waitFor(() => relayedToFleet(env, hash, { indices: others }), { timeout: 30000, interval: 2000, label: `the message relayed to nodes ${others}` });
    const paid = subject.getLastEventId();
    await queueAppTx(hash);
    await advanceBlock();
    await subject.waitForEvent('app:paidMessageNotHeld', (d) => d.hash === hash, 60000, { afterId: paid });
    await subject.releaseMessage(hash);
    expect(await dbClient(SUBJECT + 1).holdsPermanentMessage(hash), 'fixture: the subject holds no copy').to.equal(false);

    // 2. The subject and the asked node part; the subject keeps every other node.
    await Promise.all([
      call(subject, `/flux/removepeer/${asked.ip}:${API_PORT}`),
      call(subject, `/flux/removeincomingpeer/${asked.ip}:${API_PORT}`),
      call(asked, `/flux/removepeer/${subject.ip}:${API_PORT}`),
      call(asked, `/flux/removeincomingpeer/${subject.ip}:${API_PORT}`),
    ]);
    await waitFor(async () => !(await heldWith(subject, asked)).length && !(await heldWith(asked, subject)).length,
      { timeout: 15000, interval: 200, label: 'the subject and the asked node hold no connection' });
    await driveUntil(subject, () => subject.getEventBuffer().some((e) => e.id > hashSyncHeld
      && e.event === 'checkpoint:held' && e.data.name === HASH_SYNC_CHECKPOINT), { blocks: 20, label: 'a hash sync held on the subject' });

    // 3. The asked node's dial is in flight when the question reaches it, and opens before it answers.
    await asked.holdCheckpoint(ANSWER_CHECKPOINT, subject.ip);
    const opening = await hold(subject, { from: asked.ip, dport: API_PORT, syn: true });
    const dial = await call(asked, `/flux/addpeer/${subject.ip}:${API_PORT}`);
    expect(dial.status, `the asked node dials the subject: ${JSON.stringify(dial)}`).to.equal('success');
    // The round asks every listed node the subject holds no connection to: it still holds all the others.
    const rest = env.clients.filter((c, i) => i !== SUBJECT && i !== ASKED);
    for (const other of rest) {
      // eslint-disable-next-line no-await-in-loop
      expect((await heldWith(subject, other)).some((p) => p.alive), `fixture: the subject holds ${other.ip}`).to.equal(true);
    }
    const asking = subject.getLastEventId();
    askedMark = asked.getLastEventId();
    await subject.releaseCheckpoint(HASH_SYNC_CHECKPOINT);
    await asked.waitForEvent('checkpoint:held', (d) => d.name === ANSWER_CHECKPOINT && d.key === subject.ip, QUESTION_HELD_MS, { afterId: askedMark });
    await release(opening);
    await waitFor(async () => (await asked.getTestState('peers')).outbound.some((p) => p.ip === subject.ip && p.alive),
      { timeout: DIAL_OPEN_MS, interval: 200, label: "the asked node's dial to the subject open" });
    await asked.releaseCheckpoint(ANSWER_CHECKPOINT, subject.ip);
    round = (await subject.waitForEvent('hashSync:ephemeralRound', () => true, 120000, { afterId: asking })).data;
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('asks the one node it holds no connection to', () => {
    expect(round.asked).to.deep.equal([`${asked.ip}:${API_PORT}`]);
  });

  it('resolves the message in that round and holds it', async () => {
    // Published once the answer is sent, which can be after the round has its message.
    const answered = await asked.waitForEvent('hashRequest:responded', (d) => d.peer.split(':')[0] === subject.ip, 30000, { afterId: askedMark });
    expect(answered.data.found, 'messages the asked node sent').to.equal(1);
    expect(round).to.include({ requested: 1, unresolved: 0 });
    expect(await dbClient(SUBJECT + 1).holdsPermanentMessage(hash)).to.equal(true);
  });
});
