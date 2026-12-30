// weight: heavy
/*
 * A volume whose filesystem FluxOS repaired has the other holder delete nothing: what the repair
 * left out comes back from it, and what the app last wrote here is kept and sent.
 *
 * Two nodes hold an s:, an r: and a g: app on real syncthing. On one of them the app rewrites a
 * file, writes another, and writes one into a folder it makes, none of it read by syncthing; then
 * its volume goes. The filesystem is damaged while it is away: it does not mount, and the check
 * FluxOS makes by itself (e2fsck -p) ends in a whole filesystem with one file missing, its exit
 * status and lost+found saying nothing of it. The other holder has that file.
 *
 * The rest of the cases are the same volume come back where
 *   - the repair left out nothing: the copy is released after one scan, nothing reverted;
 *   - the other holder is cut off: the copy waits, stopped, everything on it as it was;
 *   - FluxOS starts again while the app's files are held back from the revert;
 *   - FluxOS started again between the volume going and its repair. What the copy holds of its own
 *     is then no longer known to be its app's: it is a joining copy, and they are reverted;
 *   - the other holder of a g: app has taken the app over meanwhile. What the old primary had not
 *     sent is dropped, as any standby's changes are;
 *   - the repair is on record and the volume not yet mounted when the node goes down, and the node
 *     comes back with the volume mounted and its container running, as an @reboot job and docker's
 *     restart policy leave them. Its folder was never set to receive, so left as it is it would
 *     send, and the other holder would delete the file the repair left out.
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
import {
  isAppContainerRunning, restartFluxos, crashFluxos, releaseFluxos,
} from '../framework/container.js';
import { waitFor, waitForUp, waitForDown } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, holdsEveryFile, scanFolder, stopWatching, dropConnections, getConnectedDevices, getDeviceId, getFolderConfig, stopDaemon, startDaemon,
} from '../framework/syncthing-real.js';
import {
  hideFolderVolume, showFolderVolume, damageHiddenVolume, folderVolumeImage,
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
const COUNTER = 'syncthing:volumeRepaired';
const NOT_ESTABLISHED = 'volume_data_not_established';
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
// Locations outlive the time the component is stopped, as they do in production.
const LOCATION_TTL_S = 30 * 60;
const PASSES = 3;

describe('a volume whose filesystem was repaired', function () {
  let env;
  let cut = false;
  let down = false;
  let crashed = false;
  let round = 0;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const app = (mode) => {
    const name = `e2efix${mode}${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
    return {
      mode, name, files: { 'appdata/world.sav': 'world-0', 'appdata/players.sav': 'players-0' }, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const [shared, running, elected] = ['s', 'r', 'g'].map(app);
  const APPS = [shared, running, elected];

  const holds = async (a, node, files = a.files) => Object.fromEntries(
    await Promise.all(Object.keys(files).map(async (file) => [file, await a.read(node, file)])),
  );
  // Whatever the other holder had, it has: its own version, or the one the repaired copy sent.
  const until = (a, had, condition, label, timeout = SYNC_MS) => waitFor(async () => {
    const now = await holds(a, OTHER, had);
    Object.keys(had).forEach((file) => expect([had[file], a.files[file]], `${a.name}: ${file} on the other holder`).to.include(now[file]));
    return condition();
  }, { timeout, interval: 1000, label: `${a.name}: ${label}` });
  const stored = async (a) => dbClient(HOLDER + 1).dataHold(a.identifier);
  const up = (a) => isAppContainerRunning(client(HOLDER).container, a.name);
  const counted = (a, which) => client(HOLDER).getDecisionCount(COUNTER, a.folderId, which);

  const mounted = async (a) => (await a.sh(HOLDER, `mountpoint -q ${a.volume} && echo mounted`)) === 'mounted';

  // The app's last writes, unread by syncthing. `a.files` becomes what every holder is to have.
  async function lastWrites(a) {
    round += 1;
    const had = { ...a.files };
    await stopWatching(client(HOLDER), a.folderId);
    await a.inApp(HOLDER, `sh -c "echo world-${round} > /appdata/world.sav; echo last-${round} > /appdata/last-${round}.sav"`);
    await a.inApp(HOLDER, `mkdir -p /appdata/made-${round}`);
    await a.inApp(HOLDER, `sh -c "echo new-${round} > /appdata/made-${round}/new.sav"`);
    a.files = {
      ...a.files,
      'appdata/world.sav': `world-${round}`,
      [`appdata/last-${round}.sav`]: `last-${round}`,
      [`appdata/made-${round}/new.sav`]: `new-${round}`,
    };
    return had;
  }

  // The app's last writes; then its volume goes and is damaged.
  async function damaged(a, lost) {
    const had = await lastWrites(a);
    await hideFolderVolume(client(HOLDER).container, a.folderId);
    await a.strays.types([HOLDER], ['receiveonly'], `${a.name}: its folder receives while its volume is away`);
    await waitForDown(client(HOLDER), a.name, 'the app is stopped', { timeout: 120000 });
    await damageHiddenVolume(client(HOLDER).container, a.folderId, lost);
    return had;
  }

  async function comesBack(a, had) {
    const mark = client(HOLDER).getLastEventId();
    await showFolderVolume(client(HOLDER).container, a.folderId);
    await until(a, had, async () => (await a.sh(HOLDER, `mountpoint -q ${a.volume} && echo mounted`)) === 'mounted', 'its volume is mounted again');
    // After a FluxOS start the node's events reach the suite a moment after the mount is seen.
    const since = (event, matches) => client(HOLDER).getEventBuffer().some((e) => e.id > mark && e.event === event && matches(e.data ?? {}));
    const repaired = () => since('volume:repaired', (d) => d.identifier === a.folderId);
    const held = () => since('dataHold:set', (d) => d.identifier === a.identifier && d.reason === REPAIRED);
    await waitFor(() => repaired() && held(), { timeout: 60000, interval: 500, label: `${a.name}: the repair and the hold are told` }).catch(() => {});
    expect(repaired(), 'canary: FluxOS repaired the volume').to.equal(true);
    expect(held(), `${a.name}: held since its repair`).to.equal(true);
    return mark;
  }

  // Both holders have everything, and the copy runs and sends as before.
  async function whole(a, had) {
    await until(a, had, async () => (await stored(a)) === false, 'nothing holds its data any more', 2 * SYNC_MS);
    await until(a, had, () => up(a), 'its component runs again');
    await a.strays.types([HOLDER], ['sendreceive'], `${a.name}: its folder sends again`);
    expect(await holds(a, HOLDER), `${a.name}: what the repaired copy has`).to.deep.equal(a.files);
    await scanFolder(client(HOLDER), a.folderId);
    await waitFor(async () => {
      const now = await holds(a, OTHER);
      return Object.entries(a.files).every(([file, content]) => now[file] === content);
    }, { timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder has everything, the app's last writes among it` });
    expect((await a.ignores(HOLDER)).filter((line) => line.includes('.sav')), `${a.name}: files still held back`).to.deep.equal([]);
    expect(await a.sh(HOLDER, `find ${a.volume} -name "*sync-conflict*" | wc -l`), `${a.name}: conflict copies`).to.equal('0');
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
      await a.strays.types(HOLDERS, ['sendreceive', a.mode === 'g' ? 'receiveonly' : 'sendreceive'], `${a.name}: its folders`);
      await a.inApp(HOLDER, 'sh -c "echo world-0 > /appdata/world.sav; echo players-0 > /appdata/players.sav"');
      await scanFolder(client(HOLDER), a.folderId);
      await a.arrives(OTHER, 'appdata/world.sav', 'world-0', 'its world');
      await a.arrives(OTHER, 'appdata/players.sav', 'players-0', 'its players');
      await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 2), {
        timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists both`,
      });
      /* eslint-enable no-await-in-loop */
    }
  });

  // A case that fails leaves no monitor held and no holders cut off for the next.
  afterEach(async function () {
    this.timeout(120000);
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
    if (cut) {
      await env.healPartition([HOLDER], [OTHER]).catch(() => {});
      cut = false;
    }
    if (down) {
      await startDaemon(client(HOLDER)).catch(() => {});
      down = false;
    }
    if (crashed) {
      await releaseFluxos(client(HOLDER).container).catch(() => {});
      crashed = false;
    }
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  APPS.forEach((a) => {
    it(`${a.mode}: takes back the file the repair left out, and keeps and sends what its app last wrote`, async function () {
      this.timeout(6 * SYNC_MS);
      const had = await damaged(a, ['appdata/players.sav']);
      const mark = await comesBack(a, had);
      await whole(a, had);
      expect(a.strays.reverts(HOLDER, mark).length, 'canary: the missing file was taken back by a revert').to.be.at.least(1);
    });
  });

  it('is released after one scan, nothing reverted, when the repair left out nothing', async function () {
    this.timeout(5 * SYNC_MS);
    const had = await damaged(running, []);
    const mark = await comesBack(running, had);
    await whole(running, had);
    expect(running.strays.reverts(HOLDER, mark), 'reverts since the volume came back').to.deep.equal([]);
  });

  it('waits as it is, stopped, while the other holder is cut off, and is made whole once it is back', async function () {
    this.timeout(7 * SYNC_MS);
    const a = shared;
    const had = await damaged(a, ['appdata/players.sav']);
    await env.partitionGroups([HOLDER], [OTHER]);
    cut = true;
    await dropConnections(client(HOLDER), [client(OTHER)]);
    const from = await counted(a, 'noSource');
    await comesBack(a, had);
    await until(a, had, async () => (await counted(a, 'noSource')) >= from + PASSES, 'passes that found no source for what is missing');
    expect(await stored(a), 'the hold as the node has it stored').to.equal(REPAIRED);
    expect(await volumes.folderType(a, HOLDER), 'its folder').to.equal('receiveonly');
    expect(await up(a), 'its component runs').to.equal(false);
    expect(await holds(a, HOLDER), 'what the copy has').to.deep.equal({ ...a.files, 'appdata/players.sav': '' });

    await env.healPartition([HOLDER], [OTHER]);
    cut = false;
    const peer = await getDeviceId(client(OTHER));
    await waitFor(async () => (await getConnectedDevices(client(HOLDER))).includes(peer), {
      timeout: SYNC_MS, interval: 2000, label: 'the holders\' syncthing are connected again',
    });
    await whole(a, had);
  });

  it('loses nothing its app wrote when FluxOS starts again while those files are held back', async function () {
    this.timeout(7 * SYNC_MS);
    const a = running;
    const had = await damaged(a, ['appdata/players.sav']);
    await volumes.holdMonitor(HOLDER);
    await comesBack(a, had);
    await until(a, had, async () => {
      if ((await a.ignores(HOLDER)).some((line) => line.includes(`last-${round}`))) return true;
      await volumes.onePass(HOLDER);
      return false;
    }, 'its app\'s files are held back from the revert');
    expect(await a.read(HOLDER, 'appdata/players.sav'), 'fixture: the missing file, before the restart').to.equal('');

    await restartFluxos(client(HOLDER).container);
    await whole(a, had);
  });

  // What the app wrote in `damaged` and no other holder has: gone from the copy, and nothing of the other holder's changed.
  async function dropsItsOwn(a, before, written) {
    await waitFor(async () => {
      expect(await holds(a, OTHER, before), `${a.name}: what the other holder has`).to.deep.equal(before);
      const own = await Promise.all(written.map((file) => a.read(HOLDER, file)));
      return own.every((content) => content === '') && Object.entries(await holds(a, HOLDER, before)).every(([file, content]) => content === before[file]);
    }, { timeout: 2 * SYNC_MS, interval: 2000, label: `${a.name}: the copy has what the other holder has, and nothing of its own` });
    expect((await a.ignores(HOLDER)).filter((line) => line.includes('.sav')), `${a.name}: files still held back`).to.deep.equal([]);
  }

  it('is a joining copy when FluxOS started again between its volume going and its repair: the file comes back, and what it holds of its own is reverted', async function () {
    this.timeout(7 * SYNC_MS);
    const a = running;
    const before = { ...a.files };
    const had = await damaged(a, ['appdata/players.sav']);
    const written = Object.keys(a.files).filter((file) => !(file in before));
    a.files = before;
    await restartFluxos(client(HOLDER).container);

    const mark = await comesBack(a, had);
    await until(a, had, async () => (await stored(a)) === false, 'nothing holds its data any more', 2 * SYNC_MS);
    await dropsItsOwn(a, before, written);
    await until(a, had, () => up(a), 'its component runs again');
    await a.strays.types([HOLDER], ['sendreceive'], `${a.name}: its folder sends again`);
    expect(a.strays.reverts(HOLDER, mark).length, 'canary: reverts since the volume came back').to.be.at.least(1);
  });

  it('s: found mounted under a running container by the FluxOS that starts, is held as any repaired volume, and the other holder loses nothing', async function () {
    this.timeout(8 * SYNC_MS);
    const a = shared;
    const { container } = client(HOLDER);
    // The monitor is held, so nothing sets the folder to receive when its volume goes.
    await volumes.holdMonitor(HOLDER);
    const had = await lastWrites(a);
    await hideFolderVolume(container, a.folderId);
    await a.sh(HOLDER, `docker stop -t 10 ${a.container}`);
    await damageHiddenVolume(container, a.folderId, ['appdata/players.sav']);
    expect((await getFolderConfig(client(HOLDER), a.folderId)).type, 'fixture: its folder while its volume is away, the monitor held').to.equal('sendreceive');

    // The repair is made and put on record, and the volume left unmounted: syncthing does not say what its folder is.
    const mark = client(HOLDER).getLastEventId();
    down = true;
    await stopDaemon(client(HOLDER));
    await showFolderVolume(container, a.folderId);
    await client(HOLDER).waitForEvent('volume:repaired', (d) => d.identifier === a.folderId, SYNC_MS, { afterId: mark });
    await client(HOLDER).waitForEvent(
      'reconciler:actuated', (d) => d.identifier === a.identifier && d.action === 'volumeUnavailable' && d.reason === NOT_ESTABLISHED, SYNC_MS, { afterId: mark },
    );
    expect(await mounted(a), 'fixture: its volume is mounted while syncthing does not answer').to.equal(false);

    // The node goes down, and comes back with the volume mounted, the container running and syncthing paused, as at every start of a node.
    crashed = true;
    await crashFluxos(container, { hold: true });
    await a.sh(HOLDER, `mount -o loop,nosuid,nodev ${folderVolumeImage(a.folderId)} ${a.volume}`);
    await a.sh(HOLDER, `docker start ${a.container}`);
    expect([await mounted(a), await up(a)], 'fixture: its volume is mounted, and its container runs').to.deep.equal([true, true]);
    expect(await a.read(HOLDER, 'appdata/players.sav'), 'fixture: the file the repair left out').to.equal('');
    await startDaemon(client(HOLDER), { paused: true });
    down = false;
    expect((await getFolderConfig(client(HOLDER), a.folderId)).type, 'fixture: its folder as syncthing comes back').to.equal('sendreceive');
    const started = client(HOLDER).getLastEventId();
    await releaseFluxos(container);
    crashed = false;

    const heldSince = () => client(HOLDER).getEventBuffer().some((e) => e.id > started && e.event === 'dataHold:set'
      && e.data?.identifier === a.identifier && e.data.reason === REPAIRED);
    await until(a, had, heldSince, 'its data is held as a repaired volume\'s');
    await waitForDown(client(HOLDER), a.name, 'its component is stopped while its data is held', { timeout: 120000 });
    await whole(a, had);
    expect(a.strays.reverts(HOLDER, started).length, 'canary: the missing file was taken back by a revert').to.be.at.least(1);
  });

  it('g: beside a holder that has taken the app over, takes the file back and drops what it had not sent', async function () {
    this.timeout(7 * SYNC_MS);
    const a = elected;
    const before = { ...a.files };
    const had = await damaged(a, ['appdata/players.sav']);
    const written = Object.keys(a.files).filter((file) => !(file in before));
    a.files = before;
    await electMaster(a.name, client(OTHER).ip);
    await waitForUp(client(OTHER), a.name, `${a.name} runs on the other holder`, { timeout: SYNC_MS, interval: 3000 });

    const mark = await comesBack(a, had);
    await until(a, had, async () => (await stored(a)) === false, 'nothing holds its data any more', 2 * SYNC_MS);
    await dropsItsOwn(a, before, written);
    expect(await up(a), 'the old primary\'s component runs').to.equal(false);
    expect(await isAppContainerRunning(client(OTHER).container, a.name), 'the other holder\'s component runs').to.equal(true);
    await a.strays.types(HOLDERS, ['receiveonly', 'sendreceive'], `${a.name}: the old primary receives and the other holder sends`);
    expect(a.strays.reverts(HOLDER, mark).length, 'canary: reverts since the volume came back').to.be.at.least(1);
  });
});
