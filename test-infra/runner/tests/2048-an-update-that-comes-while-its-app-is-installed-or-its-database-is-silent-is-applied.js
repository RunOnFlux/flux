// weight: heavy
/*
 * An update is applied whenever it comes. Two ways it could be passed over for good:
 *
 *   it comes after the spawner has read the app's specification and before the app is
 *     installed, so there is no installed app to update, and the install that follows makes
 *     the version the spawner read;
 *   it comes while the node's database does not answer for the installed apps, so whether
 *     the app is installed at all is unknown.
 *
 * One node is given the app, and its spawner is held between choosing the app and
 * installing it while the first update is delivered. The second update is delivered while
 * the node's mongod refuses reads of its installed apps.
 */
import {
  describe, it, before, after,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, seedSpawnerApp } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { failCommands } from '../framework/mongo-control.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { stopTicker } from '../framework/daemon-control.js';
import { mineAsAsked, mineFleetBlock } from '../framework/fleet-chain.js';
import {
  rolloutComponent, markEvents, appEvents, installedHash, untilUpdated, updateWaitsFor,
} from '../framework/update-rollout.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDER = 1;
const BEFORE_INSTALL = 'spawner:beforeInstall';
const UPDATED_MS = 240000;

describe('an update that comes while its app cannot be read as installed', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2emissed${Date.now()}`;
  const client = () => env.clients[HOLDER];
  const updateTo = (from, tag) => buildSeedableUpdate(from, (spec) => { spec.compose[0] = rolloutComponent(appName, tag); });
  let app;
  let release;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    for (const tag of ['v1', 'v2', 'v3']) {
      // eslint-disable-next-line no-await-in-loop
      await pushTestApp(appName, tag, tag);
    }
  });

  after(async function () {
    this.timeout(60000);
    await release?.().catch(() => {});
    if (env) await client().releaseCheckpoint(BEFORE_INSTALL, appName).catch(() => {});
    await env?.teardown();
  });

  it('is applied once the app is installed when it came after the spawner read the app', async function () {
    this.timeout(1200000);
    const mark = markEvents(env, [HOLDER]);
    await client().holdCheckpoint(BEFORE_INSTALL, appName);
    const first = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [rolloutComponent(appName, 'v1')],
    });
    await seedSpawnerApp(env, first, [HOLDER]);
    await client().waitForEvent('checkpoint:held', (d) => d.name === BEFORE_INSTALL && d.key === appName, 180000, { afterId: mark[HOLDER] });

    const updated = await updateTo(first, 'v2');
    await deliverApp(env, updated, [HOLDER]);
    await waitFor(async () => (await client().getAppSpecs(appName)).data?.hash === updated.hash, {
      timeout: 120000, interval: 1000, label: 'the update is in force on the node',
    });
    expect(await installedHash(HOLDER, appName), 'fixture: the app was installed before the update came').to.equal(null);
    await client().releaseCheckpoint(BEFORE_INSTALL, appName);

    const installed = await client().waitForEvent('app:installed', (d) => d.name === appName, 240000, { afterId: mark[HOLDER] });
    expect(installed.data.hash, 'fixture: the install read the update itself').to.equal(first.hash);
    await stopTicker();
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    expect(await installedHash(HOLDER, appName)).to.equal(updated.hash);
    app = updated;
  });

  it('is applied once the database answers when it came while it did not', async function () {
    this.timeout(1200000);
    const failed = async () => (await client().getTestCounters())['update:evaluate']?.[appName]?.failed ?? 0;
    const before = await failed();
    const mark = markEvents(env, [HOLDER]);
    const updated = await updateTo(app, 'v3');
    release = await failCommands(HOLDER + 1, 'localzelapps', 'zelappsinformation', { commands: ['find'] });
    await deliverApp(env, updated, [HOLDER]);
    await waitFor(async () => await failed() > before, { timeout: 120000, interval: 500, label: 'the update is looked at while the installed apps cannot be read' });
    expect(appEvents(env, HOLDER, 'update:ready', appName, mark), 'fixture: the update was taken up').to.deep.equal([]);
    await release();
    release = null;

    await mineFleetBlock(env, { label: 'the block at which the update is looked at again' });
    await mineAsAsked(env, () => appEvents(env, HOLDER, 'update:ready', appName, mark).some((d) => d.hash === updated.hash), {
      waitingFor: () => updateWaitsFor(env, HOLDER, appName, mark), label: 'the update is taken up once the database answers',
    });
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    expect(await installedHash(HOLDER, appName)).to.equal(updated.hash);
  });
});
