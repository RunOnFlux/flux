// upgrades-from: release
/*
 * A holder whose volume holds no data sends its folder, and runs its component,
 * beside a holder that has an entry it ignores; a holder whose volume was emptied
 * does not.
 *
 * An `r:` app and a `g:` app, each with an empty `appdata`, are held by two nodes on
 * the release, where every name at a volume's top replicates. A folder and a file
 * nothing names are put at the top of each and reach the other holder. That is all
 * the cluster's index holds bytes of. One holder, the `g:` app's primary, takes this
 * build, ignores the entries and moves its own away, so no name that replicates
 * there holds a file with bytes. Then:
 *   - FluxOS is started again on it: both folders still send and both components
 *     still run;
 *   - a node on this build is given the `r:` app: its folder comes to send and its
 *     component starts;
 *   - a third `r:` app has a save on two holders of this build. One holder's volume
 *     is emptied while its FluxOS is down: once started, FluxOS stops the component
 *     and the folder does not send until the save is back, and the other holder has
 *     its save throughout;
 *   - the node on this build is given the `g:` app, the primary goes, and the node
 *     takes over: its folder sends and its component runs;
 *   - the holder on the release has its entries of both apps throughout.
 *
 * Two more `r:` apps on the two holders of this build, each with a file mount, hold
 * no bytes at all: one nothing but its file mount's empty file, the other two empty
 * files of the owner's in `appdata` as well. Syncthing counts an empty file as a
 * file. Both still send and run when FluxOS starts again; the second, with its
 * volume emptied on one holder, is stopped there and sends nothing until its files
 * are back, and the other holder has them throughout.
 *
 * Real syncthing, because what each holder's index says of its own copy and of the
 * other's entry is the subject.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { crashFluxos, releaseFluxos, isAppContainerRunning } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolders, holdsEveryFile, scanFolder,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const RELEASE = 1; // stays on the release, with the entries
const UPGRADED = 2; // takes this build, then has FluxOS started again
const GIVEN = 3; // on this build, given each app once the entries exist
const SYNC_MS = 300000;
const PHANTOM = 'phantom_index_empty_disk';
const SAVE = 'appdata/world.sav';
const EMPTY_FILES = ['appdata/a.lock', 'appdata/b.marker'];
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';

describe('a holder whose volume holds no data sends beside a holder with an entry it ignores', function () {
  let env;
  let rApp;
  let gApp;
  dumpLogsOnFailure(() => env);

  const ts = Date.now();
  const app = (name) => {
    const holders = fileMountHolders(() => env, { appName: name, file: 'unused', syncMs: SYNC_MS });
    return { name, ...holders, strays: strayEntries(() => env, holders, SYNC_MS) };
  };
  const r = app(`e2enodatar${ts}`);
  const g = app(`e2enodatag${ts}`);
  const saved = app(`e2enodatasave${ts}`);
  const marked = app(`e2enodatamark${ts}`); // a file mount and two empty files of the owner's
  const bare = app(`e2enodatabare${ts}`); // a file mount and nothing else
  const client = (node) => env.clients[node];
  const isUp = (node, a) => isAppContainerRunning(client(node).container, a.name);
  const folderType = async (node, a) => (await getFolders(client(node))).find((folder) => folder.id === a.folderId)?.type;
  const count = (node, a, name, decision) => client(node).getDecisionCount(name, a.folderId, decision);
  // Files with bytes under the names that replicate on a holder of this build.
  const dataFiles = async (node, a) => Number(await a.sh(node, `find ${a.volume}/appdata -type f -size +0 | wc -l`));
  const holdsEmptyFiles = async (node, a) => (await a.sh(node, `cd ${a.volume} && ls ${EMPTY_FILES.join(' ')} 2>/dev/null | wc -l`)) === String(EMPTY_FILES.length);
  const everyFileArrives = (node, a) => waitFor(() => holdsEveryFile(client(node), a.folderId, EMPTY_FILES.length), {
    timeout: SYNC_MS, interval: 2000, label: `node ${node}'s index lists every file of ${a.name}`,
  });
  const refusals = async (node, a) => (await count(node, a, 'syncthing:promotionRefused', PHANTOM)) + (await count(node, a, 'syncthing:seedRefused', PHANTOM));

  before(async function () {
    this.timeout(1500000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      syncthing: 'binary',
      tickerAutostart: false,
      nodeImageTags: { [RELEASE]: BASE_TAG, [UPGRADED]: BASE_TAG },
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all([RELEASE, UPGRADED, GIVEN].map((i) => waitFor(() => isDaemonUp(client(i)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await resetFdm();
    await Promise.all([r, g, saved, marked, bare].map((a) => pushBusybox(a.name, 'v1')));

    rApp = await buildSeedableSyncthingApp({ name: r.name, mode: 'r', instances: 3 });
    await installOnNodes(env, rApp, [RELEASE, UPGRADED]);
    await r.strays.types([RELEASE, UPGRADED], ['sendreceive', 'sendreceive'], 'r: both holders, on the release, send and receive the folder');
    await r.strays.put(RELEASE);
    await r.strays.reach(UPGRADED);

    gApp = await buildSeedableSyncthingApp({ name: g.name, mode: 'g', instances: 3 });
    await electMaster(g.name, client(UPGRADED).ip);
    await installOnNodes(env, gApp, [UPGRADED]);
    await waitForUp(client(UPGRADED), g.name, 'g: the primary runs it', { timeout: SYNC_MS, interval: 3000 });
    await installOnNodes(env, gApp, [RELEASE]);
    await g.strays.types([UPGRADED, RELEASE], ['sendreceive', 'receiveonly'], 'g: the primary sends and the standby receives, on the release');
    await g.strays.put(UPGRADED);
    await g.strays.reach(RELEASE);

    const mark = client(UPGRADED).getLastEventId();
    await env.upgradeNode(UPGRADED, { tag: env.nodeImageTag(RING) });
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [r, g]) {
      // eslint-disable-next-line no-await-in-loop
      await a.strays.moved(UPGRADED, mark);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.ignores(UPGRADED), `fixture: ${a.name}: the upgraded holder ignores every other name`).to.include('/*');
      // eslint-disable-next-line no-await-in-loop
      expect(await dataFiles(UPGRADED, a), `fixture: ${a.name}: files with bytes under the names that replicate`).to.equal(0);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.strays.atTop(RELEASE), `fixture: ${a.name}: the entries on the holder on the release`).to.deep.equal(['x', 'y']);
      // eslint-disable-next-line no-await-in-loop
      await a.strays.types([UPGRADED], ['sendreceive'], `fixture: ${a.name}: the upgraded holder sends`);
      // eslint-disable-next-line no-await-in-loop
      await waitForUp(client(UPGRADED), a.name, `fixture: ${a.name}: the upgraded holder runs its component`, { timeout: SYNC_MS, interval: 3000 });
    }

    const savedApp = await buildSeedableSyncthingApp({ name: saved.name, mode: 'r', instances: 2 });
    await installOnNodes(env, savedApp, [UPGRADED, GIVEN]);
    await saved.strays.types([UPGRADED, GIVEN], ['sendreceive', 'sendreceive'], 'fixture: both holders of the app with a save send and receive');
    await saved.sh(UPGRADED, `echo world-1 > ${saved.volume}/${SAVE}`);
    await scanFolder(client(UPGRADED), saved.folderId);
    await saved.arrives(GIVEN, SAVE, 'world-1', 'the save');
    await saved.inSync(GIVEN);

    // eslint-disable-next-line no-restricted-syntax
    for (const a of [marked, bare]) {
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, await buildSeedableSyncthingApp({ name: a.name, mode: 'r', instances: 2, extraMounts: [FILE_MOUNT] }), [UPGRADED, GIVEN]);
      // eslint-disable-next-line no-await-in-loop
      await a.strays.types([UPGRADED, GIVEN], ['sendreceive', 'sendreceive'], `fixture: both holders of ${a.name} send and receive`);
      // eslint-disable-next-line no-await-in-loop
      await Promise.all([UPGRADED, GIVEN].map((node) => waitForUp(client(node), a.name, `fixture: ${a.name} runs on node ${node}`, { timeout: SYNC_MS, interval: 3000 })));
    }
    await marked.sh(UPGRADED, `cd ${marked.volume} && touch ${EMPTY_FILES.join(' ')}`);
    await scanFolder(client(UPGRADED), marked.folderId);
    await waitFor(() => holdsEmptyFiles(GIVEN, marked), { timeout: SYNC_MS, interval: 2000, label: 'fixture: the empty files reach the other holder' });
    await everyFileArrives(GIVEN, marked);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [marked, bare]) {
      // eslint-disable-next-line no-await-in-loop
      expect(Number(await a.sh(UPGRADED, `find ${a.volume}/appdata ${a.volume}/file-mounts -type f -size +0 | wc -l`)), `fixture: ${a.name}: files with bytes`).to.equal(0);
    }
  });

  afterTeardown(async function () {
    if (env) {
      await Promise.all([UPGRADED, GIVEN].map((i) => releaseFluxos(client(i).container).catch(() => {})));
    }
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('still sends and runs every component after FluxOS starts again on the holder that moved its entries away', async function () {
    this.timeout(2 * SYNC_MS + 300000);
    await crashFluxos(client(UPGRADED).container, { hold: true });
    await releaseFluxos(client(UPGRADED).container);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [r, g, marked, bare]) {
      // The first pass after a start judges every sending folder: it either holds the
      // folder out as unsafe or goes on to evaluate it.
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => (await count(UPGRADED, a, 'syncthing:folderPass', 'mountUnsafe')) > 0
        || (await count(UPGRADED, a, 'syncthing:folderPass', 'evaluated')) >= 2, {
        timeout: SYNC_MS, interval: 2000, label: `${a.name}: the monitor has judged the folder since the start`,
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await count(UPGRADED, a, 'syncthing:folderPass', 'mountUnsafe'), `${a.name}: passes that held the folder out as unsafe`).to.equal(0);
      // eslint-disable-next-line no-await-in-loop
      expect(await folderType(UPGRADED, a), `${a.name}: the folder`).to.equal('sendreceive');
      // eslint-disable-next-line no-await-in-loop
      expect(await isUp(UPGRADED, a), `${a.name}: the component runs`).to.equal(true);
    }
  });

  it('comes to send and starts its component on a node given the r: app', async function () {
    this.timeout(2 * SYNC_MS + 300000);
    await installOnNodes(env, rApp, [GIVEN]);
    await waitFor(async () => (await refusals(GIVEN, r)) > 0 || (await folderType(GIVEN, r)) === 'sendreceive', {
      timeout: SYNC_MS, interval: 2000, label: 'the node given the app has decided whether its folder may send',
    });
    expect(await refusals(GIVEN, r), 'times the folder was refused as a stale index').to.equal(0);
    await waitForUp(client(GIVEN), r.name, 'the component runs on the node given the app', { timeout: SYNC_MS, interval: 3000 });
    expect(await dataFiles(GIVEN, r), 'files with bytes under the names that replicate').to.equal(0);
  });

  it('stops the component and sends nothing from a holder whose volume was emptied, until its save is back', async function () {
    this.timeout(3 * SYNC_MS + 300000);
    const emptied = client(GIVEN);
    await crashFluxos(emptied.container, { hold: true });
    // The save goes; syncthing's marker stays, as it does in a volume FluxOS makes again.
    await saved.sh(GIVEN, `rm -f ${saved.volume}/${SAVE}`);
    expect(await dataFiles(GIVEN, saved), 'fixture: files with bytes left on the emptied holder').to.equal(0);
    const mark = emptied.getLastEventId();
    await releaseFluxos(emptied.container);
    const keeps = async () => expect(await saved.read(UPGRADED, SAVE), 'the save on the other holder').to.equal('world-1');

    await waitFor(async () => {
      await keeps();
      return emptied.getEventBuffer().some((e) => e.id > mark && e.event === 'reconciler:desiredChanged'
        && e.data?.identifier === saved.identifier && e.data.state === 'stopped' && String(e.data.reason).includes(PHANTOM));
    }, { timeout: SYNC_MS, interval: 1000, label: 'the emptied holder stops its component over a stale index' });
    await waitFor(async () => {
      await keeps();
      return (await saved.read(GIVEN, SAVE)) === 'world-1' && (await folderType(GIVEN, saved)) === 'sendreceive';
    }, { timeout: 2 * SYNC_MS, interval: 1000, label: 'the emptied holder has the save again and sends' });
    await waitForUp(emptied, saved.name, 'the component runs again on the holder that was emptied', { timeout: SYNC_MS, interval: 3000 });
    await saved.inSync(UPGRADED);
    await keeps();
  });

  it('stops the component and sends nothing from a holder whose empty files went with its volume, until they are back', async function () {
    this.timeout(3 * SYNC_MS + 300000);
    const emptied = client(GIVEN);
    await crashFluxos(emptied.container, { hold: true });
    await marked.sh(GIVEN, `cd ${marked.volume} && rm -f ${EMPTY_FILES.join(' ')}`);
    expect(await holdsEmptyFiles(GIVEN, marked), 'fixture: the empty files on the emptied holder').to.equal(false);
    const mark = emptied.getLastEventId();
    await releaseFluxos(emptied.container);
    const keeps = async () => expect(await holdsEmptyFiles(UPGRADED, marked), 'the empty files on the other holder').to.equal(true);

    await waitFor(async () => {
      await keeps();
      return emptied.getEventBuffer().some((e) => e.id > mark && e.event === 'reconciler:desiredChanged'
        && e.data?.identifier === marked.identifier && e.data.state === 'stopped' && String(e.data.reason).includes(PHANTOM));
    }, { timeout: SYNC_MS, interval: 1000, label: 'the emptied holder stops its component over a stale index' });
    // It heals where it is: its own index of the folder is dropped, so it lists none of what it lost as a
    // deletion of its own; the files are taken back from the other holder, and the app is not removed to be
    // installed again.
    await emptied.waitForEvent('syncthing:ownIndexDropped', (d) => d.folder === marked.folderId, SYNC_MS, { afterId: mark });
    await waitFor(async () => {
      await keeps();
      return (await holdsEmptyFiles(GIVEN, marked)) && (await folderType(GIVEN, marked)) === 'sendreceive';
    }, { timeout: 2 * SYNC_MS, interval: 1000, label: 'the emptied holder has its empty files again and sends' });
    await waitForUp(emptied, marked.name, 'the component runs again on the holder that was emptied', { timeout: SYNC_MS, interval: 3000 });
    expect(emptied.getEventBuffer().filter((e) => e.id > mark && e.event === 'app:removed' && e.data?.name === marked.name), 'removals of the app from the emptied holder').to.deep.equal([]);
    const deletionsReverted = emptied.getEventBuffer()
      .filter((e) => e.id > mark && e.event === 'syncthing:localChangesReverted' && e.data?.folder === marked.folderId)
      .map((e) => e.data.deletes);
    expect(deletionsReverted.filter((deletes) => deletes > 0), 'deletions of its own the emptied holder had to revert').to.deep.equal([]);
    await everyFileArrives(UPGRADED, marked);
    await keeps();
  });

  it('takes over the g: app on a node given it, once the primary goes', async function () {
    this.timeout(4 * SYNC_MS + 300000);
    await installOnNodes(env, gApp, [GIVEN]);
    await g.strays.types([GIVEN], ['receiveonly'], 'the node given the g: app receives its folder');
    await g.inSync(GIVEN);
    // The primary's FluxOS and its container go, with no announcement.
    await crashFluxos(client(UPGRADED).container, { hold: true });
    await g.sh(UPGRADED, `docker kill ${g.container}`);
    await electMaster(g.name, client(GIVEN).ip);
    await waitFor(async () => (await refusals(GIVEN, g)) > 0 || (await folderType(GIVEN, g)) === 'sendreceive', {
      timeout: 2 * SYNC_MS, interval: 2000, label: 'the node given the app has decided whether its folder may send',
    });
    expect(await refusals(GIVEN, g), 'times the folder was refused as a stale index').to.equal(0);
    await waitForUp(client(GIVEN), g.name, 'the node given the app runs it', { timeout: SYNC_MS, interval: 3000 });
    expect(await dataFiles(GIVEN, g), 'files with bytes under the names that replicate').to.equal(0);
  });

  it('leaves the holder on the release its entries of both apps', async function () {
    this.timeout(2 * SYNC_MS);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [r, g]) {
      // eslint-disable-next-line no-await-in-loop
      await a.inSync(RELEASE);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.strays.atTop(RELEASE), a.name).to.deep.equal(['x', 'y']);
      // eslint-disable-next-line no-await-in-loop
      expect(await a.strays.unclaimed(UPGRADED), `${a.name}: what the upgraded holder moved`).to.deep.equal(['x', 'y']);
    }
  });
});
