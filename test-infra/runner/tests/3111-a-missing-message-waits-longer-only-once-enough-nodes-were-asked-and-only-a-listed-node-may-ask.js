/*
 * A missing message that a node could ask too few nodes for is asked for again at the next block,
 * not after the ladder's wait; and a node holds a temporary connection only once its opener proves
 * it is a listed node.
 *
 * The subject is left holding one connection, to a node it dialled, which a peer round does not ask
 * and which never received the message either, and is cut off from every other node, so its
 * temporary round reaches none. Its hash sync therefore asks fewer nodes than
 * hashSyncReachedBeforeBackoff (2 here). Once it is joined to the fleet again, the next block's
 * retry finds the message. Counted as an attempt instead, the message would wait 100 blocks.
 *
 * The message is withheld from the subject and its one peer while it gossips, and their payment
 * blocks ask no peer for it (minHashSyncPeers past the fleet, as a node holding fewer peers than
 * mainnet's 12 asks none); hash sync is held shut on both until the case releases it.
 *
 * Five nodes: 5 dialers, 2 peers each way, the floor a submission needs, every node peering with
 * every other. Nothing is submitted through index 0 or asserted on it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { appOwnerKey, nodeKey } from '../framework/keys.js';
import {
  buildAppSpec, registerApp, signAppSpec, hashOfSigned,
} from '../framework/app-helper.js';
import {
  advanceBlock, driveUntil, getState, queueAppTx, stopTicker,
} from '../framework/daemon-control.js';
import { relayedToFleet } from '../framework/fleet-chain.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { execInContainer } from '../framework/container.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 3;
// A node the subject dials (each node dials the two after it), kept as its one peer.
const KEPT = 4;
const CUT = [0, 1, 2];
const SUBMITTER = 1;
const API_PORT = 16127;
const HASH_SYNC_CHECKPOINT = 'hashSync:beforeSelect';
// The block after the subject can ask again, and one more; the ladder's first wait is 100.
const ASKED_AGAIN_WITHIN_BLOCKS = 2;
const EPHEMERAL_UNPROVEN = 4022;

describe('a missing message waits longer only once enough nodes were asked, and only a listed node may ask', function () {
  let env;
  let subject;
  let hash;
  let backoff;
  dumpLogsOnFailure(() => env);

  const owner = appOwnerKey();
  const name = `e2easkedfew${Date.now()}`;
  const spec = buildAppSpec({
    name,
    ownerKey: owner,
    instances: 1,
    compose: [{
      name,
      description: 'hash backoff test container',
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
  const height = async () => (await getState()).currentHeight;

  before(async function () {
    this.timeout(900000);
    const askNoPeer = { fluxapps: { minHashSyncPeers: 99 } };
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      nodeConfigOverrides: { [SUBJECT]: askNoPeer, [KEPT]: askNoPeer },
    });
    await bootAndPeer(env);
    await stopTicker();
    subject = env.clients[SUBJECT];
    const kept = env.clients[KEPT];

    const held = subject.getLastEventId();
    await Promise.all([subject, kept].map((client) => client.holdCheckpoint(HASH_SYNC_CHECKPOINT)));
    const signed = await signAppSpec(spec, 'fluxappregister', owner);
    hash = hashOfSigned(signed);
    await Promise.all([subject, kept].map((client) => client.withholdMessage(hash)));
    const result = await registerApp(env.clients[SUBMITTER].url, nodeKey(SUBMITTER + 1), spec, 'fluxappregister', { ownerKey: owner, signed });
    expect(result.status, `registration: ${JSON.stringify(result.data)}`).to.equal('success');
    await waitFor(() => relayedToFleet(env, hash, { indices: CUT }), { timeout: 30000, interval: 2000, label: `the message relayed to nodes ${CUT}` });
    const paid = subject.getLastEventId();
    const paidAt = CUT.map((i) => env.clients[i].getLastEventId());
    await queueAppTx(hash);
    await advanceBlock();
    await subject.waitForEvent('app:paidMessageNotHeld', (d) => d.hash === hash, 60000, { afterId: paid });
    await Promise.all([subject, kept].map((client) => client.releaseMessage(hash)));
    // Each node stores the message when it processes the payment block, in its own time; its
    // unpromoted copy is removed only once it has, so no state sync brings it to the subject.
    await Promise.all(CUT.map(async (i, at) => {
      await env.clients[i].waitForEvent('app:specStored', (d) => d.hash === hash, 120000, { afterId: paidAt[at] });
      await dbClient(i + 1).deleteTemporaryMessages(hash);
      expect(await dbClient(i + 1).holdsPermanentMessage(hash), `fixture: node ${i} holds the message`).to.equal(true);
    }));
    for (const i of [SUBJECT, KEPT]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await dbClient(i + 1).holdsPermanentMessage(hash), `fixture: node ${i} holds no copy`).to.equal(false);
    }

    await env.partitionGroups([SUBJECT], CUT);
    const { outbound, inbound } = await subject.getTestState('peers');
    expect([...outbound, ...inbound].map((p) => p.ip), 'fixture: the subject holds one peer').to.deep.equal([kept.ip]);

    await driveUntil(subject, () => subject.getEventBuffer().some((e) => e.id > held
      && e.event === 'checkpoint:held' && e.data.name === HASH_SYNC_CHECKPOINT), { blocks: 10, label: 'a hash sync held on the subject' });
    const asking = subject.getLastEventId();
    await subject.releaseCheckpoint(HASH_SYNC_CHECKPOINT);
    backoff = (await subject.waitForEvent('hashSync:backoff', () => true, 120000, { afterId: asking })).data;
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('counts no attempt for a message asked of too few nodes', async () => {
    expect(backoff, 'asked of fewer nodes than the threshold').to.include({ counted: false });
    expect(backoff.reached).to.be.below(2);
    const record = await dbClient(SUBJECT + 1).appHashRecord(hash);
    expect(record.syncAttempts ?? 0, 'attempts counted').to.equal(0);
    expect(backoff.nextRetryHeight, 'asked for again at the next block').to.equal(backoff.height + 1);
    expect(record.nextRetryHeight, 'the record holds the decision').to.equal(backoff.nextRetryHeight);
  });

  it('asks for it again at the next block once it can, and stores it', async function () {
    this.timeout(600000);
    await env.healPartition([SUBJECT], CUT);
    // A peer round asks peers that dialled the subject, not those it dialled: it can ask once one
    // of the cut nodes has dialled it again.
    const cutIps = CUT.map((i) => env.clients[i].ip);
    await waitFor(async () => (await subject.getTestState('peers')).inbound.some((p) => cutIps.includes(p.ip) && p.alive),
      { timeout: 120000, interval: 1000, label: 'a cut node has dialled the subject again' });
    const from = await height();
    await driveUntil(subject, () => dbClient(SUBJECT + 1).holdsPermanentMessage(hash), {
      blocks: ASKED_AGAIN_WITHIN_BLOCKS, label: `the message stored within ${ASKED_AGAIN_WITHIN_BLOCKS} blocks of ${from}`,
    });
  });

  it('closes a temporary connection whose opener does not prove it is a listed node', async function () {
    this.timeout(60000);
    const target = env.clients[SUBMITTER];
    const before = (await target.getTestCounters())['peers:ephemeralProof'] ?? {};
    // From another node of the fleet, with FluxOS's own ws: a proof over the challenge, signed by no listed key.
    const script = `
      const WebSocket = require('/flux/node_modules/ws');
      const ws = new WebSocket('ws://${target.ip}:${API_PORT}/ws/flux/${API_PORT}', { headers: { 'x-flux-ephemeral': '1' } });
      ws.on('message', (data) => {
        const msg = JSON.parse(data);
        if (msg.type !== 'ephemeralChallenge') return;
        ws.send(JSON.stringify({ type: 'ephemeralProof', proof: {
          purpose: 'fluxnodeTemporaryQuestion', challenge: msg.challenge, pubKey: '04' + 'ab'.repeat(64), signature: 'forged',
        } }));
      });
      ws.on('close', (code) => { console.log('closed ' + code); process.exit(0); });
      setTimeout(() => { console.log('not closed'); process.exit(0); }, 20000);
    `;
    const run = await execInContainer(env.clients[KEPT].container, ['node', '-e', script]);
    expect(run.output.trim(), 'how the connection ended').to.equal(`closed ${EPHEMERAL_UNPROVEN}`);
    const after = (await target.getTestCounters())['peers:ephemeralProof'] ?? {};
    expect((after.unproven ?? 0) - (before.unproven ?? 0), 'proofs refused').to.equal(1);
  });
});
