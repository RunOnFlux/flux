// weight: heavy
/*
 * A replica that had heard of its app's files and held none of them has them after its
 * node starts again.
 *
 * An `r:` app that has written nothing runs on two holders, each folder sending. The
 * first holder then makes one large save while the second receives slowly: the second
 * holds the first's whole list and is still pulling the save, no file of it on its
 * volume yet and no change of its own in its index. Then its node goes down and comes
 * back: FluxOS and syncthing stop, its container stops, syncthing comes back with every
 * folder paused, then FluxOS.
 *
 * The folder is paused over a volume with no file under a stopped container, so it is
 * decided on its own index, read with the folder shared with no other device. The index
 * lists nothing of its own, its data is released, and it is shared with the first
 * holder again. A syncthing before v2.1.2 dropped that holder's list when the holder
 * was taken out of the folder and does not hear it again by itself: there the folder is
 * removed and put anew, and the list arrives as to a folder that never had one.
 *
 * Real syncthing; run it on each of test-infra/syncthing-versions.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { resetFdm } from '../framework/fdm-control.js';
import { isAppContainerRunning, crashFluxos, releaseFluxos } from '../framework/container.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getDaemonVersion, getFolderConfig, getFolderStatus, scanFolder, setReceiveLimit, stopDaemon, startDaemon,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { lostVolumes } from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const FIRST = 1;
const REPLICA = 2; // goes down
const SYNC_MS = 240000;
const SAVE = 'appdata/world.sav';
// At the limit the save is five minutes arriving: the node is down and back well inside that.
const SAVE_BYTES = 30 * 1024 * 1024;
const SLOW_KIB_PER_SECOND = 100;
// Locations outlive the time the node is down.
const LOCATION_TTL_S = 30 * 60;

// Whether a syncthing release hears a device's whole list again once the device has
// left a folder and come back: from v2.1.2.
const hearsADeviceAgain = (version) => {
  const [major, minor, patch] = version.split('.').map((part) => parseInt(part, 10));
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 2)));
};

describe('a replica that had heard of its files and held none', function () {
  let env;
  let mark;
  let hearsAgain;
  dumpLogsOnFailure(() => env);

  const name = `e2eheard${Date.now()}`;
  const app = fileMountHolders(() => env, { appName: name, file: 'unused', syncMs: SYNC_MS });
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const sum = (node) => app.sh(node, `sha256sum ${app.volume}/${SAVE} 2>/dev/null | cut -d" " -f1`);
  // Files on the replica's volume that an index could list: not a pull's temporary file, syncthing's marker or its ignore lines.
  const filesHeld = () => app.sh(REPLICA, `find ${app.volume} -type f ! -name ".syncthing.*" ! -path "${app.volume}/.stfolder/*" ! -path "${app.volume}/.stignore" | tr "\\n" " "`);
  // The temporary files of pulls under way on the replica's volume.
  const pulling = () => app.sh(REPLICA, `find ${app.volume} -type f -name ".syncthing.*" | wc -l`);
  const since = (event, matches) => client(REPLICA).getEventBuffer().filter((e) => e.id > mark && e.event === event && matches(e.data ?? {}));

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
    await Promise.all([FIRST, REPLICA].map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    hearsAgain = hearsADeviceAgain(await getDaemonVersion(client(REPLICA)));
    await resetFdm();
    await pushBusybox(name, 'v1', 'busybox');
    const built = await buildSeedableSyncthingApp({ name, mode: 'r', instances: 2 });
    await installOnNodes(env, built, [FIRST]);
    await waitForUp(client(FIRST), name, `${name} runs on its first holder`, { timeout: SYNC_MS, interval: 3000 });
    await installOnNodes(env, built, [REPLICA]);
    await waitForUp(client(REPLICA), name, `${name} runs on the replica`, { timeout: SYNC_MS, interval: 3000 });
    await waitFor(async () => (await Promise.all([FIRST, REPLICA].map(async (node) => (await getFolderConfig(client(node), app.folderId))?.type)))
      .every((type) => type === 'sendreceive'), { timeout: SYNC_MS, interval: 2000, label: 'both holders\' folders send' });

    await setReceiveLimit(client(REPLICA), SLOW_KIB_PER_SECOND);
    await app.sh(FIRST, `head -c ${SAVE_BYTES} /dev/urandom > ${app.volume}/${SAVE}`);
    await scanFolder(client(FIRST), app.folderId);
    await waitFor(async () => {
      const status = await getFolderStatus(client(REPLICA), app.folderId);
      return status.globalBytes >= SAVE_BYTES && status.needFiles >= 1 && status.localFiles === 0 && (await pulling()) !== '0';
    }, { timeout: SYNC_MS, interval: 1000, label: 'the replica holds the first holder\'s list and is pulling the save' });

    const { container } = client(REPLICA);
    mark = client(REPLICA).getLastEventId();
    await crashFluxos(container, { hold: true });
    const own = await getFolderStatus(client(REPLICA), app.folderId);
    expect(own.localFiles, 'fixture: files the replica\'s own index lists').to.equal(0);
    expect(own.localDeleted, 'fixture: deletions the replica\'s own index lists').to.equal(0);
    expect(own.receiveOnlyChangedFiles + own.receiveOnlyChangedDirectories + own.receiveOnlyChangedSymlinks + own.receiveOnlyChangedDeletes,
      'fixture: changes of its own the replica\'s index lists').to.equal(0);
    expect(own.needFiles, 'fixture: files of the first holder\'s list the replica still needs').to.equal(1);
    await stopDaemon(client(REPLICA));
    await app.sh(REPLICA, `docker stop -t 1 ${app.container}`);
    expect(await isAppContainerRunning(container, name), 'fixture: the replica\'s container is stopped').to.equal(false);
    expect(await filesHeld(), 'fixture: files on the replica\'s volume').to.equal('');
    await startDaemon(client(REPLICA), { paused: true });
    expect((await getFolderConfig(client(REPLICA), app.folderId))?.paused, 'fixture: the folder is paused as syncthing comes back').to.equal(true);
    await setReceiveLimit(client(REPLICA), 0);
    await releaseFluxos(container);
  });

  afterTeardown(async function () {
    if (env) await releaseFluxos(client(REPLICA).container).catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('is decided on its own index, which lists nothing, and its data is released', async function () {
    this.timeout(2 * SYNC_MS);
    await waitFor(async () => (await client(REPLICA).getDecisionCount('syncthing:ownIndexRead', app.folderId, 'listsNothing')) >= 1, {
      timeout: SYNC_MS, interval: 1000, label: 'the replica\'s own index is read as listing nothing',
    });
    expect(await volumes.outcome(app, REPLICA, 'nothingListed'), 'releases for an index that lists nothing').to.equal(1);
    expect(await client(REPLICA).getDecisionCount('syncthing:ownIndexRead', app.folderId, 'listsData'), 'reads that listed data').to.equal(0);
  });

  it('has the save its first holder had all along', async function () {
    this.timeout(3 * SYNC_MS);
    const whole = await sum(FIRST);
    expect(whole, 'canary: the first holder\'s save has a sum').to.have.lengthOf(64);
    await waitFor(async () => (await sum(REPLICA)) === whole, {
      timeout: 2 * SYNC_MS,
      interval: 3000,
      label: 'the replica holds the save',
    });
    const status = await getFolderStatus(client(REPLICA), app.folderId);
    expect({ needFiles: status.needFiles, globalBytes: status.globalBytes >= SAVE_BYTES }, 'the replica\'s index of the folder').to.deep.equal({ needFiles: 0, globalBytes: true });
    expect(await sum(FIRST), 'the first holder\'s save, unchanged').to.equal(whole);
  });

  it('came back sending, by the route its syncthing needs', async function () {
    const putAnew = since('syncthing:folderPutAnew', (d) => d.folder === app.folderId).length;
    expect(putAnew, `folders put anew on a syncthing that ${hearsAgain ? 'hears' : 'does not hear'} a device's whole list again`).to.equal(hearsAgain ? 0 : 1);
    expect(since('syncthing:ownIndexDropped', (d) => d.folder === app.folderId).length, 'indexes dropped').to.equal(0);
    await waitFor(async () => (await getFolderConfig(client(REPLICA), app.folderId))?.type === 'sendreceive', { timeout: SYNC_MS, interval: 2000, label: 'the replica\'s folder sends again' });
  });

  it('runs its component once it holds the save', async function () {
    this.timeout(2 * SYNC_MS);
    await waitForUp(client(REPLICA), name, `${name} runs on the replica`, { timeout: SYNC_MS, interval: 3000 });
  });
});
