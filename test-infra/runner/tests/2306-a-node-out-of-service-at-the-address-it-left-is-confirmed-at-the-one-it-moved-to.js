/*
 * A node held out of service at its address, because no observer reaches it and its
 * public IP lookup fails, is confirmed at the address it then moves to.
 *
 * fluxbench signs a confirmation only for a node FluxOS calls fit (the daemon stub
 * asks the node's /id/loginphrase, as fluxbench 6.3.1 and 6.4.0 do), and the
 * availability check that set the node's DOS judges it again only once the chain
 * lists it at its current address. The verdict reached at the address the node left
 * therefore ends when its address changes, or the confirmation at the new one is
 * never signed and the node expires.
 *
 * The node's fluxd decides no address, so its address is fluxbench's. Its API
 * refuses the other nodes, so every observer answers that it cannot reach the node,
 * and fluxbench knows no address for it, as fluxbench reports after a failed
 * lookup: the node keeps its address and is held out of service by the observers'
 * answers, its own connections to its peers kept. It then moves to an address its
 * peers reach, and fluxbench reports it while the chain still lists the old one, so
 * the confirmation that moves the listing is the one FluxOS asks for: the node's
 * fluxd confirms it on production's schedule, so none of its own falls in the case.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { moveNodeAddress, blockPeerAccess, unblockPeerAccess } from '../framework/container.js';
import {
  setBenchmarkUnresolved, setNodeAddress, clearNodeAddress, getJournal,
} from '../framework/daemon-control.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const SUBJECT = 2;
const API_PORT = 16127;
// The harness's availabilityCheckIntervalMs, with a pass's own asks on top.
const NEXT_PASS_MS = 120000;

describe('a node out of service at the address it left', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const subject = () => env.clients[SUBJECT];
  const nodeIp = subnet.nodeIp(SUBJECT + 1);
  const movedIp = nodeIp.replace(/\.\d+$/, '.240');
  const dos = async () => (await subject().getDOSState()).data ?? {};
  const observers = () => env.clients.filter((_unused, i) => i !== SUBJECT).map((client) => client.ip);

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      fluxdConfirmationRules: true,
      confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
    });
    await bootAndPeer(env);
    await subject().waitForEvent('availability:checked', (event) => event.available === true, NEXT_PASS_MS);
  });

  afterTeardown(async function () {
    await setBenchmarkUnresolved(nodeIp, false).catch(() => {});
    if (env) await unblockPeerAccess(subject().container, observers(), API_PORT).catch(() => {});
    await clearNodeAddress(nodeIp).catch(() => {});
    await env?.teardown();
  });

  it('is held out of service while no observer reaches it and its public IP lookup fails', async function () {
    this.timeout(NEXT_PASS_MS + 30000);
    const mark = subject().getLastEventId();
    await setBenchmarkUnresolved(nodeIp);
    await blockPeerAccess(subject().container, observers(), API_PORT);

    await subject().waitForEvent('availability:checked', (event) => event.available === false && event.dosState > 10, NEXT_PASS_MS, { afterId: mark });

    expect((await dos()).dosMessage, 'held out of service').to.not.equal(null);
    expect((await getJournal({ method: 'getpublicip', sourceIp: nodeIp })).total, 'its public IP looked up').to.be.above(0);
    expect((await subject().get('/id/loginphrase')).status, 'FluxOS calls it unfit, so fluxbench signs nothing').to.equal('error');
  });

  it('is confirmed at the address it moved to', async function () {
    this.timeout(240000);
    const newSocket = `${movedIp}:${API_PORT}`;

    await unblockPeerAccess(subject().container, observers(), API_PORT);
    await moveNodeAddress(subject().container, movedIp, nodeIp);
    await subject().followTo(movedIp);
    await setNodeAddress(nodeIp, movedIp, { scope: 'benchmark' });
    await setBenchmarkUnresolved(nodeIp, false);

    await waitFor(async () => {
      const record = await dbClient(SUBJECT + 1).ownAddressRecord();
      return record?.socketAddress === newSocket && Boolean(record.movedAt) && record.settledAt === record.movedAt;
    }, { timeout: 180000, interval: 2000, label: 'the move settled: the chain lists the node at its new address' });
    expect((await dos()).dosMessage, 'in service').to.equal(null);
  });
});
