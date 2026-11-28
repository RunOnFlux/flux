import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock } from '../framework/daemon-control.js';
import {
  waitForDaemonReady, waitForNodeStatus, waitForBlockProcessed, waitFor,
} from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { dbClient } from '../framework/db-client.js';
import { buildAppSpec, registerApp } from '../framework/app-helper.js';
import { nodeKey } from '../framework/keys.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { askToBeDialed } from '../framework/peer-topology.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { listenEvery } from '../framework/coupled-knobs.js';

const subnet = getSubnetConfig();
// nodeIp is 1-based and env.clients is 0-based, so the two are one apart. Suite
// 96 carries the same line for the same reason.
// Every stream a sync request asks for. A peer is credited once all four have
// ended, so a completion can be reported against any of them.
const SYNC_TYPES = ['apprunning', 'appinstalling', 'apperrors', 'apptemp'];

const ipOfIndex = (index) => subnet.nodeIp(index + 1);

// WHAT THIS SUITE IS FOR.
//
// A node's app-state sync needs answers from appSyncMinCompletions DISTINCT
// peers, and until this branch an empty response counted as one of them. A node
// booting beside other booting nodes could therefore ask three peers that knew
// nothing, count three empty answers as a completed survey of the network, and
// go READY believing the network held nothing - without any node having said
// anything false.
//
// The fleet here is built so that nobody can answer: every node boots together,
// none has completed its own sync, and appSyncListenMinutes is set high
// enough that no node can reach authority by waiting instead. The one node that
// CAN answer is held back, so the moment it joins is observable.
//
// Blocks are driven by hand. The fallback road is measured in blocks, so a
// running ticker is a second clock racing the thing under test - and it is the
// road the suite is deliberately keeping shut.
const REAL_NODES = 6;
// ORDER MATTERS. deferredNodes holds back the LAST indices of the fleet
// (test-env.js: firstDeferred = nodes - deferredNodes), so the node being held
// back has to be the highest index. Putting the stub there instead gave the
// deferred slot to a container that is not a flux node at all: the answerer
// booted with everyone else, answered them, and the fleet completed the very
// survey this suite exists to show it cannot.
// A stub that offers to answer state syncs and never does. The real nodes all
// decline and are set aside, which leaves this as the only candidate - so the
// node under test is certain to ask it, and the only thing that can free that
// slot is the slot's own deadline. No peer joins, nothing is refused.
const SILENT = REAL_NODES;
// A stub that answers, correctly shaped, with an envelope that does not verify.
// The third way an answer fails, and the only one a fleet of real nodes cannot
// produce: every responder signs correctly with its own key, so silence and a
// refusal were the only failures reachable here.
const UNVERIFIABLE = REAL_NODES + 1;
// The state-sync budget's checkpoint, declared in fluxEventBus.Checkpoint.
const BUDGET_SPENT = 'appSync:beforeBudgetSpent';
// The checkpoint between a completed state sync and the authority it confers.
const BEFORE_AUTHORITATIVE = 'appSync:beforeAuthoritative';
const ANSWERER = REAL_NODES + 2; // held back, and the only node that boots synced
const BOOTED = Array.from({ length: REAL_NODES }, (_unused, i) => i);

describe('a node that cannot answer a state sync declines it', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: REAL_NODES + 3,
      deferredNodes: 1,
      syncedNodes: [ANSWERER],
      stubPeers: [SILENT, UNVERIFIABLE],
      silentSyncPeers: [SILENT],
      unverifiableSyncPeers: [UNVERIFIABLE],
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          // 20 blocks, and this suite drives far fewer. Without it the harness
          // default of 1 minute lets every node reach authority on its own and
          // start answering, which is the opposite of the shape being built.
          appSyncListenMinutes: listenEvery(10),
          // THE PRODUCTION BUDGET, for the reason the second describe gives:
          // the per-peer deadlines derive from it, and at the harness default
          // of 30s the first-response deadline is 2.5s - shorter than two
          // containers still booting take to exchange a first batch.
          syncTimeoutMs: 120000,
        },
      },
    });

    const clients = BOOTED.map((i) => env.clients[i]);
    for (const client of clients) await waitForDaemonReady(client);
    await Promise.all(clients.map((c) => waitForNodeStatus(c, (d) => d.confirmed === true, 30000)));
    await advanceBlock();
    for (const client of clients) {
      await waitForBlockProcessed(client, (d) => d.height > env.initialHeight, 50000);
    }
    // THE ANSWERER BOOTS HERE AND IS HELD OUT, so the join measured below is a
    // join and not a container start. Booting it inside the test that needs it
    // put a 7s boot and a 3min wait for the fleet's own peer selection to reach
    // node 0 inside node 0's sync attempt, and the attempt is what the test is
    // about. Held out by iptables, it is unreachable until the test releases it,
    // and released it is a peer within a second.
    await env.holdOutPendingNode(ANSWERER, BOOTED);
    const answerer = await env.startNode(ANSWERER);
    await waitForDaemonReady(answerer);
    await waitForNodeStatus(answerer, (d) => d.confirmed === true, 60000);

    // THE TESTS BELOW ALL EXAMINE ONE NODE'S ONE ATTEMPT, so its budget is held
    // from before the attempt opens until they are done: however long they take,
    // node 0 is still asking.
    await env.clients[0].holdCheckpoint(BUDGET_SPENT);
    await env.startDiscovery(BOOTED);
    await env.clients[0].waitForEvent('peers:added', (d) => d.total >= 2, 120000);
  });

  afterTeardown(async function () {
    await env?.clients[0].releaseCheckpoint(BUDGET_SPENT)
      .catch((err) => console.warn(`cleanup: budget checkpoint release failed: ${err.message}`));
    await env?.teardown();
  });

  it('declines a peer it cannot answer, and the peer says which node declined', async function () {
    this.timeout(180000);

    // The refusal is published by the node being ASKED, so this is the fleet
    // telling us it knows it has nothing worth surveying.
    const refusal = await env.clients[1].waitForEvent('sync:refused', () => true, 120000);
    expect(refusal.data.peer, 'a refusal that names no peer cannot be replaced').to.be.a('string');
    expect(refusal.data.peer).to.match(/^\d+\.\d+\.\d+\.\d+:\d+$/);

    // ALL FOUR STREAMS, not the three that are counted. A node that cannot say
    // what the network is RUNNING cannot say what it has PENDING either: it
    // holds an unknown fraction of the temporary messages and no way to say
    // which ones are missing, so handing them over is the same partial answer
    // wearing a different collection. Every message in it verifying says
    // nothing about the ones absent from it.
    await env.clients[1].waitForEvent(
      'sync:refused',
      (d) => d.syncType === 'fluxapptempsync',
      120000,
    );
  });

  it('completes nothing while every peer is still catching up', async function () {
    this.timeout(120000);

    // Every candidate declines, so no peer is ever credited. This is the
    // assertion that would have failed before the change: three empty answers
    // used to be three completions and this node would have finished its sync.
    const completed = await env.clients[0]
      .waitForEvent('ephemeralSync:allComplete', () => true, 45000)
      .then(() => true)
      .catch(() => false);

    // An absence proves nothing on its own - a dead event stream looks exactly
    // like a node that never completed. So say what DID happen first: this node
    // asked, and was turned down.
    const asked = env.clients[0].getEventBuffer().filter((e) => e.event === 'ephemeralSync:requested');
    const refused = env.clients[0].getEventBuffer().filter((e) => e.event === 'sync:refused');
    expect(asked.length, 'this node never asked anyone, so being unfinished says nothing').to.be.greaterThan(0);
    expect(refused.length + asked.length, 'no traffic at all - the stream, not the sync, is what is quiet').to.be.greaterThan(1);

    expect(completed, 'a fleet where nobody could answer still completed a survey').to.equal(false);
  });

  // A HOLE IS NOT A SURVEY. The answer arrives, is correctly shaped, and cannot
  // be attributed to the peer that sent it - so this node cannot say what was in
  // it, and counting the rest of the stream would credit a survey it knows is
  // missing a piece. The request ends where a refusal or a stall would end it.
  it('sets aside a peer whose answer it cannot attribute to it', async function () {
    this.timeout(180000);

    const unverifiableIp = ipOfIndex(UNVERIFIABLE);
    const setAside = await env.clients[0].waitForEvent(
      'ephemeralSync:peerUnverified',
      (d) => String(d.peer ?? '').startsWith(unverifiableIp),
      120000,
    );

    expect(setAside.data.peer).to.match(new RegExp(`^${unverifiableIp.replace(/\./g, '\\.')}:`));

    // An answer that cannot be attributed cannot be attributed to a stream
    // either, so every stream it was asked for ends with it.
    const askedOfIt = new Set(env.clients[0].getEventBuffer()
      .filter((e) => e.event === 'ephemeralSync:requested' && e.id < setAside.id)
      .flatMap((e) => e.data.streams?.[setAside.data.peer] ?? []));
    expect(askedOfIt.size, 'fixture: the stub was never asked for anything').to.be.greaterThan(0);
    expect([...setAside.data.syncTypes].sort(), 'a stream asked of the unverifiable peer was left open')
      .to.deep.equal([...askedOfIt].sort());

    // It was set aside, not credited. Nothing this peer sent counts toward a
    // completion, on any stream.
    const credited = env.clients[0].getEventBuffer()
      .filter((e) => e.event === 'ephemeralSync:peerComplete')
      .map((e) => String(e.data.peer ?? ''));
    expect(
      credited.some((peer) => peer.startsWith(unverifiableIp)),
      'a peer whose envelope could not be verified was credited with an answer',
    ).to.equal(false);
  });

  it('gives up on a peer that took the request and never answered', async function () {
    this.timeout(180000);

    // The real peers decline, which sets them aside, so the silent stub is what
    // is left to ask. It keeps its socket healthy - it answers pings - so
    // nothing at the transport level notices, and no completion ever arrives to
    // start a clock. Only the slot's own deadline, armed when the request was
    // sent, can end this wait.
    const silentIp = ipOfIndex(SILENT);
    const gaveUp = await env.clients[0].waitForEvent(
      'ephemeralSync:peerTimedOut',
      (d) => String(d.peer ?? '').startsWith(silentIp),
      120000,
    );

    expect(gaveUp.data.peer).to.match(new RegExp(`^${silentIp.replace(/\./g, '\\.')}:`));
    expect(gaveUp.data.reason, 'a peer that never spoke was reported as having stalled mid-answer')
      .to.equal('said nothing');
  });

  it('asks the node that can answer as soon as it joins, and credits it by name', async function () {
    this.timeout(240000);

    // Anchored: node 0 has been asking and being declined for two tests, so an
    // unanchored wait would answer from the buffer rather than from the join.
    const afterId = env.clients[0].getLastEventId();

    // THE JOIN IS CAUSED, NOT AWAITED. A node dials a deterministic subset of
    // the fleet rather than all of it, so releasing the answerer leaves whether
    // it reaches THIS node to that selection - which took three minutes to bring
    // these two together, long past any budget. The answerer asks node 0 to dial
    // it over the route a peer uses, so node 0 does its own outbound connect and
    // the join lands in the attempt this test is measuring.
    await env.releasePendingNode(ANSWERER, BOOTED);
    await env.startDiscovery([ANSWERER]);
    await askToBeDialed(env.clients[ANSWERER], env.clients[0]);

    // No threshold edge is available here - it fired before the answerer
    // existed and the count never fell - so this can only come from the join
    // itself topping the pool back up.
    const answererIp = ipOfIndex(ANSWERER);
    const credited = await env.clients[0].waitForEvent(
      'ephemeralSync:peerComplete',
      (d) => String(d.peer ?? '').startsWith(answererIp),
      180000,
      { afterId },
    );

    expect(credited.data.peer).to.match(new RegExp(`^${answererIp.replace(/\./g, '\\.')}:`));
    expect(credited.data.syncType).to.be.oneOf(SYNC_TYPES);
    expect(env.clients[0].getEventBuffer().some((e) => e.event === 'ephemeralSync:budgetSpent'),
      'fixture: node 0 spent its budget while it was held').to.equal(false);

    await env.clients[0].waitForEvent('ephemeralSync:allComplete', () => true, 120000, { afterId });
  });
});

// THE ARITHMETIC AT THE PRODUCTION SETTING.
//
// The fleet above runs at the harness default of one completion, where the pool
// is a single slot and "three peers" and "three answers" cannot be told apart.
// This one asks for three, which is what mainnet asks for, so the deficit is a
// number the code has to get right rather than a boolean.
//
// It also runs at the production sync budget. The deadlines derive from it -
// first response is a twelfth - and at the harness's 30s that is 2.5 seconds,
// which is shorter than two containers still finishing their own boot take to
// exchange a first batch. Measured: an answerer logged its first response 1.0s
// after the request and the asker processed it 2.4s after that. The ratio is
// right for a 120s budget, where the same deadline is 10 seconds; it is the
// short budget that makes it unrepresentative, so this suite uses the real one.
//
// ORDER MATTERS, for the same reason it does above. The node under test is the
// one held back, so the peers it asks have finished booting and are
// authoritative before it asks them - otherwise the suite measures a race
// between two boots and not the arithmetic it is named for.
describe('a state sync at the production requirement completes on three distinct peers', function () {
  let env;
  dumpLogsOnFailure(() => env);

  // 0-5 answer from the moment they start, 6 cannot and declines, and 7 is the
  // node under test. Six answerers for a requirement of three, with a seventh
  // candidate that has to be replaced to reach them.
  //
  // SEVEN BOOTED, not four. A node dials a deterministic subset of the fleet
  // rather than all of it, so on a four-node fleet node 0 drew a single peer,
  // never reached the two-peer threshold, and the fleet never settled. The
  // requirement is three ANSWERS from distinct peers, so the fleet has to be
  // big enough that the joiner draws at least that many peers that can give one.
  const ANSWERERS = [0, 1, 2, 3, 4, 5];
  const DECLINER = 6;
  const UNDER_TEST = 7;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 8,
      // deferredNodes holds back the LAST indices, so UNDER_TEST is the highest.
      deferredNodes: 1,
      syncedNodes: ANSWERERS,
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          appSyncMinCompletions: 3,
          syncTimeoutMs: 120000,
          // High enough that no node reaches authority by waiting it out, so
          // every completion credited below came from a peer that answered.
          appSyncListenMinutes: listenEvery(10),
        },
      },
    });

    const booted = [...ANSWERERS, DECLINER];
    const clients = booted.map((i) => env.clients[i]);
    for (const client of clients) await waitForDaemonReady(client);
    await Promise.all(clients.map((c) => waitForNodeStatus(c, (d) => d.confirmed === true, 30000)));
    await advanceBlock();
    for (const client of clients) {
      await waitForBlockProcessed(client, (d) => d.height > env.initialHeight, 50000);
    }
    // THE DECLINER IS HELD SHORT OF AUTHORITY for the whole describe. Its peers
    // are the answerers, so its own sync completes within a second of peering,
    // and from then on it answers like any of them. The fallback above shuts
    // the waiting road; this shuts the sync road.
    await env.clients[DECLINER].holdCheckpoint(BEFORE_AUTHORITATIVE);
    await env.startDiscovery(booted);
    // The answerers settle among themselves before anyone asks them, so the
    // node under test meets a fleet that is up rather than one still starting.
    await env.clients[ANSWERERS[0]].waitForEvent('peers:added', (d) => d.total >= 2, 120000);
  });

  afterTeardown(async function () {
    await env?.clients[DECLINER].releaseCheckpoint(BEFORE_AUTHORITATIVE)
      .catch((err) => console.warn(`cleanup: authority checkpoint release failed: ${err.message}`));
    await env?.teardown();
  });

  it('asks no more peers at once than the number of answers it needs', async function () {
    this.timeout(300000);

    const client = await env.startNode(UNDER_TEST);
    await waitForDaemonReady(client);
    await waitForNodeStatus(client, (d) => d.confirmed === true, 60000);
    await env.startDiscovery([UNDER_TEST]);

    await client.waitForEvent('ephemeralSync:requested', () => true, 180000);

    // THE CAP IS HOW MANY REQUESTS ARE OPEN FOR EACH STREAM, and the node
    // publishes those numbers rather than leaving them to be added up out here. Summing the peers named
    // across these events measures something else entirely and something the
    // branch is built to do: a peer that declines frees its slot and a
    // replacement is asked, so the peers asked over an attempt exceed the
    // requirement by design. The asker publishes nothing when a peer declines -
    // only when one times out - so from outside, slots are seen filling and
    // never emptying, and no arithmetic over these events recovers the pool.
    const requested = client.getEventBuffer().filter((e) => e.event === 'ephemeralSync:requested');
    for (const event of requested) {
      expect(event.data.peerCount, 'one round asked more peers than the requirement').to.be.at.most(3);
      expect(Object.keys(event.data.outstanding).sort(), 'a stream\'s pool was not published').to.deep.equal([...SYNC_TYPES].sort());
      for (const [stream, open] of Object.entries(event.data.outstanding)) {
        expect(open, `the ${stream} pool held more open requests than the answers it needs`).to.be.at.most(3);
      }
    }
  });

  it('credits three different peers, not three answers', async function () {
    this.timeout(300000);

    const client = env.clients[UNDER_TEST];
    await client.waitForEvent('ephemeralSync:allComplete', () => true, 240000);

    const credited = new Set(
      client.getEventBuffer()
        .filter((e) => e.event === 'ephemeralSync:peerComplete')
        .map((e) => e.data.peer),
    );
    expect(credited.size, 'the sync completed without three separate peers having answered').to.be.at.least(3);

    // A COMPLETION IS EVERY STREAM, and the pending-registration one is the
    // stream this node stops listening to the moment a peer is credited. If it
    // were left out of the tally the sync would still finish here - on three
    // surveys - so the fleet has to be seen crediting all four.
    const creditedTypes = new Set(
      client.getEventBuffer()
        .filter((e) => e.event === 'ephemeralSync:peerComplete')
        .map((e) => e.data.syncType),
    );
    expect([...creditedTypes].sort(), 'a stream the request asked for was never counted')
      .to.deep.equal([...SYNC_TYPES].sort());

    // The decliner never became able to answer, so a credit to it below can
    // only be a decline counted as a completion.
    const declinerEvents = env.clients[DECLINER].getEventBuffer();
    expect(declinerEvents.some((e) => e.event === 'ephemeralSync:allComplete'),
      'fixture: the decliner completed its own sync and could answer').to.equal(false);

    // The one peer that could not answer is not among them: it declined, and a
    // decline is an answer that is not a completion.
    const declinerIp = ipOfIndex(DECLINER);
    for (const peer of credited) {
      expect(peer).to.match(/^\d+\.\d+\.\d+\.\d+:\d+$/);
      expect(peer.startsWith(declinerIp), 'a peer that declined was credited with a completion').to.equal(false);
    }
  });
});

// A SYNC CARRIES A PEER'S PENDING REGISTRATIONS.
//
// One request asks a peer for four things: its pending registrations, and the
// three app-state types. Only the three are counted toward a completion, and
// nothing exercised the fourth carrying anything: every temp stream in every
// dumped log on the gate box read `Received 0 temp messages`, so the branch that
// moves a real registration had no coverage at all.
//
// The receiver is DEFERRED, so it does not exist when the registration is made
// and cannot have taken the ordinary broadcast that follows one. Nothing
// rebroadcasts a stored temporary message, so the state sync is the only route
// left and a count on the receiver says unambiguously that the sync carried it.
//
// Sized from what it needs, not copied: dialers = 6 - 1 deferred = 5, so the
// derived arc is 2 and the receiver draws two peers on each side, above the
// fleet's derived appSyncPeerThreshold.
const CARRIER_NODES = 5;
const REGISTRAR = 2; // mid-ring, so both of its arcs land on real nodes
const CARRIERS = Array.from({ length: CARRIER_NODES }, (_unused, i) => i);
const RECEIVER = CARRIER_NODES;

describe('a state sync carries a peer\'s pending registrations', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: CARRIER_NODES + 1,
      deferredNodes: 1,
      // The DEFAULT established fleet, deliberately. These carriers have to be
      // able to answer: a node whose own app state is not authoritative refuses
      // all four streams, this one included, which the first suite above
      // asserts. Here they can answer, so the registration is carried.
      tickerAutostart: false,
    });

    // bootAndPeer rather than a hand-rolled boot: it subtracts the deferred node
    // from the dialers itself, waits on a peer TOTAL instead of a split - the
    // ring's arcs are asymmetric at the ends, and index 0 is the one every other
    // node's backward arc wraps onto - and polls the REST counts instead of
    // peers:added, which is edge-triggered and publishes nothing more once a
    // small fleet has already finished peering.
    await bootAndPeer(env);

    // Registered from the MIDDLE of the ring. Registration checks both halves -
    // outboundCount against minOutgoing and inboundCount against minIncoming
    // (registryManager.js:1860 and :1863) - and index 0's backward arc wraps
    // onto the deferred slot, so it is the one node that never reaches the
    // inbound floor however long it is given.
    const pending = buildAppSpec({ name: `e2etempcarry${Date.now()}` });
    const registered = await registerApp(env.clients[REGISTRAR].url, nodeKey(REGISTRAR + 1), pending);
    expect(registered.status, `the fixture registration failed: ${JSON.stringify(registered).slice(0, 300)}`)
      .to.equal('success');

    // EVERY carrier, so the receiver's single completion can come from whichever
    // peer it happens to draw. Left on one node, this would be a lottery on the
    // ring position rather than a test of the stream.
    await Promise.all(CARRIERS.map((index) => waitFor(
      async () => (await dbClient(index + 1).tempMessageCount()) >= 1,
      { timeout: 60000, interval: 2000, label: `carrier ${index} holds the registration` },
    )));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('hands a pending registration to a node that was not there to hear it broadcast', async function () {
    this.timeout(300000);

    const receiver = await env.startNode(RECEIVER);
    await waitForDaemonReady(receiver);
    await waitForNodeStatus(receiver, (d) => d.confirmed === true, 60000);
    await env.startDiscovery([RECEIVER]);

    await waitFor(async () => (await dbClient(RECEIVER + 1).tempMessageCount()) >= 1, {
      timeout: 180000,
      interval: 3000,
      label: 'the receiver stored the pending registration the sync carried',
    });
  });
});

// THE ANNOUNCEMENT HAS TO REACH THE ORCHESTRATOR, and only a fleet can say
// whether it does. Both sides are unit-tested - the manager announces a
// connection ending, the orchestrator ends a request when it hears one - and
// both suites stay green with the manager's announcement deleted, because each
// drives the other's half through a double. The subscription between them is
// the thing that was wrong before this change and the thing neither can see.
//
// A peer gets ONE turn per sync. Its connection dying mid-attempt is its answer
// to that attempt, so the slot it held is offered to somebody who has not had a
// turn rather than back to it.
const CUT_REAL_NODES = 3;
// THREE SILENT STUBS, not two. The pool is one slot here, the real nodes
// decline and are set aside the moment they are asked, and a decline marks a
// peer tried - so they are gone as refill candidates before the cut happens.
// What the slot moves to has to be a peer that has not had its turn, which
// means a stub, and there has to be one spare after the one being cut.
const CUT_STUBS = [CUT_REAL_NODES, CUT_REAL_NODES + 1, CUT_REAL_NODES + 2];

describe('a peer whose connection dies mid-sync has had its turn', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: CUT_REAL_NODES + CUT_STUBS.length,
      // Nobody boots synced. The real nodes decline, which sets them aside and
      // leaves the stubs as the only candidates - so the peer the node is
      // waiting on when its connection dies is one of these, and another of
      // them is what the freed slot has to reach for.
      syncedNodes: [],
      stubPeers: CUT_STUBS,
      silentSyncPeers: CUT_STUBS,
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          // Long enough that the slot's own first-response deadline cannot fire
          // before the connection is cut - the cut is what this measures, and a
          // deadline reaching it first would prove the wrong thing.
          syncTimeoutMs: 1200000,
          // 20 blocks, and this suite drives far fewer, so no node reaches
          // authority on its own and starts answering.
          appSyncListenMinutes: listenEvery(10),
        },
      },
    });

    const clients = env.clients.slice(0, CUT_REAL_NODES);
    for (const client of clients) await waitForDaemonReady(client);
    await Promise.all(clients.map((c) => waitForNodeStatus(c, (d) => d.confirmed === true, 30000)));
    await advanceBlock();
    for (const client of clients) {
      await waitForBlockProcessed(client, (d) => d.height > env.initialHeight, 50000);
    }
    await env.startDiscovery(Array.from({ length: CUT_REAL_NODES }, (_unused, i) => i));

    // THE PREMISE, ESTABLISHED RATHER THAN RACED. The node has to be holding
    // every stub before the attempt starts: a run where it held two of them
    // asked one, had nothing left to move the slot to, and reported that as the
    // product refusing to refill. Read back from the node's own peer list.
    const stubIps = CUT_STUBS.map((index) => ipOfIndex(index));
    await waitFor(async () => {
      const [outbound, inbound] = await Promise.all([
        env.clients[0].getPeers(), env.clients[0].getIncomingPeers(),
      ]);
      const held = new Set([...(outbound.data || []), ...(inbound.data || [])]);
      return stubIps.every((ip) => [...held].some((peer) => String(peer).startsWith(ip)));
    }, { timeout: 180000, interval: 2000, label: 'node 0 holds every stub' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('ends the request, and asks a peer that has not had a turn', async function () {
    this.timeout(300000);

    const client = env.clients[0];
    const stubIps = CUT_STUBS.map((index) => ipOfIndex(index));

    // Which stub it settled on. The real nodes decline and are set aside, so
    // the slot ends up on a stub - but which one is the fleet's own peer
    // ordering, not something to assume.
    const asked = await client.waitForEvent(
      'ephemeralSync:requested',
      (d) => (d.peers ?? []).some((peer) => stubIps.some((ip) => String(peer).startsWith(ip))),
      180000,
    );
    const held = (asked.data.peers ?? []).find((peer) => stubIps.some((ip) => String(peer).startsWith(ip)));
    const heldIp = held.split(':')[0];
    const heldIndex = CUT_STUBS[stubIps.indexOf(heldIp)];

    // The socket dies. Nothing is stopped and nothing is asked to close - the
    // container comes off the network, which is what a peer going away looks
    // like from here.
    await env.disconnectStub(heldIndex);

    const ended = await client.waitForEvent(
      'ephemeralSync:peerDisconnected',
      (d) => String(d.peer ?? '').startsWith(heldIp),
      180000,
      { afterId: asked.id },
    );
    expect(ended.data.peer).to.match(new RegExp(`^${heldIp.replace(/\./g, '\\.')}:`));

    // The slot it held goes to a peer that has not had a turn, and never back
    // to it. A peer that dropped mid-attempt is one already tried.
    const refilled = await client.waitForEvent(
      'ephemeralSync:requested',
      (d) => (d.peers ?? []).some((peer) => !String(peer).startsWith(heldIp)),
      180000,
      { afterId: ended.id },
    );
    expect(refilled.data.peers.some((peer) => String(peer).startsWith(heldIp)),
      'a peer that dropped mid-attempt was asked again').to.equal(false);

    const askedAfter = client.getEventBuffer()
      .filter((e) => e.event === 'ephemeralSync:requested' && e.id > ended.id)
      .flatMap((e) => e.data.peers ?? []);
    expect(askedAfter.some((peer) => String(peer).startsWith(heldIp)),
      'a peer that dropped mid-attempt was asked again later in the same attempt').to.equal(false);
  });
});
