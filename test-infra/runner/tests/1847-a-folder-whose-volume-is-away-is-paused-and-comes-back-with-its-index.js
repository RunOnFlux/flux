// weight: heavy
/*
 * A folder whose volume is away is paused and set to receive, its index kept: no holder
 * takes it for a source of its data, the cluster still knows the files exist, and when
 * the volume is back with its data the folder comes back as it was and is fetched
 * nothing it had.
 *
 * Two nodes hold five apps. The first holds all of each of three; its FluxOS is down,
 * their containers stopped and their volumes' images made unmountable, as a reboot over
 * a failed disk leaves them, and FluxOS is started again.
 *   - An `s:` app both hold whole: the first holder's folder is paused, the second
 *     reads it as paused, and goes on running and saving. Volume back: the folder is
 *     unpaused and sends again, takes what the second saved meanwhile, and its own save
 *     is the file it was, never fetched.
 *   - Two `r:` apps whose second holder is behind: it was still taking a large file,
 *     slowly, when the volume went. It stays receiving and stopped pass after pass, with
 *     the file it lacks still listed, and is neither made to send what it has nor
 *     removed; one of the two has a file of its own that no holder was sent, which is
 *     kept. Volume back: it takes the rest and runs.
 *   - A `g:` app whose standby is the first holder: its folder only receives and is at
 *     rest, so syncthing reports nothing when its volume goes while FluxOS runs: it is
 *     unmounted and its image no longer answers. The monitor's next pass pauses it and
 *     the primary reads it as paused. Volume back: it is unpaused, still receiving, and
 *     takes what the primary saved meanwhile.
 *   - An `s:` app both hold whole: the first holder's volume goes while FluxOS runs, the
 *     second saves a large file, and the volume comes back while the first holder
 *     receives slowly. Its copy is behind: receiving, its component stopped. FluxOS is
 *     started again, and the copy is behind still, receiving and stopped, pass after
 *     pass; it sends and runs once it has the file.
 *
 * Real syncthing. The second holder receives at a set rate so that it is behind with
 * its bytes moving, which the stall ladder leaves alone. The fleet keeps a holder's
 * location for as long as production does, as its node is judged across a restart.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import {
  crashFluxos, releaseFluxos, restartFluxos, stopAppContainer, isAppContainerRunning,
} from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { waitFor, waitForUp, waitForReconcilerDesiredChanged } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import {
  isDaemonUp, holdsEveryFile, scanFolder, getFolderStatus, getFolderConfig, setReceiveLimit,
} from '../framework/syncthing-real.js';
import {
  breakFolderVolume, restoreFolderVolume, hideFolderVolume, showFolderVolume,
} from '../framework/volume-fixture.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { lostVolumes, SAVE } from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const WHOLE = 1; // its volumes go away
const OTHER = 2;
const HOLDERS = [WHOLE, OTHER];
const SYNC_MS = 240000;
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
const LARGE = 'appdata/large.sav';
const LARGE_BYTES = 40000000;
const OWN = 'appdata/own.sav';
const MEANWHILE = 'appdata/meanwhile.sav';
// What the second holder receives a second, in KiB: the large file is minutes arriving.
const SLOW = 100;
const PASSES = 4;

describe('a folder whose volume is away', function () {
  let env;
  let mark;
  let saveBefore;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const app = (tag, mode) => {
    const name = `e2eaway${tag}${stamp}`;
    const reads = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
    return {
      name, mode, save: `world-${tag}`, ...reads, strays: strayEntries(() => env, reads, SYNC_MS),
    };
  };
  const whole = app('whole', 's');
  const behind = app('behind', 'r');
  const behindWithItsOwn = app('own', 'r');
  const BEHIND = [behind, behindWithItsOwn];
  const APPS = [whole, ...BEHIND];
  // Its primary is the second holder; the first, its standby, keeps this volume until the last case.
  const standby = app('standby', 'g');
  // Both hold it whole; the first holder keeps this volume until the last case too.
  const stale = app('stale', 's');

  const up = (a, node) => isAppContainerRunning(client(node).container, a.name);
  const since = (node) => client(node).getEventBuffer().filter((e) => e.id > mark);
  const folder = (a, node) => getFolderConfig(client(node), a.folderId);
  const lacksTheLargeFile = async (a) => {
    const status = await getFolderStatus(client(OTHER), a.folderId);
    return status.globalBytes >= LARGE_BYTES && status.needBytes > 0;
  };

  before(async function () {
    this.timeout(1700000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          ...PRODUCTION_LOCATION_EXPIRIES, minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() },
        },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    await resetFdm();
    await Promise.all([...APPS, standby, stale].map((a) => pushBusybox(a.name, 'v1')));

    // The apps both hold whole.
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [whole, stale]) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({ name: a.name, mode: a.mode, instances: 2, extraMounts: [FILE_MOUNT] });
      // eslint-disable-next-line no-restricted-syntax
      for (const node of HOLDERS) {
        await installOnNodes(env, built, [node]);
        await waitForUp(client(node), a.name, `${a.name} runs on node ${node}`, { timeout: SYNC_MS, interval: 3000 });
      }
      await a.strays.types(HOLDERS, ['sendreceive', 'sendreceive'], `${a.name}: its folders send`);
      await a.sh(WHOLE, `echo ${a.save} > ${a.volume}/${SAVE}`);
      await scanFolder(client(WHOLE), a.folderId);
      await a.arrives(OTHER, SAVE, a.save, 'the save');
      await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 1), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists it` });
      /* eslint-enable no-await-in-loop */
    }

    // The app whose standby is the first holder.
    const elects = await buildSeedableSyncthingApp({ name: standby.name, mode: standby.mode, instances: 2, extraMounts: [FILE_MOUNT] });
    await electMaster(standby.name, client(OTHER).ip);
    await installOnNodes(env, elects, [OTHER]);
    await waitForUp(client(OTHER), standby.name, `${standby.name} runs on its primary`, { timeout: SYNC_MS, interval: 3000 });
    await installOnNodes(env, elects, [WHOLE]);
    await standby.strays.types([OTHER, WHOLE], ['sendreceive', 'receiveonly'], `${standby.name}: its primary sends and its standby receives`);
    await standby.sh(OTHER, `echo ${standby.save} > ${standby.volume}/${SAVE}`);
    await scanFolder(client(OTHER), standby.folderId);
    await standby.arrives(WHOLE, SAVE, standby.save, 'the save');
    await waitFor(() => holdsEveryFile(client(WHOLE), standby.folderId, 1), { timeout: SYNC_MS, interval: 2000, label: `${standby.name}: the standby's index lists it` });

    // The apps whose second holder is behind: the first holds a large file, and the
    // second, which receives slowly, is still taking it. The second holder's folders
    // are made by one pass of its monitor, held until then, so both lists reach it
    // before the limit holds back what follows them.
    const joining = new Map();
    // eslint-disable-next-line no-restricted-syntax
    for (const a of BEHIND) {
      /* eslint-disable no-await-in-loop */
      joining.set(a, await buildSeedableSyncthingApp({ name: a.name, mode: a.mode, instances: 2, extraMounts: [FILE_MOUNT] }));
      await installOnNodes(env, joining.get(a), [WHOLE]);
      await waitForUp(client(WHOLE), a.name, `${a.name} runs on its first holder`, { timeout: SYNC_MS, interval: 3000 });
      await a.strays.types([WHOLE], ['sendreceive'], `${a.name}: its first holder sends`);
      await a.sh(WHOLE, `echo ${a.save} > ${a.volume}/${SAVE} && head -c ${LARGE_BYTES} /dev/urandom > ${a.volume}/${LARGE}`);
      await scanFolder(client(WHOLE), a.folderId);
      /* eslint-enable no-await-in-loop */
    }
    await volumes.holdMonitor(OTHER);
    await setReceiveLimit(client(OTHER), SLOW);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of BEHIND) {
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, joining.get(a), [OTHER]);
    }
    await behindWithItsOwn.sh(OTHER, `echo its-own-${behindWithItsOwn.name} > ${behindWithItsOwn.volume}/${OWN}`);
    expect(await behindWithItsOwn.read(OTHER, OWN), `fixture: ${behindWithItsOwn.name}: the second holder's own file`).to.equal(`its-own-${behindWithItsOwn.name}`);
    await volumes.letOn(OTHER);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of BEHIND) {
      /* eslint-disable no-await-in-loop */
      await waitFor(() => lacksTheLargeFile(a), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: fixture: the second holder lists the large file and has not all of it` });
      expect((await folder(a, OTHER)).type, `fixture: ${a.name}: the second holder's folder`).to.equal('receiveonly');
      expect(await up(a, OTHER), `fixture: ${a.name}: the second holder's component runs`).to.equal(false);
      /* eslint-enable no-await-in-loop */
    }
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('is paused and set to receive, its index kept, and no holder reads it as a source', async function () {
    this.timeout(3 * SYNC_MS);
    const { container } = client(WHOLE);
    saveBefore = await whole.inode(WHOLE, SAVE);
    expect(saveBefore, 'fixture: the save on the first holder').to.not.equal('');
    await crashFluxos(container, { hold: true });
    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      /* eslint-disable no-await-in-loop */
      const stop = await stopAppContainer(container, a.name);
      expect(stop.exitCode, `stopping ${a.name}: ${stop.output}`).to.equal(0);
      await breakFolderVolume(container, a.folderId);
      /* eslint-enable no-await-in-loop */
    }
    mark = client(WHOLE).getLastEventId();
    await releaseFluxos(container);

    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      /* eslint-disable no-await-in-loop */
      await waitForReconcilerDesiredChanged(client(WHOLE), a.identifier, 'stopped', SYNC_MS, { afterId: mark });
      await waitFor(async () => (await folder(a, WHOLE)).paused === true, { timeout: SYNC_MS, interval: 1000, label: `${a.name}: the folder over the volume that is away is paused` });
      expect((await folder(a, WHOLE)).type, `${a.name}: the paused folder`).to.equal('receiveonly');
      await waitFor(async () => (await volumes.readBy(a, OTHER, WHOLE)).remoteState === 'paused', {
        timeout: SYNC_MS, interval: 1000, label: `${a.name}: the other holder reads the copy as paused`,
      });
      expect(await up(a, WHOLE), `${a.name}: its component runs over the volume that is away`).to.equal(false);
      /* eslint-enable no-await-in-loop */
    }
    const kept = since(WHOLE).filter((e) => e.event === 'syncthing:ownIndexDropped' || e.event === 'dataHold:set');
    expect(kept.map((e) => [e.event, e.data]), 'indexes dropped and data held for a volume that is only away').to.deep.equal([]);
  });

  it('leaves a copy that is behind receiving and stopped, with the file it lacks still listed and its own file kept', async function () {
    this.timeout(3 * SYNC_MS);
    expect(mark, 'the case before this one did not take the volumes away').to.not.equal(undefined);
    const otherMark = client(OTHER).getLastEventId();
    await volumes.passes(OTHER, PASSES);

    // eslint-disable-next-line no-restricted-syntax
    for (const a of BEHIND) {
      /* eslint-disable no-await-in-loop */
      expect((await folder(a, OTHER)).type, `${a.name}: the folder of the copy that is behind`).to.equal('receiveonly');
      expect(await up(a, OTHER), `${a.name}: the component of the copy that is behind runs`).to.equal(false);
      expect(await lacksTheLargeFile(a), `${a.name}: the copy still lists the large file and lacks it`).to.equal(true);
      expect((await volumes.readBy(a, OTHER, WHOLE)).remoteState, `${a.name}: how it reads the whole holder`).to.equal('paused');
      /* eslint-enable no-await-in-loop */
    }
    expect(await behindWithItsOwn.read(OTHER, OWN), 'the file of its own that no holder was sent').to.equal(`its-own-${behindWithItsOwn.name}`);
    const removals = client(OTHER).getEventBuffer().filter((e) => e.id > otherMark && e.event === 'app:removed').map((e) => e.data?.name);
    expect(removals, 'apps removed from the node that is behind').to.deep.equal([]);
    // canary: the app both hold whole runs on, on the holder whose volume is there
    expect(await up(whole, OTHER), 'the app both held whole, on the other holder').to.equal(true);
  });

  it('comes back unpaused and sending with its data when its volume is back, takes what was saved meanwhile, and is fetched nothing it had', async function () {
    this.timeout(4 * SYNC_MS);
    expect(mark, 'the first case did not take the volumes away').to.not.equal(undefined);
    // The limit holds back all the second holder is sent by the first, what the first asks it for included.
    await setReceiveLimit(client(OTHER), 0);
    await whole.sh(OTHER, `echo meanwhile-${whole.name} > ${whole.volume}/${MEANWHILE}`);
    await scanFolder(client(OTHER), whole.folderId);

    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      // eslint-disable-next-line no-await-in-loop
      await restoreFolderVolume(client(WHOLE).container, a.folderId);
    }

    await waitForUp(client(WHOLE), whole.name, `${whole.name}: its component runs again`, { timeout: 2 * SYNC_MS, interval: 3000 });
    await whole.strays.types([WHOLE], ['sendreceive'], `${whole.name}: sends again`);
    expect((await folder(whole, WHOLE)).paused, 'the folder, its volume back').to.equal(false);
    await whole.arrives(WHOLE, MEANWHILE, `meanwhile-${whole.name}`, 'what the other holder saved meanwhile');
    expect(await whole.read(WHOLE, SAVE), 'its own save').to.equal(whole.save);
    expect(await whole.inode(WHOLE, SAVE), 'its own save is the file it was').to.equal(saveBefore);
    const dropped = since(WHOLE).filter((e) => e.event === 'syncthing:ownIndexDropped' || e.event === 'dataHold:set');
    expect(dropped.map((e) => [e.event, e.data]), 'indexes dropped and data held for a volume that came back with its data').to.deep.equal([]);
    expect(await whole.read(OTHER, SAVE), 'the save on the other holder').to.equal(whole.save);
  });

  it('lets the copy that was behind take the rest and run', async function () {
    this.timeout(4 * SYNC_MS);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of BEHIND) {
      /* eslint-disable no-await-in-loop */
      await waitForUp(client(WHOLE), a.name, `${a.name}: runs again on the holder whose volume is back`, { timeout: 2 * SYNC_MS, interval: 3000 });
      await waitFor(async () => (await a.sh(OTHER, `wc -c < ${a.volume}/${LARGE}`)) === String(LARGE_BYTES), {
        timeout: 2 * SYNC_MS, interval: 3000, label: `${a.name}: the copy that was behind has the large file`,
      });
      await waitForUp(client(OTHER), a.name, `${a.name}: runs on the copy that was behind`, { timeout: 2 * SYNC_MS, interval: 3000 });
      expect(await a.read(OTHER, SAVE), `${a.name}: the save on the copy that was behind`).to.equal(a.save);
      /* eslint-enable no-await-in-loop */
    }
  });

  it('is paused when it only receives and its volume goes while FluxOS runs, and comes back receiving with its data', async function () {
    this.timeout(4 * SYNC_MS);
    const a = standby;
    const { container } = client(WHOLE);
    const pauses = () => client(WHOLE).getDecisionCount('syncthing:volumeAway', a.folderId, 'paused');
    expect(await folder(a, WHOLE), 'fixture: the standby\'s folder').to.include({ type: 'receiveonly', paused: false });
    expect(await up(a, WHOLE), 'fixture: the standby\'s component runs').to.equal(false);
    expect((await volumes.readBy(a, OTHER, WHOLE)).whole, 'fixture: the primary reads the standby as a whole copy').to.equal(true);
    const savedAs = await a.inode(WHOLE, SAVE);
    expect(savedAs, 'fixture: the save on the standby').to.not.equal('');
    const pausesBefore = await pauses();
    const from = client(WHOLE).getLastEventId();

    await hideFolderVolume(container, a.folderId);

    await waitFor(async () => (await folder(a, WHOLE)).paused === true, { timeout: 120000, interval: 1000, label: `${a.name}: the standby's folder over the volume that went is paused` });
    expect((await folder(a, WHOLE)).type, 'the paused folder').to.equal('receiveonly');
    await waitFor(async () => (await volumes.readBy(a, OTHER, WHOLE)).remoteState === 'paused', {
      timeout: SYNC_MS, interval: 1000, label: `${a.name}: the primary reads the standby as paused`,
    });
    expect(await pauses(), 'pauses for a volume that is away').to.equal(pausesBefore + 1);
    const dropped = client(WHOLE).getEventBuffer().filter((e) => e.id > from && (e.event === 'syncthing:ownIndexDropped' || e.event === 'dataHold:set'));
    expect(dropped.map((e) => [e.event, e.data]), 'indexes dropped and data held for a volume that is only away').to.deep.equal([]);
    expect(await up(a, OTHER), 'the primary runs on').to.equal(true);

    await a.sh(OTHER, `echo meanwhile-${a.name} > ${a.volume}/${MEANWHILE}`);
    await scanFolder(client(OTHER), a.folderId);
    await showFolderVolume(container, a.folderId);

    await waitFor(async () => (await folder(a, WHOLE)).paused === false, { timeout: 2 * SYNC_MS, interval: 1000, label: `${a.name}: the standby's folder is unpaused once its volume is back` });
    await a.arrives(WHOLE, MEANWHILE, `meanwhile-${a.name}`, 'what the primary saved meanwhile');
    expect((await folder(a, WHOLE)).type, 'the standby\'s folder, its volume back').to.equal('receiveonly');
    expect(await a.read(WHOLE, SAVE), 'the save on the standby').to.equal(a.save);
    expect(await a.inode(WHOLE, SAVE), 'the save on the standby is the file it was').to.equal(savedAs);
    expect(await up(a, WHOLE), 'the standby\'s component runs').to.equal(false);
    expect(await pauses(), 'pauses for a volume that is away, once it is back').to.equal(pausesBefore + 1);
  });
  it('is still behind, receiving and stopped, once FluxOS has started again on a copy that came back lacking a file', async function () {
    this.timeout(6 * SYNC_MS);
    const a = stale;
    const { container } = client(WHOLE);
    const lacksIt = async () => {
      const status = await getFolderStatus(client(WHOLE), a.folderId);
      return status.globalBytes >= LARGE_BYTES && status.needBytes > 0;
    };
    const behind = async (when) => {
      expect((await folder(a, WHOLE)).type, `the folder of the copy that is behind, ${when}`).to.equal('receiveonly');
      expect(await up(a, WHOLE), `the component of the copy that is behind runs, ${when}`).to.equal(false);
      expect(await lacksIt(), `the copy still lists the large file and lacks it, ${when}`).to.equal(true);
    };

    // Its volume goes under a running FluxOS; the other holder saves a large file meanwhile.
    await hideFolderVolume(container, a.folderId);
    await waitFor(async () => (await folder(a, WHOLE)).paused === true, { timeout: 120000, interval: 1000, label: `${a.name}: fixture: the folder over the volume that went is paused` });
    await waitFor(async () => !(await up(a, WHOLE)), { timeout: SYNC_MS, interval: 1000, label: `${a.name}: fixture: its component is stopped` });
    await a.sh(OTHER, `head -c ${LARGE_BYTES} /dev/urandom > ${a.volume}/${LARGE}`);
    await scanFolder(client(OTHER), a.folderId);

    // The volume is back, and the copy takes the file slowly: it is behind, its bytes moving.
    await setReceiveLimit(client(WHOLE), SLOW);
    await showFolderVolume(container, a.folderId);
    await waitFor(async () => (await folder(a, WHOLE)).paused === false && lacksIt(), {
      timeout: 2 * SYNC_MS, interval: 1000, label: `${a.name}: fixture: the folder is unpaused and lists the large file it lacks`,
    });
    await behind('before FluxOS is started again');

    await restartFluxos(container);
    await volumes.passes(WHOLE, PASSES);
    await behind(`${PASSES} passes after FluxOS started again`);
    expect(await a.read(WHOLE, SAVE), 'its own save').to.equal(a.save);

    // It takes the rest, sends and runs.
    await setReceiveLimit(client(WHOLE), 0);
    await waitForUp(client(WHOLE), a.name, `${a.name}: its component runs once it has the file`, { timeout: 2 * SYNC_MS, interval: 3000 });
    await a.strays.types([WHOLE], ['sendreceive'], `${a.name}: sends again`);
    expect(await a.sh(WHOLE, `wc -c < ${a.volume}/${LARGE}`), 'the large file on the copy that was behind').to.equal(String(LARGE_BYTES));
  });
});
