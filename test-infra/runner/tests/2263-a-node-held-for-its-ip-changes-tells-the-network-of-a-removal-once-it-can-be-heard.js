// weight: heavy
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { moveNodeAddress } from '../framework/container.js';
import {
  clearNodeAddress, setNodeAddress, startTicker, stopTicker,
} from '../framework/daemon-control.js';
import {
  assertNoEvent, waitFor, waitForAppRemoved,
} from '../framework/wait.js';
import { bootAndPeer, seedSpawnerApp } from '../framework/reconciler-suite.js';
import { buildSeedableTestApp } from '../framework/seed-helper.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { dbClient } from '../framework/db-client.js';
import { listedAddressOf } from '../framework/node-address.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';

// A node held for its IP changes is taken out of service only once the chain
// lists it at the address its second change moved it to: until then it is fit, so
// fluxbench signs the confirmation that lists it there. Held, it removes its apps,
// leaving an app being installed to its install, tells the network of the removal,
// which its peers accept from the address they list it at, and is unfit from then
// on, so fluxbench signs nothing more for it and it expires.
//
// The chain does not move while the node changes its IP twice, so no confirmation
// can list it at an address between. Then the ticker runs, the node's confirmation
// at its new address is mined, and the chain lists it where it is.
//
// Node 1 is the subject; three nodes give it the two peers it fetches the
// network policy from, which it needs to install. Node 0 is the peer that hears
// the removal.

const SUBJECT = 1;
const PEER = 0;
const API_PORT = 16127;
const BEFORE_CONTAINERS = 'install:beforeContainers';
const IP_CHANGES = 'IP changes over the limit allowed, one in 20 hours';
const DETECTION_MS = 6 * 60 * 1000;
// The node status monitor's pass at production's interval, so the app can only
// leave through the hold's own removal.
const NODE_MONITOR_INTERVAL_MS = 20 * 60 * 1000;
const INSTALLED_MS = 180000;
const REMOVED_MS = 180000;
// How long a removal message takes to reach a peer that is connected.
const TOLD_MS = 30000;
// Long enough for the hold to take the node out of service, were it not waiting for
// the chain to list the node where it is.
const LEFT_TO_INSTALL_MS = 30000;

describe('a node held for its IP changes tells the network of a removal once it can be heard', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let listed;
  // Before the second move: the node's connections and its standing change after it.
  let movedAt;
  const installing = `e2eheardinstalling${Date.now()}`;
  const client = (i) => env.clients[i];
  const subject = () => client(SUBJECT);
  const peer = () => client(PEER);
  const socketOf = (ip) => `${ip}:${API_PORT}`;
  const record = () => dbClient(SUBJECT + 1).ownAddressRecord();
  const held = async () => {
    const { data } = await subject().getDOSState();
    return (data?.dosState ?? 0) >= 100 && data?.dosMessage === IP_CHANGES;
  };

  // Moves the subject's address as a router's change does, and has benchmark
  // report the new one while the chain still lists the old. The stub knows the
  // node by the address it is listed at and answers 127.0.0.1 to an address it
  // does not know, so it is told before the address moves.
  async function move(to) {
    const from = subject().ip;
    await setNodeAddress(listed, to, { scope: 'benchmark' });
    await moveNodeAddress(subject().container, to, from);
    await subject().followTo(to);
    await waitFor(async () => (await record())?.socketAddress === socketOf(to), {
      timeout: DETECTION_MS, interval: 5000, label: `the move to ${to} recorded`,
    });
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: { fluxapps: { nodeMonitorIntervalMs: NODE_MONITOR_INTERVAL_MS } },
    });
    await bootAndPeer(env);
    listed = subject().ip;
    await pushTestApp(installing);

    const from = subject().getLastEventId();
    await subject().holdCheckpoint(BEFORE_CONTAINERS, installing);
    await seedSpawnerApp(env, await buildSeedableTestApp({ name: installing, instances: 1 }), [SUBJECT]);
    await subject().waitForEvent(
      'checkpoint:held',
      (d) => d.name === BEFORE_CONTAINERS && d.key === installing,
      INSTALLED_MS,
      { afterId: from },
    );
  });

  afterTeardown(async function () {
    if (env) await subject().releaseCheckpoint(BEFORE_CONTAINERS, installing).catch(() => {});
    if (listed) await clearNodeAddress(listed).catch(() => {});
    await env?.teardown();
  });

  it('stays in service, fit for the confirmation at its new address, while the chain lists it where it was', async function () {
    this.timeout(2 * DETECTION_MS + 120000);
    const base = subject().ip.replace(/\.\d+$/, '');
    const start = subject().getLastEventId();
    await stopTicker();
    await move(`${base}.240`);
    await subject().waitForEvent('heard:lost', () => true, 60000, { afterId: start });
    movedAt = subject().getLastEventId();
    await move(`${base}.241`);
    await waitFor(async () => Boolean((await record())?.ipChangeHold), { timeout: 60000, interval: 2000, label: 'the hold its second change started' });

    await assertNoEvent(subject(), 'dos:changed', (d) => d.dosMessage === IP_CHANGES, LEFT_TO_INSTALL_MS, { afterId: movedAt });
    expect((await subject().get('/id/loginphrase')).status, 'fit, so fluxbench signs its confirmation').to.equal('success');
    const res = await subject().installedApps();
    expect(res?.data?.map((app) => app.name), 'the record of the app being installed').to.include(installing);
  });

  it('is held once the chain lists it where it is, and tells the network of the removal that waited for the install', async function () {
    this.timeout(REMOVED_MS + TOLD_MS + 300000);
    const mark = subject().getLastEventId();
    const peerMark = peer().getLastEventId();

    await startTicker();
    await subject().waitForEvent('heard:back', () => true, 120000, { afterId: movedAt });
    await waitFor(held, { timeout: 120000, interval: 2000, label: 'out of service for the second IP change' });
    expect((await subject().get('/id/loginphrase')).status, 'unfit, so fluxbench signs nothing more').to.equal('error');
    await subject().waitForEvent('peers:added', (d) => d.ip === peer().ip, 120000, { afterId: movedAt });
    // The peer judges the removal by its own node list, refreshed on a block: the node is
    // heard once the peer lists it where it is.
    await waitFor(async () => (await listedAddressOf(peer(), subject().ip)) === socketOf(subject().ip), {
      timeout: 120000, interval: 2000, label: 'the peer lists the node where it is',
    });

    await subject().releaseCheckpoint(BEFORE_CONTAINERS, installing);
    await waitForAppRemoved(subject(), installing, REMOVED_MS, { afterId: mark });
    await peer().waitForEvent('network:appremoved', (d) => d.name === installing, TOLD_MS, { afterId: peerMark });
  });
});
