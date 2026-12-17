// weight: heavy
/*
 * A node fluxd confirms that loses every peer, and to which no peer connects for
 * networkLossConfirmMs, has no network: it is held out of service, keeping its
 * address, and released as soon as a peer connects. A loss shorter than the window
 * holds nothing; peers lost one at a time count as a loss once the last goes. A held
 * node that fluxd reports expired is released, so its benchmark can pass and its
 * operator start it, and the peers a node tears down itself when fluxd stops
 * confirming it are no loss.
 *
 * The network is cut at the node (env.isolate): every other node of the fleet is
 * dropped both ways, while its fluxd, mongo and the runner stay reachable. Peers
 * ping every 2 s (test-infra/config/shared.js), so a cut node loses its peers in
 * seconds; networkLossConfirmMs is 30 s, past a discovery pass (5 s).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { setNodeStatus, clearNodeStatus } from '../framework/daemon-control.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const SUBJECT = 1;
// test-infra/config/shared.js fluxapps.networkLossConfirmMs.
const CONFIRM_MS = 30000;
// A cut node's peers are gone within this.
const PEERS_GONE_MS = 30000;

const dosOf = async (client) => (await client.getDOSState()).data ?? {};

describe('a node with no network', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const subject = () => env.clients[SUBJECT];
  const nodeIp = subnet.nodeIp(SUBJECT + 1);
  const peersOf = async () => {
    const [outbound, inbound] = await Promise.all([subject().getPeers(), subject().getIncomingPeers()]);
    return [...new Set([...(outbound.data || []), ...(inbound.data || [])])];
  };
  const untilPeered = () => waitFor(async () => (await peersOf()).length > 0, {
    timeout: 120000, interval: 1000, label: 'the node has a peer',
  });
  const untilAlone = () => waitFor(async () => (await peersOf()).length === 0, {
    timeout: PEERS_GONE_MS, interval: 500, label: 'the node has no peer',
  });

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 4 });
    await bootAndPeer(env);
  });

  afterTeardown(async function () {
    await clearNodeStatus(nodeIp).catch(() => {});
    await env?.rejoin(SUBJECT).catch(() => {});
    await env?.teardown();
  });

  it('is held out of service once no peer has connected for networkLossConfirmMs, keeping its address', async function () {
    this.timeout(PEERS_GONE_MS + CONFIRM_MS + 60000);
    await untilPeered();
    const mark = subject().getLastEventId();
    const { address } = await subject().getTestState('ownAddress');

    await env.isolate(SUBJECT);
    await untilAlone();
    const aloneAt = Date.now();
    await subject().waitForEvent('networkLoss:held', () => true, CONFIRM_MS + 30000, { afterId: mark });

    expect(Date.now() - aloneAt, 'held before networkLossConfirmMs had passed').to.be.at.least(CONFIRM_MS - 2000);
    expect((await dosOf(subject())).dosMessage ?? '', 'why the node is out of service').to.contain('Network lost');
    expect((await subject().getTestState('ownAddress')).address, 'the node\'s address').to.equal(address);
  });

  it('is released as soon as a peer connects once its network is back', async function () {
    this.timeout(180000);
    const mark = subject().getLastEventId();

    await env.rejoin(SUBJECT);

    const released = await subject().waitForEvent('networkLoss:released', () => true, 120000, { afterId: mark });
    expect(released.data.reason).to.equal('a peer connected');
    expect((await dosOf(subject())).dosMessage ?? '', 'why the node is out of service').to.not.contain('Network lost');
  });

  it('is not held when its network is back within networkLossConfirmMs', async function () {
    this.timeout(PEERS_GONE_MS + CONFIRM_MS + 180000);
    await untilPeered();
    const mark = subject().getLastEventId();

    await env.isolate(SUBJECT);
    await untilAlone();
    await env.rejoin(SUBJECT);

    await assertNoEvent(subject(), 'networkLoss:held', () => true, CONFIRM_MS + 15000, { afterId: mark });
    await untilPeered();
  });

  it('is held when its peers go one at a time', async function () {
    this.timeout(PEERS_GONE_MS + CONFIRM_MS + 240000);
    await untilPeered();
    const mark = subject().getLastEventId();

    // eslint-disable-next-line no-restricted-syntax
    for (const address of env.fleetAddressesBut(SUBJECT)) {
      // eslint-disable-next-line no-await-in-loop
      await env.isolate(SUBJECT, [address]);
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => !(await peersOf()).some((peer) => peer.split(':')[0] === address), {
        timeout: PEERS_GONE_MS, interval: 500, label: `the node no longer holds ${address}`,
      });
    }
    await untilAlone();

    await subject().waitForEvent('networkLoss:held', () => true, CONFIRM_MS + 30000, { afterId: mark });
  });

  it('is released when fluxd reports it expired', async function () {
    this.timeout(120000);
    expect((await dosOf(subject())).dosMessage ?? '', 'fixture: held').to.contain('Network lost');
    const mark = subject().getLastEventId();

    await setNodeStatus(nodeIp, 'expired');

    const released = await subject().waitForEvent('networkLoss:released', () => true, 60000, { afterId: mark });
    expect(released.data.reason).to.equal('fluxd reports this node expired');
  });

  it('is not held for the peers it tears down itself when fluxd stops confirming it', async function () {
    this.timeout(PEERS_GONE_MS + 2 * CONFIRM_MS + 300000);
    const before = subject().getLastEventId();
    await clearNodeStatus(nodeIp);
    await env.rejoin(SUBJECT);
    // Confirmed and peered again: it can be heard.
    const heard = await subject().waitForEvent('messageCapability:changed', (d) => d.capable === true, 180000, { afterId: before });

    await setNodeStatus(nodeIp, 'expired');
    const unheard = await subject().waitForEvent('messageCapability:changed', (d) => d.capable === false, 60000, { afterId: heard.id });
    await untilAlone();

    await assertNoEvent(subject(), 'networkLoss:held', () => true, 2 * CONFIRM_MS, { afterId: unheard.id });
  });
});
