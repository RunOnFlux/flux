/*
 * A move is taken by a node that has not seen it even when the chain mined a
 * confirmation of the node at the address it left after the move was made: the node
 * signed that confirmation before it moved, so it says nothing of where the node is
 * since.
 *
 * The subject's confirmation at its first address is signed and relayed to the
 * network's mempools, apart from its own fluxd, and the subject's own confirmations
 * stay unmined throughout. The subject's front proxy then moves its API port 16127 to
 * 16197. Once the fleet's clock is moved past BROADCAST_CLOCK_SKEW_MS (120 s) after the
 * move, the relayed confirmation at 16127 is mined: by its block's time it is after the move, by
 * its signing time before it. An observer started only then lists the subject at
 * 16127 and has never seen the move; a stub peer sends it the move, signed afresh with
 * the subject's key. The fleet keeps production's location lifetime, which is how long
 * a move is applied.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { confirmationInNetwork, getState, holdConfirmation } from '../framework/daemon-control.js';
import { listedAddressOf, moveProxiedApiPort } from '../framework/node-address.js';
import { dbClient } from '../framework/db-client.js';
import { nodeKey } from '../framework/keys.js';
import { signBtcMessage } from '../auth.js';
import { waitFor, assertNoEvent } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { advanceHarnessClock, harnessNow } from '../framework/harness-clock.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS, PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';

const SUBJECT = 1;
const WITNESS = 2;
const STUB = 3;
// deferred: the fleet's last node
const LATE_OBSERVER = 4;
const HOME_PORT = 16127;
const AWAY_PORT = 16197;
// fluxCommunicationUtils' BROADCAST_CLOCK_SKEW_MS, and a margin past it.
const SKEW_PAST_S = 120 + 15;
// Longer than the suite takes.
const HELD_BLOCKS = 5000;

describe('a move taken past a confirmation its node signed before it', function () {
  let env;
  let moved;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];
  const at = (port) => `${node(SUBJECT).ip}:${port}`;
  const listedAt = async (observer, port) => (await listedAddressOf(node(observer), node(SUBJECT).ip)) === at(port);

  async function copyOfMove(data) {
    const { privkey, pubkey } = nodeKey(SUBJECT + 1);
    const timestamp = harnessNow();
    const signature = await signBtcMessage(`1${JSON.stringify(data)}${timestamp}`, privkey);
    return JSON.stringify({
      version: 1, timestamp, pubKey: pubkey, signature, data,
    });
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      deferredNodes: 1,
      harnessClock: true,
      stubPeers: [STUB],
      proxiedNodes: [SUBJECT],
      confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
      configOverrides: { fluxapps: { ...PRODUCTION_LOCATION_EXPIRIES } },
    });
    await bootAndPeer(env);
    await waitFor(() => listedAt(WITNESS, HOME_PORT), { timeout: 120000, interval: 2000, label: 'the subject listed at its first port' });
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('moves, and the confirmation it signed before is mined past the clock skew after the move', async function () {
    this.timeout(300000);
    await confirmationInNetwork(node(SUBJECT).ip, HELD_BLOCKS);
    await holdConfirmation(node(SUBJECT).ip, HELD_BLOCKS);
    await moveProxiedApiPort(env, SUBJECT, AWAY_PORT);
    await waitFor(async () => {
      const events = await dbClient(WITNESS + 1).getAppStateEvents({ ip: at(HOME_PORT), type: 'ipchanged' });
      moved = events.map((event) => event.data).find((data) => data?.newIP === at(AWAY_PORT));
      return Boolean(moved);
    }, { timeout: 120000, interval: 2000, label: 'the witness holds the move' });

    await advanceHarnessClock(SKEW_PAST_S, { nodes: [0, SUBJECT, WITNESS].map(node) });
    const { currentHeight } = await getState();
    await confirmationInNetwork(node(SUBJECT).ip, 0);
    await node(WITNESS).waitForEvent('block:processed', (d) => d.height > currentHeight + 1, 60000);
    expect(await listedAt(WITNESS, HOME_PORT), 'the chain lists the subject where it left').to.equal(true);
  });

  it('is taken by a node that has not seen it', async function () {
    this.timeout(600000);
    const observer = await env.startNode(LATE_OBSERVER);
    await waitFor(() => listedAt(LATE_OBSERVER, HOME_PORT), { timeout: 240000, interval: 3000, label: 'the late observer lists the subject at its first port' });
    const stubIp = env.stubPeerClients.get(STUB).ip;
    await observer.waitForEvent('peers:added', (d) => d.ip === stubIp, 120000);

    const mark = observer.getLastEventId();
    await env.stubPeerClients.get(STUB).sendRaw([await copyOfMove(moved)]);
    await waitFor(async () => {
      const events = await dbClient(LATE_OBSERVER + 1).getAppStateEvents({ ip: at(HOME_PORT), type: 'ipchanged' });
      return events.some((event) => event.data?.newIP === at(AWAY_PORT));
    }, { timeout: 60000, interval: 1000, label: 'the late observer taking the move' });
    await assertNoEvent(observer, 'gossip:moveRefused', (d) => d.oldIP === moved.oldIP, 1000, { afterId: mark });
  });
});
