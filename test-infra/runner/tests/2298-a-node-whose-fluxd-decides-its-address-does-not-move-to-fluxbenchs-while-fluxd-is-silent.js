/*
 * A node whose fluxd decides its address stays at it while fluxd does not say: the IP
 * FluxBench reports meanwhile, one the node does not have, is not taken for a move. It
 * moves to nothing, and tells the network of nothing, until fluxd answers.
 *
 * FluxBench reports another IP for both nodes. fluxd decides the subject's address and
 * stops answering getnetworkinfo, alone of its calls; the canary's decides none, which
 * leaves its address to FluxBench, so it moves to the IP reported: the report is one a
 * node acts on. The subject is judged over the list updates after the canary has moved,
 * having asked fluxd and had no answer.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import {
  clearJournal, clearRpcFailures, failRpc, getJournal, setDecidedAddress, setNodeAddress,
} from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';

const SUBJECT = 1;
const CANARY = 2;
const PASSES = 3;
// The own address is asked for afresh every few list updates at the least.
const UNANSWERED = 3;

describe('a node whose fluxd decides its address, while fluxd does not answer', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];
  const record = (i) => dbClient(i + 1).ownAddressRecord();
  const elsewhere = (i) => node(i).ip.replace(/\.\d+$/, `.${230 + i}`);
  // A node's own move, as it applies it: it applies every other node's too.
  const movesFrom = (address, i, afterId) => node(i).getEventBuffer()
    .filter((e) => e.event === 'locations:moved' && e.data.from === address && e.id > afterId);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
    });
    await setDecidedAddress(node(SUBJECT).ip, node(SUBJECT).ip);
    await bootAndPeer(env);
    await Promise.all([SUBJECT, CANARY].map((i) => waitFor(async () => Boolean((await record(i))?.socketAddress), {
      timeout: 120000, interval: 1000, label: `node ${i} has adopted its address`,
    })));
    // The subject asks fluxd as it boots, which can be before its fluxd is one that decides.
    await clearJournal();
    await waitFor(async () => (await getJournal({ method: 'getnetworkinfo', sourceIp: node(SUBJECT).ip })).total >= 1, {
      timeout: 120000, interval: 1000, label: 'the subject hears that its fluxd decides its address',
    });
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('stays where it is, whatever FluxBench reports', async function () {
    this.timeout(600000);
    const home = await record(SUBJECT);
    const mark = node(SUBJECT).getLastEventId();
    await failRpc(node(SUBJECT).ip, 'getnetworkinfo', { times: 1000000 });
    await clearJournal();

    await setNodeAddress(node(SUBJECT).ip, elsewhere(SUBJECT), { scope: 'benchmark' });
    await setNodeAddress(node(CANARY).ip, elsewhere(CANARY), { scope: 'benchmark' });

    await waitFor(async () => (await record(CANARY)).socketAddress.startsWith(elsewhere(CANARY)), {
      timeout: 360000, interval: 2000, label: 'the canary moves to the IP FluxBench reports',
    });
    await waitFor(async () => (await getJournal({ method: 'getnetworkinfo', sourceIp: node(SUBJECT).ip })).total >= UNANSWERED, {
      timeout: 120000, interval: 1000, label: 'the subject asks fluxd for its address, unanswered',
    });
    let last = node(SUBJECT).getLastEventId();
    for (let i = 0; i < PASSES; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      last = (await node(SUBJECT).waitForEvent('networkstate:updated', () => true, 60000, { afterId: last })).id;
    }

    expect(await record(SUBJECT), 'the subject\'s own address').to.deep.equal(home);
    expect(movesFrom(home.socketAddress, SUBJECT, mark), 'moves of the subject').to.have.length(0);
  });

  it('follows fluxd once it answers', async function () {
    this.timeout(400000);
    await setDecidedAddress(node(SUBJECT).ip, elsewhere(SUBJECT));
    await clearRpcFailures(node(SUBJECT).ip);

    await waitFor(async () => (await record(SUBJECT)).socketAddress.startsWith(elsewhere(SUBJECT)), {
      timeout: 360000, interval: 2000, label: 'the subject moves to the address fluxd decides',
    });
  });
});
