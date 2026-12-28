// weight: heavy
/*
 * A volume FluxOS is shrinking is unmounted by the shrink and mounted again by the shrink alone:
 * the syncthing monitor, answering an error syncthing raised on the volume's folder, leaves it
 * for a later pass. And a shrink in place that a FluxOS restart cut short leaves a filesystem
 * that is checked before anything mounts it.
 *
 * One holder of an r: app, with an app disk of its own. Its volume is grown to 6 GB, then shrunk
 * by a copy (the disk has room), then in place (the disk filled until a copy has no room), then
 * in place again with FluxOS killed part way. Each shrink is held where its volume is unmounted:
 * the swap before its rename, the shrink in place before its check. There the test raises a
 * folder error, which a monitor pass answers by mounting what it finds unmounted, unless the
 * shrink holds it. Mounted there, the old image sits under the app after the swap renames the
 * copy over it, and an image under resize2fs is mounted mid-resize.
 *
 * The stub syncthing has no disk watcher: the folder error real syncthing raises when a volume
 * goes from under its folder is injected, as suite 61 does.
 */
import {
  describe, it, before, after, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, seedSyncthingApp } from '../framework/reconciler-suite.js';
import { holdExecutorImage } from '../framework/registry-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { stopTicker } from '../framework/daemon-control.js';
import { mineFleetBlock } from '../framework/fleet-chain.js';
import {
  execInContainer, isAppContainerRunning, crashFluxos, releaseFluxos,
} from '../framework/container.js';
import { injectSyncthingEvent } from '../framework/syncthing-control.js';
import {
  appDiskFree, fillAppDisk, folderVolumeImage, folderVolumeRoot,
} from '../framework/volume-fixture.js';
import { markEvents, appEvents, untilUpdated } from '../framework/update-rollout.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDER = 1;
const GIB = 1024 ** 3;
// The system reserve a copy must leave on the disk, harness config as production's.
const RESERVE_GIB = 20;
const UPDATED_MS = 600000;

describe('a volume being shrunk', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2ereshape${stamp}`;
  const folder = `flux${appName}_${appName}`;
  const root = folderVolumeRoot(folder);
  const image = folderVolumeImage(folder);
  const client = () => env.clients[HOLDER];
  const node = () => client().container;
  const ip = () => getSubnetConfig().nodeIp(HOLDER + 1);
  const running = () => isAppContainerRunning(node(), appName);
  let app;

  async function filesystemGib() {
    const result = await execInContainer(node(), `stat -f -c '%b %S' ${root} | awk '{print $1 * $2}'`);
    expect(result.exitCode, result.output).to.equal(0);
    return Math.ceil(Number(result.stdout.trim()) / GIB);
  }

  async function mounted() {
    return (await execInContainer(node(), `mountpoint -q ${root}`)).exitCode === 0;
  }

  // When e2fsck last checked the image's filesystem, in seconds since the epoch.
  async function lastChecked() {
    const result = await execInContainer(node(), `date -d "$(dumpe2fs -h ${image} 2>/dev/null | sed -n 's/^Last checked: *//p')" +%s`);
    expect(result.exitCode, result.output).to.equal(0);
    return Number(result.stdout.trim());
  }

  async function updateTo(hdd) {
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0].hdd = hdd; });
    const mark = markEvents(env, [HOLDER]);
    await deliverApp(env, updated, [HOLDER]);
    app = updated;
    return { updated, mark };
  }

  // Mines blocks until the shrink holds at its checkpoint.
  async function untilHeld(checkpoint, mark) {
    await waitFor(async () => {
      if (client().getEventBuffer().some((e) => e.id > mark[HOLDER] && e.event === 'checkpoint:held' && e.data?.name === checkpoint)) return true;
      await mineFleetBlock(env, { label: `until the shrink holds at ${checkpoint}` });
      return false;
    }, { timeout: UPDATED_MS, interval: 2000, label: `the shrink reaches ${checkpoint}` });
  }

  // Raises a folder error and waits for the monitor to answer it: by mounting the volume, or by
  // leaving it to the shrink, whose update holds the app.
  async function folderErrorAnswered() {
    const mark = client().getLastEventId();
    const left = async () => await client().getDecisionCount('syncthing:folderPass', folder, 'mountDeferred')
      + await client().getDecisionCount('syncthing:folderPass', folder, 'mountLeftToOperation');
    const leftBefore = await left();
    await injectSyncthingEvent({ ip: ip(), type: 'FolderErrors', data: { folder, errors: [{ error: 'folder marker missing' }] } });
    await client().waitForEvent('syncthing:folderErrors', (d) => d.folder === folder, 60000, { afterId: mark });
    await waitFor(async () => await mounted() || await left() > leftBefore, {
      timeout: 180000, interval: 2000, label: 'a monitor pass answers the folder error',
    });
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, appDiskGib: { [HOLDER]: 4096 } });
    await bootAndPeer(env);
    await holdExecutorImage(node());
    ({ app } = await seedSyncthingApp(env, { name: appName, mode: 'r', index: HOLDER }));
    await waitFor(running, { timeout: 300000, interval: 2000, label: 'the app runs' });
    await stopTicker();
    const { updated } = await updateTo(6);
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    await waitFor(async () => (await filesystemGib()) === 6, { timeout: 120000, interval: 2000, label: 'the volume grows to 6 GB' });
    expect((await execInContainer(node(), `test -f ${image}`)).exitCode, 'fixture: the volume\'s image is on the app disk').to.equal(0);
  });

  afterEach(async function () {
    this.timeout(60000);
    await client().releaseAllCheckpoints().catch(() => {});
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('by a copy: the monitor leaves it unmounted, and the copy is what is mounted after the swap', async function () {
    this.timeout(3 * UPDATED_MS);
    await client().holdCheckpoint('shrink:beforeRename', folder);
    const { updated, mark } = await updateTo(4);
    await untilHeld('shrink:beforeRename', mark);
    expect(await mounted(), 'canary: the swap holds the volume unmounted').to.equal(false);

    await folderErrorAnswered();
    expect(await mounted(), 'the volume was mounted while its swap held it').to.equal(false);

    await client().releaseCheckpoint('shrink:beforeRename', folder);
    await client().waitForEvent('volume:resized', (d) => d.identifier === folder && d.method === 'copy', UPDATED_MS, { afterId: mark[HOLDER] });
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    expect(await filesystemGib(), 'the filesystem under the app after the swap').to.equal(4);
  });

  it('in place: the monitor leaves it unmounted, and it shrinks', async function () {
    this.timeout(3 * UPDATED_MS);
    await fillAppDisk(node(), 10);
    expect(await appDiskFree(node()), 'fixture: less free than any copy plus the reserve').to.be.below(RESERVE_GIB * GIB);
    await client().holdCheckpoint('shrink:inPlace', folder);
    const { updated, mark } = await updateTo(3);
    await untilHeld('shrink:inPlace', mark);
    expect(appEvents(env, HOLDER, 'update:ready', appName, mark)[0], 'canary: the holder cannot copy').to.include({ inPlace: true });
    expect(await mounted(), 'canary: the shrink holds the volume unmounted').to.equal(false);

    await folderErrorAnswered();
    expect(await mounted(), 'the volume was mounted while its shrink in place held it').to.equal(false);

    await client().releaseCheckpoint('shrink:inPlace', folder);
    await client().waitForEvent('volume:resized', (d) => d.identifier === `${appName}_${appName}` && d.hdd === 3, UPDATED_MS, { afterId: mark[HOLDER] });
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    expect(await filesystemGib()).to.equal(3);
  });

  it('in place, cut short by a restart: the filesystem is checked before it is mounted again', async function () {
    this.timeout(3 * UPDATED_MS);
    await client().holdCheckpoint('shrink:inPlace', folder);
    const { mark } = await updateTo(2);
    await untilHeld('shrink:inPlace', mark);
    expect(await mounted(), 'canary: the shrink holds the volume unmounted').to.equal(false);
    const checkedBefore = await lastChecked();

    await crashFluxos(node(), { hold: true });
    await releaseFluxos(node());
    await waitFor(mounted, { timeout: 300000, interval: 2000, label: 'the volume is mounted again after the restart' });

    expect(await lastChecked(), 'the filesystem was mounted without a check after a shrink cut short').to.be.above(checkedBefore);
    await waitFor(running, { timeout: 300000, interval: 2000, label: 'the app runs again' });
  });
});
