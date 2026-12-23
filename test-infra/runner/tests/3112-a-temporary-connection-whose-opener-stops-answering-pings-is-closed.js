/*
 * A temporary connection whose opener stops answering pings is closed by the node it reached, as a
 * peer is, after the pongs a peer may miss.
 *
 * The subject asks, over a temporary connection, the one node it holds no connection to, and that
 * node holds its answer, so the connection stays open. The subject's round waits two minutes for the
 * answer (hashSyncSettleMs, hashSyncBufferMs), so it does not close the connection itself. The asked
 * node then drops everything the subject sends: its pings go unanswered, and nothing the subject
 * sends reaches it, a close included. Only its ping check can end the connection; it does, after
 * wsMaxMissedPongs (2) of wsPingIntervalMs (2 s).
 *
 * The subject holds no copy of the message (withheld while it gossips; its payment block asks no
 * peer, as a node holding fewer peers than minHashSyncPeers does not), and hash sync is held shut on
 * it until the case releases it. hashSyncMaxRounds 0 sends that sync straight to its temporary
 * round. Five nodes, every one peering with every other: the subject and the asked node are parted,
 * so the round has the asked node, and only it, to ask. Nothing is submitted through index 0 or
 * asserted on it.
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
import { waitFor } from '../framework/wait.js';
import { hold, release } from '../framework/packet-hold.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { authenticate } from '../auth.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 3;
const ASKED = 2;
const SUBMITTER = 1;
const API_PORT = 16127;
const HASH_SYNC_CHECKPOINT = 'hashSync:beforeSelect';
const ANSWER_CHECKPOINT = 'hashRequest:beforeAnswer';
// The harness's wsPingIntervalMs x (wsMaxMissedPongs + 1), and room for a loaded box.
const CLOSED_WITHIN_MS = 30000;

describe('a temporary connection whose opener stops answering pings is closed', function () {
  let env;
  let subject;
  let asked;
  dumpLogsOnFailure(() => env);

  const owner = appOwnerKey();
  const name = `e2etempping${Date.now()}`;
  const spec = buildAppSpec({
    name,
    ownerKey: owner,
    instances: 1,
    compose: [{
      name,
      description: 'temporary connection ping test container',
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
  const temporaryFrom = async (client, other) => (await client.getTestState('peers')).temporaryInbound
    .filter((p) => p.ip === other.ip);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      nodeConfigOverrides: { [SUBJECT]: { fluxapps: { minHashSyncPeers: 99 } } },
      // Peer once at boot, then never again on its own: the subject and the asked node stay parted.
      configOverrides: {
        fluxapps: {
          discoveryRetryMs: 24 * 60 * 60 * 1000,
          admissionLinkTarget: 0,
          hashSyncMaxRounds: 0,
          hashSyncSettleMs: 120000,
          hashSyncBufferMs: 120000,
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

    const hashSyncHeld = subject.getLastEventId();
    await subject.holdCheckpoint(HASH_SYNC_CHECKPOINT);
    const signed = await signAppSpec(spec, 'fluxappregister', owner);
    const hash = hashOfSigned(signed);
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

    const asking = asked.getLastEventId();
    await asked.holdCheckpoint(ANSWER_CHECKPOINT, subject.ip);
    await subject.releaseCheckpoint(HASH_SYNC_CHECKPOINT);
    await asked.waitForEvent('checkpoint:held', (d) => d.name === ANSWER_CHECKPOINT && d.key === subject.ip, 60000, { afterId: asking });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('closes it once its opener stops answering, after the pongs a peer may miss', async function () {
    this.timeout(CLOSED_WITHIN_MS + 30000);
    const open = await temporaryFrom(asked, subject);
    expect(open.map((p) => p.alive), 'fixture: the subject\'s question is held on an open temporary connection').to.deep.equal([true]);

    const silenced = await hold(asked, { from: subject.ip });
    try {
      await waitFor(async () => (await temporaryFrom(asked, subject)).length === 0, {
        timeout: CLOSED_WITHIN_MS, interval: 500, label: 'the asked node closes the silent temporary connection',
      });
    } finally {
      await release(silenced);
      await asked.releaseCheckpoint(ANSWER_CHECKPOINT, subject.ip);
    }
  });
});
