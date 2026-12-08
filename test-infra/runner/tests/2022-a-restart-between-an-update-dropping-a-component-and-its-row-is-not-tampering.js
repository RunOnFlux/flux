// weight: heavy
/*
 * A FluxOS restart between an update taking down the component it drops and
 * writing the app's new row is not called tampering, and the update completes.
 *
 * App on node 1 runs web and db. An update drops db; it is held at
 * update:afterTeardown, db's container, volume and runtime record gone and the row
 * still the old specification, and FluxOS is restarted there. The row names db,
 * so the startup volume check and the reconciler both find db's volume missing;
 * FluxOS deleted it, so neither records a tampering event. The next update pass
 * drops db again and writes the new row, web running in the same container
 * throughout.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * so each drive is budgeted at three passes. A restarted node builds its app
 * registry on its first blocks and removes every app if that takes longer than
 * system.bootSyncTimeoutMs, so the chain is driven until it has. The image update
 * check never runs.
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
const AFTER_TEARDOWN = 'update:afterTeardown';
// the registry is built on the first block a restarted node processes
const REGISTRY_BUILT_BLOCKS = 10;

describe('2022: a restart between an update dropping a component and its row is not tampering', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2edropre${Date.now()}`;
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

  let app;
  let updated;
  let web;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('web'), component('db')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf('web')) && Boolean(await containerOf('db')), {
      timeout: 180000, interval: 2000, label: 'web and db run before the update',
    });
    web = await containerOf('web');
    await stopTicker();
  });

  afterTeardown(async function () {
    await subject()?.releaseCheckpoint(AFTER_TEARDOWN).catch(() => {});
    await env?.teardown();
  });

  it('records no tampering for the component it had taken down when FluxOS restarts', async function () {
    this.timeout(900000);
    updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose = spec.compose.filter((each) => each.name !== 'db');
    });
    const mark = subject().getLastEventId();
    await subject().holdCheckpoint(AFTER_TEARDOWN, appName);
    await deliverApp(env, updated, [SUBJECT]);
    await driveUntil(subject(), async () => subject().getEventBuffer()
      .some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data.name === AFTER_TEARDOWN && e.data.key === appName), {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update holds after taking db down',
    });
    expect(await containerOf('db'), 'fixture: the update held with db still running').to.equal(null);
    expect(await rowHash(), 'fixture: the update wrote its row before the hold').to.equal(app.hash);

    const since = Date.now();
    const restarted = subject().getLastEventId();
    await restartFluxos(subject().container);
    await driveUntil(subject(), async () => (await subject().getTestState('orchestrator'))?.dbReady === true, {
      blocks: REGISTRY_BUILT_BLOCKS, label: 'the restarted node builds its app registry',
    });

    // The row still names db: the reconciler has looked at its volume.
    const unavailable = await subject().waitForEvent('reconciler:actuated', (d) => d.identifier === `db_${appName}` && d.action === 'volumeUnavailable', 180000, { afterId: restarted });
    expect(await rowHash(), 'the app was removed after the restart').to.equal(app.hash);
    const recorded = (await dbClient(SUBJECT + 1).tamperingEvents(appName))
      .filter((e) => Date.parse(e.lastSeen) >= since);
    expect(recorded, `FluxOS called its own update's removal tampering: ${JSON.stringify(recorded)}`).to.have.lengthOf(0);
    expect(unavailable.data.reason).to.equal('volume_removed_by_fluxos');
  });

  it('completes the update on a later pass', async function () {
    this.timeout(900000);
    await driveUntil(subject(), async () => (await rowHash()) === updated.hash && (await containerOf('db')) === null, {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update pass drops db and writes the new row',
    });
    expect(await containerOf('web'), 'web was not kept: the app was removed and installed again').to.equal(web);
  });
});
