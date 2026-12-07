/*
 * A runtime key's certificate names the chain fluxd signed it on, and every node
 * checks it against the chain its own fluxd reports. A node whose fluxd is on
 * another chain - a fork of this one, sharing its collateral and node key - holds a
 * certificate good on that chain alone: no node of this chain takes its signature,
 * and it takes none of theirs.
 *
 * The fleet certifies on the daemon stub's chain; one node's fluxd reports another
 * chain and certifies on it (createTestEnv's nodeChains), under the node key the
 * list shows for its collateral. A link's handshake is signed in version 2, so
 * the property shows where the two sides meet: each counts the other's handshake
 * as a bad signature, and no link between them authenticates, while the fleet's
 * links with each other do.
 *
 * The canaries: the node's own certificate checks out against the chain its fluxd
 * reports, so the node is whole, and only apart; and the two sides do meet, each
 * holding the other as a peer.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const NODES = 5;
const REAL = [0, 1, 2, 3, 4];
// The node on another chain: the end of the ring, never node 0.
const FORKED = 4;
const FLEET = REAL.filter((i) => i !== FORKED);
// minimumFluxOSAllowedVersion in ZelBack/config/networks/mainnet.js.
const FLOOR = '8.22.0';
// fluxd's mainnet chain_id: a chain the stub's fleet is not on.
const OTHER_CHAIN = '440490b04957a28debc304562d91075669082a9948ce743b2e6c00a561240500';

describe('a node whose fluxd is on another chain is heard by no one and hears no one', function () {
  let env;
  const subnet = getSubnetConfig();
  const forkedIp = subnet.nodeIp(FORKED + 1);
  let bootMark;

  dumpLogsOnFailure(() => env);

  const eventsOf = (i) => env.clients[i].getEventBuffer().filter((e) => e.id > bootMark[i]);
  const badSignatures = async (i) => (await env.clients[i].getTestCounters())['broadcast:verified']?.v2?.badSignature ?? 0;
  const peersOf = async (i) => {
    const { outbound, inbound } = await env.clients[i].getTestState('peers');
    return [...outbound, ...inbound];
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      certifyingNodes: REAL,
      nodeChains: { [FORKED]: OTHER_CHAIN },
      configOverrides: { runtimeKeySignsFrom: FLOOR },
    });
    bootMark = REAL.map((i) => env.clients[i].getLastEventId());
    await bootAndPeer(env);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('the node on another chain holds a certificate its own fluxd made, good on that chain', async function () {
    this.timeout(150000);
    await waitFor(async () => (await env.clients[FORKED].getTestState('runtimeKey'))?.certified === true, {
      timeout: 120000, interval: 2000, label: 'the node on another chain certified',
    });
  });

  it('the fleet\'s nodes authenticate their links with each other', function () {
    FLEET.forEach((i) => {
      expect(eventsOf(i).some((e) => e.event === 'peers:linkAuthenticated'), `node ${i} authenticated a link`).to.equal(true);
    });
  });

  it('the fleet\'s nodes that meet the node on another chain refuse its signature, and authenticate no link with it', async function () {
    this.timeout(150000);
    let meeting = [];
    await waitFor(async () => {
      const peers = await Promise.all(FLEET.map(peersOf));
      meeting = FLEET.filter((_i, n) => peers[n].some((peer) => peer.ip === forkedIp));
      return meeting.length > 0;
    }, { timeout: 120000, interval: 2000, label: 'a fleet node holds the node on another chain as a peer' });
    await waitFor(async () => (await Promise.all(meeting.map(badSignatures))).every((count) => count > 0), {
      timeout: 60000, interval: 2000, label: 'each fleet node meeting it refused its signature',
    });
    const peers = await Promise.all(meeting.map(peersOf));
    peers.forEach((held, n) => {
      const linked = held.filter((peer) => peer.ip === forkedIp && peer.authenticated);
      expect(linked, `node ${meeting[n]} authenticated a link with the node on another chain`).to.deep.equal([]);
    });
  });

  it('the node on another chain refuses the fleet\'s signatures, and authenticates no link', async function () {
    this.timeout(150000);
    await waitFor(async () => (await peersOf(FORKED)).length > 0, {
      timeout: 120000, interval: 2000, label: 'the node on another chain holds a peer',
    });
    await waitFor(async () => (await badSignatures(FORKED)) > 0, {
      timeout: 60000, interval: 2000, label: 'the node on another chain refused a fleet node\'s signature',
    });
    const linked = (await peersOf(FORKED)).filter((peer) => peer.authenticated);
    expect(linked, 'the node on another chain authenticated a link').to.deep.equal([]);
  });
});
