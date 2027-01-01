// weight: heavy
/*
 * A component an update gives a new disk size is installed again whatever
 * becomes of the update: here the owner reverts the size while the update is cut
 * short.
 *
 * App on node 1 runs web and db. An update gives db a larger disk; it takes db's
 * container down, keeping its volume, and is held at update:afterTeardown, before
 * it owes the resize or writes the new row. The owner's next update puts db's disk
 * back as it was, and FluxOS is restarted there. The row names db at the size its
 * volume still has, as the owner's newest specification does: the reconciler makes
 * db's container again on the volume it kept, with what it held, and the update
 * writes the newest specification. web runs in the same container throughout.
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
import { execInContainer, getAppContainerId, restartFluxos } from '../framework/container.js';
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
const GIB = 1024 ** 3;
const KEPT = 'kept-across-the-cut-short-update';
// the registry is built on the first block a restarted node processes
const REGISTRY_BUILT_BLOCKS = 10;
const AFTER_TEARDOWN = 'update:afterTeardown';

describe('2032: a component an update resizes is installed again whatever becomes of the update', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eresizecut${Date.now()}`;
  const subject = () => env.clients[SUBJECT];
  const containerOf = (component) => getAppContainerId(subject().container, appName, component);
  const rowHash = async () => (await dbClient(SUBJECT + 1).localApp(appName))?.hash ?? null;
  const dbVolume = () => `/mnt/appdata/flux-apps/fluxdb_${appName}`;
  const dbVolumeBytes = async () => Number((await execInContainer(subject().container, `stat -c %s /mnt/appdata/fluxdb_${appName}FLUXFSVOL`)).stdout.trim());
  const dbHolds = async () => (await execInContainer(subject().container, `cat ${dbVolume()}/appdata/${KEPT}`)).stdout.trim();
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
  let reverted;
  let web;
  let restarted;

  before(async function () {
    this.timeout(1500000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const installed = subject().getLastEventId();
    app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('web'), component('db')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf('web')) && Boolean(await containerOf('db')), {
      timeout: 180000, interval: 2000, label: 'web and db run',
    });
    // Both have run here: an app none of whose components has run here is a failed
    // install, which a failed recreate removes.
    await Promise.all(['web', 'db'].map((name) => subject().waitForEvent('reconciler:actuated',
      (d) => d.identifier === `${name}_${appName}` && d.action === 'firstRunProven', 180000, { afterId: installed })));
    web = await containerOf('web');
    await execInContainer(subject().container, `echo ${KEPT} > ${dbVolume()}/appdata/${KEPT}`);
    expect(await dbHolds(), 'fixture: db\'s volume holds the file').to.equal(KEPT);
    expect(await dbVolumeBytes(), 'fixture: db\'s volume at 1 GiB').to.equal(GIB);
    await stopTicker();

    const resized = await buildSeedableUpdate(app, (spec) => {
      spec.compose.find((each) => each.name === 'db').hdd = 2;
    });
    const mark = subject().getLastEventId();
    await subject().holdCheckpoint(AFTER_TEARDOWN, appName);
    await deliverApp(env, resized, [SUBJECT]);
    await driveUntil(subject(), async () => subject().getEventBuffer()
      .some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data.name === AFTER_TEARDOWN && e.data.key === appName), {
      blocks: UPDATE_BLOCKS, label: 'the update holds after taking db down to resize it',
    });
    expect(await containerOf('db'), 'fixture: the update held with db still running').to.equal(null);
    expect(await rowHash(), 'fixture: the update wrote its row before the hold').to.equal(app.hash);

    reverted = await buildSeedableUpdate(resized, (spec) => {
      spec.compose.find((each) => each.name === 'db').hdd = 1;
    });
    await deliverApp(env, reverted, [SUBJECT]);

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

  it('makes db again on the volume it kept, at the size the newest specification gives', async function () {
    this.timeout(300000);
    const looked = await subject().waitForEvent('reconciler:actuated', (d) => d.identifier === `db_${appName}`
      && ['recreated', 'volumeUnavailable', 'volumeOwed'].includes(d.action), 180000, { afterId: restarted });
    expect(looked.data.action, `db was not made again on its volume: ${JSON.stringify(looked.data)}`).to.equal('recreated');
    expect(await dbHolds(), 'db\'s volume lost what it held').to.equal(KEPT);
    expect(await dbVolumeBytes(), 'db\'s volume size').to.equal(GIB);
  });

  it('runs db again, at the owner\'s newest specification, web in its container throughout', async function () {
    this.timeout(1500000);
    await driveUntil(subject(), async () => (await rowHash()) === reverted.hash && Boolean(await containerOf('db')), {
      blocks: UPDATE_BLOCKS, label: 'db runs and the row is the owner\'s newest specification',
    });
    expect(await containerOf('web'), 'web was not kept').to.equal(web);
  });
});
