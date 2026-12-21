/*
 * A node whose peer connections fall away together, while new ones work, checks its
 * address at once: its availability is checked and the first observer that cannot
 * reach it has it ask for its public IP, so it moves within seconds of its address
 * changing, not at its next timed availability check.
 *
 * The node's address moves under it, as an ISP's renumbering does: every connection it
 * holds dies, and fresh connections from the new address work. Its health monitor
 * diagnoses that wave as an IP change once five established connections have dropped
 * inside a minute, so the node peers with four stub peers beside the real nodes. The
 * monitor takes its steady state, without which it diagnoses nothing, at a connection
 * made two minutes or more after the node's first: a production node's peers come and
 * go, and here a fifth stub peer, which no node dials, dials the node until the
 * monitor has taken it. The diagnosis then tells an IP change from a network loss by
 * connecting afresh to listed nodes the node holds no connection with, drawn from the
 * list at random; a production list is mostly such nodes, and here eight bystander
 * stub peers, which neither dial nor are dialled, are. The move is made just after an
 * availability check, so the next timed one is a full interval (60 s here) away, and
 * the node is to ask for its public IP inside half of it.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { moveNodeAddress } from '../framework/container.js';
import { getJournal, setNodeAddress } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';

const SUBJECT = 1;
// The stub peer that dials the node once the others are in place.
const LATE_PEER = 7;
const BYSTANDERS = [8, 9, 10, 11, 12, 13, 14, 15];
const STUB_PEERS = [3, 4, 5, 6, LATE_PEER, ...BYSTANDERS];
// The health monitor's wave: this many established connections dropped inside a minute.
const WAVE = 5;
// Half the harness's availabilityCheckIntervalMs.
const ASKED_WITHIN_MS = 30000;
const STEADY_WITHIN_MS = 240000;

describe('a node whose connections fall away together', function () {
  let env;
  let movedAt;
  let oldIp;
  let movedIp;
  dumpLogsOnFailure(() => env);

  const node = () => env.clients[SUBJECT];
  const health = async () => (await node().get('/flux/networkhealth')).data;

  before(async function () {
    this.timeout(STEADY_WITHIN_MS + 600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 16,
      stubPeers: STUB_PEERS,
      stubPeeredWith: Object.fromEntries([LATE_PEER, ...BYSTANDERS].map((i) => [i, []])),
      confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
    });
    await bootAndPeer(env);
    oldIp = node().ip;
    movedIp = oldIp.replace(/\.\d+$/, '.240');
    const late = env.stubPeerClients.get(LATE_PEER);
    await waitFor(async () => {
      if ((await health())?.inSteadyState === true) return true;
      await late.closeLinks();
      await late.dialLinks([`${oldIp}:16127`]);
      return false;
    }, { timeout: STEADY_WITHIN_MS, interval: 10000, label: 'the node\'s health monitor in its steady state' });
    const peers = (await node().getPeers()).data ?? [];
    expect(peers.length, 'fixture: the node holds enough connections for a wave').to.be.at.least(WAVE);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('asks for its public IP within seconds of its connections falling away', async function () {
    this.timeout(STEADY_WITHIN_MS + 2 * ASKED_WITHIN_MS);
    const mark = node().getLastEventId();
    await node().waitForEvent('availability:checked', () => true, 120000, { afterId: mark });

    await setNodeAddress(oldIp, movedIp, { scope: 'publicip' });
    await moveNodeAddress(node().container, movedIp, oldIp);
    movedAt = Date.now();
    await node().followTo(movedIp);

    await waitFor(async () => {
      const since = ((await health())?.history ?? []).filter((event) => event.timestamp >= movedAt);
      if (since.some((event) => event.status === 'IP_CHANGE')) return true;
      // a wave diagnosed otherwise: the reason the wait fails, evidence included
      if (since.length) throw new Error(`diagnosed ${JSON.stringify(since.at(-1))}`);
      return false;
    }, { timeout: ASKED_WITHIN_MS, interval: 2000, label: 'fixture: the wave diagnosed as an IP change' });
    await waitFor(async () => (await getJournal({ method: 'getpublicip', sourceIp: movedIp })).total > 0, {
      timeout: Math.max(1, movedAt + ASKED_WITHIN_MS - Date.now()), interval: 1000, label: 'the node asks for its public IP',
    });
  });

  it('holds its new address within seconds of asking', async function () {
    this.timeout(2 * ASKED_WITHIN_MS);
    await waitFor(async () => (await dbClient(SUBJECT + 1).ownAddressRecord())?.socketAddress === `${movedIp}:16127`, {
      timeout: Math.max(1, movedAt + 2 * ASKED_WITHIN_MS - Date.now()), interval: 1000, label: 'the node holds the address it moved to',
    });
  });
});
