/*
 * A node that has moved back is settled at the address it holds only once no confirmation
 * of its own is on its way: one in fluxd's mempool is seen there whatever a reader of the
 * node's API was told moments before, and one a block mines while the node is asking is
 * seen as mined. A node that took either for dropped would be settled where it is, and
 * then be listed for good at the address it left, once that confirmation is mined.
 *
 * As in 2288, FluxOS confirms, the daemon stub keeps fluxd's rules for a confirmation and
 * the fleet reconfirms every 600 blocks, so only the node's own confirmations move its
 * listing. The front proxy moves the node's API port away and back, and each case ends
 * with the confirmation of the port it left mined and the node listed again at its own.
 *
 * The first case holds fluxd's answer to the confirmation the node asks for, reads the
 * mempool through the node's public API while that confirmation is not in it yet,
 * releases the answer and moves the node back, all within the 20 s the node keeps what
 * the API read. The second holds fluxd's answer about its mempool while a block mines the
 * confirmation.
 */
import {
  describe, it, before, after, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import {
  clearJournal, getJournal, holdConfirmation, holdRpc, releaseRpc,
} from '../framework/daemon-control.js';
import { listedAddressOf, moveProxiedApiPort } from '../framework/node-address.js';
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

describe('a node never takes its own confirmation for dropped while it is pooled or just mined', function () {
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

  it('sees its confirmation in the mempool though the API was told of a mempool without it', async function () {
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

  it('sees its confirmation as mined when a block mines it while the node asks about it', async function () {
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
});
