/*
 * A remove instruction takes the app off every node holding it, at once, and the network
 * places it again; a copy placed after the remove is left: a later pass over the app's
 * instructions finds the remove given before that node took the app.
 *
 * The app is not pinned, so the spawner places it, removes nothing and places it again by
 * its own rules. A later instruction restating the run state as running makes every node
 * holding the new copies look at the app's instructions again.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { waitFor } from '../framework/wait.js';
import {
  bootAndPeer, installedInstanceIndices, waitForInstanceCount,
} from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { appOwnerKey } from '../framework/keys.js';
import { sessionGrantsConfig, startSessionLog } from '../framework/session-grants.js';
import { startTicker } from '../framework/daemon-control.js';
import { instruct } from '../framework/app-instructions.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';

const INSTANCES = 2;
const dateOf = (signed) => Number(/ date=(\d+)/.exec(signed.line)[1]);

describe('a remove instruction moves the app off its nodes', function () {
  let env;
  let removed;
  let firstHolders;
  let removeMarks;
  const grants = sessionGrantsConfig();
  const appName = `e2eremove${Date.now()}`;
  dumpLogsOnFailure(() => env);

  // Never post to index 0 (every backward arc wraps onto it).
  const POSTED_TO = 1;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 4, configOverrides: grants });
    await bootAndPeer(env);
    await startSessionLog(env.clients, grants);
    // The chain goes on making blocks, as it does on the network.
    await startTicker();
    const app = await buildSeedableApp({ name: appName, env, instances: INSTANCES });
    await deliverToFleet(env, app);
    await waitForInstanceCount(env, appName, INSTANCES, { timeout: 300000 });
    firstHolders = await installedInstanceIndices(env, appName);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('removes the app from every node holding it', async function () {
    this.timeout(300000);
    const marks = env.clients.map((c) => c.getLastEventId());
    removeMarks = marks;
    const { signed, res } = await instruct(env.clients[POSTED_TO], appOwnerKey(), appName, 'remove');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    removed = dateOf(signed);
    await Promise.all(firstHolders.map((index) => env.clients[index].waitForEvent(
      'apps:instructionApplied', (d) => d.app === appName && d.kind === 'remove' && d.date === removed && d.done === 'carried out', 240000, { afterId: marks[index] },
    )));
    await Promise.all(firstHolders.map((index) => env.clients[index].waitForEvent('app:removed', (d) => d.name === appName, 240000, { afterId: marks[index] })));
  });

  it('is placed again by the network', async function () {
    this.timeout(600000);
    await waitForInstanceCount(env, appName, INSTANCES, { timeout: 540000 });
  });

  it('leaves every copy placed after the remove, a node new to the app finding the remove given before it took it', async function () {
    this.timeout(300000);
    const holders = await installedInstanceIndices(env, appName);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed, res } = await instruct(env.clients[POSTED_TO], appOwnerKey(), appName, 'running');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    const running = dateOf(signed);
    // The canary that every holder looked at the app's instructions again: it took the
    // newer run state.
    await Promise.all(holders.map((index) => env.clients[index].waitForEvent(
      'apps:instructionApplied', (d) => d.app === appName && d.kind === 'runState' && d.date === running, 120000, { afterId: marks[index] },
    )));
    // A node that held the app before has the remove recorded already; a node new to it
    // settled it as it took the app.
    const newcomers = holders.filter((index) => !firstHolders.includes(index));
    await Promise.all(newcomers.map((index) => env.clients[index].waitForEvent(
      'apps:instructionApplied', (d) => d.app === appName && d.kind === 'remove' && d.date === removed && d.done === 'given before this node took the app', 30000, { afterId: removeMarks[index] },
    )));
    await waitFor(async () => (await installedInstanceIndices(env, appName)).length === INSTANCES, {
      timeout: 30000, interval: 3000, label: 'the copies placed after the remove are still held',
    });
    expect(await installedInstanceIndices(env, appName)).to.deep.equal(holders);
  });
});
