// weight: heavy
/*
 * A component an update adds, whose volume creation fails after its image is
 * formatted, is installed by the reconciler on a new volume.
 *
 * App on node 1 runs web. An update adds db; its install is held at
 * volume:beforeMount, db's image formatted and recorded, and the image's first
 * megabytes are zeroed there, so the mount that follows fails as a mount does
 * when the kernel will not take the image. The creation removes the image it
 * made. The row is the registered specification, so no update pass comes back
 * to db: the reconciler finds db's volume owed and installs db on a new one.
 * web runs in the same container throughout.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * so the drive to the hold is budgeted at three passes. The image update check
 * never runs.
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
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;
const BEFORE_MOUNT = 'volume:beforeMount';
// the reconciler takes a component up on the pass the update hands it to
const INSTALLED_MS = 300000;

describe('2028: a component whose volume creation fails after formatting is installed later', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2emountfail${Date.now()}`;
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
  let failed;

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
    await subject().holdCheckpoint(BEFORE_MOUNT, appName);
    await deliverApp(env, updated, [SUBJECT]);
    await driveUntil(subject(), async () => subject().getEventBuffer()
      .some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data.name === BEFORE_MOUNT && e.data.key === appName), {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update holds db between formatting its volume and mounting it',
    });
    expect(await rowHash(), 'fixture: the update wrote its row before the hold').to.equal(updated.hash);

    const image = (await execInContainer(subject().container,
      `find / -name 'fluxdb_${appName}FLUXFSVOL' -not -path '/proc/*' 2>/dev/null | head -1`)).stdout.trim();
    expect(image, 'fixture: db\'s image was not found').to.not.equal('');
    const zeroed = await execInContainer(subject().container, `dd if=/dev/zero of=${image} bs=1M count=4 conv=notrunc`);
    expect(zeroed.exitCode, `fixture: db's image was not zeroed: ${zeroed.output}`).to.equal(0);

    failed = subject().getLastEventId();
    await subject().releaseCheckpoint(BEFORE_MOUNT, appName);
    const outcome = await subject().waitForEvent('app:installOutcome', (d) => d.name === appName, 180000, { afterId: failed });
    expect(outcome.data.outcome, 'fixture: db\'s install did not fail').to.not.equal('installed');
  });

  afterTeardown(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('finds db\'s volume owed', async function () {
    this.timeout(300000);
    const looked = await subject().waitForEvent('reconciler:actuated', (d) => d.identifier === `db_${appName}`
      && ['volumeUnavailable', 'volumeOwed'].includes(d.action), 180000, { afterId: failed });
    expect(looked.data.action, 'db\'s volume, whose image the failed creation removed, is not owed').to.equal('volumeOwed');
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
