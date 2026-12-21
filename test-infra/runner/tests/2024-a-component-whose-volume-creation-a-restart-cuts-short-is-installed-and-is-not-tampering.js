// weight: heavy
/*
 * A component an update adds, whose volume a FluxOS restart leaves allocated and
 * not formatted, is installed by the reconciler, and nothing is recorded as
 * tampering.
 *
 * App on node 1 runs web. An update adds db; its install is held at
 * volume:beforeFormat, the row naming db and db's image allocated with no
 * filesystem in it, and FluxOS is restarted there. The row is the registered
 * specification, so no update pass comes back to db: the reconciler finds its
 * volume owed, removes the image left half made, and installs db on a new
 * volume. web runs in the same container throughout.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * so the drive to the hold is budgeted at three passes. A restarted node builds
 * its app registry on its first blocks and removes every app if that takes longer
 * than system.bootSyncTimeoutMs, so the chain is driven until it has. The image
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
import { getAppContainerId, restartFluxos } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;
// the registry is built on the first block a restarted node processes
const REGISTRY_BUILT_BLOCKS = 10;
const BEFORE_FORMAT = 'volume:beforeFormat';
// the reconciler takes a component up on its first pass after the registry is built
const INSTALLED_MS = 300000;

describe('2024: a component whose volume creation a restart cuts short is installed and is not tampering', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eowedvol${Date.now()}`;
  const subject = () => env.clients[SUBJECT];
  const containerOf = (component) => getAppContainerId(subject().container, appName, component);
  const rowHash = async () => (await dbClient(SUBJECT + 1).localApp(appName))?.hash ?? null;
  const component = (name) => ({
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
    hdd: 1,
    repoauth: '',
  });

  let updated;
  let web;
  let restarted;
  let since;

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
      env, name: appName, instances: 1, compose: [component('web')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf('web')), {
      timeout: 180000, interval: 2000, label: 'web runs before the update',
    });
    web = await containerOf('web');
    await stopTicker();

    updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose = [...spec.compose, component('db')];
    });
    const mark = subject().getLastEventId();
    await subject().holdCheckpoint(BEFORE_FORMAT, appName);
    await deliverApp(env, updated, [SUBJECT]);
    await driveUntil(subject(), async () => subject().getEventBuffer()
      .some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data.name === BEFORE_FORMAT && e.data.key === appName), {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update holds db between allocating its volume and formatting it',
    });
    expect(await rowHash(), 'fixture: the update wrote its row before the hold').to.equal(updated.hash);
    expect(await containerOf('db'), 'fixture: db has a container before its volume').to.equal(null);

    since = Date.now();
    restarted = subject().getLastEventId();
    await restartFluxos(subject().container);
    await driveUntil(subject(), async () => (await subject().getTestState('orchestrator'))?.appDatabase === true, {
      blocks: REGISTRY_BUILT_BLOCKS, label: 'the restarted node builds its app registry',
    });
  });

  afterTeardown(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('records no tampering for the volume it had not finished', async function () {
    this.timeout(300000);
    // The row names db: the reconciler has looked at its volume.
    await subject().waitForEvent('reconciler:actuated', (d) => d.identifier === `db_${appName}`
      && ['volumeUnavailable', 'volumeOwed'].includes(d.action), 180000, { afterId: restarted });
    const recorded = (await dbClient(SUBJECT + 1).tamperingEvents(appName))
      .filter((e) => Date.parse(e.lastSeen) >= since);
    expect(recorded, `FluxOS called its own unfinished install tampering: ${JSON.stringify(recorded)}`).to.have.lengthOf(0);
  });

  it('installs db on a new volume, web in its container throughout', async function () {
    this.timeout(INSTALLED_MS + 60000);
    await waitFor(async () => Boolean(await containerOf('db')), {
      timeout: INSTALLED_MS, interval: 5000, label: 'the reconciler installs db',
    });
    expect(await rowHash(), 'the app was removed and installed again').to.equal(updated.hash);
    expect(await containerOf('web'), 'web was not kept: the app was removed and installed again').to.equal(web);
  });
});
