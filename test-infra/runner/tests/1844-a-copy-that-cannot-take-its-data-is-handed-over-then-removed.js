// weight: heavy
/*
 * A copy that cannot take its data, and holds a file of its app's that no other holder
 * has, is handed over: its folder sends with its app kept stopped, the file reaches the
 * other holder, and the app is then removed from the node. The other holder's newer
 * files are never replaced by this copy's older ones.
 *
 * Two nodes hold an `s:` app with a 48 MB save on a 1 GB volume, on real syncthing. On
 * one of them the app writes a file syncthing has not read, the volume's backup folder
 * is filled until 16 MB are free, and the volume's image stops mounting, with FluxOS
 * down and the app stopped. FluxOS comes back, finds the mount unsafe and makes the
 * folder receive. The other holder's app rewrites the save meanwhile. The image mounts
 * again: the copy holds its data, is behind by the save, and cannot pull it, as
 * syncthing writes the new save beside the old before swapping them and 16 MB is no
 * room for 48. That is the state the cases are about, asserted as its own precondition:
 * the folder receives, needs a file, counts a file of its own, and its app is stopped.
 *
 * The first case stops at the moment the hand-over is stored, takes the node down,
 * empties the volume and brings syncthing back paused: a folder that would send under
 * the hand-over is looked at before it is unpaused, held for its lost volume, and filled
 * again; the other holder loses nothing. The second runs the hand-over to its end.
 *
 * The monitor is stepped one pass at a time up to the hand-over, so the moment it is
 * stored is met and not raced. A green run does not show a hand-over between two copies
 * that both hold changes the other cannot take.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import {
  isAppContainerRunning, crashFluxos, releaseFluxos, stopAppContainer,
} from '../framework/container.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getDeviceId, getFolderConfig, getFolderStatus, getDaemonEvents, lastDaemonEventId, holdsValidVersion,
  scanFolder, stopDaemon, startDaemon, stopWatching,
} from '../framework/syncthing-real.js';
import { breakFolderVolume, restoreFolderVolume } from '../framework/volume-fixture.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { lostVolumes, LOST } from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // cannot take its data
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const HANDING_OVER = 'handingOver';
const MOUNT_SAFETY = 'mount safety block';
const SAVE = 'appdata/world.sav';
const SAVE_MB = 48;
// What the volume is left with: less than a save, more than the app's own file.
const ROOM_MB = 16;
// The removal is due at the third nudge at the latest (two nudges made, and 30 s of
// them): a fourth nudge is a copy nudged on past it.
const NUDGES_PAST_REMOVAL = 4;

describe('a copy that cannot take its data', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const name = `e2ehandover${Date.now()}`;
  const client = (node) => env.clients[node];
  const a = fileMountHolders(() => env, { appName: name, file: 'unused', syncMs: SYNC_MS });
  const strays = strayEntries(() => env, a, SYNC_MS);
  const volumes = lostVolumes(() => env, SYNC_MS);

  const sum = (node, relative) => a.sh(node, `md5sum ${a.volume}/${relative} 2>/dev/null | cut -c1-32`);
  const saves = async (node) => {
    await a.sh(node, `dd if=/dev/urandom of=${a.volume}/${SAVE} bs=1M count=${SAVE_MB} status=none`);
    await scanFolder(client(node), a.folderId);
    return sum(node, SAVE);
  };
  const since = (node, mark, event, matches = () => true) => client(node).getEventBuffer()
    .filter((e) => e.id > mark && e.event === event && e.data?.identifier === a.identifier && matches(e.data));
  const held = (mark, reason) => since(HOLDER, mark, 'dataHold:set', (d) => d.reason === reason).length > 0;
  const up = (node) => isAppContainerRunning(client(node).container, name);
  // A nudge pauses and resumes every device of the folder, the node's own among them:
  // the other holder's pauses are the nudges.
  let otherDevice = '';
  const nudgesSince = async (daemonMark) => (await getDaemonEvents(client(HOLDER), { since: daemonMark, events: ['DevicePaused'] }))
    .filter((e) => e.data?.device === otherDevice).length;

  // What the other holder has, checked through every wait: the save its app last wrote.
  let newest = '';
  const keeps = async () => expect(await sum(OTHER, SAVE), 'the save on the other holder').to.equal(newest);
  const until = (condition, label, timeout = SYNC_MS) => waitFor(async () => {
    await keeps();
    return condition();
  }, { timeout, interval: 1000, label });

  /**
   * Leaves the holder's copy back from an unsafe mount, behind by the save and unable to
   * pull it, with `own` written by its app and unread by syncthing, and the monitor held
   * before its next pass.
   * @returns {Promise<{mark: number, daemonMark: number}>} The node's and its daemon's
   *   last event ids before the volume came back.
   */
  async function comesBackBehind(own) {
    const { container } = client(HOLDER);
    await crashFluxos(container, { hold: true });
    // With FluxOS down nothing rewrites the folder, so the watch stays off.
    await stopWatching(client(HOLDER), a.folderId);
    await a.inApp(HOLDER, `sh -c "echo ${own} > /appdata/${own}.txt"`);
    expect(await holdsValidVersion(client(HOLDER), a.folderId, `appdata/${own}.txt`), 'fixture: syncthing has read the app\'s last file').to.equal(false);
    const stop = await stopAppContainer(container, name, name);
    expect(stop.exitCode, `fixture: stopping the app: ${stop.output}`).to.equal(0);
    await a.sh(HOLDER, `mkdir -p ${a.volume}/backup && rm -f ${a.volume}/backup/archive.fill && fallocate -l $(( $(df --output=avail -B1M ${a.volume} | tail -1) - ${ROOM_MB} ))M ${a.volume}/backup/archive.fill`);
    expect(Number(await a.sh(HOLDER, `df --output=avail -B1M ${a.volume} | tail -1`)), 'fixture: MB free on the volume').to.be.within(ROOM_MB - 2, ROOM_MB + 2);
    await breakFolderVolume(container, a.folderId);

    const mark = client(HOLDER).getLastEventId();
    await releaseFluxos(container);
    await client(HOLDER).waitForEvent(
      'reconciler:desiredChanged',
      (d) => d.identifier === a.identifier && d.state === 'stopped' && String(d.reason).startsWith(MOUNT_SAFETY),
      SYNC_MS,
      { afterId: mark },
    );
    await strays.types([HOLDER], ['receiveonly'], 'the copy over the unsafe mount receives');
    newest = await saves(OTHER);

    await volumes.holdMonitor(HOLDER);
    const daemonMark = await lastDaemonEventId(client(HOLDER));
    await restoreFolderVolume(container, a.folderId);
    // The copy is back and behind: one pass at a time until syncthing counts it so.
    await waitFor(async () => {
      await keeps();
      await volumes.onePass(HOLDER);
      await scanFolder(client(HOLDER), a.folderId).catch(() => {});
      const status = await getFolderStatus(client(HOLDER), a.folderId);
      return status.needFiles >= 1 && status.receiveOnlyChangedFiles >= 1 && status.pullErrors >= 1;
    }, { timeout: SYNC_MS, interval: 2000, label: 'fixture: the copy is behind by the save, cannot pull it, and counts a file of its own' });
    expect(await volumes.folderType(a, HOLDER), 'fixture: the folder of the copy that is behind').to.equal('receiveonly');
    expect(await up(HOLDER), 'fixture: the app runs on the copy that is behind').to.equal(false);
    expect(await sum(HOLDER, SAVE), 'fixture: the copy holds the newer save').to.not.equal(newest);
    expect(await a.read(OTHER, `appdata/${own}.txt`), 'fixture: the other holder has the app\'s last file').to.equal('');
    expect(held(mark, HANDING_OVER), 'fixture: handed over before it was shown stuck').to.equal(false);
    return { mark, daemonMark };
  }

  /** Steps the monitor until the copy is handed over, or it has been nudged past the point its removal was due. */
  async function untilHandedOverOrNudgedOn({ mark, daemonMark }) {
    await waitFor(async () => {
      await keeps();
      await volumes.onePass(HOLDER);
      return held(mark, HANDING_OVER) || (await nudgesSince(daemonMark)) >= NUDGES_PAST_REMOVAL;
    }, { timeout: SYNC_MS, interval: 2000, label: 'the copy is handed over, or nudged on past the point its removal was due' });
    expect(held(mark, HANDING_OVER), 'the copy that cannot take its data and holds a file of its app\'s is handed over').to.equal(true);
  }

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    await pushBusybox(name, 'v1', 'busybox');
    const built = await buildSeedableSyncthingApp({ name, mode: 's', instances: HOLDERS.length });
    await installOnNodes(env, built, [HOLDER]);
    await waitForUp(client(HOLDER), name, 'the app runs on its first holder', { timeout: SYNC_MS, interval: 3000 });
    await installOnNodes(env, built, [OTHER]);
    await waitForUp(client(OTHER), name, 'the app runs on its second holder', { timeout: SYNC_MS, interval: 3000 });
    await strays.types(HOLDERS, ['sendreceive', 'sendreceive'], 'its folders send');
    otherDevice = await getDeviceId(client(OTHER));
    newest = await saves(HOLDER);
    await waitFor(async () => (await sum(OTHER, SAVE)) === newest, { timeout: SYNC_MS, interval: 2000, label: 'the save is on both holders' });
  });

  // A case that fails leaves no monitor held for the next.
  afterEach(async function () {
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('whose node goes down as it is handed over, and comes back with its volume emptied, sends none of that loss and is filled again', async function () {
    this.timeout(6 * SYNC_MS);
    const marks = await comesBackBehind('first');
    await untilHandedOverOrNudgedOn(marks);
    // Stored, and the monitor held before the pass that would make the folder send.
    expect(await volumes.folderType(a, HOLDER), 'fixture: the folder, with the hand-over stored and no pass since').to.equal('receiveonly');

    const { container } = client(HOLDER);
    await crashFluxos(container, { hold: true });
    await stopDaemon(client(HOLDER));
    await a.sh(HOLDER, `find ${a.volume}/appdata -mindepth 1 -delete`);
    expect(await a.sh(HOLDER, `mountpoint -q ${a.volume} && find ${a.volume}/appdata -mindepth 1 | wc -l`), 'fixture: entries left on the mounted volume').to.equal('0');
    await startDaemon(client(HOLDER), { paused: true });
    expect((await getFolderConfig(client(HOLDER), a.folderId)).paused, 'fixture: the folder is paused as syncthing comes back').to.equal(true);
    const mark = client(HOLDER).getLastEventId();
    await releaseFluxos(container);

    await until(() => held(mark, LOST), 'the emptied volume is found so, under the hand-over');
    await until(async () => (await sum(HOLDER, SAVE)) === newest, 'the newer save is on the copy that lost its data', 2 * SYNC_MS);
    await until(() => since(HOLDER, mark, 'dataHold:released').length > 0, 'its data is no longer held');
    await waitForUp(client(HOLDER), name, 'its app runs again', { timeout: SYNC_MS, interval: 3000 });
    await strays.types([HOLDER], ['sendreceive'], 'its folder sends again');
    await Promise.all(HOLDERS.map((node) => scanFolder(client(node), a.folderId)));
    await until(async () => (await volumes.state(a, OTHER)) === 'idle' && (await volumes.state(a, HOLDER)) === 'idle', 'both folders are idle after a scan of each');
    await keeps();
    expect(since(HOLDER, mark, 'dataHold:set').map((e) => e.data.reason), 'what its data was held for after the node came back').to.deep.equal([LOST]);
  });

  it('is handed over: its app\'s file reaches the other holder with its app stopped, and the app is then removed from the node', async function () {
    this.timeout(6 * SYNC_MS);
    const marks = await comesBackBehind('second');
    await untilHandedOverOrNudgedOn(marks);
    const handedAt = client(HOLDER).getLastEventId();
    await volumes.letOn(HOLDER);

    await a.arrives(OTHER, 'appdata/second.txt', 'second', 'the file only the copy held');
    await keeps();
    await client(HOLDER).waitForEvent('app:removed', (d) => d?.name === name, SYNC_MS, { afterId: marks.mark });

    expect(since(HOLDER, marks.mark, 'reconciler:actuated', (d) => d.action === 'started'), 'starts of its app on the node while it was behind').to.deep.equal([]);
    expect(since(HOLDER, handedAt, 'dataHold:set').map((e) => e.data.reason), 'another hold taking the hand-over over').to.deep.equal([]);
    expect(await client(HOLDER).getDecisionCount('syncthing:handingOver', a.folderId, 'handedOver'), 'hand-overs ended by a holder that needs nothing more').to.equal(1);
    expect(await client(HOLDER).getDecisionCount('syncthing:handingOver', a.folderId, 'caughtUp'), 'hand-overs ended by the copy catching up').to.equal(0);
    await waitFor(async () => !(await up(HOLDER)) && (await a.sh(HOLDER, `docker ps -a --format "{{.Names}}" | grep -c "^${a.container}$"; true`)) === '0', {
      timeout: SYNC_MS, interval: 2000, label: 'its container is gone from the node',
    });
    await scanFolder(client(OTHER), a.folderId);
    await keeps();
    expect(await a.read(OTHER, 'appdata/second.txt'), 'the file only the copy held, on the other holder').to.equal('second');
    expect(await up(OTHER), 'the app on the other holder').to.equal(true);
  });
});
