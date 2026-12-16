/*
 * A copy of a move that arrives after its node has gone back, and the chain has
 * confirmed it back, is refused, once: the chain confirmed the node at the address the
 * move left after the move was made, so the move is out of date, and copies of it are
 * dropped unverified while the chain has not confirmed the node again.
 *
 * The subject's front proxy moves its API port 16127 to 16197, the chain lists it at
 * 16197, then back once more than BROADCAST_CLOCK_SKEW_MS (120 s) has passed since the
 * move, so the chain's confirmation at 16127 is dated after the move beyond the skew a
 * peer allows. An observer started only then has never seen the move, so its duplicate
 * filter holds nothing of it, and lists the subject at 16127. A stub peer then sends it
 * the move three times, each a copy signed afresh with the subject's key, as relays carry
 * a copy inside its relay window: the first, and once it is refused the other two. A move
 * judged by the list alone (signer listed at the address it left) would be accepted. The fleet keeps production's location lifetime,
 * which is how long a move is applied and its refusal held: the harness's compressed one
 * is shorter than the subject takes to move away and back.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { listedAddressOf, moveProxiedApiPort } from '../framework/node-address.js';
import { dbClient } from '../framework/db-client.js';
import { nodeKey } from '../framework/keys.js';
import { signBtcMessage } from '../auth.js';
import { waitFor, assertNoEvent } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS, PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';

const SUBJECT = 1;
const WITNESS = 2;
const STUB = 3;
// deferred: the fleet's last node
const LATE_OBSERVER = 4;
const HOME_PORT = 16127;
const AWAY_PORT = 16197;
// fluxCommunicationUtils' BROADCAST_CLOCK_SKEW_MS, and a margin past it.
const SKEW_PAST_MS = 120000 + 15000;
const COPIES = 3;

describe('a copy of a move the node has gone back from', function () {
  let env;
  let moved;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];
  const at = (port) => `${node(SUBJECT).ip}:${port}`;
  const listedAt = async (observer, port) => (await listedAddressOf(node(observer), node(SUBJECT).ip)) === at(port);

  // The subject's move, signed afresh with its key: the same move, a new envelope.
  async function copyOfMove(data) {
    const { privkey, pubkey } = nodeKey(SUBJECT + 1);
    const timestamp = Date.now();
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

  it('goes back once the move is past the clock skew a peer allows, and the chain confirms it back', async function () {
    this.timeout(SKEW_PAST_MS + 600000);
    await moveProxiedApiPort(env, SUBJECT, AWAY_PORT);
    await waitFor(() => listedAt(WITNESS, AWAY_PORT), { timeout: 180000, interval: 2000, label: 'the chain lists the subject at the port it moved to' });
    await waitFor(async () => {
      const events = await dbClient(WITNESS + 1).getAppStateEvents({ ip: at(HOME_PORT), type: 'ipchanged' });
      moved = events.map((event) => event.data).find((data) => data?.newIP === at(AWAY_PORT));
      return Boolean(moved);
    }, { timeout: 60000, interval: 2000, label: 'the witness holds the move' });

    await waitFor(() => Date.now() > moved.broadcastedAt + SKEW_PAST_MS, {
      timeout: SKEW_PAST_MS + 10000, interval: 5000, label: 'the move past the clock skew a peer allows',
    });
    await moveProxiedApiPort(env, SUBJECT, HOME_PORT);
    await waitFor(() => listedAt(WITNESS, HOME_PORT), { timeout: 180000, interval: 2000, label: 'the chain lists the subject back at its first port' });
  });

  it('is refused by a node that has not seen it, once for all its copies', async function () {
    this.timeout(600000);
    const observer = await env.startNode(LATE_OBSERVER);
    await waitFor(() => listedAt(LATE_OBSERVER, HOME_PORT), { timeout: 240000, interval: 3000, label: 'the late observer lists the subject at its first port' });
    const stubIp = env.stubPeerClients.get(STUB).ip;
    await observer.waitForEvent('peers:added', (d) => d.ip === stubIp, 120000);

    const mark = observer.getLastEventId();
    const refusedHere = (d) => d.oldIP === moved.oldIP && d.newIP === moved.newIP;
    const send = async () => env.stubPeerClients.get(STUB).sendRaw([await copyOfMove(moved)]);
    // copies the node dropped as a move it refused, unverified
    const heldCopies = async () => Object.values((await observer.getTestCounters())?.['gossip:refusedMoveCopy'] ?? {})
      .flatMap((byPeer) => Object.values(byPeer)).reduce((sum, n) => sum + n, 0);

    await send();
    const refused = await observer.waitForEvent('gossip:moveRefused', refusedHere, 60000, { afterId: mark });
    for (let i = 1; i < COPIES; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await send();
    }
    await waitFor(async () => (await heldCopies()) === COPIES - 1, {
      timeout: 30000, interval: 1000, label: 'the later copies dropped as a move refused',
    });
    await assertNoEvent(observer, 'gossip:moveRefused', refusedHere, 15000, { afterId: refused.id });
  });

  it('is asked of no peer that announces it while it stands refused', async function () {
    this.timeout(120000);
    const observer = node(LATE_OBSERVER);
    const stub = env.stubPeerClients.get(STUB);
    const refusedHashes = Object.keys((await observer.getTestCounters())?.['gossip:refusedMoveCopy'] ?? {});
    expect(refusedHashes, 'the move refused').to.have.length(1);
    const [refusedHash] = refusedHashes;
    // A hash the node does not hold, which it asks the stub for.
    const unknownHash = 'f'.repeat(40);
    const askedFor = async (hash) => (await stub.hashRequests()).some((r) => r.hash === hash);

    await stub.sendRaw([JSON.stringify({ messageHashPresent: refusedHash }), JSON.stringify({ messageHashPresent: unknownHash })]);
    await waitFor(() => askedFor(unknownHash), { timeout: 30000, interval: 500, label: 'the node asking for the unknown hash' });
    expect(await askedFor(refusedHash), 'the refused move was asked for').to.equal(false);
  });
});
