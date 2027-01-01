/*
 * A link whose handshake one end could not read yet authenticates on the same
 * connection once that end sees the identity upgrade; a peer that never answers is
 * tried a fixed number of times; a legacy peer is sent no handshake at all.
 *
 * Each node learns of the upgrade from its own fluxd, at its own block. From the
 * activation block a node signs in version 2, and a node that has not seen that block
 * refuses it. Here the chain passes the activation height while one node's fluxd is
 * held a block short of it, and that node's FluxOS starts again, so every handshake
 * it takes part in is between an end that has seen the upgrade and one that has not.
 *
 * The retry schedule is production's, a twelfth as long: 5, 10, 20, 40, 75 and 75 s,
 * and the window of the per-IP handshake budget with it. The handshake's own deadline
 * stays at production's 10 s.
 *
 * What this does not show: a peer on a release without the schedule. The unit suite
 * runs the two against each other.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { restartFluxos } from '../framework/container.js';
import {
  advanceBlock, clearDaemonBehind, getState, setDaemonBehind, setIdentityActivation, stopTicker,
} from '../framework/daemon-control.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// minimumFluxOSAllowedVersion in ZelBack/config/networks/mainnet.js, as 4701 sets it.
const FLOOR = '8.22.0';
const DEADLINE_MS = 10000;
const connectionsOf = async (client) => {
  const { outbound, inbound } = await client.getTestState('peers');
  return [...outbound, ...inbound];
};

describe('a link refused across the identity upgrade', function () {
  const REAL = [0, 1, 2, 3, 4];
  const LATE = 2;
  const EARLY = REAL.filter((i) => i !== LATE);
  const RETRY_MS = [5000, 10000, 20000, 40000, 75000, 75000];
  const BUDGET_WINDOW_MS = 50000;
  let env;
  dumpLogsOnFailure(() => env);
  const client = (i) => env.clients[i];
  const signedV2 = async (i) => (await client(i).getTestCounters())['signer:version']?.['2'] ?? 0;
  // A node holds the upgrade as its fluxd last reported it, at the height it last read.
  const sees = (i, height, afterId) => client(i).waitForEvent('daemon:polled', (d) => d.height >= height, 60000, { afterId });
  // The late node's connections, by peer, once every handshake has settled.
  let refused;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: REAL.length,
      certifyingNodes: REAL,
      // Out of reach until the case below brings it near.
      identityActivationHeight: 99999999,
      configOverrides: {
        runtimeKeySignsFrom: FLOOR,
        fluxapps: { linkRetryDelaysMs: RETRY_MS, linkHandshakeWindowMs: BUDGET_WINDOW_MS, linkHandshakeBackoffMs: BUDGET_WINDOW_MS },
      },
    });
    await bootAndPeer(env);
    await stopTicker();
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is refused at once by the end that has not seen it, and the other end is told', async function () {
    this.timeout(300000);
    const { currentHeight: height } = await getState();
    await setDaemonBehind(client(LATE).ip, height);
    await setIdentityActivation(height + 1);
    const marks = EARLY.map((i) => client(i).getLastEventId());
    await advanceBlock();
    await Promise.all(EARLY.map((i, n) => sees(i, height + 1, marks[n])));
    const before = await Promise.all(EARLY.map(signedV2));
    const anchors = new Map(EARLY.map((i) => [i, client(i).getLastEventId()]));
    const lateAnchor = client(LATE).getLastEventId();
    await restartFluxos(client(LATE).container);

    await waitFor(async () => {
      const held = await connectionsOf(client(LATE));
      refused = new Map(held.map((peer) => [peer.ip, peer]));
      return held.length >= 2 && held.every((peer) => !peer.handshaking && peer.linkFailed);
    }, { timeout: 180000, interval: 500, label: 'the late node holds settled connections, none authenticated' });

    expect([...refused.values()].map(({ linkFailed }) => linkFailed), 'why the late node refused each')
      .to.satisfy((reasons) => reasons.every((reason) => reason === 'notYet'));
    const after = await Promise.all(EARLY.map(signedV2));
    EARLY.forEach((i, n) => {
      if (refused.has(client(i).ip)) expect(after[n], `canary: node ${i} signs in version 2`).to.be.above(before[n]);
    });
    await Promise.all(EARLY.filter((i) => refused.has(client(i).ip)).map(async (i) => {
      const told = await client(i).waitForEvent('peers:linkFailed', (d) => d.ip === client(LATE).ip && d.reason === 'peerGaveUp', 30000, { afterId: anchors.get(i) });
      const own = client(i).getEventBuffer().filter((e) => e.id > anchors.get(i) && e.event === 'peers:linkFailed' && e.data.ip === client(LATE).ip);
      expect(own[0].id, `node ${i} was told, and did not wait out its deadline`).to.equal(told.id);
    }));
    expect(client(LATE).getEventBuffer().filter((e) => e.id > lateAnchor && e.event === 'peers:linkAuthenticated'), 'links the late node authenticated').to.deep.equal([]);
  });

  it('authenticates on the same connection once both ends see the upgrade', async function () {
    this.timeout(300000);
    const anchor = client(LATE).getLastEventId();
    const held = new Map((await connectionsOf(client(LATE))).map((peer) => [peer.ip, peer]));
    expect([...held.values()].some(({ authenticated }) => authenticated), 'fixture: a link authenticated before the late node saw the upgrade').to.equal(false);

    await clearDaemonBehind(client(LATE).ip);
    await advanceBlock();

    // The longest wait of the schedule, its spread, and the handshake after it.
    const bound = Math.max(...RETRY_MS) * 1.25 + 2 * DEADLINE_MS;
    await Promise.all([...held.values()].map(async ({ ip, connectionId }) => {
      const { data } = await client(LATE).waitForEvent('peers:linkAuthenticated', (d) => d.ip === ip, bound, { afterId: anchor });
      expect([data.connectionId, data.joined], `the connection with ${ip}`).to.deep.equal([connectionId, true]);
    }));
    const now = await connectionsOf(client(LATE));
    expect(now.filter(({ ip }) => held.has(ip)).map(({ authenticated }) => authenticated)).to.satisfy((all) => all.length === held.size && all.every(Boolean));
  });
});

describe('a link with a peer that never answers, beside a legacy peer', function () {
  const NODE = 0;
  const SILENT = 1;
  const LEGACY = 2;
  const ANSWERS = 3;
  const RETRY_MS = [1000, 2000, 4000, 6000, 8000, 8000];
  let env;
  dumpLogsOnFailure(() => env);
  const stub = (i) => env.stubPeerClients.get(i);
  const noncesAt = async (i) => (await stub(i).linkFrames()).filter(({ type, peerIp }) => type === 'fluxlinknonce' && peerIp === env.clients[NODE].ip);
  const connectionTo = async (i) => (await connectionsOf(env.clients[NODE])).find(({ ip }) => ip === stub(i).ip);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      stubPeers: [SILENT, LEGACY, ANSWERS],
      arcaneStubPeers: [SILENT, ANSWERS],
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1, linkRetryDelaysMs: RETRY_MS } },
    });
    await bootAndPeer(env);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is tried once after each wait of the schedule, and then left', async function () {
    this.timeout(420000);
    const first = await connectionTo(SILENT);
    await stub(SILENT).silenceLinks();
    await stub(SILENT).closeLinks();
    let held;
    await waitFor(async () => {
      held = await connectionTo(SILENT);
      return Boolean(held) && held.connectionId !== first?.connectionId && !held.handshaking;
    }, { timeout: 120000, interval: 500, label: 'the node holds a new connection with the silent peer' });
    const from = held.connectedAt ?? 0;

    const tries = RETRY_MS.length + 1;
    const schedule = RETRY_MS.reduce((sum, ms) => sum + ms * 1.25, 0) + tries * DEADLINE_MS;
    const sentSince = async () => (await noncesAt(SILENT)).filter(({ at }) => at >= from - 2000);
    await waitFor(async () => (await sentSince()).length >= tries, { timeout: schedule + 30000, interval: 1000, label: `${tries} handshakes sent to the silent peer` });
    await waitFor(async () => (await connectionTo(SILENT))?.linkFailed === 'timeout', { timeout: 2 * DEADLINE_MS, interval: 500, label: 'the last one went unanswered' });

    const last = (await sentSince()).at(-1).at;
    await waitFor(() => Date.now() > last + DEADLINE_MS + 2 * Math.max(...RETRY_MS) * 1.25, { timeout: 60000, interval: 1000, label: 'twice the longest wait has passed since the last handshake' });
    expect((await sentSince()).length, 'handshakes sent to the silent peer').to.equal(tries);
    expect((await connectionTo(SILENT)).connectionId, 'the connection is kept').to.equal(held.connectionId);
  });

  it('authenticates when the peer it stopped trying asks', async function () {
    this.timeout(120000);
    const held = await connectionTo(SILENT);
    const anchor = env.clients[NODE].getLastEventId();
    await stub(SILENT).silenceLinks(false);

    expect(await stub(SILENT).askLinks(), 'fixture: the peer asked on its connection').to.equal(1);

    const { data } = await env.clients[NODE].waitForEvent('peers:linkAuthenticated', (d) => d.ip === stub(SILENT).ip, 30000, { afterId: anchor });
    expect(data.connectionId).to.equal(held.connectionId);
  });

  it('is sent no handshake frame at all where the peer is legacy', async function () {
    this.timeout(30000);
    const legacy = await connectionTo(LEGACY);
    expect(legacy, 'canary: the node holds a connection with the legacy peer').to.not.equal(undefined);
    expect([legacy.authenticated, legacy.linkFailed]).to.deep.equal([false, null]);
    expect((await noncesAt(ANSWERS)).length, 'canary: a peer that speaks the protocol was sent one').to.be.at.least(1);
    expect(await stub(LEGACY).linkFrames()).to.deep.equal([]);
  });
});
