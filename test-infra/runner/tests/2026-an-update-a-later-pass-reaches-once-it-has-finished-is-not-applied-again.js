// weight: heavy
/*
 * An update a later update pass reaches once it has finished is not applied again:
 * the app's manager reads the app once it holds it, finds it at the listed
 * specification, and leaves it as it is.
 *
 * App on node 1 runs web and db. An update gives db a larger disk. The first pass
 * takes the update and is held at update:afterTeardown, the row still the old
 * specification; a later pass reads the apps then and is held at
 * reinstall:beforeUpdate for this app. The first update is released and finishes,
 * db running on its new volume, and a file is written to that volume. The later
 * pass is then released: db keeps its container, and the file is on its volume.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * and hands an app's update off without waiting for it, so the next pass runs
 * while the first is held. Each drive is budgeted at three passes. The image
 * update check never runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { execInContainer, getAppContainerId } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;
const AFTER_TEARDOWN = 'update:afterTeardown';
const BEFORE_UPDATE = 'reinstall:beforeUpdate';
const FINISHED_MS = 300000;

describe('2026: an update a later pass reaches once it has finished is not applied again', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2enotagain${Date.now()}`;
  const subject = () => env.clients[SUBJECT];
  const containerOf = (component) => getAppContainerId(subject().container, appName, component);
  const marker = `/mnt/appdata/flux-apps/fluxdb_${appName}/kept-after-the-update`;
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

    updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose = [component('web'), component('db', 2)];
    });
    const first = subject().getLastEventId();
    await subject().holdCheckpoint(AFTER_TEARDOWN, appName);
    await deliverApp(env, updated, [SUBJECT]);
    await driveUntil(subject(), async () => heldAt(first, AFTER_TEARDOWN), {
      blocks: UPDATE_PASS_BLOCKS, label: 'the first pass holds the update after taking db down',
    });
    const later = subject().getLastEventId();
    await subject().holdCheckpoint(BEFORE_UPDATE, appName);
    await driveUntil(subject(), async () => heldAt(later, BEFORE_UPDATE), {
      blocks: UPDATE_PASS_BLOCKS, label: 'a later pass reads the apps and holds before handing this one its update',
    });

    const finishing = subject().getLastEventId();
    await subject().releaseCheckpoint(AFTER_TEARDOWN, appName);
    await subject().waitForEvent('app:updated', (d) => d.name === appName && d.hash === updated.hash, FINISHED_MS, { afterId: finishing });
    await waitFor(async () => Boolean(await containerOf('db')), {
      timeout: 120000, interval: 2000, label: 'db runs on its new volume',
    });
    db = await containerOf('db');
    const wrote = await execInContainer(subject().container, `echo kept > ${marker}`);
    expect(wrote.exitCode, 'fixture: the file was written to db\'s new volume').to.equal(0);

    released = subject().getLastEventId();
    await subject().releaseCheckpoint(BEFORE_UPDATE, appName);
  });

  afterTeardown(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('leaves the app as the finished update left it', async function () {
    this.timeout(FINISHED_MS + 60000);
    // The later pass has handed the app to its manager, and the manager is done with it.
    await subject().waitForEvent('app:operationEnded', (d) => d.appName === appName && d.operation === 'redeploy', FINISHED_MS, { afterId: released });
    expect(await markerKept(), 'the update was applied again: db\'s new volume was replaced').to.equal(true);
    expect(await containerOf('db'), 'db was taken down again').to.equal(db);
    const again = subject().getEventBuffer().filter((e) => e.id > released && e.event === 'app:updated' && e.data.name === appName);
    expect(again.map((e) => e.data), 'the update was applied again').to.deep.equal([]);
  });
});
