/*
 * A node that moves away and back before the confirmation of its move is mined ends
 * listed where it is: once that confirmation is mined, listing it at the address it
 * left, the node asks again for the address it holds, and the chain lists it there.
 *
 * The node's fluxd decides no address, so FluxOS confirms, and the daemon stub keeps
 * fluxd's rules for a confirmation: one pooled per node, the later of two, another
 * address only five blocks after the node's last and the listed one only 500 after. The fleet reconfirms every 600 blocks, so nothing but
 * the node's own confirmations moves its listing here. The node runs behind the front
 * proxy, which moves its API port 16127 to 16197 and back while the confirmation of
 * 16197 is held in the mempool; it is then mined. A node that read the listing at 16127,
 * where it is again, as settled would stay listed at 16197 once that confirmation mined.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { getJournal, holdConfirmation } from '../framework/daemon-control.js';
import { listedAddressOf, moveProxiedApiPort, ownAddressOf } from '../framework/node-address.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';

const SUBJECT = 1;
const OBSERVER = 2;
const HOME_PORT = 16127;
const AWAY_PORT = 16197;
// Longer than the test takes to move the node back.
const HELD_BLOCKS = 1000;

describe('a node that moves back before its confirmation is mined', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];
  const at = (port) => `${node(SUBJECT).ip}:${port}`;
  const listed = () => listedAddressOf(node(OBSERVER), node(SUBJECT).ip);
  const confirmationsAsked = async () => (await getJournal({ method: 'createconfirmationtransaction', sourceIp: node(SUBJECT).ip })).total;

  async function waitHoldsAt(port, label) {
    await waitFor(async () => (await ownAddressOf(node(SUBJECT))) === at(port), { timeout: 150000, interval: 5000, label });
  }

  async function waitListedAt(port, label, timeout = 180000) {
    await waitFor(async () => (await listed()) === at(port), { timeout, interval: 2000, label });
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, proxiedNodes: [SUBJECT], fluxdConfirmationRules: true, confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
    });
    await bootAndPeer(env);
    await waitListedAt(HOME_PORT, 'the chain lists the subject at its first port');
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('asks to be listed where it moved, and that confirmation waits in the mempool', async function () {
    this.timeout(300000);
    await holdConfirmation(node(SUBJECT).ip, HELD_BLOCKS);
    const before = await confirmationsAsked();

    await moveProxiedApiPort(env, SUBJECT, AWAY_PORT);

    await waitHoldsAt(AWAY_PORT, 'the subject holds the port it moved to');
    await waitFor(async () => (await confirmationsAsked()) > before, { timeout: 120000, interval: 2000, label: 'the subject asks for a confirmation of its new port' });
    expect(await listed(), 'the confirmation is held').to.equal(at(HOME_PORT));
  });

  it('moves back while that confirmation is unmined, asking for nothing while it is pooled', async function () {
    this.timeout(300000);
    const asked = await confirmationsAsked();

    await moveProxiedApiPort(env, SUBJECT, HOME_PORT);

    await waitHoldsAt(HOME_PORT, 'the subject holds the port it returned to');
    // The move is judged on each of the node's list updates: three of them have passed.
    let mark = node(SUBJECT).getLastEventId();
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      mark = (await node(SUBJECT).waitForEvent('networkstate:updated', () => true, 60000, { afterId: mark })).id;
    }
    expect(await listed()).to.equal(at(HOME_PORT));
    expect(await confirmationsAsked(), 'confirmations asked for while one is on its way').to.equal(asked);
  });

  it('is listed where it is once the confirmation of where it was is mined', async function () {
    this.timeout(400000);
    const asked = await confirmationsAsked();

    await holdConfirmation(node(SUBJECT).ip, 0);

    await waitListedAt(AWAY_PORT, 'the held confirmation is mined, listing the port the subject left');
    await waitListedAt(HOME_PORT, 'the subject is listed again at the port it holds');
    expect(await confirmationsAsked(), 'it asked again for where it is').to.be.greaterThan(asked);
  });

  it('passes its availability check there, with no DOS', async function () {
    this.timeout(300000);
    const mark = node(SUBJECT).getLastEventId();

    await node(SUBJECT).waitForEvent('availability:checked', (d) => d.available === true, 240000, { afterId: mark });

    const { data: dos } = await node(SUBJECT).getDOSState();
    expect(dos.dosMessage, `DOS state ${dos.dosState}`).to.equal(null);
  });
});
