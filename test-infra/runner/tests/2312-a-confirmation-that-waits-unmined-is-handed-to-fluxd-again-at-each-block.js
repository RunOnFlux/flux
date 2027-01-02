// weight: heavy
/*
 * A confirmation of a node's new address that waits unmined in its fluxd's mempool is
 * handed to fluxd again at each block, until it is mined.
 *
 * fluxd announces a confirmation once, to the peers it holds when it is made, and a node
 * whose address has just changed holds none it can reach: the confirmation is heard by
 * nobody, and fluxd does not announce it again to the peers it finds afterwards. Handed a
 * transaction its mempool already holds, fluxd announces it to the peers it holds then.
 *
 * The node's fluxd decides no address, so FluxOS confirms. The fleet reconfirms every 600
 * blocks, so nothing but the node's own confirmation moves its listing here. The node runs
 * behind the front proxy, which moves its API port; the confirmation it asks for is held
 * in the mempool while blocks are made, then let go.
 *
 * The daemon stub is one chain that every node reads and cuts no peer off, so it shows
 * that the confirmation is handed over at each block and no longer once mined. That a
 * real fluxd's peers then take it is fluxd's own relay.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { getJournal, getState, holdConfirmation } from '../framework/daemon-control.js';
import { listedAddressOf, moveProxiedApiPort, ownAddressOf } from '../framework/node-address.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';

const SUBJECT = 1;
const OBSERVER = 2;
const HOME_PORT = 16127;
const AWAY_PORT = 16197;
// Longer than the suite watches the confirmation wait.
const HELD_BLOCKS = 1000;
// Blocks watched while the confirmation waits, and after it is mined.
const BLOCKS_WATCHED = 4;

describe('a confirmation that waits unmined is handed to fluxd again at each block', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];
  const at = (port) => `${node(SUBJECT).ip}:${port}`;
  const listed = () => listedAddressOf(node(OBSERVER), node(SUBJECT).ip);
  const callsOf = async (method) => (await getJournal({ method, sourceIp: node(SUBJECT).ip })).total;
  const height = async () => (await getState()).currentHeight;
  // how fluxd answered each confirmation handed to it again, summed over the confirmations
  const handedOver = async (answer) => Object.values((await node(SUBJECT).getTestCounters())['ownListing:offeredAgain'] ?? {})
    .reduce((sum, answers) => sum + (answers[answer] ?? 0), 0);
  // Resolves once the chain has made `blocks` more and the subject has read its list at the last.
  const blocksPass = async (blocks) => {
    const from = await height();
    const mark = node(SUBJECT).getLastEventId();
    await waitFor(async () => (await height()) >= from + blocks, { timeout: 120000, interval: 1000, label: `the chain makes ${blocks} blocks` });
    await node(SUBJECT).waitForEvent('networkstate:updated', (d) => d.blockHeight >= from + blocks, 60000, { afterId: mark });
    return (await height()) - from;
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, proxiedNodes: [SUBJECT], fluxdConfirmationRules: true, confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
    });
    await bootAndPeer(env);
    await waitFor(async () => (await listed()) === at(HOME_PORT), { timeout: 180000, interval: 2000, label: 'the chain lists the subject at its first port' });
  });

  after(async function () {
    this.timeout(60000);
    await holdConfirmation(node(SUBJECT).ip, 0).catch(() => {});
    await env?.teardown();
  });

  it('hands the confirmation of the port it moved to to fluxd again, once a block, while it waits', async function () {
    this.timeout(400000);
    await holdConfirmation(node(SUBJECT).ip, HELD_BLOCKS);
    const asked = await callsOf('createconfirmationtransaction');

    await moveProxiedApiPort(env, SUBJECT, AWAY_PORT);

    await waitFor(async () => (await ownAddressOf(node(SUBJECT))) === at(AWAY_PORT), { timeout: 150000, interval: 2000, label: 'the subject holds the port it moved to' });
    await waitFor(async () => (await callsOf('createconfirmationtransaction')) > asked, { timeout: 120000, interval: 1000, label: 'the subject asks for a confirmation of its new port' });
    expect(await listed(), 'fixture: the confirmation is held unmined').to.equal(at(HOME_PORT));
    const askedOnce = await callsOf('createconfirmationtransaction');
    const handedBefore = await callsOf('sendrawtransaction');

    const made = await blocksPass(BLOCKS_WATCHED);

    const handed = (await callsOf('sendrawtransaction')) - handedBefore;
    expect(handed, `times the waiting confirmation was handed to fluxd again over ${made} blocks`).to.be.at.least(BLOCKS_WATCHED - 1);
    expect(handed, 'never more than once a block').to.be.at.most(made + 1);
    expect(await callsOf('createconfirmationtransaction'), 'confirmations asked for while one waits').to.equal(askedOnce);
    expect(await handedOver('taken'), 'times fluxd took the confirmation handed to it').to.be.at.least(BLOCKS_WATCHED - 1);
    expect(await handedOver('refused'), 'times fluxd refused it').to.equal(0);
  });

  it('is listed at the port it holds once the confirmation is mined, and hands nothing over after', async function () {
    this.timeout(400000);
    await holdConfirmation(node(SUBJECT).ip, 0);

    await waitFor(async () => (await listed()) === at(AWAY_PORT), { timeout: 180000, interval: 2000, label: 'the chain lists the subject at the port it holds' });
    await blocksPass(1);
    const handed = await callsOf('sendrawtransaction');
    await blocksPass(BLOCKS_WATCHED);
    expect(await callsOf('sendrawtransaction'), 'times a confirmation was handed to fluxd once it was mined').to.equal(handed);
  });
});
