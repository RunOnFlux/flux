// upgrades-from: release
/*
 * An entry nothing names at the top of a `g:` app's volume is moved into
 * `backup/unclaimed` on a holder only once that holder's syncthing ignores the
 * entry, whether the holder's folder sends or only receives, so no other holder
 * loses its copy: not at once, and not when a standby that moved it becomes the
 * primary.
 *
 * Two nodes hold two `g:` apps, both on the release. The node that takes this
 * build first is the standby of one app and the primary of the other. Each app
 * has a folder and a file nothing names, on both holders. Then, in order:
 *   - that node takes this build with its syncthing monitor held before it
 *     reaches any folder. A reconcile pass of each component runs to its end
 *     and syncthing scans what it left: nothing is moved on either holder;
 *   - the monitor is released. Both apps' entries are moved once their folders
 *     ignore every other name. The other holder, on the release, keeps its own
 *     under each app, and the standby's folder holds no delete it has yet to send;
 *   - the standby adds no file-mounts entry to the folder it only receives, so
 *     nothing there is reverted, while the primary's file mount has its place in
 *     the folder it sends;
 *   - the primary of the first app goes down and the standby that moved its
 *     entries becomes the primary: its index holds no delete of them, and the
 *     earlier primary, returned as a standby on the release, keeps its own.
 *
 * Real syncthing, because every claim is about what crossed between two nodes.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { crashFluxos, releaseFluxos, restoreStartConfig } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolderStatus, getFileInfo, scanFolder,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries, MONITOR_BEFORE_FOLDERS } from '../framework/stray-entries.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const LATER = 1; // stays on the release
const FIRST = 2; // takes this build
const FILE = 'settings.json';
const SYNC_MS = 300000;
const IGNORES_OTHER_NAMES = '/*';

describe('an entry nothing names on a g: app is moved on a holder only once that holder ignores it', function () {
  let env;
  let mark;
  dumpLogsOnFailure(() => env);

  const ts = Date.now();
  const app = (name, primary, standby) => {
    const holders = fileMountHolders(() => env, { appName: name, file: FILE, syncMs: SYNC_MS });
    return {
      name, primary, standby, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const standbyFirst = app(`e2estraystandby${ts}`, LATER, FIRST);
  const primaryFirst = app(`e2estrayprimary${ts}`, FIRST, LATER);
  const APPS = [standbyFirst, primaryFirst];
  const first = () => env.clients[FIRST];

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      nodeImageTags: { [LATER]: BASE_TAG, [FIRST]: BASE_TAG },
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all([LATER, FIRST].map((i) => waitFor(() => isDaemonUp(env.clients[i]), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await resetFdm();

    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      // eslint-disable-next-line no-await-in-loop
      await pushBusybox(a.name, 'v1');
      // eslint-disable-next-line no-await-in-loop
      const built = await buildSeedableSyncthingApp({
        name: a.name, mode: 'g', instances: 2, extraMounts: [`f:${FILE}:/etc/${FILE}`],
      });
      // eslint-disable-next-line no-await-in-loop
      await electMaster(a.name, env.clients[a.primary].ip);
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, built, [a.primary]);
      // eslint-disable-next-line no-await-in-loop
      await waitForUp(env.clients[a.primary], a.name, `the primary of ${a.name} runs it`, { timeout: 300000, interval: 3000 });
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, built, [a.standby]);
      // eslint-disable-next-line no-await-in-loop
      await a.strays.types([a.primary, a.standby], ['sendreceive', 'receiveonly'], `${a.name}: the primary sends and the standby receives, on the release`);
      // eslint-disable-next-line no-await-in-loop
      await a.strays.put(a.primary);
      // eslint-disable-next-line no-await-in-loop
      await a.strays.reach(a.standby);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.inode(FIRST, FILE), `${a.name}: the file mount at the top, on the release`).to.match(/^[0-9]+ regular( empty)? file$/);
    }
  });

  afterTeardown(async function () {
    if (env) {
      await first().releaseAllCheckpoints().catch(() => {});
      await restoreStartConfig(first().container).catch(() => {});
      await releaseFluxos(env.clients[LATER].container).catch(() => {});
    }
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('moves nothing on the holder that takes this build until its syncthing monitor has passed', async function () {
    this.timeout(SYNC_MS + 600000);
    mark = first().getLastEventId();
    await env.upgradeNode(FIRST, { tag: env.nodeImageTag(RING), startPatch: { testCheckpointsHeldAtStart: [MONITOR_BEFORE_FOLDERS] } });
    await first().waitForEvent('checkpoint:held', (d) => d.name === MONITOR_BEFORE_FOLDERS, SYNC_MS, { afterId: mark });
    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      // eslint-disable-next-line no-await-in-loop
      await a.strays.reconciled(FIRST);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.ignores(FIRST), `${a.name}: the lines the release left`).to.not.include(IGNORES_OTHER_NAMES);
      // Syncthing, under those lines, has scanned whatever the pass left; what the
      // primary writes after it crosses once the scan's changes have.
      // eslint-disable-next-line no-await-in-loop
      await scanFolder(first(), a.folderId);
      // eslint-disable-next-line no-await-in-loop
      await a.strays.crosses(a.primary, a.standby, 'while-the-monitor-is-held');
      // eslint-disable-next-line no-await-in-loop
      await a.inSync(a.standby);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.strays.atTop(FIRST), `${a.name}: the entries at the top`).to.deep.equal(['x', 'y']);
      expect(a.strays.moves(FIRST, mark), `${a.name}: moves`).to.have.lengthOf(0);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.strays.atTop(LATER), `${a.name}: the entries on the holder still on the release`).to.deep.equal(['x', 'y']);
    }
    const status = await getFolderStatus(first(), standbyFirst.folderId);
    expect(status.receiveOnlyChangedDeletes, 'deletes the standby has yet to send').to.equal(0);
  });

  it('moves them once syncthing ignores every other name, and the holder on the release keeps its own', async function () {
    this.timeout(3 * SYNC_MS + 300000);
    await first().releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    await restoreStartConfig(first().container);

    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      // eslint-disable-next-line no-await-in-loop
      await a.strays.moved(FIRST, mark);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.ignores(FIRST), a.name).to.include(IGNORES_OTHER_NAMES);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.strays.unclaimed(FIRST), `${a.name}: what the upgraded holder moved`).to.deep.equal(['x', 'y']);
      // eslint-disable-next-line no-await-in-loop
      await a.strays.crosses(a.primary, a.standby, 'after-the-move');
      // eslint-disable-next-line no-await-in-loop
      await a.inSync(a.standby);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.strays.atTop(LATER), `${a.name}: the entries on the holder still on the release`).to.deep.equal(['x', 'y']);
    }
    const status = await getFolderStatus(first(), standbyFirst.folderId);
    expect(status.receiveOnlyChangedDeletes, 'deletes the standby has yet to send').to.equal(0);
  });

  it('adds nothing to the folder it only receives, and settles the file mount of the folder it sends', async function () {
    this.timeout(3 * SYNC_MS);
    // The primary of this app is on the release, where no volume has a file-mounts folder.
    const received = standbyFirst;
    const passes = await received.strays.reconcilePasses(FIRST);
    await received.strays.monitored(FIRST, 3);
    await received.strays.reconciled(FIRST, passes);
    expect(await received.strays.copyCount(FIRST, 'received'), 'reconcile passes that found the folder one this node only receives').to.be.greaterThan(0);
    expect(await received.inode(FIRST, `file-mounts/${FILE}`), 'the file-mounts entry on the standby').to.equal('');
    expect(received.strays.reverts(FIRST, mark), 'reverts of the standby\'s folder').to.have.lengthOf(0);

    await primaryFirst.oneFile(FIRST);
  });

  it('deletes nothing on the other holder when the standby that moved them becomes the primary', async function () {
    this.timeout(5 * SYNC_MS + 300000);
    const a = standbyFirst;
    // The primary's FluxOS and its container go, with no announcement.
    await crashFluxos(env.clients[LATER].container, { hold: true });
    await a.sh(LATER, `docker kill ${a.container}`);
    await electMaster(a.name, first().ip);
    await a.strays.types([FIRST], ['sendreceive'], `${a.name}: the upgraded holder's folder sends`);
    await waitForUp(first(), a.name, 'the upgraded holder runs the app', { timeout: SYNC_MS, interval: 3000 });
    // Its folder sends now: the file mount has its place in the folder.
    await a.oneFile(FIRST);
    // What the node that now sends holds of each entry it moved is a record of a
    // name it ignores, not a delete it would send.
    // eslint-disable-next-line no-restricted-syntax
    for (const name of ['note.txt', 'stray']) {
      // eslint-disable-next-line no-await-in-loop
      const record = await getFileInfo(first(), a.folderId, name);
      expect(record.local?.deleted, `${name}: a delete in the sending holder's index`).to.equal(false);
    }

    // The earlier primary returns, on the release, and takes the folder from the
    // node that sends.
    await releaseFluxos(env.clients[LATER].container);
    await a.strays.types([LATER], ['receiveonly'], `${a.name}: the returned holder's folder receives`);
    await a.strays.crosses(FIRST, LATER, 'after-the-return');
    await a.inSync(LATER);
    expect(await a.strays.atTop(LATER), 'the entries on the holder still on the release').to.deep.equal(['x', 'y']);
    expect(await a.strays.unclaimed(FIRST), 'what the upgraded holder moved').to.deep.equal(['x', 'y']);
  });
});
