// weight: heavy
/*
 * A volume that comes back without its data is found so before syncthing can see it: its copy is
 * filled again from the other holder, which loses nothing.
 *
 * Two nodes hold an s:, an r: and a g: app on real syncthing, each with two files, and an app
 * without data. The volume of one of them goes; the node, which cannot tell why, stops its
 * component and pauses the folder, set to receive: paused, it is a source of its files to nobody.
 * While it is away the volume loses everything the app put on it, and it comes back
 *   - with syncthing's marker, as a repair that lost the app's directory leaves it. The monitor is
 *     held from before the volume is back, so what is there once the volume is mounted in place is
 *     the doing of the look made before it: the hold stored, and the folder still paused with its
 *     own index unread. A node's start waits for that look, which brings no folder back. Let on,
 *     the monitor's next pass reads the folder's own index while it is shared with no holder and
 *     halted, and brings it back as a receiver without that index, which listed the data. Syncthing
 *     then takes every file back by itself;
 *   - without the marker, which decides nothing;
 *   - with syncthing down. What its folder is cannot be told, and the volume is not mounted until
 *     syncthing answers. One that holds its data is mounted meanwhile;
 *   - with the other holder cut off. The copy stays held, receiving and stopped, until it is back;
 *   - while the node cannot store what it found. A finding kept in memory alone would be lost at a
 *     FluxOS start, so the volume is not mounted until it is stored.
 * An app without data is held until its own index is read: it lists nothing, so the hold is
 * released, the index kept, and the folder sends as it did. Under a
 * container that runs it is left alone: unmounted and mounted again between two passes of the
 * monitor, its folder is neither paused nor held, as that container has had the volume all along.
 * A g: primary whose volume goes stands down for the other holder within a second or two, which
 * can be before the monitor has looked: the stand-down pauses the folder itself.
 * What a held copy does beyond that, whatever found its volume so, is suite 1843's.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { dbClient } from '../framework/db-client.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { isAppContainerRunning } from '../framework/container.js';
import {
  waitFor, waitForUp, waitForDown, waitForReconcileActuated,
} from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolderConfig, getFolderStatus, holdsEveryFile, scanFolder, stopDaemon, startDaemon, dropConnections, getConnectedDevices, getDeviceId,
  indexReadMarkerName,
} from '../framework/syncthing-real.js';
import { hideFolderVolume, showFolderVolume, emptyHiddenVolume } from '../framework/volume-fixture.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { lostVolumes, LOST } from '../framework/lost-volume.js';
import { failCommands } from '../framework/mongo-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const BEFORE_OWN_INDEX_READ = 'syncthing:beforeOwnIndexRead';
const HOLDER = 1; // its volume goes
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
// Locations outlive the time the component is stopped, as they do in production.
const LOCATION_TTL_S = 30 * 60;
const NOT_ESTABLISHED = 'volume_data_not_established';
const PASSES = 3;

describe('a volume that comes back without its data', function () {
  let env;
  let cut = false;
  let down = false;
  let unstored = null;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const app = (tag, mode, files) => {
    const name = `e2eback${tag}${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
    // `files` is what every holder is to have, by path: a case that has the other holder save adds to it.
    return {
      mode, name, files, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const saves = () => ({ 'appdata/world.sav': 'world-1', 'appdata/players.sav': 'players-1' });
  const shared = app('s', 's', saves());
  const running = app('r', 'r', saves());
  const elected = app('g', 'g', saves());
  const bare = app('bare', 's', {});
  const APPS = [shared, running, elected, bare];
  // A g: app's other holder is a standby, whose app does not run and saves nothing.
  const otherRuns = (a) => a.mode !== 'g';

  const holds = async (a, node, files = a.files) => Object.fromEntries(
    await Promise.all(Object.keys(files).map(async (file) => [file, await a.read(node, file)])),
  );
  const keeps = async (a) => expect(await holds(a, OTHER), `${a.name}: what the other holder has`).to.deep.equal(a.files);
  const until = (a, condition, label, timeout = SYNC_MS) => waitFor(async () => {
    await keeps(a);
    return condition();
  }, { timeout, interval: 1000, label: `${a.name}: ${label}` });
  const mounted = async (a) => (await a.sh(HOLDER, `mountpoint -q ${a.volume} && echo mounted`)) === 'mounted';
  const stored = (a) => dbClient(HOLDER + 1).dataHold(a.identifier);
  const up = (a) => isAppContainerRunning(client(HOLDER).container, a.name);

  // The other holder's app saves a file of its own, which its syncthing then lists.
  async function otherSaves(a, name) {
    await a.inApp(OTHER, `sh -c "echo ${name} > /appdata/${name}.sav"`);
    await scanFolder(client(OTHER), a.folderId);
    a.files = { ...a.files, [`appdata/${name}.sav`]: name };
  }

  const folder = (a) => getFolderConfig(client(HOLDER), a.folderId);
  const pausedReceiving = async (a) => {
    const { paused, type } = await folder(a);
    return { paused, type };
  };

  // The volume is away, the component stopped, the folder paused and set to receive.
  async function volumeGoes(a) {
    await hideFolderVolume(client(HOLDER).container, a.folderId);
    await waitFor(async () => (await folder(a)).paused === true, { timeout: 120000, interval: 1000, label: `${a.name}: its folder is paused while its volume is away` });
    expect(await pausedReceiving(a), `${a.name}: its folder while its volume is away`).to.deep.equal({ paused: true, type: 'receiveonly' });
    await waitForDown(client(HOLDER), a.name, 'the app is stopped', { timeout: 120000 });
  }

  // As volumeGoes, with everything the app put on the volume lost, and a save of the other holder's it has not got.
  async function volumeGoesAndLosesItsData(a, { marker, save }) {
    await volumeGoes(a);
    if (otherRuns(a)) await otherSaves(a, save);
    await emptyHiddenVolume(client(HOLDER).container, a.folderId, { marker });
  }

  // What the directory the volume is mounted on holds, read beside the mount: the filesystem that holds it is
  // bound a second time, without the mounts on it, and `then` runs on the directory as it is found there.
  const underTheMount = (a, then) => a.sh(HOLDER, `V=${a.volume}; T=$(findmnt -n -o TARGET --target $(dirname $V)); mkdir -p /run/under && mount --bind $T /run/under && D=/run/under/\${V#$T} && ${then}; umount /run/under`);

  const ownIndexDrops = (a, mark) => client(HOLDER).getEventBuffer()
    .filter((e) => e.id > mark && e.event === 'syncthing:ownIndexDropped' && e.data?.folder === a.folderId).length;
  const ownIndexReads = async (a) => (await Promise.all(['listsData', 'listsNothing', 'unread']
    .map((read) => client(HOLDER).getDecisionCount('syncthing:ownIndexRead', a.folderId, read)))).reduce((sum, count) => sum + count, 0);

  // What the look leaves once the volume is mounted in place, the monitor held: the loss stored, and the
  // folder paused with its own index unread. `readsBefore` is ownIndexReads before the volume came back.
  async function foundAndLeftPausedByTheLook(a, mark, readsBefore) {
    await waitForReconcileActuated(client(HOLDER), a.identifier, 'volumeMounted', SYNC_MS, { afterId: mark });
    expect(volumes.recorded(a, HOLDER, mark, true), `${a.name}: what is recorded of the volume once it is mounted, the monitor held`).to.equal(true);
    expect(await stored(a), `${a.name}: the hold as the node has it stored once the volume is mounted`).to.equal(LOST);
    expect(await pausedReceiving(a), `${a.name}: its folder once the volume is mounted, the monitor held`).to.deep.equal({ paused: true, type: 'receiveonly' });
    expect({ reads: (await ownIndexReads(a)) - readsBefore, drops: ownIndexDrops(a, mark) }, `${a.name}: its own index, the monitor held`).to.deep.equal({ reads: 0, drops: 0 });
    expect(await up(a), `${a.name}: its component runs, the monitor held`).to.equal(false);
  }

  // The monitor's next pass reads the folder's own index, which lists the data, and brings it back as a receiver without it.
  async function broughtBackByTheMonitor(a, mark) {
    await client(HOLDER).waitForEvent('syncthing:ownIndexDropped', (d) => d.folder === a.folderId, SYNC_MS, { afterId: mark });
    await until(a, async () => (await folder(a))?.paused === false, 'its folder is unpaused once the monitor has read its own index');
    expect((await folder(a)).type, `${a.name}: its folder once unpaused`).to.equal('receiveonly');
  }

  const comesBack = async (a) => {
    await showFolderVolume(client(HOLDER).container, a.folderId);
    await until(a, () => mounted(a), 'its volume is mounted again');
  };

  // Every file is on both holders, and the copy runs and sends as before.
  async function filledAgain(a) {
    await until(a, async () => Object.entries(await holds(a, HOLDER)).every(([file, content]) => content === a.files[file]), 'every file is back on the holder', 2 * SYNC_MS);
    await until(a, () => up(a), 'its component runs again');
    await a.strays.types([HOLDER], ['sendreceive'], `${a.name}: its folder sends again`);
    expect(await stored(a), `${a.name}: the hold as the node has it stored`).to.equal(false);
    await Promise.all(HOLDERS.map((node) => scanFolder(client(node), a.folderId)));
    await until(a, () => holdsEveryFile(client(OTHER), a.folderId, Object.keys(a.files).length), 'the other holder is in sync with a holder that sends');
  }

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
    await resetFdm();
    await Promise.all(APPS.map((a) => pushBusybox(a.name, 'v1')));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({
        name: a.name, mode: a.mode, instances: HOLDERS.length, extraMounts: [FILE_MOUNT],
      });
      if (a.mode === 'g') await electMaster(a.name, client(HOLDER).ip);
      await installOnNodes(env, built, [HOLDER]);
      await waitForUp(client(HOLDER), a.name, `${a.name} runs on its first holder`, { timeout: SYNC_MS, interval: 3000 });
      await installOnNodes(env, built, [OTHER]);
      await a.strays.types(HOLDERS, ['sendreceive', otherRuns(a) ? 'sendreceive' : 'receiveonly'], `${a.name}: its folders`);
      if (otherRuns(a)) await waitForUp(client(OTHER), a.name, `${a.name} runs on its second holder`, { timeout: SYNC_MS, interval: 3000 });
      const files = Object.entries(a.files);
      if (files.length) {
        await a.inApp(HOLDER, `sh -c "${files.map(([file, content]) => `echo ${content} > /${file}`).join('; ')}"`);
        await scanFolder(client(HOLDER), a.folderId);
        await waitFor(async () => (await holds(a, OTHER))['appdata/players.sav'] === 'players-1' && (await holds(a, OTHER))['appdata/world.sav'] === 'world-1', {
          timeout: SYNC_MS, interval: 2000, label: `${a.name}: its files reach the other holder`,
        });
        await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, files.length), {
          timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists them`,
        });
      }
      /* eslint-enable no-await-in-loop */
    }
  });

  // A case that fails leaves no monitor held, no daemon down, no holders cut off and no write failing for the next.
  afterEach(async function () {
    this.timeout(180000);
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
    if (down) {
      await startDaemon(client(HOLDER)).catch(() => {});
      down = false;
    }
    if (cut) {
      await env.healPartition([HOLDER], [OTHER]).catch(() => {});
      cut = false;
    }
    if (unstored) {
      await unstored().catch(() => {});
      unstored = null;
    }
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  [shared, running, elected].forEach((a) => {
    it(`${a.mode}: with syncthing's marker, is found so before it is mounted in place and left paused, then brought back by the monitor without its index and filled again`, async function () {
      this.timeout(8 * SYNC_MS);
      await volumeGoesAndLosesItsData(a, { marker: true, save: 'whileaway' });
      await volumes.holdMonitor(HOLDER);
      const mark = client(HOLDER).getLastEventId();
      const reads = await ownIndexReads(a);

      await comesBack(a);
      await foundAndLeftPausedByTheLook(a, mark, reads);
      if (otherRuns(a)) await otherSaves(a, 'onceback');

      await volumes.letOn(HOLDER);
      await broughtBackByTheMonitor(a, mark);
      await filledAgain(a);
    });
  });

  [shared, running, elected].forEach((a) => {
    it(`${a.mode}: without the marker, is found so before it is mounted in place and left paused too, then brought back by the monitor and filled again`, async function () {
      this.timeout(8 * SYNC_MS);
      await volumeGoesAndLosesItsData(a, { marker: false, save: 'nomarker' });
      await volumes.holdMonitor(HOLDER);
      const mark = client(HOLDER).getLastEventId();
      const reads = await ownIndexReads(a);

      await comesBack(a);
      await foundAndLeftPausedByTheLook(a, mark, reads);

      await volumes.letOn(HOLDER);
      await broughtBackByTheMonitor(a, mark);
      await filledAgain(a);
    });
  });

  it('s: has its own index read by the monitor while its folder is alone and halted, over a mountpoint that carries a marker of its own, and deletes nothing', async function () {
    this.timeout(8 * SYNC_MS);
    const a = shared;
    // FluxOS keeps the directory under a volume so that nothing can be made in it: a marker there would have
    // syncthing take the directory, its volume gone, for the folder emptied. The fixture below takes that away
    // to make one.
    expect(await underTheMount(a, '(mkdir $D/.stfolder 2>/dev/null && rmdir $D/.stfolder && echo made) || echo refused'),
      'a marker made in the directory under the volume, as FluxOS leaves it').to.equal('refused');
    await volumeGoesAndLosesItsData(a, { marker: true, save: 'baremarker' });
    // The directory the volume is mounted on carries syncthing's marker too.
    await a.sh(HOLDER, `! mountpoint -q ${a.volume} && mkdir ${a.volume}/.stfolder`);
    await volumes.holdMonitor(HOLDER);
    const mark = client(HOLDER).getLastEventId();
    const reads = await ownIndexReads(a);
    await client(HOLDER).holdCheckpoint(BEFORE_OWN_INDEX_READ, a.folderId);

    await comesBack(a);
    await foundAndLeftPausedByTheLook(a, mark, reads);
    expect(client(HOLDER).getEventBuffer().filter((e) => e.id > mark && e.event === 'checkpoint:held' && e.data?.name === BEFORE_OWN_INDEX_READ).length,
      'times a read of its own index was begun, the monitor held').to.equal(0);
    await volumes.letOn(HOLDER);
    await client(HOLDER).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_OWN_INDEX_READ && d.key === a.folderId, SYNC_MS, { afterId: mark });
    const alone = await folder(a);
    expect({ paused: alone.paused, type: alone.type, devices: alone.devices.length }, 'its folder while its own index is read').to.deep.equal({ paused: false, type: 'receiveonly', devices: 1 });
    const names = await Promise.all(['sendreceive', 'receiveonly'].map((type) => indexReadMarkerName(client(HOLDER), type)));
    expect(names, 'the marker name its folder is halted under').to.include(alone.markerName);
    const halted = await getFolderStatus(client(HOLDER), a.folderId);
    expect({ state: halted.state, deletions: halted.receiveOnlyChangedDeletes }, 'what syncthing has of the folder alone').to.deep.equal({ state: 'error', deletions: 0 });
    await client(HOLDER).releaseCheckpoint(BEFORE_OWN_INDEX_READ, a.folderId);

    await broughtBackByTheMonitor(a, mark);
    expect((await folder(a)).markerName, 'the marker name of its folder once it is back').to.equal('.stfolder');
    await filledAgain(a);
    // The marker goes from the directory again: left there, it would have syncthing read the next volume
    // that goes from under a folder that sends as a folder emptied, and send every deletion.
    expect(await underTheMount(a, 'ls -A $D | tr "\\n" " "'), 'fixture: the directory under the volume, before it is cleared').to.equal('.stfolder');
    expect(await underTheMount(a, 'F=$(lsattr -d $D | cut -c5); chattr -i $D; rmdir $D/.stfolder; [ "$F" = i ] && chattr +i $D; ls -A $D | wc -l'), 'fixture: entries left in the directory under the volume').to.equal('0');
  });

  it('is not mounted while syncthing does not answer, where one that holds its data is; and is filled again once it does', async function () {
    this.timeout(10 * SYNC_MS);
    await volumeGoesAndLosesItsData(shared, { marker: true, save: 'daemondown' });
    await volumeGoes(running);
    await volumeGoes(bare);
    const mark = client(HOLDER).getLastEventId();
    down = true;
    await stopDaemon(client(HOLDER));

    await Promise.all([shared, running, bare].map((a) => showFolderVolume(client(HOLDER).container, a.folderId)));
    await Promise.all([shared, bare].map((a) => client(HOLDER).waitForEvent(
      'reconciler:actuated', (d) => d.identifier === a.identifier && d.action === 'volumeUnavailable' && d.reason === NOT_ESTABLISHED, SYNC_MS, { afterId: mark },
    )));
    await until(running, () => mounted(running), 'the volume that holds its data is mounted');
    expect(await isDaemonUp(client(HOLDER)), 'fixture: syncthing answers').to.equal(false);
    expect([await mounted(shared), await mounted(bare)], 'the volumes without data are mounted').to.deep.equal([false, false]);
    expect(await stored(shared), 'a hold, before it can be told whether anything was lost').to.equal(false);

    await startDaemon(client(HOLDER));
    down = false;
    await until(shared, () => volumes.recorded(shared, HOLDER, mark, true), 'its volume is found without its data once syncthing answers');
    await filledAgain(shared);
    await filledAgain(running);
    await until(bare, () => up(bare), 'the app without data runs again');
    expect(volumes.recorded(running, HOLDER, mark, true), 'a hold of the volume that kept its data').to.equal(false);
    expect([volumes.recorded(bare, HOLDER, mark, true), volumes.recorded(bare, HOLDER, mark, false)], 'the app without data: held, and released').to.deep.equal([true, true]);
    expect(await stored(bare), 'the hold of the app without data, as the node has it stored').to.equal(false);
    // Its own index lists nothing, so it is no loss: the index is kept and the folder sends as it did.
    expect(client(HOLDER).getEventBuffer().filter((e) => e.id > mark && e.event === 'syncthing:ownIndexDropped' && e.data?.folder === bare.folderId).length,
      'times the own index of the app without data was dropped').to.equal(0);
    await bare.strays.types([HOLDER], ['sendreceive'], `${bare.name}: its folder sends again`);
  });

  it('stays held, receiving and stopped, while the other holder is cut off, and is filled again once it is back', async function () {
    this.timeout(8 * SYNC_MS);
    const a = shared;
    await volumeGoesAndLosesItsData(a, { marker: true, save: 'cutoff' });
    await env.partitionGroups([HOLDER], [OTHER]);
    cut = true;
    await dropConnections(client(HOLDER), [client(OTHER)]);

    await comesBack(a);
    expect(await stored(a), 'the hold as the node has it stored').to.equal(LOST);
    const from = await volumes.heldPasses(a, HOLDER);
    await volumes.passes(HOLDER, PASSES);
    expect(await volumes.heldPasses(a, HOLDER), 'passes that found it held').to.be.at.least(from + PASSES);
    expect(await volumes.folderType(a, HOLDER), 'its folder').to.equal('receiveonly');
    expect(await up(a), 'its component runs').to.equal(false);
    expect(await stored(a), 'the hold, after those passes').to.equal(LOST);

    await env.healPartition([HOLDER], [OTHER]);
    cut = false;
    const peer = await getDeviceId(client(OTHER));
    await waitFor(async () => (await getConnectedDevices(client(HOLDER))).includes(peer), {
      timeout: SYNC_MS, interval: 2000, label: 'the holders\' syncthing are connected again',
    });
    await filledAgain(a);
  });

  it('is not mounted while what was found cannot be stored, and is held, mounted and filled again once it can', async function () {
    this.timeout(8 * SYNC_MS);
    const a = running;
    await volumeGoesAndLosesItsData(a, { marker: true, save: 'unstored' });
    const mark = client(HOLDER).getLastEventId();
    unstored = await failCommands(HOLDER + 1, 'localzelapps', 'zelappsruntimestate', { commands: ['update'] });

    await showFolderVolume(client(HOLDER).container, a.folderId);
    const leftUnmounted = () => client(HOLDER).getEventBuffer().some((e) => e.id > mark && e.event === 'reconciler:actuated'
      && e.data?.identifier === a.identifier && e.data.action === 'volumeUnavailable' && e.data.reason === NOT_ESTABLISHED);
    // every look at the volume leaves it so, not the first alone: the hold is held from memory from the first on
    const timesLeftUnmounted = () => client(HOLDER).getEventBuffer().filter((e) => e.id > mark && e.event === 'reconciler:actuated'
      && e.data?.identifier === a.identifier && e.data.action === 'volumeUnavailable' && e.data.reason === NOT_ESTABLISHED).length;
    await until(a, async () => timesLeftUnmounted() >= 3 || mounted(a), 'its volume is left unmounted three times for what cannot be stored, or is mounted');
    expect(await mounted(a), 'its volume is mounted').to.equal(false);
    expect(leftUnmounted(), 'canary: the volume was left unmounted for what cannot be stored').to.equal(true);
    expect(await stored(a), 'the hold as the node has it stored').to.equal(false);
    expect(await up(a), 'its component runs').to.equal(false);

    const failed = await unstored();
    unstored = null;
    expect(failed, 'canary: writes of the node\'s record of its components that failed').to.be.at.least(1);
    await until(a, async () => (await stored(a)) === LOST, 'what was found is stored once the write goes through');
    await until(a, () => mounted(a), 'its volume is mounted again');
    await filledAgain(a);
  });

  it('is left as it is under a container that runs: without data, unmounted and mounted again between two passes of the monitor', async function () {
    this.timeout(3 * SYNC_MS);
    const a = bare;
    await until(a, () => up(a), 'fixture: the app without data runs');
    const startedAt = await a.startedAt(HOLDER);
    const was = await pausedReceiving(a);
    expect(was, 'fixture: its folder before its volume goes').to.deep.equal({ paused: false, type: 'sendreceive' });
    await volumes.holdMonitor(HOLDER);
    const mark = client(HOLDER).getLastEventId();

    await a.sh(HOLDER, `umount -l ${a.volume}`);
    await waitForReconcileActuated(client(HOLDER), a.identifier, 'volumeMounted', SYNC_MS, { afterId: mark });
    expect(await mounted(a), 'canary: its volume is mounted again, the monitor held').to.equal(true);
    expect(await pausedReceiving(a), 'its folder, the monitor held').to.deep.equal(was);
    expect(volumes.recorded(a, HOLDER, mark, true), 'a hold of its data').to.equal(false);

    await volumes.letOn(HOLDER);
    await volumes.passes(HOLDER, PASSES);
    expect(await a.startedAt(HOLDER), 'when its container started, and whether it runs').to.equal(startedAt);
    expect(await pausedReceiving(a), 'its folder after those passes').to.deep.equal(was);
    expect(await stored(a), 'the hold as the node has it stored').to.equal(false);
  });

  it('g: has its folder paused by the primary that stands down, before the monitor has looked', async function () {
    this.timeout(6 * SYNC_MS);
    const a = elected;
    await until(a, () => up(a), 'fixture: the app runs on its primary');
    expect(await pausedReceiving(a), 'fixture: its folder before its volume goes').to.deep.equal({ paused: false, type: 'sendreceive' });
    await volumes.holdMonitor(HOLDER);
    const mark = client(HOLDER).getLastEventId();

    await hideFolderVolume(client(HOLDER).container, a.folderId);
    await client(HOLDER).waitForEvent('masterSlave:handedOver', (d) => d.appName === a.name, SYNC_MS, { afterId: mark });
    expect(await pausedReceiving(a), 'its folder once the primary has stood down, the monitor held').to.deep.equal({ paused: true, type: 'receiveonly' });
    await waitForDown(client(HOLDER), a.name, 'the app is stopped', { timeout: 120000 });

    await volumes.letOn(HOLDER);
    await comesBack(a);
    await until(a, () => up(a), 'its component runs again');
    await a.strays.types([HOLDER], ['sendreceive'], `${a.name}: its folder sends again`);
    expect(await holds(a, HOLDER), `${a.name}: what the holder has`).to.deep.equal(a.files);
    expect(volumes.recorded(a, HOLDER, mark, true), 'a hold of its data').to.equal(false);
  });
});
