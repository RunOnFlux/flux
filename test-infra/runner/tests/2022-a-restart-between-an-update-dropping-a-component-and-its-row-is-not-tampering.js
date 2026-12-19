// weight: heavy
/*
 * A FluxOS restart between an update taking down the component it drops and
 * writing the app's new row is not called tampering, and the update completes.
 *
 * App on node 1 runs web and db. An update drops db; it is held at
 * update:afterTeardown, db's container, volume and runtime record gone and the row
 * still the old specification, and FluxOS is restarted there with every step of an
 * update held from its start (reinstall:beforeUpdate). The row names db, so the
 * startup volume check and the reconciler both find db's volume missing; FluxOS
 * deleted it, so neither records a tampering event. Released, the update drops db
 * again and writes the new row, web running in the same container throughout.
 *
 * A restarted node builds its app registry on its first blocks and removes every app
 * if that takes longer than system.bootSyncTimeoutMs, so the chain is driven until it
 * has. The image update check never runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import {
  crashFluxos, getAppContainerId, patchConfigAtNextStart, releaseFluxos, restoreStartConfig,
} from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { updateBlocks } from '../framework/update-rollout.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// The node is the app's only holder, and the update changes one component.
const UPDATE_BLOCKS = updateBlocks();
const AFTER_TEARDOWN = 'update:afterTeardown';
const BEFORE_UPDATE = 'reinstall:beforeUpdate';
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
    await subject()?.releaseAllCheckpoints().catch(() => {});
    if (subject()) await restoreStartConfig(subject().container).catch(() => {});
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
      blocks: UPDATE_BLOCKS, label: 'the update holds after taking db down',
    });
    expect(await containerOf('db'), 'fixture: the update held with db still running').to.equal(null);
    expect(await rowHash(), 'fixture: the update wrote its row before the hold').to.equal(app.hash);

    const since = Date.now();
    const restarted = subject().getLastEventId();
    await crashFluxos(subject().container, { hold: true });
    await patchConfigAtNextStart(subject().container, { testCheckpointsHeldAtStart: [BEFORE_UPDATE] });
    await releaseFluxos(subject().container);
    await driveUntil(subject(), async () => (await subject().getTestState('orchestrator'))?.appDatabase === true, {
      blocks: REGISTRY_BUILT_BLOCKS, label: 'the restarted node builds its app registry',
    });

    // The row still names db: the reconciler has looked at its volume.
    const unavailable = await subject().waitForEvent('reconciler:actuated', (d) => d.identifier === `db_${appName}` && d.action === 'volumeUnavailable', 180000, { afterId: restarted });
    expect(await rowHash(), 'the row is the old specification while the update is held').to.equal(app.hash);
    const recorded = (await dbClient(SUBJECT + 1).tamperingEvents(appName))
      .filter((e) => Date.parse(e.lastSeen) >= since);
    expect(recorded, `FluxOS called its own update's removal tampering: ${JSON.stringify(recorded)}`).to.have.lengthOf(0);
    expect(unavailable.data.reason).to.equal('volume_removed_by_fluxos');
  });

  it('completes the update once it is let go', async function () {
    this.timeout(900000);
    // Held from the start, so held for every app: let go with no key.
    await subject().releaseCheckpoint(BEFORE_UPDATE);
    await driveUntil(subject(), async () => (await rowHash()) === updated.hash && (await containerOf('db')) === null, {
      blocks: UPDATE_BLOCKS, label: 'the update drops db and writes the new row',
    });
    expect(await containerOf('web'), 'web was not kept: the app was removed and installed again').to.equal(web);
  });
});
