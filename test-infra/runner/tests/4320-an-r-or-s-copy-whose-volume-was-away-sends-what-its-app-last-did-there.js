// weight: heavy
/*
 * An r: or s: copy whose volume was away sends again once the volume is back, with what
 * its app last did there: nothing of it is reverted, and it reaches the other holder.
 *
 * Two nodes hold an r: app and an s: app on real syncthing, each with a save and a file
 * the app made at its start. On one of them the app deletes that file and writes a last
 * save, the daemon's watch of the folder off, and then the volume goes. The node cannot
 * tell why, so it keeps the app, stops its component and has the folder receive. Syncthing
 * looks while the volume is away and puts the folder in error. Meanwhile the other holder's
 * app saves, as every holder of such an app does. The volume comes back with both changes
 * unread and that save missing, so the copy is behind and stays receiving.
 *
 * Syncthing looks again by itself only at its rescan interval, so FluxOS has it scan the
 * folder once the volume is mounted. The scan counts one deletion and one new file as the
 * receiving folder's own changes, on a volume that holds all its data, and the other
 * holder's save is taken. The monitor is let through one pass at a time and held at the
 * folder before the next, so that state is read while it stands.
 *
 * The copy was sending when it was held, so those changes are its app's.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { waitFor, waitForUp, waitForDown } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolderStatus, holdsEveryFile, scanFolder, scanIntoError, stopWatching,
} from '../framework/syncthing-real.js';
import { hideFolderVolume, showFolderVolume } from '../framework/volume-fixture.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // its volume goes
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const SAVE = 'appdata/world.sav';
const MADE_AT_START = 'appdata/app.pid';
const LAST_SAVE = 'appdata/last.sav';
const OTHERS_SAVE = 'appdata/other.sav';
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
// Locations outlive the time the component is stopped, as they do in production.
const LOCATION_TTL_S = 30 * 60;
// Where the monitor's pass reaches a folder (fluxEventBus).
const FOLDER_STEP = 'syncthing:beforeFolderStep';

describe('a copy whose volume was away', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const apps = ['s', 'r'].map((mode) => {
    const name = `e2e${mode}away${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
    return {
      mode, name, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  });

  before(async function () {
    this.timeout(1500000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1, minIncoming: 1, locationTtlS: LOCATION_TTL_S, volumeOperations: { image: executorImageReference() },
        },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    await Promise.all(apps.map((a) => pushBusybox(a.name, 'v1')));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of apps) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({
        name: a.name, mode: a.mode, instances: HOLDERS.length, extraMounts: [FILE_MOUNT],
      });
      await installOnNodes(env, built, [HOLDER]);
      await waitForUp(client(HOLDER), a.name, `${a.name} runs on its first holder`, { timeout: SYNC_MS, interval: 3000 });
      await installOnNodes(env, built, [OTHER]);
      await waitForUp(client(OTHER), a.name, `${a.name} runs on its second holder`, { timeout: SYNC_MS, interval: 3000 });
      await a.strays.types(HOLDERS, ['sendreceive', 'sendreceive'], `${a.name}: its folders send`);
      await a.inApp(HOLDER, 'sh -c "echo world-1 > /appdata/world.sav; echo 1 > /appdata/app.pid"');
      await scanFolder(client(HOLDER), a.folderId);
      await a.arrives(OTHER, SAVE, 'world-1', 'the save');
      await a.arrives(OTHER, MADE_AT_START, '1', 'the file the app made at its start');
      await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 2), {
        timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists both files`,
      });
      /* eslint-enable no-await-in-loop */
    }
  });

  // A case that fails leaves no monitor held for the next.
  afterEach(async function () {
    await env?.clients[HOLDER].releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  apps.forEach((a) => {
    const { name } = a;
    // The last event on the holder before its volume is back.
    let back;
    // The last event on the holder once its folder sends again.
    let sending;
    const scansAsked = () => client(HOLDER).getDecisionCount('syncthing:folderPass', a.folderId, 'scannedMountedAnew');
    const heldAtFolder = (afterId) => client(HOLDER).waitForEvent(
      'checkpoint:held', (d) => d.name === FOLDER_STEP && d.key === a.folderId, 60000, { afterId },
    );

    // Lets the pass held at the folder run to its end, and holds the next one there.
    async function onePass() {
      const from = client(HOLDER).getLastEventId();
      await client(HOLDER).releaseCheckpoint(FOLDER_STEP, a.folderId);
      await client(HOLDER).holdCheckpoint(FOLDER_STEP, a.folderId);
      await heldAtFolder(from);
    }

    it(`${a.mode}: is scanned once its volume is mounted again, and counts what its app last did as its own changes`, async function () {
      this.timeout(2 * SYNC_MS + 420000);
      const subject = client(HOLDER);

      await stopWatching(subject, a.folderId);
      await a.inApp(HOLDER, 'rm /appdata/app.pid');
      await a.inApp(HOLDER, 'sh -c "echo last > /appdata/last.sav"');
      expect([await a.read(HOLDER, MADE_AT_START), await a.read(HOLDER, LAST_SAVE)], 'fixture: what the app last did, on its volume').to.deep.equal(['', 'last']);

      await hideFolderVolume(subject.container, a.folderId);
      await a.strays.types([HOLDER], ['receiveonly'], `${name}: its folder receives while its volume is away`);
      await waitForDown(subject, name, 'the app is stopped', { timeout: 120000 });
      await scanIntoError(subject, a.folderId);
      await a.inApp(OTHER, 'sh -c "echo other-1 > /appdata/other.sav"');
      await scanFolder(client(OTHER), a.folderId);
      await waitFor(async () => (await getFolderStatus(subject, a.folderId)).needFiles === 1, {
        timeout: SYNC_MS, interval: 2000, label: `${name}: the holder's syncthing has heard of the other holder's save`,
      });

      const held = subject.getLastEventId();
      await subject.holdCheckpoint(FOLDER_STEP, a.folderId);
      await heldAtFolder(held);
      const asked = await scansAsked();
      back = subject.getLastEventId();
      await showFolderVolume(subject.container, a.folderId);
      await waitFor(async () => (await a.sh(HOLDER, `mountpoint -q ${a.volume} && echo mounted`)) === 'mounted', {
        timeout: 180000, interval: 2000, label: `${name}: its volume is mounted again`,
      });

      await waitFor(async () => {
        if (await scansAsked() > asked) return true;
        await onePass();
        return false;
      }, { timeout: 180000, interval: 500, label: `${name}: FluxOS has syncthing scan the folder, its volume mounted again` });
      await waitFor(async () => (await getFolderStatus(subject, a.folderId)).state === 'idle', {
        timeout: 60000, interval: 1000, label: `${name}: syncthing no longer has the folder in error`,
      });
      await a.arrives(HOLDER, OTHERS_SAVE, 'other-1', 'the other holder\'s save');

      await a.strays.types([HOLDER], ['receiveonly'], `${name}: its folder still receives`);
      const status = await getFolderStatus(subject, a.folderId);
      expect(
        { deleted: status.receiveOnlyChangedDeletes, files: status.receiveOnlyChangedFiles },
        `what syncthing counts as the receiving folder's own changes: ${JSON.stringify(status)}`,
      ).to.deep.equal({ deleted: 1, files: 1 });
    });

    it(`${a.mode}: sends again, and keeps what its app last did`, async function () {
      this.timeout(2 * SYNC_MS + 60000);
      const subject = client(HOLDER);
      await subject.releaseCheckpoint(FOLDER_STEP, a.folderId);

      await a.strays.types([HOLDER], ['sendreceive'], `${name}: its folder sends again`);
      sending = subject.getLastEventId();
      expect(a.strays.reverts(HOLDER, back), 'reverts of the folder since its volume came back').to.deep.equal([]);
      expect(await a.read(HOLDER, LAST_SAVE), 'its app\'s last save, on its own volume').to.equal('last');
      expect(await a.read(HOLDER, MADE_AT_START), 'the file its app deleted, on its own volume').to.equal('');
      expect(await a.read(HOLDER, SAVE), 'its save').to.equal('world-1');
      expect(await a.read(HOLDER, OTHERS_SAVE), 'the other holder\'s save').to.equal('other-1');
    });

    it(`${a.mode}: gives the other holder what its app last did`, async function () {
      this.timeout(2 * SYNC_MS + 60000);
      await a.arrives(OTHER, LAST_SAVE, 'last', 'the last save');
      await waitFor(async () => (await a.read(OTHER, MADE_AT_START)) === '', {
        timeout: SYNC_MS, interval: 2000, label: `node ${OTHER} no longer holds the file the app deleted`,
      });
      expect(await a.read(OTHER, SAVE), 'the save on the other holder').to.equal('world-1');
      expect(await a.read(OTHER, OTHERS_SAVE), 'the other holder\'s own save').to.equal('other-1');
      expect(await a.read(HOLDER, LAST_SAVE), 'the last save on the holder that wrote it').to.equal('last');
    });

    it(`${a.mode}: runs its component again, which the monitor does not stop`, async function () {
      this.timeout(SYNC_MS + 60000);
      const subject = client(HOLDER);
      await waitForUp(subject, name, 'the app runs again', { timeout: SYNC_MS, interval: 3000 });
      // canary: the monitor has been over the folder, which only it sets to send
      await a.strays.types([HOLDER], ['sendreceive'], `${name}: its folder sends`);
      const stops = subject.getEventBuffer().filter((e) => e.id > sending && e.event === 'reconciler:desiredChanged'
        && e.data?.identifier === a.identifier && e.data.state === 'stopped');
      expect(stops.map((e) => e.data.reason), 'what asked for its component to be stopped since its folder sends again').to.deep.equal([]);
    });
  });
});
