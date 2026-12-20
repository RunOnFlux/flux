// weight: heavy
/*
 * A node whose IP changes and changes back is in service throughout, its app kept: the
 * change that takes it back to the IP it left is not counted. The next change away is, and
 * takes it over the limit of one in 2400 blocks: it is held out of service and its app
 * removed.
 *
 * Node 1 moves as 2239's does; nodes 0 and 2 are bystanders, which it fetches the network
 * policy from. The app needs no static IP, so the node keeps it through a move.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { moveNodeAddress } from '../framework/container.js';
import { clearNodeAddress, setNodeAddress } from '../framework/daemon-control.js';
import { waitFor, waitForAppInstalled, waitForAppRemoved } from '../framework/wait.js';
import { bootAndPeer, installedInstanceIndices, seedSpawnerApp } from '../framework/reconciler-suite.js';
import { buildSeedableTestApp } from '../framework/seed-helper.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';

const SUBJECT = 1;
const API_PORT = 16127;
const IP_CHANGES = 'IP changes over the limit allowed, one in 20 hours';
const DETECTION_MS = 6 * 60 * 1000;
// The node's own address work runs on each of its node list updates: what a pass would
// do about the change is done by the third.
const PASSES = 3;

describe('a node whose IP fails over and returns stays in service, and one that leaves again does not', function () {
  let env;
  let home;
  let away;
  dumpLogsOnFailure(() => env);
  const appName = `e2efailover${Date.now()}`;
  const node = () => env.clients[SUBJECT];
  const record = () => dbClient(SUBJECT + 1).ownAddressRecord();
  const held = async () => {
    const { data } = await node().getDOSState();
    return data?.dosState >= 100 && data?.dosMessage === IP_CHANGES;
  };

  // The stub knows the node by the address it is listed at, so it is told before the
  // address moves.
  async function move(to) {
    const from = node().ip;
    await setNodeAddress(home, to, { scope: 'benchmark' });
    await moveNodeAddress(node().container, to, from);
    await node().followTo(to);
    await waitFor(async () => (await record())?.socketAddress === `${to}:${API_PORT}`, {
      timeout: DETECTION_MS, interval: 5000, label: `the move to ${to} recorded`,
    });
    let mark = node().getLastEventId();
    for (let i = 0; i < PASSES; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      mark = (await node().waitForEvent('networkstate:updated', () => true, 60000, { afterId: mark })).id;
    }
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
      nodes: 3,
      tickerAutostart: false,
    });
    await bootAndPeer(env);
    home = node().ip;
    away = home.replace(/\.\d+$/, '.240');
    await pushTestApp(appName);
    await seedSpawnerApp(env, await buildSeedableTestApp({ name: appName, instances: 1 }), [SUBJECT]);
    await waitForAppInstalled(node(), appName, 180000);
  });

  afterTeardown(async function () {
    if (home) await clearNodeAddress(home).catch(() => {});
    await env?.teardown();
  });

  it('is in service, with its app, at the IP it fails over to and back at its own', async function () {
    this.timeout(2 * DETECTION_MS + 600000);
    await move(away);
    expect(await held(), 'held for one change').to.equal(false);

    await move(home);
    expect(await held(), 'held for the change back').to.equal(false);
    expect(await installedInstanceIndices(env, appName)).to.deep.equal([SUBJECT]);
    expect((await record()).ipChangeHeights, 'changes counted').to.have.length(1);
  });

  it('is held out of service, its app removed, when it leaves again', async function () {
    this.timeout(DETECTION_MS + 600000);
    const mark = node().getLastEventId();
    await move(away);

    await waitFor(held, { timeout: 60000, interval: 2000, label: 'out of service for the second change away' });
    await waitForAppRemoved(node(), appName, 120000, { afterId: mark });
  });
});
