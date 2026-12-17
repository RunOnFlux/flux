/*
 * A peer that holds only some app-state streams is credited for those, and the
 * joining node takes the rest from other peers, asking each later peer only for
 * the streams still short.
 *
 * The node under test needs three answers for each stream (the production
 * appSyncMinCompletions) and cannot complete any stream by listening. It starts
 * its sync holding two peers, which it dials itself: B, which holds every stream, and A, which holds appinstalling
 * alone - A listens 0 minutes to appinstalling and far longer than the suite to
 * the rest, and cannot sync them itself (it needs more answers than the fleet
 * has). So the joiner asks both for every stream; A answers appinstalling and
 * declines the others. C and D, which hold every stream, are held out until then.
 *
 * The arithmetic that decides the asks once C and D join: apprunning, apptemp
 * and apperrors each have one answer (B) and need two more, so both C and D are
 * asked for them; appinstalling has two (A and B) and needs one more, so exactly
 * one of C and D is asked for it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock } from '../framework/daemon-control.js';
import {
  waitForDaemonReady, waitForNodeStatus, waitForBlockProcessed, waitFor,
} from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { askToBeDialed } from '../framework/peer-topology.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { listenEvery } from '../framework/coupled-knobs.js';

const subnet = getSubnetConfig();
const ipOfIndex = (index) => subnet.nodeIp(index + 1);
const keyOf = (index) => `${ipOfIndex(index)}:16127`;

const STREAMS = ['apptemp', 'apprunning', 'appinstalling', 'apperrors'];
const SHORT_AT_A = ['apptemp', 'apprunning', 'apperrors'];
const WIRE_TYPES = {
  apptemp: 'fluxapptempsync',
  apprunning: 'fluxapprunningsync',
  appinstalling: 'fluxappinstallingsync',
  apperrors: 'fluxappinstallingerrorssync',
};
// Far longer than the suite runs, so no stream completes by listening.
const NEVER = listenEvery(600);

const B = 0;
const A = 1;
const JOINER = 2;
// deferredNodes holds back the last indices.
const C = 3;
const D = 4;
const BOOTED = [B, A, JOINER];
const BUDGET_SPENT = 'appSync:beforeBudgetSpent';

// Every stream a node asked of one peer in its request events after an event id.
function askedOf(client, key, afterId = 0) {
  return client.getEventBuffer()
    .filter((e) => e.event === 'ephemeralSync:requested' && e.id > afterId)
    .flatMap((e) => e.data.streams?.[key] ?? []);
}

describe('a peer holding some streams is credited for those alone', function () {
  let env;
  let joiner;
  let releasedAt;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      deferredNodes: 2,
      syncedNodes: [B, C, D],
      tickerAutostart: false,
      nodeConfigOverrides: {
        [A]: { fluxapps: { appSyncListenMinutes: { ...NEVER, appinstalling: 0 }, appSyncMinCompletions: 10 } },
        // The production budget: its first-response deadline is 10 s, where the
        // harness's 30 s budget gives 2.5 s, less than a booting peer's first batch.
        // A threshold of two peers, so its sync starts holding both A and B.
        [JOINER]: {
          fluxapps: {
            appSyncListenMinutes: NEVER,
            appSyncMinCompletions: 3,
            syncTimeoutMs: 120000,
            appSyncPeerThreshold: 2,
            appSyncDegradedThreshold: 1,
          },
        },
      },
    });
    joiner = env.clients[JOINER];

    const booted = BOOTED.map((i) => env.clients[i]);
    for (const client of booted) await waitForDaemonReady(client);
    await Promise.all(booted.map((c) => waitForNodeStatus(c, (d) => d.confirmed === true, 30000)));
    await advanceBlock();
    for (const client of booted) {
      await waitForBlockProcessed(client, (d) => d.height > env.initialHeight, 50000);
    }

    // C and D boot now, held out, so their joins below are joins and not boots.
    for (const index of [C, D]) {
      await env.holdOutPendingNode(index, BOOTED);
      const client = await env.startNode(index);
      await waitForDaemonReady(client);
      await waitForNodeStatus(client, (d) => d.confirmed === true, 60000);
    }

    // One attempt is examined from first ask to completion, however long that takes.
    await joiner.holdCheckpoint(BUDGET_SPENT);
    await env.startDiscovery(BOOTED);
    // The ring of three need not join the joiner to both; it dials each itself.
    for (const index of [A, B]) await askToBeDialed(env.clients[index], joiner);
    await waitFor(() => askedOf(joiner, keyOf(A)).length === STREAMS.length
      && askedOf(joiner, keyOf(B)).length === STREAMS.length, {
      timeout: 180000, interval: 1000, label: 'the joiner asked A and B for every stream',
    });
    const askedPeers = new Set(joiner.getEventBuffer()
      .filter((e) => e.event === 'ephemeralSync:requested')
      .flatMap((e) => Object.keys(e.data.streams ?? {})));
    expect([...askedPeers].sort(), 'fixture: the joiner asked someone besides A and B')
      .to.deep.equal([keyOf(A), keyOf(B)].sort());
  });

  afterTeardown(async function () {
    await env?.clients[JOINER].releaseCheckpoint(BUDGET_SPENT)
      .catch((err) => console.warn(`cleanup: budget checkpoint release failed: ${err.message}`));
    await env?.teardown();
  });

  it('asks A and B for every stream, once each', function () {
    expect([...askedOf(joiner, keyOf(A))].sort()).to.deep.equal([...STREAMS].sort());
    expect([...askedOf(joiner, keyOf(B))].sort()).to.deep.equal([...STREAMS].sort());
  });

  it('A declines each stream it does not hold, by stream, and not appinstalling', async function () {
    this.timeout(120000);
    const a = env.clients[A];
    for (const stream of SHORT_AT_A) {
      await a.waitForEvent('sync:refused', (d) => d.syncType === WIRE_TYPES[stream] && d.peer === keyOf(JOINER), 60000);
    }
    // The canary is A's answer itself: the joiner credits A for appinstalling.
    await joiner.waitForEvent(
      'ephemeralSync:peerComplete',
      (d) => d.syncType === 'appinstalling' && d.peer === keyOf(A),
      60000,
    );
    const refusedInstalling = a.getEventBuffer().filter((e) => e.event === 'sync:refused'
      && e.data.syncType === WIRE_TYPES.appinstalling && e.data.peer === keyOf(JOINER));
    expect(refusedInstalling, 'A declined the stream it holds').to.deep.equal([]);
  });

  it('asks the peers that join later only for the streams still short', async function () {
    this.timeout(240000);
    releasedAt = joiner.getLastEventId();
    for (const index of [C, D]) {
      await env.releasePendingNode(index, BOOTED);
      await env.startDiscovery([index]);
      // The joiner dials each itself, so the join lands in the attempt under test.
      await askToBeDialed(env.clients[index], joiner);
    }

    await waitFor(() => askedOf(joiner, keyOf(C), releasedAt).length > 0
      && askedOf(joiner, keyOf(D), releasedAt).length > 0, {
      timeout: 180000, interval: 1000, label: 'the joiner asked both C and D',
    });

    const atC = askedOf(joiner, keyOf(C), releasedAt);
    const atD = askedOf(joiner, keyOf(D), releasedAt);
    for (const stream of SHORT_AT_A) {
      expect(atC, `C was not asked for ${stream}, which still needed two answers`).to.include(stream);
      expect(atD, `D was not asked for ${stream}, which still needed two answers`).to.include(stream);
    }
    const installingAsks = [...atC, ...atD].filter((stream) => stream === 'appinstalling');
    expect(installingAsks, 'appinstalling needed one more answer and was asked of a number of peers other than one')
      .to.have.lengthOf(1);
    expect(new Set(atC).size, 'C was asked twice for one stream').to.equal(atC.length);
    expect(new Set(atD).size, 'D was asked twice for one stream').to.equal(atD.length);
  });

  it('completes every stream, each from three different peers', async function () {
    this.timeout(180000);
    await joiner.waitForEvent('ephemeralSync:allComplete', () => true, 150000, { afterId: releasedAt });

    const creditedFor = (stream) => new Set(joiner.getEventBuffer()
      .filter((e) => e.event === 'ephemeralSync:peerComplete' && e.data.syncType === stream)
      .map((e) => e.data.peer));
    for (const stream of SHORT_AT_A) {
      expect([...creditedFor(stream)].sort(), `${stream} was not completed by B, C and D`)
        .to.deep.equal([keyOf(B), keyOf(C), keyOf(D)].sort());
    }
    const installing = creditedFor('appinstalling');
    expect(installing.size).to.equal(3);
    expect(installing.has(keyOf(A)), 'appinstalling did not count the peer that held it').to.equal(true);
    expect(installing.has(keyOf(B))).to.equal(true);
  });

  it('credits A for appinstalling alone', function () {
    const atA = joiner.getEventBuffer()
      .filter((e) => e.event === 'ephemeralSync:peerComplete' && e.data.peer === keyOf(A))
      .map((e) => e.data.syncType);
    expect(atA).to.deep.equal(['appinstalling']);
  });
});
