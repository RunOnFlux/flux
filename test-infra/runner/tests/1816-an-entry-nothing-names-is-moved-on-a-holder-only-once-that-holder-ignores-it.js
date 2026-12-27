// upgrades-from: release
/*
 * An entry nothing names at the top of a replicated volume is moved into
 * `backup/unclaimed` on a holder only once that holder's syncthing ignores the
 * entry, so no other holder loses its copy.
 *
 * Two nodes hold two `r:` apps, both on the release, where every name at a
 * volume's top replicates. Each app has a folder and a file nothing names, on
 * both holders. One app's lines can ignore every other name (`/*`); the other has
 * a mount named `lo[g]s`, a name that cannot stand as an ignore line, so its
 * folder never gets `/*`. Then, in order:
 *   - one holder takes this build with its syncthing monitor held before it
 *     reaches any folder. A reconcile pass of each component runs to its end
 *     and syncthing scans what it left: nothing is moved on either holder;
 *   - the monitor is released. The first app's entries are moved once its folder
 *     ignores every other name, and the holder on the release keeps its own. A
 *     temporary file of syncthing's at the top is not among them;
 *   - the second app's entries stay where they are and still replicate;
 *   - the other holder takes this build and moves its own: each holder then has
 *     what it moved;
 *   - a specification that drops a mount reaches one holder with its monitor
 *     held: the mount's folder stays through a reconcile, is moved once the
 *     monitor has taken `!/mods` out of the folder's lines, and the holder still
 *     on the earlier specification keeps its own.
 *
 * Real syncthing, because every claim is about what crossed between two nodes.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { restoreStartConfig } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { isDaemonUp, scanFolder } from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries, MONITOR_BEFORE_FOLDERS } from '../framework/stray-entries.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const LATER = 1; // stays on the release until the fourth case
const FIRST = 2; // takes this build first
const HOLDERS = [LATER, FIRST];
const FILE = 'settings.json';
const SYNC_MS = 300000;
const IGNORES_OTHER_NAMES = '/*';

describe('an entry nothing names is moved on a holder only once that holder ignores it', function () {
  let env;
  let namedApp;
  let mark;
  dumpLogsOnFailure(() => env);

  const ts = Date.now();
  const app = (name) => {
    const holders = fileMountHolders(() => env, { appName: name, file: FILE, syncMs: SYNC_MS });
    return { name, ...holders, strays: strayEntries(() => env, holders, SYNC_MS) };
  };
  const named = app(`e2estraynamed${ts}`); // its lines can ignore every other name
  const unnamed = app(`e2estrayglob${ts}`); // its mount lo[g]s keeps `/*` out of its lines
  const first = () => env.clients[FIRST];
  const later = () => env.clients[LATER];
  const hashOn = async (node, name) => (await dbClient(node + 1).localApp(name))?.hash;

  before(async function () {
    this.timeout(900000);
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
    await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(env.clients[i]), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));

    await Promise.all([named, unnamed].map((a) => pushBusybox(a.name, 'v1')));
    namedApp = await buildSeedableSyncthingApp({ name: named.name, mode: 'r', extraMounts: [`f:${FILE}:/etc/${FILE}`, 'm:mods:/mods'] });
    const unnamedApp = await buildSeedableSyncthingApp({ name: unnamed.name, mode: 'r', extraMounts: [`f:${FILE}:/etc/${FILE}`, 'm:lo[g]s:/logs'] });
    await installOnNodes(env, namedApp, HOLDERS);
    await installOnNodes(env, unnamedApp, HOLDERS);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [named, unnamed]) {
      // eslint-disable-next-line no-await-in-loop
      await a.strays.types(HOLDERS, ['sendreceive', 'sendreceive'], `both holders of ${a.name}, on the release, send and receive the folder`);
      // eslint-disable-next-line no-await-in-loop
      await a.strays.put(LATER);
      // eslint-disable-next-line no-await-in-loop
      await a.strays.reach(FIRST);
    }
    await named.sh(LATER, `echo kept > ${named.volume}/mods/kept.txt`);
    await scanFolder(later(), named.folderId);
    await named.arrives(FIRST, 'mods/kept.txt', 'kept', 'the file in the named mount');
  });

  afterTeardown(async function () {
    if (env) {
      await first().releaseAllCheckpoints().catch(() => {});
      await restoreStartConfig(first().container).catch(() => {});
    }
    await env?.teardown();
  });

  it('moves nothing on the holder that takes this build until its syncthing monitor has passed', async function () {
    this.timeout(SYNC_MS + 600000);
    mark = first().getLastEventId();
    await env.upgradeNode(FIRST, { tag: env.nodeImageTag(RING), startPatch: { testCheckpointsHeldAtStart: [MONITOR_BEFORE_FOLDERS] } });
    await first().waitForEvent('checkpoint:held', (d) => d.name === MONITOR_BEFORE_FOLDERS, SYNC_MS, { afterId: mark });
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [named, unnamed]) {
      // eslint-disable-next-line no-await-in-loop
      await a.strays.reconciled(FIRST);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.ignores(FIRST), `${a.name}: the lines the release left`).to.not.include(IGNORES_OTHER_NAMES);
      // Syncthing, under those lines, has scanned whatever the pass left and sent it on.
      // eslint-disable-next-line no-await-in-loop
      await a.strays.crosses(FIRST, LATER, 'while-the-monitor-is-held');
      // eslint-disable-next-line no-await-in-loop
      await a.inSync(LATER);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.strays.atTop(FIRST), `${a.name}: the entries at the top`).to.deep.equal(['x', 'y']);
      expect(a.strays.moves(FIRST, mark), `${a.name}: moves`).to.have.lengthOf(0);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.strays.atTop(LATER), `${a.name}: the entries on the holder still on the release`).to.deep.equal(['x', 'y']);
    }
  });

  it('moves them once syncthing ignores every other name, and the holder on the release keeps its own', async function () {
    this.timeout(2 * SYNC_MS + 300000);
    // As syncthing names a file it is part way through pulling to the top.
    const pulling = `.syncthing.${FILE}.tmp`;
    await named.sh(FIRST, `chattr -i ${named.volume}; echo part > ${named.volume}/${pulling}`);
    await first().releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    await restoreStartConfig(first().container);

    await named.strays.moved(FIRST, mark);
    expect(await named.read(FIRST, pulling), 'syncthing\'s temporary file at the top').to.equal('part');
    expect(await named.sh(FIRST, `ls -A ${named.volume}/backup/unclaimed | tr "\\n" " "`), 'what was moved').to.not.include(pulling);
    expect(await named.ignores(FIRST)).to.include(IGNORES_OTHER_NAMES);
    expect(await named.strays.unclaimed(FIRST), 'what the upgraded holder moved').to.deep.equal(['x', 'y']);
    // Its folder sends, so its file mount has its place in the folder.
    await named.oneFile(FIRST);

    await named.strays.crosses(FIRST, LATER, 'after-the-move');
    await named.inSync(LATER);
    expect(await named.strays.atTop(LATER), 'the entries on the holder still on the release').to.deep.equal(['x', 'y']);
  });

  it('leaves them where they are, still replicating, in a folder whose lines cannot ignore every other name', async function () {
    this.timeout(2 * SYNC_MS + 300000);
    await unnamed.strays.monitored(FIRST);

    expect(await unnamed.ignores(FIRST)).to.not.include(IGNORES_OTHER_NAMES);
    expect(await unnamed.strays.atTop(FIRST)).to.deep.equal(['x', 'y']);
    expect(unnamed.strays.moves(FIRST, mark)).to.have.lengthOf(0);

    await unnamed.sh(FIRST, `echo changed > ${unnamed.volume}/note.txt`);
    await scanFolder(first(), unnamed.folderId);
    await unnamed.arrives(LATER, 'note.txt', 'changed', 'the change to the file nothing names');
  });

  it('moves its own on the second holder to take this build, and each holder keeps what it moved', async function () {
    this.timeout(SYNC_MS + 600000);
    const from = later().getLastEventId();
    await env.upgradeNode(LATER, { tag: env.nodeImageTag(RING) });

    await named.strays.moved(LATER, from);
    expect(await named.strays.unclaimed(LATER), 'what the second holder moved').to.deep.equal(['x', 'y']);
    await named.inSync(FIRST);
    expect(await named.strays.unclaimed(FIRST), 'what the first holder moved').to.deep.equal(['x', 'y']);
  });

  it('moves the folder of a mount a specification drops only once the holder ignores it, and the other holder keeps its own', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    const from = first().getLastEventId();
    await first().holdCheckpoint(MONITOR_BEFORE_FOLDERS);
    await first().waitForEvent('checkpoint:held', (d) => d.name === MONITOR_BEFORE_FOLDERS, SYNC_MS, { afterId: from });

    const updated = await buildSeedableUpdate(namedApp, (spec) => { spec.compose[0].containerData = `r:/appdata|f:${FILE}:/etc/${FILE}`; });
    await deliverApp(env, updated, [FIRST]);
    await waitFor(async () => (await hashOn(FIRST, named.name)) === updated.spec.hash, {
      timeout: SYNC_MS, interval: 2000, label: 'the first holder runs the specification without the mount',
    });
    // A reconcile of the component on that specification.
    await named.restartApp(FIRST);
    expect(await named.read(FIRST, 'mods/kept.txt'), 'the dropped mount\'s folder, with the monitor held').to.equal('kept');
    expect(named.strays.moves(FIRST, from, ['mods'])).to.have.lengthOf(0);

    await first().releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    await named.strays.moved(FIRST, from, ['mods']);
    expect(await named.ignores(FIRST), 'the folder\'s lines once the mount is gone').to.not.include('!/mods');
    expect(await named.read(FIRST, 'backup/unclaimed/mods/kept.txt')).to.equal('kept');

    await named.strays.crosses(FIRST, LATER, 'after-the-mount-went');
    await named.inSync(LATER);
    expect(await named.read(LATER, 'mods/kept.txt'), 'the mount on the holder whose specification still has it').to.equal('kept');

    const fromLater = later().getLastEventId();
    await deliverApp(env, updated, [LATER]);
    await named.strays.moved(LATER, fromLater, ['mods']);
    expect(await named.read(LATER, 'backup/unclaimed/mods/kept.txt')).to.equal('kept');
    expect(await named.read(FIRST, 'backup/unclaimed/mods/kept.txt')).to.equal('kept');
  });
});
