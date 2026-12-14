/*
 * A node that moved away, asked for a confirmation there and moved back ends listed where
 * it is, whatever it was told of that confirmation: the confirmation is mined, listing the
 * node at the address it left, and the node asks again. It is settled only once no
 * confirmation of its own can still move its listing, and its fluxd's mempool does not say
 * when that is.
 *
 * As in 2288, FluxOS confirms, the daemon stub keeps fluxd's rules for a confirmation and
 * the fleet reconfirms every 600 blocks, so only the node's own confirmations move its
 * listing. The front proxy moves the node's API port away and back. Each case hides the
 * confirmation from the node in its own way, gives the node the passes in which it would
 * settle, and then has it mined:
 *
 *   the mempool the node keeps for its API's callers is from before it was sent;
 *   a block mines it while the node asks about it;
 *   the node crashed before fluxd's answer came;
 *   fluxd's answer came too late for the node to hear it;
 *   the node's fluxd restarted, and its peers still hold it.
 *
 * That the node stops watching once a confirmation is too old to be mined is the unit
 * suite's: it is two hours of blocks.
 */
import {
  describe, it, before, after, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import {
  clearJournal, forgetConfirmation, getJournal, holdConfirmation, holdRpc, releaseRpc,
} from '../framework/daemon-control.js';
import { listedAddressOf, moveProxiedApiPort } from '../framework/node-address.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';

const SUBJECT = 1;
const OBSERVER = 2;
const HOME_PORT = 16127;
const AWAY_PORT = 16197;
// Longer than a case takes to move the node back.
const HELD_BLOCKS = 1000;
// daemonGenericCache (ZelBack/src/services/utils/cacheManager.js).
const KEPT_MS = 20000;
const ASK = 'createconfirmationtransaction';
const MEMPOOL = 'getrawmempool';
// How long FluxOS waits for an answer of fluxd's (ZelBack/src/services/utils/fluxRpc.js).
const ANSWER_MS = 60000;

describe('a node that moved back is listed where it is, whatever became of the confirmation it sent', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = () => env.clients[SUBJECT];
  const at = (port) => `${node().ip}:${port}`;
  const calls = async (method) => (await getJournal({ method, sourceIp: node().ip })).total;

  async function waitListedAt(port, label) {
    await waitFor(async () => (await listedAddressOf(env.clients[OBSERVER], node().ip)) === at(port), { timeout: 180000, interval: 1000, label });
  }

  // The node's move is judged on each of its node list updates.
  async function listUpdates(count) {
    let mark = node().getLastEventId();
    for (let i = 0; i < count; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      mark = (await node().waitForEvent('networkstate:updated', () => true, 60000, { afterId: mark })).id;
    }
  }

  async function mined() {
    await holdConfirmation(node().ip, 0);
    await waitListedAt(AWAY_PORT, 'the confirmation is mined, listing the port the node left');
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, proxiedNodes: [SUBJECT], fluxdConfirmationRules: true, confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
    });
    await bootAndPeer(env);
    await waitListedAt(HOME_PORT, 'the chain lists the node at its first port');
  });

  afterEach(async function () {
    await releaseRpc(node().ip);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('though the mempool it keeps for its API\'s callers is from before it was sent', async function () {
    this.timeout(600000);
    await holdConfirmation(node().ip, HELD_BLOCKS);
    await clearJournal();
    await holdRpc(node().ip, ASK);
    await moveProxiedApiPort(env, SUBJECT, AWAY_PORT);
    await waitFor(async () => await calls(ASK) === 1, { timeout: 120000, interval: 500, label: 'the node asks for a confirmation of its new port' });

    await clearJournal();
    const toldAt = Date.now();
    const told = await node().get('/daemon/getrawmempool/false');
    expect(told.data, 'the mempool the API was told of').to.deep.equal([]);
    expect(await calls(MEMPOOL), 'the API read fluxd').to.equal(1);
    await releaseRpc(node().ip);

    // The stub answers the request, and pools its confirmation, as it is released.
    const back = node().getLastEventId();
    await moveProxiedApiPort(env, SUBJECT, HOME_PORT);
    await node().waitForEvent('locations:moved', (d) => d.to === at(HOME_PORT), 30000, { afterId: back });
    await listUpdates(1);
    expect(Date.now() - toldAt, 'the node judged its move while it kept what the API read').to.be.below(KEPT_MS);

    await listUpdates(3);
    await mined();
    await waitListedAt(HOME_PORT, 'the node is listed again at the port it holds');
  });

  it('though a block mines it while the node asks about it', async function () {
    this.timeout(600000);
    await holdConfirmation(node().ip, HELD_BLOCKS);
    await clearJournal();
    await moveProxiedApiPort(env, SUBJECT, AWAY_PORT);
    await waitFor(async () => await calls(ASK) >= 1, { timeout: 180000, interval: 500, label: 'the node asks for a confirmation of its new port' });
    await moveProxiedApiPort(env, SUBJECT, HOME_PORT);
    await listUpdates(3);

    await clearJournal();
    await holdRpc(node().ip, MEMPOOL);
    await waitFor(async () => await calls(MEMPOOL) >= 1, { timeout: 60000, interval: 200, label: 'the node asks whether its confirmation is pooled' });
    await mined();
    await releaseRpc(node().ip);

    await waitListedAt(HOME_PORT, 'the node is listed again at the port it holds');
  });

  // Moves the node away with a confirmation there sent, `hold` in place before it asks.
  async function moveAwayAsking(hold = async () => {}) {
    await holdConfirmation(node().ip, HELD_BLOCKS);
    await clearJournal();
    await hold();
    await moveProxiedApiPort(env, SUBJECT, AWAY_PORT);
    await waitFor(async () => await calls(ASK) >= 1, { timeout: 180000, interval: 500, label: 'the node asks for a confirmation of its new port' });
  }

  // The passes in which the node would settle, then the confirmation mined.
  async function listedHomeOnceMined() {
    await listUpdates(4);
    await mined();
    await waitListedAt(HOME_PORT, 'the node is listed again at the port it holds');
  }

  it('though it crashed before fluxd answered that it was sent', async function () {
    this.timeout(900000);
    await moveAwayAsking(() => holdRpc(node().ip, ASK, { handled: true }));

    node().disconnectEventStream();
    await crashFluxos(node().container, { hold: true });
    await moveProxiedApiPort(env, SUBJECT, HOME_PORT);
    await releaseRpc(node().ip);
    await releaseFluxos(node().container);
    await node().connectEventStream();

    await listedHomeOnceMined();
  });

  it('though fluxd answered too late for it to hear', async function () {
    this.timeout(900000);
    await moveAwayAsking(() => holdRpc(node().ip, ASK, { handled: true }));

    const back = node().getLastEventId();
    await moveProxiedApiPort(env, SUBJECT, HOME_PORT);
    // The move back is taken up once the node has given up on the answer.
    await node().waitForEvent('locations:moved', (d) => d.to === at(HOME_PORT), ANSWER_MS + 30000, { afterId: back });
    await releaseRpc(node().ip);

    await listedHomeOnceMined();
  });

  it('though its fluxd restarted and only its peers still hold it', async function () {
    this.timeout(900000);
    await moveAwayAsking();
    await waitFor(async () => (await forgetConfirmation(node().ip)).forgotten, { timeout: 30000, interval: 500, label: 'the confirmation pooled, and gone from the node\'s own mempool' });

    await moveProxiedApiPort(env, SUBJECT, HOME_PORT);

    await listedHomeOnceMined();
  });
});
