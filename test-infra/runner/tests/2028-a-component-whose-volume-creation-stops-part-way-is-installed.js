// weight: heavy
/*
 * A component an update adds is installed whatever stops its volume part way:
 * a build that fails, a FluxOS restart before the volume is in place, or a mount
 * that fails once it is.
 *
 * Each case runs its own app on node 1, running web; an update adds db, and
 * db's volume creation is held at a checkpoint and broken there:
 * - at volume:beforeFormat the image under its build name is deleted, so the
 *   format fails;
 * - at volume:beforeCommit, the image built and not yet under its own name,
 *   FluxOS is restarted;
 * - at volume:beforeMount, the image under its own name and recorded, the
 *   mountpoint is replaced by a file, so the mount fails as a mount does when
 *   the kernel refuses it, and the file is removed once the install has failed.
 * The row is the registered specification, so no update pass comes back to db:
 * the reconciler installs it, on a new volume when the volume was not finished
 * and on the finished one when it was. No unfinished build is left on disk, and
 * web runs in the same container throughout.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * so each drive to a hold is budgeted at three passes. A restarted node builds
 * its app registry on its first blocks and removes every app if that takes
 * longer than system.bootSyncTimeoutMs, so the chain is driven until it has.
 * The image update check never runs.
 */
import { describe, it, before, afterEach } from 'mocha';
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
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;
// the registry is built on the first block a restarted node processes
const REGISTRY_BUILT_BLOCKS = 10;
// the reconciler takes a component up on the pass the update hands it to
const INSTALLED_MS = 300000;

describe('2028: a component whose volume creation stops part way is installed', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const subject = () => env.clients[SUBJECT];
  const node = () => subject().container;
  const inNode = async (command) => {
    const ran = await execInContainer(node(), command);
    expect(ran.exitCode, `fixture: ${command}: ${ran.output}`).to.equal(0);
    return ran.stdout.trim();
  };
  const component = (name) => ({
    name,
    description: `${name} component`,
    repotag: `${REGISTRY_REPO_HOST}/e2evolstop${stamp}:v1`,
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

  const apps = {};

  // An app on the subject running web.
  async function installWeb(appName) {
    const containerOf = (name) => getAppContainerId(node(), appName, name);
    const app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('web')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf('web')), {
      timeout: 180000, interval: 2000, label: `${appName}'s web runs before the update`,
    });
    apps[appName] = app;
  }

  // An update adding db to the app, delivered with db's volume creation held at
  // `checkpoint`. Returns once it is held.
  async function addDbHeldAt(appName, checkpoint) {
    const containerOf = (name) => getAppContainerId(node(), appName, name);
    const app = apps[appName];
    const web = await containerOf('web');
    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose = [...spec.compose, component('db')];
    });
    const mark = subject().getLastEventId();
    await subject().holdCheckpoint(checkpoint, appName);
    await deliverApp(env, updated, [SUBJECT]);
    await driveUntil(subject(), async () => subject().getEventBuffer()
      .some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data.name === checkpoint && e.data.key === appName), {
      blocks: UPDATE_PASS_BLOCKS, label: `the update holds ${appName}'s db at ${checkpoint}`,
    });
    expect((await dbClient(SUBJECT + 1).localApp(appName))?.hash, 'fixture: the update wrote its row before the hold').to.equal(updated.hash);
    return { web, updated, containerOf };
  }

  // Releases the hold and waits for the update's install of db to end in failure.
  async function releaseIntoFailure(appName, checkpoint) {
    const mark = subject().getLastEventId();
    await subject().releaseCheckpoint(checkpoint, appName);
    const outcome = await subject().waitForEvent('app:installOutcome', (d) => d.name === appName, 180000, { afterId: mark });
    expect(outcome.data.outcome, 'fixture: db\'s install did not fail').to.not.equal('installed');
  }

  // Where db's volume image and its build leftovers would be, on whichever disk.
  const unfinishedBuilds = (appName) => inNode(
    `find / -not -path '/proc/*' \\( -name 'fluxdb_${appName}FLUXFSVOL.partial' -o -name 'fluxdb_${appName}FLUXFSVOL.contents' \\) 2>/dev/null; true`,
  );

  async function installedAfter(appName, { web, updated, containerOf }) {
    await waitFor(async () => Boolean(await containerOf('db')), {
      timeout: INSTALLED_MS, interval: 5000, label: `the reconciler installs ${appName}'s db`,
    });
    expect((await dbClient(SUBJECT + 1).localApp(appName))?.hash, 'the app was removed and installed again').to.equal(updated.hash);
    expect(await containerOf('web'), 'web was not kept: the app was removed and installed again').to.equal(web);
    expect(await unfinishedBuilds(appName), 'an unfinished build was left on disk').to.equal('');
  }

  const BUILD_FAILS = `e2ebuildfail${stamp}`;
  const RESTARTS = `e2ebuildrestart${stamp}`;
  const MOUNT_FAILS = `e2emountfail${stamp}`;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(`e2evolstop${stamp}`, 'v1');
    await installWeb(BUILD_FAILS);
    await installWeb(RESTARTS);
    await installWeb(MOUNT_FAILS);
    await stopTicker();
  });

  afterEach(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('installs db on a new volume when its build fails', async function () {
    this.timeout(INSTALLED_MS + 900000);
    const appName = BUILD_FAILS;
    const held = await addDbHeldAt(appName, 'volume:beforeFormat');
    const image = await inNode(`find / -not -path '/proc/*' -name 'fluxdb_${appName}FLUXFSVOL*' -not -name '*.contents' 2>/dev/null; true`);
    expect(image, 'fixture: db\'s image is not under its build name').to.match(/FLUXFSVOL\.partial$/);
    await inNode(`rm -f ${image}`);

    await releaseIntoFailure(appName, 'volume:beforeFormat');

    await installedAfter(appName, held);
  });

  it('installs db on a new volume when FluxOS restarts before the volume is in place', async function () {
    this.timeout(INSTALLED_MS + 900000);
    const appName = RESTARTS;
    const held = await addDbHeldAt(appName, 'volume:beforeCommit');

    await restartFluxos(node());
    await driveUntil(subject(), async () => (await subject().getTestState('orchestrator'))?.appDatabase === true, {
      blocks: REGISTRY_BUILT_BLOCKS, label: 'the restarted node builds its app registry',
    });

    await installedAfter(appName, held);
  });

  it('installs db on its finished volume when the mount fails', async function () {
    this.timeout(INSTALLED_MS + 900000);
    const appName = MOUNT_FAILS;
    const held = await addDbHeldAt(appName, 'volume:beforeMount');
    const mountpoint = (await inNode(`find / -not -path '/proc/*' -type d -path '*/flux-apps/fluxdb_${appName}' 2>/dev/null; true`)).split('\n')[0];
    expect(mountpoint, 'fixture: db\'s mountpoint was not made').to.not.equal('');
    const fsUuid = await inNode(`blkid -c /dev/null -o value -s UUID $(find / -not -path '/proc/*' -name 'fluxdb_${appName}FLUXFSVOL' 2>/dev/null)`);
    await inNode(`chattr -i ${mountpoint} && rmdir ${mountpoint} && touch ${mountpoint}`);

    await releaseIntoFailure(appName, 'volume:beforeMount');
    await inNode(`rm -f ${mountpoint}`);

    await installedAfter(appName, held);
    expect(await inNode(`blkid -c /dev/null -o value -s UUID $(find / -not -path '/proc/*' -name 'fluxdb_${appName}FLUXFSVOL' 2>/dev/null)`),
      'db was installed on a volume other than the one it was built on').to.equal(fsUuid);
  });
});
