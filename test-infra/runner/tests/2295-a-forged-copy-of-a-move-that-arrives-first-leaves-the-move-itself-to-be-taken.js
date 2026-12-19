/*
 * A copy of a move under a name that is no node's, which a relay made up, is dropped
 * and leaves nothing behind: the move itself, arriving after it with the same content,
 * is taken. A node holds a refused move against its copies only where the node that
 * made the move signed it.
 *
 * The move is the stub peer's own node's, from the address the list shows it at to
 * another port of the same machine, signed in version 2 under that node's key. The
 * subject receives first the same data in an envelope naming a collateral no node has,
 * then the move. The fleet's version floor reads version 2 (as 4701's does), which is
 * the only form that names its sender without a key to check it by. Confirmations come
 * at production's cadence, so none is dated after the move.
 *
 * The race a forger has to win is not run: the suite sends the two copies in order.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dbClient } from '../framework/db-client.js';
import { nodeKey } from '../framework/keys.js';
import { freshKey, version2Broadcast } from '../framework/runtime-key.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS, PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';

const REAL = [0, 1, 2];
const STUB = 3;
const SUBJECT = 1;
// minimumFluxOSAllowedVersion in ZelBack/config/networks/mainnet.js.
const FLOOR = '8.25.0';
const NO_NODE = `${'de'.repeat(32)}:0`;

describe('a forged copy of a move that arrives first', function () {
  let env;
  let stub;
  let move;
  dumpLogsOnFailure(() => env);

  const subject = () => env.clients[SUBJECT];
  const movesHeld = async () => (await dbClient(SUBJECT + 1).getAppStateEvents({ ip: move.oldIP, type: 'ipchanged' }))
    .filter((event) => event.data?.newIP === move.newIP).length;
  const verified = async (verdict) => (await subject().getTestCounters())?.['broadcast:verified']?.v2?.[verdict] ?? 0;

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
      type: 'fluxipchanged', version: 1, oldIP: `${stub.ip}:16127`, newIP: `${stub.ip}:16197`, broadcastedAt: Date.now(),
    };
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('is dropped for a sender the list does not show', async function () {
    this.timeout(90000);
    const mark = subject().getLastEventId();
    const before = await verified('nodeNotFound');

    const forged = await version2Broadcast({ collateral: NO_NODE, certifiedBy: freshKey().privkey, data: move });
    expect((await stub.sendRaw([forged])).sent, 'the stub holds the subject').to.be.at.least(1);

    await subject().waitForEvent('network:originatorNotListed', (d) => d.type === 'fluxipchanged', 60000, { afterId: mark });
    expect(await verified('nodeNotFound')).to.equal(before + 1);
    expect(await movesHeld(), 'the forged copy was taken').to.equal(0);
  });

  it('leaves the move itself to be taken', async function () {
    this.timeout(90000);
    const signed = await version2Broadcast({
      collateral: env.turnHolderOf(STUB + 1).collateral, certifiedBy: nodeKey(STUB + 1).privkey, data: move,
    });
    await stub.sendRaw([signed]);

    await waitFor(async () => await movesHeld() === 1, { timeout: 60000, interval: 1000, label: 'the subject holds the move' });
  });
});
