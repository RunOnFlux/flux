// weight: heavy
/*
 * A repaired copy stays held, stopped, until the file the repair left out is back on its volume:
 * a holder that goes away after the copy has asked for the file leaves it waiting, with what its
 * app last wrote kept.
 *
 * Two nodes hold an s: app on real syncthing, each with two files. On one of them the app rewrites
 * a file and writes two more, none of it read by syncthing; its volume goes, and the check FluxOS
 * makes by itself (e2fsck -p) leaves out one file the other holder has. The copy holds its app's
 * files back and reverts, which makes the missing file one its folder needs and no longer a change
 * of its own. The other holder is cut off at that moment, held at the step before the revert is
 * sent, so the file cannot come: the copy needs a file and has nothing left to revert.
 *
 * In the last case the other holder stays and the copy's own volume takes no file. The copy is
 * nudged as any copy that makes no progress is, past the point where another would be removed or
 * handed over: its folder never sends while a file the repair left out is missing.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { dbClient } from '../framework/db-client.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { isAppContainerRunning } from '../framework/container.js';
import { waitFor, waitForUp, waitForDown } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, holdsEveryFile, scanFolder, stopWatching, dropConnections, getConnectedDevices, getDeviceId, getFolderStatus, getDaemonEvents, lastDaemonEventId,
} from '../framework/syncthing-real.js';
import {
  hideFolderVolume, showFolderVolume, damageHiddenVolume, fixEntries,
} from '../framework/volume-fixture.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { lostVolumes } from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // its volume is damaged
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const REPAIRED = 'volumeRepaired';
const HANDING_OVER = 'handingOver';
const COUNTER = 'syncthing:volumeRepaired';
const BEFORE_REVERT = 'syncthing:beforeHeldRevert';
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
const LOST_FILE = 'appdata/players.sav';
// Locations outlive the time the other holder is cut off: one that lapses takes its device out of the folder.
const LOCATION_TTL_S = 30 * 60;
const PASSES = 3;
// A removal is due at the third nudge at the latest (two nudges made, and 30 s of them): a fourth
// nudge is a copy nudged on past it.
const NUDGES_PAST_REMOVAL = 4;

describe('a repaired copy whose missing file has not come back', function () {
  let env;
  let cut = false;
  let letTakeFiles = null;
  dumpLogsOnFailure(() => env);

  const name = `e2ewait${Date.now()}`;
  const client = (node) => env.clients[node];
  const a = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
  const strays = strayEntries(() => env, a, SYNC_MS);
  const volumes = lostVolumes(() => env, SYNC_MS);
  // What the other holder has, and what every holder is to have once the copy is whole.
  let had = { 'appdata/world.sav': 'world-0', [LOST_FILE]: 'players-0' };
  let files = {
    'appdata/world.sav': 'world-1', [LOST_FILE]: 'players-0', 'appdata/last.sav': 'last-1', 'appdata/made/new.sav': 'new-1',
  };
  const holds = async (node, of = files) => Object.fromEntries(
    await Promise.all(Object.keys(of).map(async (file) => [file, await a.read(node, file)])),
  );
  // Whatever the other holder had, it has: its own version, or the one the repaired copy sent.
  const until = (condition, label, timeout = SYNC_MS) => waitFor(async () => {
    const now = await holds(OTHER, had);
    Object.keys(had).forEach((file) => expect([had[file], files[file]], `${file} on the other holder`).to.include(now[file]));
    return condition();
  }, { timeout, interval: 1000, label });
  const stored = () => dbClient(HOLDER + 1).dataHold(a.identifier);
  const up = () => isAppContainerRunning(client(HOLDER).container, name);
  const counted = (which) => client(HOLDER).getDecisionCount(COUNTER, a.folderId, which);
  const heldBack = async () => (await a.ignores(HOLDER)).filter((line) => line.includes('.sav'));
  let mark;
  let otherDevice;
  // A nudge pauses and resumes every device of the folder: the other holder's pauses are the nudges.
  const nudgesSince = async (daemonMark) => (await getDaemonEvents(client(HOLDER), { since: daemonMark, events: ['DevicePaused'] }))
    .filter((e) => e.data?.device === otherDevice).length;

  // The volume goes with the app stopped, and its filesystem is damaged so that the repair leaves out one file.
  async function goesAndIsDamaged() {
    await hideFolderVolume(client(HOLDER).container, a.folderId);
    await strays.types([HOLDER], ['receiveonly'], 'its folder receives while its volume is away');
    await waitForDown(client(HOLDER), name, 'the app is stopped', { timeout: 120000 });
    await damageHiddenVolume(client(HOLDER).container, a.folderId, [LOST_FILE]);
  }

  // Both holders have everything, and the copy runs and sends as before.
  async function whole() {
    await until(async () => (await stored()) === false, 'nothing holds its data any more', 2 * SYNC_MS);
    await until(() => up(), 'its component runs again');
    await strays.types([HOLDER], ['sendreceive'], 'its folder sends again');
    expect(await holds(HOLDER), 'what the repaired copy has').to.deep.equal(files);
    await scanFolder(client(HOLDER), a.folderId);
    await waitFor(async () => {
      const now = await holds(OTHER);
      return Object.entries(files).every(([file, content]) => now[file] === content);
    }, { timeout: SYNC_MS, interval: 2000, label: 'the other holder has everything, the app\'s last writes among it' });
    expect(await a.sh(HOLDER, `find ${a.volume} -name "*sync-conflict*" | wc -l`), 'conflict copies').to.equal('0');
  }

  before(async function () {
    this.timeout(1200000);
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
    await pushBusybox(name, 'v1');
    const built = await buildSeedableSyncthingApp({
      name, mode: 's', instances: HOLDERS.length, extraMounts: [FILE_MOUNT],
    });
    await installOnNodes(env, built, [HOLDER]);
    await waitForUp(client(HOLDER), name, 'the app runs on its first holder', { timeout: SYNC_MS, interval: 3000 });
    await installOnNodes(env, built, [OTHER]);
    await strays.types(HOLDERS, ['sendreceive', 'sendreceive'], 'both folders send');
    await a.inApp(HOLDER, 'sh -c "echo world-0 > /appdata/world.sav; echo players-0 > /appdata/players.sav"');
    await scanFolder(client(HOLDER), a.folderId);
    await a.arrives(OTHER, 'appdata/world.sav', 'world-0', 'its world');
    await a.arrives(OTHER, LOST_FILE, 'players-0', 'its players');
    await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 2), { timeout: SYNC_MS, interval: 2000, label: 'the other holder\'s index lists both' });
    otherDevice = await getDeviceId(client(OTHER));
  });

  // A case that fails leaves no step held and no directory fixed for the next.
  afterEach(async function () {
    this.timeout(120000);
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
    if (letTakeFiles) {
      await letTakeFiles().catch(() => {});
      letTakeFiles = null;
    }
  });

  afterTeardown(async function () {
    if (cut) await env?.healPartition([HOLDER], [OTHER]).catch(() => {});
    await env?.teardown();
  });

  it('stays held and stopped, its app\'s last writes kept, while the file it reverted for cannot come', async function () {
    this.timeout(6 * SYNC_MS);
    // The app's last writes, unread by syncthing; then its volume goes and is damaged.
    await stopWatching(client(HOLDER), a.folderId);
    await a.inApp(HOLDER, 'sh -c "echo world-1 > /appdata/world.sav; echo last-1 > /appdata/last.sav"');
    await a.inApp(HOLDER, 'mkdir -p /appdata/made');
    await a.inApp(HOLDER, 'sh -c "echo new-1 > /appdata/made/new.sav"');
    await goesAndIsDamaged();

    mark = client(HOLDER).getLastEventId();
    await client(HOLDER).holdCheckpoint(BEFORE_REVERT, a.folderId);
    await showFolderVolume(client(HOLDER).container, a.folderId);
    await client(HOLDER).waitForEvent('checkpoint:held', (data) => data?.name === BEFORE_REVERT, 2 * SYNC_MS, { afterId: mark });
    const events = client(HOLDER).getEventBuffer().filter((e) => e.id > mark);
    expect(events.some((e) => e.event === 'volume:repaired' && e.data?.identifier === a.folderId), 'canary: FluxOS repaired the volume').to.equal(true);
    expect(events.some((e) => e.event === 'dataHold:set' && e.data?.identifier === a.identifier && e.data.reason === REPAIRED), 'held since its repair').to.equal(true);
    expect((await heldBack()).length, 'fixture: its app\'s files are held back from the revert').to.be.at.least(1);

    // The other holder goes before the revert is sent: the file is asked for and cannot come.
    await env.partitionGroups([HOLDER], [OTHER]);
    cut = true;
    await dropConnections(client(HOLDER), [client(OTHER)]);
    const peer = await getDeviceId(client(OTHER));
    await waitFor(async () => !(await getConnectedDevices(client(HOLDER))).includes(peer), {
      timeout: 60000, interval: 1000, label: 'the holders\' syncthing are no longer connected',
    });
    await client(HOLDER).releaseCheckpoint(BEFORE_REVERT, a.folderId);

    await until(() => strays.reverts(HOLDER, mark).length >= 1, 'the missing file is taken back by a revert');
    await until(async () => (await heldBack()).length === 0, 'its app\'s files are let back');
    const from = await counted('held');
    await until(async () => (await counted('held')) >= from + PASSES || (await stored()) !== REPAIRED, 'passes of the heal since its files were let back, or the hold released');

    const status = await getFolderStatus(client(HOLDER), a.folderId);
    expect({ state: status.state, needFiles: status.needFiles, ownDeletes: status.receiveOnlyChangedDeletes }, 'fixture: the folder is idle, needs the file, and counts no deletion of its own')
      .to.deep.equal({ state: 'idle', needFiles: 1, ownDeletes: 0 });
    expect(await stored(), 'the hold as the node has it stored').to.equal(REPAIRED);
    expect(await volumes.folderType(a, HOLDER), 'its folder').to.equal('receiveonly');
    expect(await up(), 'its component runs').to.equal(false);
    expect(await holds(HOLDER), 'what the copy has').to.deep.equal({ ...files, [LOST_FILE]: '' });
    expect(await counted('healed'), 'releases of the hold').to.equal(0);
  });

  it('is made whole, and runs and sends again, once the other holder is back', async function () {
    this.timeout(6 * SYNC_MS);
    await env.healPartition([HOLDER], [OTHER]);
    cut = false;
    const peer = await getDeviceId(client(OTHER));
    await waitFor(async () => (await getConnectedDevices(client(HOLDER))).includes(peer), {
      timeout: SYNC_MS, interval: 2000, label: 'the holders\' syncthing are connected again',
    });
    await whole();
    expect(strays.reverts(HOLDER, mark).length, 'reverts since the volume came back').to.equal(1);
  });

  it('is nudged, and neither removed nor handed over, while its volume takes no file; and is made whole once it does', async function () {
    this.timeout(8 * SYNC_MS);
    had = { ...files };
    await stopWatching(client(HOLDER), a.folderId);
    await a.inApp(HOLDER, 'sh -c "echo world-2 > /appdata/world.sav; echo last-2 > /appdata/last.sav"');
    files = { ...files, 'appdata/world.sav': 'world-2', 'appdata/last.sav': 'last-2' };
    await goesAndIsDamaged();

    await volumes.holdMonitor(HOLDER);
    mark = client(HOLDER).getLastEventId();
    const daemonMark = await lastDaemonEventId(client(HOLDER));
    await showFolderVolume(client(HOLDER).container, a.folderId);
    await until(async () => (await a.sh(HOLDER, `mountpoint -q ${a.volume} && echo mounted`)) === 'mounted', 'its volume is mounted again');
    const since = () => client(HOLDER).getEventBuffer().filter((e) => e.id > mark && e.event === 'dataHold:set' && e.data?.identifier === a.identifier);
    expect(since().some((e) => e.data.reason === REPAIRED), 'held since its repair').to.equal(true);
    letTakeFiles = await fixEntries(client(HOLDER).container, `${a.volume}/appdata`);
    await volumes.letOn(HOLDER);

    await until(() => strays.reverts(HOLDER, mark).length >= 1, 'the missing file is taken back by a revert');
    await until(
      async () => (await nudgesSince(daemonMark)) >= NUDGES_PAST_REMOVAL || since().some((e) => e.data.reason === HANDING_OVER),
      'the copy is nudged past the point where a removal would be due, or is handed over',
      2 * SYNC_MS,
    );
    expect(since().map((e) => e.data.reason), 'holds set since the volume came back').to.not.include(HANDING_OVER);
    expect(await stored(), 'the hold as the node has it stored').to.equal(REPAIRED);
    expect((await client(HOLDER).installedApps()).data.some((installed) => installed.name === name), 'the app is installed on the node').to.equal(true);
    expect(await volumes.folderType(a, HOLDER), 'its folder').to.equal('receiveonly');
    expect(await up(), 'its component runs').to.equal(false);
    expect(await holds(HOLDER), 'what the copy has').to.deep.equal({ ...files, [LOST_FILE]: '' });

    await letTakeFiles();
    letTakeFiles = null;
    await whole();
  });
});
