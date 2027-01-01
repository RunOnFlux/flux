// weight: heavy
/*
 * A folder that sends and has lost syncthing's marker is given it back only once its data
 * is found on its volume; one whose data went with it is made to receive, its component
 * stops, and no other holder loses anything.
 *
 * Syncthing puts a folder without its `.stfolder` in error, and reads the volume again
 * once the marker is there: files its index lists and the volume has not are then deleted
 * on every other holder of a folder that sends. Two nodes hold every app. With the monitor
 * held on one of them, the marker goes from its volume, syncthing finds it gone, and then
 * the data goes too or stays; the monitor runs again and finds the folder so:
 *   - it receives: it is out of error within the next passes, and takes the next save;
 *   - it sends and has its data (`g:`, `r:` and `s:`), or never had any but an empty file
 *     mount: it is out of error as soon, still sends, its component never stopped, and its
 *     next save reaches the other holder;
 *   - it sends and its data went, a save (`g:`, `r:` and `s:`) or the owner's empty files:
 *     its component stops and it receives. The other holder has the data throughout, a scan
 *     of the folder on each holder included, and the data comes back: at once to an `r:` or
 *     `s:` app's holder, which runs again, and to the `g:` app's once FDM has moved the app
 *     to the other holder.
 *
 * Real syncthing, whose error and scan are the subject; its own watch of the files is on.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolderStatus, holdsEveryFile, scanFolder,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries, MONITOR_BEFORE_FOLDERS } from '../framework/stray-entries.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // runs every app
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const SAVE = 'appdata/world.sav';
const EMPTY_FILES = ['appdata/a.lock', 'appdata/b.marker'];
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
const PHANTOM = 'phantom_index_empty_disk';

describe('a folder that lost syncthing\'s marker', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  // What each volume holds: a save, the owner's empty files, or nothing but its file mount.
  const app = (mode, holds, tag) => {
    const name = `e2emk${mode}${tag}${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
    return {
      name, mode, holds, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const standby = app('g', 'save', 'standby');
  const keeping = [app('g', 'save', 'keeps'), app('r', 'save', 'keeps'), app('s', 'save', 'keeps'), app('r', 'nothing', 'bare'), app('g', 'nothing', 'bare')];
  const losing = [app('r', 'save', 'loses'), app('s', 'save', 'loses'), app('g', 'save', 'loses'), app('r', 'emptyFiles', 'marks')];
  const ALL = [standby, ...keeping, ...losing];

  const state = async (a, node) => (await getFolderStatus(client(node), a.folderId)).state;
  const hasMarker = async (a, node) => (await a.inode(node, '.stfolder')) !== '';
  const hasData = async (a, node) => {
    if (a.holds === 'emptyFiles') return (await a.sh(node, `cd ${a.volume} && ls ${EMPTY_FILES.join(' ')} 2>/dev/null | wc -l`)) === String(EMPTY_FILES.length);
    return (await a.read(node, SAVE)) === 'world-1';
  };
  const count = (a, node, decision) => client(node).getDecisionCount('syncthing:folderPass', a.folderId, decision);
  const holdMonitor = async (node) => {
    await client(node).holdCheckpoint(MONITOR_BEFORE_FOLDERS);
    await waitFor(async () => (await client(node).holdCheckpoint(MONITOR_BEFORE_FOLDERS)).parked.some((entry) => entry.name === MONITOR_BEFORE_FOLDERS), {
      timeout: 60000, interval: 500, label: `node ${node}: the monitor is held before it looks at its folders`,
    });
  };

  // The marker goes and syncthing halts the folder; then the data goes, if it does. The monitor finds it so.
  async function loseMarker(a, node, { data = false } = {}) {
    await holdMonitor(node);
    await a.sh(node, `chattr -i ${a.volume}; rm -rf ${a.volume}/.stfolder`);
    await scanFolder(client(node), a.folderId);
    await waitFor(async () => (await state(a, node)) === 'error', { timeout: 60000, interval: 500, label: `${a.name}: syncthing has halted the folder on node ${node}` });
    if (data) {
      await a.sh(node, `find ${a.volume}/appdata -mindepth 1 -delete`);
      expect(await hasData(a, node), 'fixture: its data on the holder that lost it').to.equal(false);
    }
    const mark = client(node).getLastEventId();
    await client(node).releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    return mark;
  }
  // Well inside the eleven minutes in which syncthing scans the folder by itself.
  const outOfError = (a, node) => waitFor(async () => (await hasMarker(a, node)) && (await state(a, node)) === 'idle', {
    timeout: 60000, interval: 1000, label: `${a.name}: the folder on node ${node} has its marker and is out of error`,
  });

  before(async function () {
    this.timeout(1700000);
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
    await resetFdm();
    await Promise.all(ALL.map((a) => pushBusybox(a.name, 'v1')));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of ALL) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({ name: a.name, mode: a.mode, instances: 2, extraMounts: [FILE_MOUNT] });
      if (a.mode === 'g') await electMaster(a.name, client(HOLDER).ip);
      await installOnNodes(env, built, [HOLDER]);
      await waitForUp(client(HOLDER), a.name, `${a.name} runs on its holder`, { timeout: SYNC_MS, interval: 3000 });
      await installOnNodes(env, built, [OTHER]);
      await a.strays.types(HOLDERS, ['sendreceive', a.mode === 'g' ? 'receiveonly' : 'sendreceive'], `${a.name}: its folders`);
      if (a.holds === 'save') await a.sh(HOLDER, `echo world-1 > ${a.volume}/${SAVE}`);
      if (a.holds === 'emptyFiles') await a.sh(HOLDER, `cd ${a.volume} && touch ${EMPTY_FILES.join(' ')}`);
      await scanFolder(client(HOLDER), a.folderId);
      if (a.holds !== 'nothing') {
        await waitFor(() => hasData(a, OTHER), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: its data reaches the other holder` });
        await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 1), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists it` });
      }
      /* eslint-enable no-await-in-loop */
    }
  });

  // A case that fails leaves no monitor held for the next.
  afterEach(async function () {
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('is out of error at once where it receives, and takes the next save', async function () {
    this.timeout(2 * SYNC_MS + 120000);
    await loseMarker(standby, OTHER);
    await outOfError(standby, OTHER);
    await standby.sh(HOLDER, `echo world-2 > ${standby.volume}/${SAVE}`);
    await scanFolder(client(HOLDER), standby.folderId);
    await standby.arrives(OTHER, SAVE, 'world-2', 'the next save');
  });

  keeping.forEach((a) => {
    it(`${a.mode}, ${a.holds}: is out of error at once where it sends and has all it had, its component never stopped`, async function () {
      this.timeout(2 * SYNC_MS + 120000);
      const started = await a.startedAt(HOLDER);
      const checked = await count(a, HOLDER, 'mountVerified');
      await loseMarker(a, HOLDER);
      await outOfError(a, HOLDER);
      expect(await count(a, HOLDER, 'mountVerified'), 'canary: its data was looked for').to.be.greaterThan(checked);
      expect(await count(a, HOLDER, 'mountUnsafe'), 'passes that held the folder out as one whose data is gone').to.equal(0);
      await a.strays.types([HOLDER], ['sendreceive'], `${a.name}: still sends`);
      expect(await a.startedAt(HOLDER), 'when its component started').to.equal(started);

      await a.sh(HOLDER, `echo world-2 > ${a.volume}/${SAVE}`);
      await scanFolder(client(HOLDER), a.folderId);
      await a.arrives(OTHER, SAVE, 'world-2', 'its next save');
    });
  });

  losing.forEach((a) => {
    it(`${a.mode}, ${a.holds}: is stopped and receives when its data went too, and the other holder loses nothing`, async function () {
      this.timeout(4 * SYNC_MS + 120000);
      const keeps = async () => expect(await hasData(a, OTHER), 'its data on the other holder').to.equal(true);
      const until = (condition, label, timeout = SYNC_MS) => waitFor(async () => {
        await keeps();
        return condition();
      }, { timeout, interval: 1000, label: `${a.name}: ${label}` });

      const mark = await loseMarker(a, HOLDER, { data: true });
      await until(() => client(HOLDER).getEventBuffer().some((e) => e.id > mark && e.event === 'reconciler:desiredChanged'
        && e.data?.identifier === a.identifier && e.data.state === 'stopped' && String(e.data.reason).includes(PHANTOM)), 'its component is held over a stale index');
      await until(() => client(HOLDER).getEventBuffer().some((e) => e.id > mark && e.event === 'reconciler:actuated'
        && e.data?.identifier === a.identifier && e.data.action === 'stopped'), 'its component is stopped');
      await until(() => hasMarker(a, HOLDER), 'its marker is made once it receives');
      // Whatever a scan can publish, on either side, it has.
      await Promise.all(HOLDERS.map((node) => scanFolder(client(node), a.folderId)));
      await until(async () => (await state(a, HOLDER)) !== 'error', 'its folder is out of error');
      await keeps();

      const runner = a.mode === 'g' ? OTHER : HOLDER;
      if (a.mode === 'g') await electMaster(a.name, client(OTHER).ip);
      if (a.mode === 'g') await waitForUp(client(OTHER), a.name, `${a.name}: the other holder runs it`, { timeout: SYNC_MS, interval: 3000 });
      await until(() => hasData(a, HOLDER), 'its data is back on the holder that lost it', 2 * SYNC_MS);
      await waitForUp(client(runner), a.name, `${a.name}: its component runs`, { timeout: SYNC_MS, interval: 3000 });
      await Promise.all(HOLDERS.map((node) => scanFolder(client(node), a.folderId)));
      await keeps();
    });
  });
});
