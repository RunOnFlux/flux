// weight: heavy
/*
 * A folder found paused has its volume looked at before it is unpaused: one whose
 * volume lost its data while its node was down is held, sends none of the loss, and is
 * filled again from the other holder.
 *
 * At a node's start syncthing comes up paused, and says nothing of a paused folder: its
 * status reads as an index that lists nothing. Two nodes hold an `r:`, a `g:` and an
 * `s:` app with a save each, and an `r:` app without data, on real syncthing. On one of
 * them FluxOS and syncthing go down and the containers stop; the volumes of the apps
 * with data are emptied where they are mounted; the other holder of the `r:` and the
 * `s:` app saves a new file; syncthing comes back paused, then FluxOS.
 *
 * An `r:` or `g:` component waits for the monitor, so its volume is looked at with its
 * container stopped. An `s:` component runs on policy and may be started first; its app
 * here writes nothing as it starts and its volume has lost syncthing's marker too, so
 * whichever comes first its folder is unpaused without the marker, sends nothing, and
 * is judged on its index. What an `s:` app that writes at its start would send is not
 * this suite's: nothing here looks at a volume before the component can start on it.
 *
 * In the second case only syncthing goes and comes back paused, under a running
 * FluxOS: a container that runs has had its volume all along, and is left running.
 *
 * A volume with no file under a stopped container is decided on what its folder's own
 * index lists, read with the folder shared with no other holder. In the third case
 * FluxOS is stopped again between bringing the first such folder up and reading it, and
 * the FluxOS that starts next goes on from there. Three folders are decided so: one that
 * sent and whose files went while the node was down, one that received and had scanned
 * its files as gone before syncthing stopped, and the app without data's.
 *
 * The fourth case is that receiver alone, with FluxOS left running through the read:
 * its index holds no byte, only deletions it recorded, and a folder that scanned while
 * it was shared with no other holder would have dropped them and read as one that
 * never had data.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import {
  isAppContainerRunning, crashFluxos, releaseFluxos, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getDeviceId, getFolderConfig, getRemoteState, holdsEveryFile, patchFolderConfig, scanFolder, stopDaemon, startDaemon, indexReadMarkerName,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { lostVolumes, LOST } from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // goes down
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const BEFORE_OWN_INDEX_READ = 'syncthing:beforeOwnIndexRead';
// Why the look at a volume has a component stopped as it pauses the folder (volumeLook.pausedFirst).
const PAUSED_BY_THE_LOOK = 'its volume is looked at before its folder is used';
// Locations outlive the time the node is down.
const LOCATION_TTL_S = 30 * 60;

describe('a folder found paused', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const app = (tag, mode, files) => {
    const name = `e2epaused${tag}${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'unused', syncMs: SYNC_MS });
    return {
      mode, name, files, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const [running, elected, shared] = ['r', 'g', 's'].map((mode) => app(mode, mode, { 'appdata/world.sav': 'world-1' }));
  const bare = app('bare', 'r', {});
  const WITH_DATA = [running, elected, shared];
  const APPS = [...WITH_DATA, bare];
  // A g: app's other holder is a standby, whose app does not run and saves nothing.
  const otherRuns = (a) => a.mode !== 'g';

  const holds = async (a, node) => Object.fromEntries(await Promise.all(Object.keys(a.files).map(async (file) => [file, await a.read(node, file)])));
  const keep = async () => {
    // eslint-disable-next-line no-restricted-syntax
    for (const a of WITH_DATA) {
      // eslint-disable-next-line no-await-in-loop
      expect(await holds(a, OTHER), `${a.name}: what the other holder has`).to.deep.equal(a.files);
    }
  };
  const until = (condition, label, timeout = SYNC_MS) => waitFor(async () => {
    await keep();
    return condition();
  }, { timeout, interval: 1000, label });
  const up = (a) => isAppContainerRunning(client(HOLDER).container, a.name);
  const since = (mark, event, matches) => client(HOLDER).getEventBuffer().filter((e) => e.id > mark && e.event === event && matches(e.data ?? {}));
  const judged = (a, verdict) => client(HOLDER).getDecisionCount('syncthing:pausedFolder', a.folderId, verdict);
  // How a folder brought up to have its own index read came out, since FluxOS started.
  const ownIndexRead = (a, outcome) => client(HOLDER).getDecisionCount('syncthing:ownIndexRead', a.folderId, outcome);
  const paused = async (a) => (await getFolderConfig(client(HOLDER), a.folderId))?.paused;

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
    await Promise.all(APPS.map((a) => pushBusybox(a.name, 'v1', 'busybox')));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({ name: a.name, mode: a.mode, instances: HOLDERS.length });
      if (a.mode === 'g') await electMaster(a.name, client(HOLDER).ip);
      await installOnNodes(env, built, [HOLDER]);
      await waitForUp(client(HOLDER), a.name, `${a.name} runs on its first holder`, { timeout: SYNC_MS, interval: 3000 });
      await installOnNodes(env, built, [OTHER]);
      await a.strays.types(HOLDERS, ['sendreceive', otherRuns(a) ? 'sendreceive' : 'receiveonly'], `${a.name}: its folders`);
      if (otherRuns(a)) await waitForUp(client(OTHER), a.name, `${a.name} runs on its second holder`, { timeout: SYNC_MS, interval: 3000 });
      if (a !== bare) {
        await a.inApp(HOLDER, 'sh -c "echo world-1 > /appdata/world.sav"');
        await scanFolder(client(HOLDER), a.folderId);
        await a.arrives(OTHER, 'appdata/world.sav', 'world-1', 'its save');
        await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 1), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists its save` });
      }
      /* eslint-enable no-await-in-loop */
    }
  });

  // A case that fails leaves no monitor held for the next.
  afterEach(async function () {
    await restoreStartConfig(client(HOLDER).container).catch(() => {});
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('over a volume emptied while its node was down is held, sends none of the loss, and is filled again', async function () {
    this.timeout(10 * SYNC_MS);
    const { container } = client(HOLDER);
    const mark = client(HOLDER).getLastEventId();
    await crashFluxos(container, { hold: true });
    await stopDaemon(client(HOLDER));
    await Promise.all(APPS.map((a) => a.sh(HOLDER, `docker stop -t 1 ${a.container}`)));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of WITH_DATA) {
      /* eslint-disable no-await-in-loop */
      await a.sh(HOLDER, `find ${a.volume}/appdata -mindepth 1 -delete`);
      // the s: app's volume has lost syncthing's marker as well
      if (a === shared) await a.sh(HOLDER, `chattr -i ${a.volume}; rm -rf ${a.volume}/.stfolder`);
      expect(await a.sh(HOLDER, `mountpoint -q ${a.volume} && find ${a.volume}/appdata -mindepth 1 | wc -l`), `fixture: ${a.name}: entries left on its mounted volume`).to.equal('0');
      /* eslint-enable no-await-in-loop */
    }
    expect(await volumes.hasMarker(shared, HOLDER), 'fixture: the s: app\'s volume has its marker').to.equal(false);
    await Promise.all(WITH_DATA.filter(otherRuns).map(async (a) => {
      await a.inApp(OTHER, 'sh -c "echo by-peer > /appdata/by-peer.sav"');
      await scanFolder(client(OTHER), a.folderId);
      a.files = { ...a.files, 'appdata/by-peer.sav': 'by-peer' };
    }));
    await startDaemon(client(HOLDER), { paused: true });
    expect(await Promise.all(APPS.map(paused)), 'fixture: the folders are paused as syncthing comes back').to.deep.equal(APPS.map(() => true));
    await releaseFluxos(container);

    await until(() => WITH_DATA.every((a) => volumes.recorded(a, HOLDER, mark, true)), 'every emptied volume is found so');
    await until(async () => (await Promise.all(WITH_DATA.map(async (a) => {
      const now = await holds(a, HOLDER);
      return Object.entries(a.files).every(([file, content]) => now[file] === content);
    }))).every(Boolean), 'every file is back on the holder', 2 * SYNC_MS);
    await until(async () => (await Promise.all(APPS.map(up))).every(Boolean), 'every app runs again');

    // A component that waits for the monitor is not started before its data is back.
    [running, elected].forEach((a) => {
      const [released] = since(mark, 'dataHold:released', (d) => d.identifier === a.identifier);
      const starts = since(mark, 'reconciler:actuated', (d) => d.identifier === a.identifier && d.action === 'started');
      expect(released, `${a.name}: its data is released`).to.not.equal(undefined);
      expect(starts.length, `canary: ${a.name}: starts seen`).to.be.at.least(1);
      expect(starts.filter((e) => e.id < released.id), `${a.name}: starts before its data was back`).to.deep.equal([]);
    });
    // The app without data: held while its index could not be read, and released as an app that has none.
    expect(since(mark, 'dataHold:set', (d) => d.identifier === bare.identifier).map((e) => e.data.reason), `${bare.name}: what its data was held for`).to.deep.equal([LOST]);
    expect(await volumes.outcome(bare, HOLDER, 'nothingListed'), `${bare.name}: releases for an index that lists nothing`).to.equal(1);
    expect(await volumes.outcome(bare, HOLDER, 'healed'), `${bare.name}: heals`).to.equal(0);
    // On its own index, read before any holder was asked: no pass of its heal waited for one.
    expect({ listsNothing: await ownIndexRead(bare, 'listsNothing'), passesWaitingForAHolder: await volumes.outcome(bare, HOLDER, 'holderNotHeard') }, `${bare.name}: what released it`)
      .to.deep.equal({ listsNothing: 1, passesWaitingForAHolder: 0 });
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [running, elected]) {
      // eslint-disable-next-line no-await-in-loop
      expect({ listsData: await ownIndexRead(a, 'listsData'), listsNothing: await ownIndexRead(a, 'listsNothing') }, `${a.name}: what its own index was read as`)
        .to.deep.equal({ listsData: 1, listsNothing: 0 });
    }

    await Promise.all(WITH_DATA.map((a) => a.strays.types([HOLDER], ['sendreceive'], `${a.name}: its folder sends again`)));
    await Promise.all(WITH_DATA.flatMap((a) => HOLDERS.map((node) => scanFolder(client(node), a.folderId))));
    await until(async () => (await Promise.all(WITH_DATA.map((a) => holdsEveryFile(client(OTHER), a.folderId, Object.keys(a.files).length)))).every(Boolean), 'the other holder is in sync with a holder that sends');
    expect(since(mark, 'dataHold:released', () => true).map((e) => e.data.identifier).sort(), 'holds released').to.deep.equal(APPS.map((a) => a.identifier).sort());
  });

  it('under a container that runs is unpaused as it stands: syncthing back paused under a running FluxOS stops no app and holds nothing', async function () {
    this.timeout(4 * SYNC_MS);
    const mark = client(HOLDER).getLastEventId();
    const started = await Promise.all(APPS.map((a) => a.startedAt(HOLDER)));
    const before = await Promise.all(APPS.map((a) => judged(a, 'asWritten')));
    const asReceiverBefore = await Promise.all(APPS.map((a) => judged(a, 'asReceiver')));
    await stopDaemon(client(HOLDER));
    await startDaemon(client(HOLDER), { paused: true });
    await until(async () => (await Promise.all(APPS.map(paused))).every((isPaused) => isPaused === false), 'every folder is unpaused');
    await volumes.passes(HOLDER, 2);

    expect(await Promise.all(APPS.map((a) => a.startedAt(HOLDER))), 'when each container started, and whether it runs').to.deep.equal(started);
    expect(since(mark, 'dataHold:set', () => true).map((e) => e.data), 'data held').to.deep.equal([]);
    const after = await Promise.all(APPS.map((a) => judged(a, 'asWritten')));
    APPS.forEach((a, i) => expect(after[i], `canary: ${a.name}: its paused folder was judged, as written`).to.be.greaterThan(before[i]));
    expect(await Promise.all(APPS.map((a) => judged(a, 'asReceiver'))), 'folders unpaused only as receivers, counted since the node came back').to.deep.equal(asReceiverBefore);
    await keep();
  });

  it('brought up to have its own index read when FluxOS stops again is shown to no holder, and is decided by the FluxOS that starts next', async function () {
    this.timeout(12 * SYNC_MS);
    const { container } = client(HOLDER);
    const subjects = [running, shared, bare];
    const holderDevice = await getDeviceId(client(HOLDER));
    await crashFluxos(container, { hold: true });
    await Promise.all(subjects.map((a) => a.sh(HOLDER, `docker stop -t 1 ${a.container}`)));
    // The s: folder receives, as a lost database or a bad mount leaves it, and syncthing
    // has scanned its files as gone before it stops: its index holds no byte, only deletions.
    await patchFolderConfig(client(HOLDER), shared.folderId, { type: 'receiveonly' });
    await shared.sh(HOLDER, `find ${shared.volume}/appdata -mindepth 1 -delete`);
    await scanFolder(client(HOLDER), shared.folderId);
    await waitFor(async () => (await volumes.ownDeletions(shared, HOLDER)) === Object.keys(shared.files).length, {
      timeout: 60000, interval: 1000, label: `fixture: ${shared.name}: syncthing counts every file as a deletion of its own`,
    });
    await stopDaemon(client(HOLDER));
    await running.sh(HOLDER, `find ${running.volume}/appdata -mindepth 1 -delete`);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [running, shared]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await a.sh(HOLDER, `mountpoint -q ${a.volume} && find ${a.volume}/appdata -mindepth 1 | wc -l`), `fixture: ${a.name}: entries left on its mounted volume`).to.equal('0');
    }
    await startDaemon(client(HOLDER), { paused: true });
    await patchConfigAtNextStart(container, { testCheckpointsHeldAtStart: [BEFORE_OWN_INDEX_READ] });
    const first = client(HOLDER).getLastEventId();
    await releaseFluxos(container);

    // The first folder brought up alone is held there, its index unread.
    const held = await client(HOLDER).waitForEvent('checkpoint:held', (d) => d?.name === BEFORE_OWN_INDEX_READ, SYNC_MS, { afterId: first });
    const between = subjects.find((a) => a.folderId === held.data.key);
    expect(between, `canary: the folder held before its own index is read (${held.data.key}) is one of the three`).to.not.equal(undefined);
    const alone = await getFolderConfig(client(HOLDER), between.folderId);
    expect({ paused: alone.paused, type: alone.type, devices: alone.devices.map(({ deviceID }) => deviceID) }, `${between.name}: the folder as syncthing holds it while its index is unread`)
      .to.deep.equal({ paused: false, type: 'receiveonly', devices: [holderDevice] });
    const names = await Promise.all(['sendreceive', 'receiveonly'].map((type) => indexReadMarkerName(client(HOLDER), type)));
    expect(names, `${between.name}: the marker names of an index read`).to.include(alone.markerName);
    await until(async () => (await getRemoteState(client(OTHER), between.folderId, holderDevice)) === 'notSharing', `${between.name}: the other holder reads the copy as not shared with it`);

    await crashFluxos(container, { hold: true });
    await restoreStartConfig(container);
    const second = client(HOLDER).getLastEventId();
    await releaseFluxos(container);

    await until(async () => (await Promise.all(subjects.map(up))).every(Boolean), 'the three apps run again', 2 * SYNC_MS);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [running, shared]) {
      /* eslint-disable no-await-in-loop */
      expect(await holds(a, HOLDER), `${a.name}: its files, back on the holder`).to.deep.equal(a.files);
      expect({ listsData: await ownIndexRead(a, 'listsData'), listsNothing: await ownIndexRead(a, 'listsNothing') }, `${a.name}: what its own index was read as`)
        .to.deep.equal({ listsData: 1, listsNothing: 0 });
      /* eslint-enable no-await-in-loop */
    }
    expect({ listsData: await ownIndexRead(bare, 'listsData'), listsNothing: await ownIndexRead(bare, 'listsNothing') }, `${bare.name}: what its own index was read as`)
      .to.deep.equal({ listsData: 0, listsNothing: 1 });
    // The FluxOS that starts next looks at each volume before its monitor runs: the one folder it finds unpaused is the one left alone, which it pauses.
    expect(since(second, 'reconciler:desiredChanged', (d) => d.state === 'stopped' && d.reason === PAUSED_BY_THE_LOOK).map((e) => e.data.identifier),
      `canary: ${between.name}: the components whose folder the FluxOS that started next found unpaused, and paused`).to.deep.equal([between.identifier]);
    expect(since(second, 'dataHold:released', () => true).map((e) => e.data.identifier).sort(), 'holds released').to.deep.equal(subjects.map((a) => a.identifier).sort());
    await Promise.all(subjects.map((a) => a.strays.types([HOLDER], ['sendreceive'], `${a.name}: its folder sends again`)));
    await keep();
  });

  it('that received and had recorded its files as deletions is read as it stood: held, and filled again', async function () {
    this.timeout(8 * SYNC_MS);
    const { container } = client(HOLDER);
    await crashFluxos(container, { hold: true });
    await shared.sh(HOLDER, `docker stop -t 1 ${shared.container}`);
    await patchFolderConfig(client(HOLDER), shared.folderId, { type: 'receiveonly' });
    await shared.sh(HOLDER, `find ${shared.volume}/appdata -mindepth 1 -delete`);
    await scanFolder(client(HOLDER), shared.folderId);
    await waitFor(async () => (await volumes.ownDeletions(shared, HOLDER)) === Object.keys(shared.files).length, {
      timeout: 60000, interval: 1000, label: `fixture: ${shared.name}: syncthing counts every file as a deletion of its own`,
    });
    await stopDaemon(client(HOLDER));
    expect(await shared.sh(HOLDER, `mountpoint -q ${shared.volume} && find ${shared.volume}/appdata -mindepth 1 | wc -l`), `fixture: ${shared.name}: entries left on its mounted volume`).to.equal('0');
    await startDaemon(client(HOLDER), { paused: true });
    await releaseFluxos(container);

    const read = async () => ({ listsData: await ownIndexRead(shared, 'listsData'), listsNothing: await ownIndexRead(shared, 'listsNothing') });
    await until(async () => { const counted = await read(); return counted.listsData + counted.listsNothing > 0; }, `${shared.name}: its own index is read`);
    expect(await read(), `${shared.name}: what its own index was read as`).to.deep.equal({ listsData: 1, listsNothing: 0 });
    await until(async () => JSON.stringify(await holds(shared, HOLDER)) === JSON.stringify(shared.files), `${shared.name}: its files are back on the holder`, 2 * SYNC_MS);
    // Its container was stopped by the suite before, and one that exits so waits out
    // the reconciler's pause before its next start.
    await until(() => up(shared), `${shared.name}: runs again`, 2 * SYNC_MS);
    await shared.strays.types([HOLDER], ['sendreceive'], `${shared.name}: its folder sends again`);
    await keep();
  });
});
