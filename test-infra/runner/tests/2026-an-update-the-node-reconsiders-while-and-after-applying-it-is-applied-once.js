// weight: heavy
/*
 * An update the node reconsiders while it applies it, and again once it has applied it, is
 * applied once.
 *
 * App on node 1 runs web and db. An update gives db a larger disk. The update is held at
 * update:afterTeardown, the row still the old specification, and a registry rebuild then makes
 * the node evaluate every installed app: it finds this one switching and leaves it. The update is
 * released and finishes, db running on its resized volume, and a file is written to that volume.
 * A second rebuild finds the app at the specification in force: db keeps its container, and the
 * file is on its volume. Each evaluation is read from the update:evaluate counter, so the suite
 * knows the node did reconsider the app.
 *
 * The image update check never runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { deliverApp } from '../framework/app-delivery.js';
import { execInContainer, getAppContainerId } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { stopTicker } from '../framework/daemon-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// The app's only holder switches as soon as it has pulled.
const SWITCH_MS = 120000;
const AFTER_TEARDOWN = 'update:afterTeardown';
const FINISHED_MS = 300000;

describe('2026: an update the node reconsiders while and after applying it is applied once', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2enotagain${Date.now()}`;
  const subject = () => env.clients[SUBJECT];
  const containerOf = (component) => getAppContainerId(subject().container, appName, component);
  const marker = `/mnt/appdata/flux-apps/fluxdb_${appName}/appdata/kept-after-the-update`;
  const markerKept = async () => (await execInContainer(subject().container, `test -f ${marker}`)).exitCode === 0;
  const component = (name, hdd = 1) => ({
    name,
    description: `${name} component`,
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd,
    repoauth: '',
  });
  const heldAt = (mark, name) => subject().getEventBuffer()
    .some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data.name === name && e.data.key === appName);

  let updated;
  let db;
  let released;
  const evaluated = (decision) => subject().getDecisionCount('update:evaluate', appName, decision);
  // A registry rebuild, after which the node evaluates every installed app.
  async function rebuildRegistry() {
    const { zelidauth } = await authenticate(subject().url, fluxTeamKey());
    const res = await subject().reindexGlobalApps(zelidauth);
    expect(res.status, `the registry rebuild: ${JSON.stringify(res.data)}`).to.equal('success');
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('web'), component('db')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf('web')) && Boolean(await containerOf('db')), {
      timeout: 180000, interval: 2000, label: 'web and db run before the update',
    });
    await stopTicker();

    // db's disk, and nothing else: web is left as it runs.
    updated = await buildSeedableUpdate(app, (spec) => { spec.compose[1].hdd = 2; });
    const first = subject().getLastEventId();
    await subject().holdCheckpoint(AFTER_TEARDOWN, appName);
    await deliverApp(env, updated, [SUBJECT]);
    await waitFor(() => heldAt(first, AFTER_TEARDOWN), {
      timeout: SWITCH_MS, interval: 500, label: 'the update is held after taking db down',
    });
    const switchingBefore = await evaluated('switching');
    await rebuildRegistry();
    await waitFor(async () => await evaluated('switching') > switchingBefore, {
      timeout: 120000, interval: 1000, label: 'the node reconsiders the app while it switches',
    });

    const finishing = subject().getLastEventId();
    await subject().releaseCheckpoint(AFTER_TEARDOWN, appName);
    const applied = await subject().waitForEvent('app:updated', (d) => d.name === appName && d.hash === updated.hash, FINISHED_MS, { afterId: finishing });
    expect(applied.data.replaced, 'the components the update replaced').to.deep.equal(['db']);
    await waitFor(async () => Boolean(await containerOf('db')), {
      timeout: 120000, interval: 2000, label: 'db runs on its new volume',
    });
    db = await containerOf('db');
    const wrote = await execInContainer(subject().container, `echo kept > ${marker}`);
    expect(wrote.exitCode, 'fixture: the file was written to db\'s new volume').to.equal(0);

    released = subject().getLastEventId();
    const currentBefore = await evaluated('current');
    await rebuildRegistry();
    await waitFor(async () => await evaluated('current') > currentBefore, {
      timeout: 120000, interval: 1000, label: 'the node reconsiders the app once it is applied',
    });
  });

  afterTeardown(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('leaves the app as the finished update left it', async function () {
    this.timeout(60000);
    expect(await markerKept(), 'the update was applied again: db\'s new volume was replaced').to.equal(true);
    expect(await containerOf('db'), 'db was taken down again').to.equal(db);
    const again = subject().getEventBuffer().filter((e) => e.id > released && e.event === 'app:updated' && e.data.name === appName);
    expect(again.map((e) => e.data), 'the update was applied again').to.deep.equal([]);
  });
});
