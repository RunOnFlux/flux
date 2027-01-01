/*
 * Every node that claims nodeOperators ends up holding every listed node's latest operator
 * announcement: an announcement crosses nodes by relay, reaches a node that was not running
 * when it was sent through the set sync alone, is never sent to a peer that does not claim
 * the capability, a cleared operator outranks the older announcement a returning peer still
 * holds, and a node that leaves the list is evicted.
 *
 * The fleet is a chain. Seven indices with two stub peers and one deferred node leave four
 * dialers at arc 1, and the ring does not close through the stubs, so what remains is
 * 0-1-2-3 (as in 1502). Node 3's one peer is node 2, so an announcement from node 1 reaches
 * node 3 only if node 2 stores it and relays it onward. Node 0 is a dialer and nothing is
 * asserted of it.
 *
 * Both stubs are peered with node 2 alone, so a relay from node 2 is the only way anything
 * about node operators reaches them. Stub 5 claims nodeOperators and stub 4 does not; in a
 * fleet with no apps nothing else is relayed, so stub 5's announced hashes are node
 * operator announcements, and stub 4 must hold none of them.
 *
 * Out of reach: a fleet where most nodes share a signing key. Each harness node signs with
 * its own key, so the announcement is matched to its node by key and address as on any
 * fleet where they differ.
 */
import {
  describe, it, before, after,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dbClient } from '../framework/db-client.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { setNodeOperator } from '../framework/container.js';
import { removeFromNodeList } from '../framework/daemon-control.js';
import { waitFor, waitForBootSettled } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const CHAIN = [0, 1, 2, 3];
const ANNOUNCER = 1;
const RELAY = 2;
const TWO_HOPS = 3;
const OLD_STUB = 4;
const CAPABLE_STUB = 5;
const LATE_NODE = 6;
// Asserted on: every node of the chain but node 0.
const OBSERVED = [ANNOUNCER, RELAY, TWO_HOPS];

// Flux IDs no harness node is configured with.
const CHANGED_ID = '1Cpzm1R1s8NCBtMr1aUqwfbXDH67BC3dYv';
const RELAY_ID = '16dNCFf7nR3nx5iwn2RQMBw6KcJXkE3JC1';

const subnet = getSubnetConfig();
const ipOf = (index) => subnet.nodeIp(index + 1);
const addressIp = (socketAddress) => String(socketAddress).split(':')[0];

// The operator `holder` keeps for the node at index `of`: undefined when it keeps nothing.
async function heldOperator(holder, of) {
  const members = await dbClient(holder + 1).nodeOperators();
  const member = members.find((m) => addressIp(m.socketAddress) === ipOf(of));
  return member ? member.operator : undefined;
}

async function stubStats(env, index) {
  return env.stubPeerClients.get(index).getStats();
}

describe('node operator announcements reach every node that keeps them', function () {
  let env;
  const configured = new Map();

  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 7,
      stubPeers: [OLD_STUB, CAPABLE_STUB],
      stubCapabilities: { [CAPABLE_STUB]: ['nodeOperators'] },
      stubPeeredWith: { [OLD_STUB]: [RELAY], [CAPABLE_STUB]: [RELAY] },
      deferredNodes: 1,
      rejoinOnRestart: false,
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(CHAIN.map(async (index) => {
      const answer = await env.clients[index].get('/flux/id');
      configured.set(index, answer.data);
    }));
    expect([...configured.values()].every((id) => typeof id === 'string' && id.startsWith('1')),
      'every node of the chain names an operator').to.equal(true);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('every node keeps every node\'s operator as that node announced it at boot', async function () {
    this.timeout(240000);
    await waitFor(async () => {
      const held = await Promise.all(OBSERVED.flatMap((holder) => CHAIN.map((of) => heldOperator(holder, of))));
      const expected = OBSERVED.flatMap(() => CHAIN.map((of) => configured.get(of)));
      return held.every((operator, i) => operator === expected[i]);
    }, { timeout: 180000, label: 'nodes 1-3 to hold the configured operator of every node of the chain' });
  });

  it('an operator change reaches a node two hops away, through the node between', async function () {
    this.timeout(180000);
    const announcedMark = env.clients[ANNOUNCER].getLastEventId();
    const relayMark = env.clients[RELAY].getLastEventId();
    const farMark = env.clients[TWO_HOPS].getLastEventId();

    await setNodeOperator(env.clients[ANNOUNCER].container, CHANGED_ID);

    await env.clients[ANNOUNCER].waitForEvent('nodeOperators:announced',
      (e) => e.operator === CHANGED_ID, 60000, { afterId: announcedMark });
    await env.clients[RELAY].waitForEvent('nodeOperators:stored',
      (e) => addressIp(e.socketAddress) === ipOf(ANNOUNCER) && e.operator === CHANGED_ID, 60000, { afterId: relayMark });
    await env.clients[TWO_HOPS].waitForEvent('nodeOperators:stored',
      (e) => addressIp(e.socketAddress) === ipOf(ANNOUNCER) && e.operator === CHANGED_ID, 60000, { afterId: farMark });
    expect(await heldOperator(TWO_HOPS, ANNOUNCER)).to.equal(CHANGED_ID);
  });

  it('a peer that does not claim nodeOperators is sent nothing about them, as a peer that does is', async function () {
    this.timeout(180000);
    const capableBefore = new Set((await stubStats(env, CAPABLE_STUB)).hashesAnnounced);
    const relayMark = env.clients[RELAY].getLastEventId();

    // The relay's own change goes straight to its capable peers; the announcer's change
    // reaches the stubs as the relay passes it on.
    await setNodeOperator(env.clients[RELAY].container, RELAY_ID);
    await env.clients[RELAY].waitForEvent('nodeOperators:announced',
      (e) => e.operator === RELAY_ID, 60000, { afterId: relayMark });
    await setNodeOperator(env.clients[ANNOUNCER].container, configured.get(ANNOUNCER));

    let capableNew = [];
    await waitFor(async () => {
      const capable = await stubStats(env, CAPABLE_STUB);
      capableNew = capable.hashesAnnounced.filter((h) => !capableBefore.has(h));
      return (capable.typesReceived.fluxnodeoperator ?? 0) >= 1 && capableNew.length >= 1;
    }, { timeout: 90000, label: 'the capable stub to be sent the relay\'s announcement and told of the announcer\'s' });

    const old = await stubStats(env, OLD_STUB);
    expect(old.connectionsOpen, 'the old stub is still peered with the relay').to.be.at.least(1);
    expect(Object.keys(old.typesReceived).filter((type) => type === 'fluxnodeoperator' || type.startsWith('fluxset')),
      'node operator messages sent to a peer without the capability').to.deep.equal([]);
    expect(old.hashesAnnounced.filter((h) => capableNew.includes(h)),
      'node operator announcements announced to a peer without the capability').to.deep.equal([]);
  });

  it('a node started after the announcements holds them through the set sync alone', async function () {
    this.timeout(420000);
    const client = await env.startNode(LATE_NODE);
    await waitForBootSettled(client);
    await env.startDiscovery([LATE_NODE]);

    const round = await client.waitForEvent('setSync:round',
      (e) => e.set === 'nodeOperators' && e.outcome === 'pulled' && e.stored > 0, 240000);
    expect(round.data.stored).to.be.at.least(CHAIN.length);
    await waitFor(async () => (await heldOperator(LATE_NODE, RELAY)) === RELAY_ID
      && (await heldOperator(LATE_NODE, ANNOUNCER)) === configured.get(ANNOUNCER)
      && (await heldOperator(LATE_NODE, TWO_HOPS)) === configured.get(TWO_HOPS), {
      timeout: 60000, label: `node ${LATE_NODE} to hold the chain's current operators`,
    });
  });

  it('a cleared operator stays cleared after a peer holding the old one returns', async function () {
    this.timeout(420000);
    const rest = [0, ANNOUNCER, RELAY];
    await env.partitionGroups([TWO_HOPS], rest);
    const relayMark = env.clients[RELAY].getLastEventId();

    await setNodeOperator(env.clients[ANNOUNCER].container, null);
    await env.clients[RELAY].waitForEvent('nodeOperators:stored',
      (e) => addressIp(e.socketAddress) === ipOf(ANNOUNCER) && e.operator === null, 60000, { afterId: relayMark });
    expect(await heldOperator(TWO_HOPS, ANNOUNCER), 'the cut-off node still holds the old operator')
      .to.equal(configured.get(ANNOUNCER));

    const farMark = env.clients[TWO_HOPS].getLastEventId();
    const relayRoundMark = env.clients[RELAY].getLastEventId();
    await env.healPartition([TWO_HOPS], rest);

    await env.clients[TWO_HOPS].waitForEvent('setSync:round',
      (e) => e.set === 'nodeOperators' && addressIp(e.peer) === ipOf(RELAY) && e.outcome === 'pulled' && e.stored >= 1,
      180000, { afterId: farMark });
    expect(await heldOperator(TWO_HOPS, ANNOUNCER)).to.equal(null);

    // The relay's own round with the returning node is offered the older announcement.
    const relayRound = await env.clients[RELAY].waitForEvent('setSync:round',
      (e) => e.set === 'nodeOperators' && addressIp(e.peer) === ipOf(TWO_HOPS),
      180000, { afterId: relayRoundMark });
    expect(['matched', 'pulled']).to.include(relayRound.data.outcome);
    expect(relayRound.data.stored, 'the relay took nothing older than it held').to.equal(0);
    expect(await heldOperator(RELAY, ANNOUNCER)).to.equal(null);
  });

  it('a node the list no longer holds is evicted from every node', async function () {
    this.timeout(240000);
    const marks = [RELAY, TWO_HOPS].map((index) => env.clients[index].getLastEventId());
    expect(await heldOperator(RELAY, ANNOUNCER), 'the announcer is held before it leaves').to.not.equal(undefined);

    await removeFromNodeList(ipOf(ANNOUNCER));

    await Promise.all([RELAY, TWO_HOPS].map((index, i) => env.clients[index].waitForEvent('nodeOperators:evicted',
      (e) => Array.isArray(e.collaterals) && e.collaterals.length >= 1, 120000, { afterId: marks[i] })));
    expect(await heldOperator(RELAY, ANNOUNCER)).to.equal(undefined);
    expect(await heldOperator(TWO_HOPS, ANNOUNCER)).to.equal(undefined);
    expect(await heldOperator(RELAY, TWO_HOPS), 'a node still listed is kept').to.equal(configured.get(TWO_HOPS));
  });
});
