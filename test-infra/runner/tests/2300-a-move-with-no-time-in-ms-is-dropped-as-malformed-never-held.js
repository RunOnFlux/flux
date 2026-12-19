/*
 * A move the chain refuses is held against its copies until its time and its validity
 * have passed, so a move that carries no time in ms is not shaped as a move: it is
 * dropped as malformed, never refused and held. The same move with its time is refused
 * and held.
 *
 * The move is the stub peer's own node's, signed in version 2 under that node's key (as
 * 2295's is), from an address the chain never had the node at to the one the list shows
 * it at: its signer is listed at the new address only, and the chain did not move it
 * there, so the move is refused. The fleet's version floor reads version 2 (as 4701's
 * does).
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import objectHash from 'object-hash';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { nodeKey } from '../framework/keys.js';
import { version2Broadcast } from '../framework/runtime-key.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS, PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';

const REAL = [0, 1, 2];
const STUB = 3;
const SUBJECT = 1;
// minimumFluxOSAllowedVersion in ZelBack/config/networks/mainnet.js.
const FLOOR = '8.25.0';
// An address the chain has never listed any node at.
const NEVER_LISTED = '203.0.113.200:16127';

describe('a move with no time in ms', function () {
  let env;
  let stub;
  let move;
  dumpLogsOnFailure(() => env);

  const subject = () => env.clients[SUBJECT];
  const isThisMove = (data) => data?.oldIP === move.oldIP && data?.newIP === move.newIP;
  // What the subject made of a copy of the move: refused and held, dropped as malformed,
  // its signer not listed, or taken.
  const OUTCOMES = {
    'gossip:moveRefused': isThisMove,
    'peers:frameDropped': (data) => data?.type === 'fluxipchanged',
    'network:originatorNotListed': (data) => data?.type === 'fluxipchanged',
    'network:ipchanged': isThisMove,
  };
  // Sends the move signed by the stub's node, and waits for what the subject made of it.
  const judged = async (data) => {
    const mark = subject().getLastEventId();
    const signed = await version2Broadcast({
      collateral: env.turnHolderOf(STUB + 1).collateral, certifiedBy: nodeKey(STUB + 1).privkey, data,
    });
    expect((await stub.sendRaw([signed])).sent, 'the stub holds the subject').to.be.at.least(1);
    let outcome;
    await waitFor(() => {
      outcome = subject().getEventBuffer().find((e) => e.id > mark && OUTCOMES[e.event]?.(e.data));
      return Boolean(outcome);
    }, { timeout: 90000, interval: 500, label: 'the subject judges the move' });
    return outcome.event;
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: REAL.length + 1,
      stubPeers: [STUB],
      stubPeeredWith: { [STUB]: [SUBJECT] },
      certifyingNodes: REAL,
      confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
      configOverrides: { runtimeKeySignsFrom: FLOOR, fluxapps: { ...PRODUCTION_LOCATION_EXPIRIES } },
    });
    await bootAndPeer(env);
    stub = env.stubPeerClients.get(STUB);
    await waitFor(async () => (await subject().getTestState('runtimeKey'))?.certified === true, {
      timeout: 120000, interval: 2000, label: 'the subject certified, so version 2 is in force',
    });
    move = {
      type: 'fluxipchanged', version: 1, oldIP: NEVER_LISTED, newIP: `${stub.ip}:16127`,
    };
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('is dropped as malformed, never refused and held', async function () {
    this.timeout(120000);
    expect(await judged(move), 'what the subject made of the move').to.equal('peers:frameDropped');
  });

  it('is dropped unverified in a later copy, as one already seen: no refusal of it was held', async function () {
    this.timeout(120000);
    const seen = () => subject().getDecisionCount('gossip:seenCopy', objectHash(move), stub.ip);
    const before = await seen();
    const mark = subject().getLastEventId();
    const signed = await version2Broadcast({
      collateral: env.turnHolderOf(STUB + 1).collateral, certifiedBy: nodeKey(STUB + 1).privkey, data: move,
    });
    expect((await stub.sendRaw([signed])).sent, 'the stub holds the subject').to.be.at.least(1);
    await waitFor(async () => (await seen()) > before, {
      timeout: 90000, interval: 500, label: 'the subject drops the later copy as one already seen',
    });
    const judgedAgain = subject().getEventBuffer().filter((e) => e.id > mark && OUTCOMES[e.event]?.(e.data));
    expect(judgedAgain, 'the later copy was judged again').to.have.lengthOf(0);
    expect(await subject().getDecisionCount('gossip:refusedMoveCopy', objectHash(move), stub.ip), 'a refusal of it was held').to.equal(0);
  });

  it('a canary: with its time it is refused and held', async function () {
    this.timeout(120000);
    expect(await judged({ ...move, broadcastedAt: Date.now() }), 'what the subject made of the move').to.equal('gossip:moveRefused');
  });
});
