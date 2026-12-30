/*
 * An app volume whose filesystem is damaged is repaired, and its app keeps running with its
 * files. The app is given up when nothing repairs the volume, and when another holder says its
 * own volume holds a whole copy of a synced component's data: a full repair can lose files
 * without saying so, and syncthing would then delete them from that copy. While another node
 * holds only a part, the volume is left as it is.
 *
 * A repair that does not finish says nothing of the volume. It is let run however much it prints,
 * it is made again after each wait of volumeRepairRetryMs, and the app is given up when the last
 * try does not finish either. The last copy of synced data is not: it is tried until a repair
 * finishes. When the check FluxOS makes by itself does not finish, the volume is
 * treated as a damaged one at once. An image that holds nothing to repair is given up at the first try.
 * A removal of the app does not wait for a repair that will not end. While a repair has the volume
 * nothing mounts it, a mount made outside FluxOS included.
 *
 * The damage is real, made on the image while the node's FluxOS is down, and so is the
 * repair. What each kind of damage needs is FilesystemDamage's: a repair that loses nothing,
 * a full repair, or none that helps. A repair that will not end is a real one, frozen.
 *
 * Real syncthing: what another node holds is what it answers of its own copy, from its own
 * syncthing and a look at its own volume, and the files that survive are the ones syncthing left. A holder with an empty
 * copy is held before it measures it, so the damaged one first meets a holder that has not
 * said, and must leave the volume as it is. A holder whose file went in place still lists it,
 * so only its own look at its volume keeps the damaged copy, the last one, from being given up.
 *
 * A full repair that ends in a whole filesystem with files missing is not made here.
 *
 * A = the standby, B = the primary, C holds the apps whose data does not sync.
 */
import {
  describe, it, before, after, afterEach,
} from 'mocha';
import { expect } from 'chai';
import {
  bootSilentPrimaryFleet, placeSilentPrimaryAppWithFiles, A, B, C,
} from '../framework/silent-primary.js';
import { crashFluxos, execInContainer, releaseFluxos } from '../framework/container.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { installOnNodes, installSimpleAppOn } from '../framework/reconciler-suite.js';
import {
  getFolderConfig, getFolderStatus, isFolderSynced, limitSendRate, listFolderFiles, scanFolder, stopWatching,
} from '../framework/syncthing-real.js';
import {
  allowFullRepairs, appId, contentOf, damageFolderVolume, endFrozenRepair, FilesystemDamage, folderVolumeRoot, freezeRepair,
  refuseFullRepairs, repairIsThere,
  seedFolderFile, seedManyFiles, tryMountFromCopy,
} from '../framework/volume-fixture.js';
import { waitFor, waitForAppRemoved, waitForUp } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const ABSENCE_GRACE_S = 120;
const BEFORE_HOLDINGS = 'syncthing:beforeHoldings';
const KEPT = 'appdata/kept';

describe('a damaged volume is repaired, or given up for a good copy', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const client = (i) => env.clients[i];
  const since = (i, afterId, name, predicate) => client(i).getEventBuffer()
    .filter((e) => e.event === name && e.id > afterId && predicate(e.data)).map((e) => e.data);
  const repairsOf = (i, folder, afterId) => since(i, afterId, 'volume:repaired', (d) => d.identifier === folder);
  const removalsOf = (i, appName, afterId) => since(i, afterId, 'app:removed', (d) => d.name === appName);
  const keptOn = (i, folder) => contentOf(client(i).container, `${folderVolumeRoot(folder)}/${KEPT}`);

  // Damages volumes while the node's FluxOS is down, as a node that lost power is found.
  // `beforeStart` is called just before FluxOS starts again.
  async function damageAcrossRestart(i, damages, beforeStart = () => {}) {
    const { container } = client(i);
    const mark = client(i).getLastEventId();
    await crashFluxos(container, { hold: true });
    // eslint-disable-next-line no-restricted-syntax, no-await-in-loop
    for (const [folder, damage] of damages) await damageFolderVolume(container, folder, damage);
    await beforeStart();
    await releaseFluxos(container);
    return mark;
  }

  // Two passes over a volume that does not mount, neither of which repaired it or gave it up.
  async function leftAsItIs(i, name, mark, why) {
    const passes = () => since(i, mark, 'reconciler:actuated', (d) => d.identifier === `${name}_${name}` && d.action === 'volumeUnavailable');
    const repairs = () => repairsOf(i, appId(name), mark);
    const givenUp = () => since(i, mark, 'app:volumeUnusable', (d) => d.appName === name);
    await waitFor(() => passes().length >= 2 || repairs().length > 0 || givenUp().length > 0, {
      timeout: 360000, interval: 500, label: `two passes over the volume of ${name}, or its repair, or its app given up`,
    });
    expect(repairs(), `repaired ${why}`).to.deep.equal([]);
    expect(givenUp(), `given up ${why}`).to.deep.equal([]);
  }

  before(async function () {
    this.timeout(600000);
    env = await bootSilentPrimaryFleet({ hookCtx: this, absenceGraceS: ABSENCE_GRACE_S });
  });

  // A case that fails leaves no monitor held for the next.
  afterEach(async function () {
    await Promise.all((env?.clients ?? []).map((c) => c?.releaseAllCheckpoints().catch(() => {})));
  });

  after(async function () {
    this.timeout(60000);
    await Promise.all((env?.clients ?? []).map((c) => c?.releaseAllCheckpoints().catch(() => {})));
    await env?.teardown();
  });

  describe('an app whose data does not sync', () => {
    const journal = `e2ejournal${stamp}`;
    const superblock = `e2esuperblock${stamp}`;
    const destroyed = `e2edestroyed${stamp}`;
    const cutShort = `e2ecutshort${stamp}`;
    const refused = `e2erefused${stamp}`;
    const unknown = `e2eunknown${stamp}`;
    const talkative = `e2etalkative${stamp}`;
    const all = [journal, superblock, destroyed, cutShort, refused, unknown, talkative];
    let mark;

    before(async function () {
      this.timeout(900000);
      await Promise.all(all.map((name) => installSimpleAppOn(env, name, [C])));
      await Promise.all(all.map((name) => seedFolderFile(client(C).container, appId(name), KEPT, name)));
      await seedManyFiles(client(C).container, appId(talkative), 30000);
      mark = await damageAcrossRestart(C, [
        [appId(journal), FilesystemDamage.JOURNAL],
        [appId(superblock), FilesystemDamage.SUPERBLOCK],
        [appId(destroyed), FilesystemDamage.DESTROYED],
        [appId(cutShort), FilesystemDamage.CUT_SHORT],
        [appId(refused), FilesystemDamage.REFUSED],
        [appId(unknown), FilesystemDamage.UNKNOWN_FEATURE],
        [appId(talkative), FilesystemDamage.TALKATIVE],
      ]);
    });

    [
      ['a repair that loses nothing', journal, false],
      ['a full repair', superblock, true],
      ['a full repair that prints more than a megabyte', talkative, true],
    ].forEach(([repair, appName, full]) => {
      it(`runs again with its file after ${repair}`, async function () {
        this.timeout(420000);
        await client(C).waitForEvent('volume:repaired', (d) => d.identifier === appId(appName), 240000, { afterId: mark });
        await waitForUp(client(C), appName, 'the app runs on its repaired volume', { timeout: 120000 });
        expect(repairsOf(C, appId(appName), mark).map((d) => d.full), 'the repairs made').to.deep.equal([full]);
        expect(await keptOn(C, appId(appName)), 'the file on the repaired volume').to.equal(appName);
        expect(removalsOf(C, appName, mark), 'the app was removed').to.deep.equal([]);
      });
    });

    const unfinishedOf = (name) => since(C, mark, 'volume:repairUnfinished', (d) => appId(name) === `flux${d.identifier}`);

    [
      ['no filesystem is left in its image', destroyed],
      ['the end of its image is gone', cutShort],
    ].forEach(([what, appName]) => {
      it(`is given up at the first try when ${what}`, async function () {
        this.timeout(420000);
        const given = await client(C).waitForEvent('app:volumeUnusable', (d) => d.appName === appName, 240000, { afterId: mark });
        expect(given.data.reason).to.equal('its filesystem could not be repaired');
        await waitForAppRemoved(client(C), appName, 180000, { afterId: mark });
        expect(unfinishedOf(appName), 'the tries put off').to.deep.equal([]);
        expect(repairsOf(C, appId(appName), mark), 'the repairs made').to.deep.equal([]);
      });
    });

    [
      ['its full repair', refused],
      ['its check, and then its full repair,', unknown],
    ].forEach(([what, appName]) => {
      it(`is given up when ${what} has not finished in any try, each later than the one before`, async function () {
        this.timeout(420000);
        const given = await client(C).waitForEvent('app:volumeUnusable', (d) => d.appName === appName, 240000, { afterId: mark });
        expect(given.data.reason).to.equal('its repair did not finish in 3 tries');
        const unfinished = unfinishedOf(appName);
        expect(unfinished.map((d) => d.count), 'the tries before the last').to.deep.equal([1, 2]);
        expect(unfinished[1].retryMs, 'the second wait').to.be.above(unfinished[0].retryMs);
        await waitForAppRemoved(client(C), appName, 180000, { afterId: mark });
        expect(repairsOf(C, appId(appName), mark), 'the repairs made').to.deep.equal([]);
      });
    });
  });

  it('a repair that will not end keeps the volume to itself, and its app is removed at once', async function () {
    this.timeout(600000);
    const name = `e2efrozen${stamp}`;
    const { container } = client(C);
    await installSimpleAppOn(env, name, [C]);
    await seedManyFiles(container, appId(name), 30000);
    const freezing = { done: null };
    let target;
    try {
      const mark = await damageAcrossRestart(C, [[appId(name), FilesystemDamage.TALKATIVE]], () => { freezing.done = freezeRepair(container, appId(name)); });
      target = await freezing.done;
      const beside = await tryMountFromCopy(container, appId(name));
      expect(beside, 'a mount beside the repair').to.deep.include({ mounted: false });
      expect(beside.output).to.match(/already mounted|busy/i);
      expect(repairsOf(C, appId(name), mark), 'fixture: the repair ended').to.deep.equal([]);
      const asked = client(C).getLastEventId();
      const answered = client(C).removeAppLocally(name, client(C).zelidauth);
      await waitForAppRemoved(client(C), name, 60000, { afterId: asked });
      await answered;
      expect(await repairIsThere(container, target), 'fixture: the repair is still there').to.equal(true);
    } finally {
      if (target) await endFrozenRepair(container, target);
    }
  });

  it('a synced copy is given up unrepaired when another node holds the data, which keeps every file', async function () {
    this.timeout(900000);
    const app = await placeSilentPrimaryAppWithFiles(env, `e2edamagedcopy${stamp}`, ['one', 'two', 'three']);
    const { name } = app.app.spec;
    const primaryFiles = app.watchFiles(B);
    try {
      const mark = await damageAcrossRestart(A, [[app.folder, FilesystemDamage.SUPERBLOCK]]);
      const given = await client(A).waitForEvent('app:volumeUnusable', (d) => d.appName === name, 240000, { afterId: mark });
      expect(given.data.reason).to.match(/^mount_failed/);
      await waitForAppRemoved(client(A), name, 180000, { afterId: mark });
      expect(repairsOf(A, app.folder, mark), 'the repairs made').to.deep.equal([]);
      expect(await app.holdsEveryFile(B), 'the primary holds every file').to.equal(true);
      expect(await app.isUp(B), 'the primary runs').to.equal(true);
    } finally {
      app.stop();
      expect(primaryFiles.stop(), 'the primary lost a file').to.equal(false);
    }
  });

  // A g: app on A and B whose file is on A alone, on a volume that needs a full repair. B has not
  // looked at its folder yet, and is let go by its checkpoint. `beforeStart` as damageAcrossRestart's.
  async function damageTheOnlyCopy(name, beforeStart) {
    const folder = appId(name);
    await pushImage(name, 'v1');
    const app = await buildSeedableSyncthingApp({ name, mode: 'g', instances: 2 });
    const from = [A, B].map((i) => client(i).getLastEventId());
    await Promise.all([A, B].map((i) => client(i).holdCheckpoint(BEFORE_HOLDINGS, folder)));
    await installOnNodes(env, app, [A, B]);
    await Promise.all([A, B].map((i) => client(i).waitForEvent(
      'checkpoint:held', (d) => d.name === BEFORE_HOLDINGS && d.key === folder, 300000, { afterId: from[i] },
    )));
    await seedFolderFile(client(A).container, folder, KEPT, name);
    return damageAcrossRestart(A, [[folder, FilesystemDamage.SUPERBLOCK]], beforeStart);
  }

  async function repairedForBoth(name, folder, mark, timeout) {
    const repaired = await client(A).waitForEvent('volume:repaired', (d) => d.identifier === folder, timeout, { afterId: mark });
    expect(repaired.data.full).to.equal(true);
    await waitFor(async () => (await listFolderFiles(client(B), `${folderVolumeRoot(folder)}/appdata`)).split(' ').includes('kept'), {
      timeout: 600000, interval: 3000, label: 'the repaired copy\'s file reaches the other holder',
    });
    expect(await keptOn(A, folder), 'the file on the repaired volume').to.equal(name);
    expect(removalsOf(A, name, mark), 'the app was removed').to.deep.equal([]);
  }

  it('a synced copy is repaired in full once the only other holder says it holds none, and its file reaches that holder', async function () {
    this.timeout(1200000);
    const name = `e2eonlycopy${stamp}`;
    const folder = appId(name);
    const mark = await damageTheOnlyCopy(name);

    await leftAsItIs(A, name, mark, 'before the other holder said what it holds');

    await client(B).releaseCheckpoint(BEFORE_HOLDINGS, folder);
    await repairedForBoth(name, folder, mark, 300000);
  });

  it('the last copy of synced data is kept through repairs that do not finish, and repaired once one can', async function () {
    this.timeout(1500000);
    const name = `e2elastcopy${stamp}`;
    const folder = appId(name);
    const { container } = client(A);
    const unfinished = (mark) => since(A, mark, 'volume:repairUnfinished', (d) => d.identifier === `${name}_${name}`);
    const givenUp = (mark) => since(A, mark, 'app:volumeUnusable', (d) => d.appName === name);
    try {
      const mark = await damageTheOnlyCopy(name, () => refuseFullRepairs(container));
      await client(B).releaseCheckpoint(BEFORE_HOLDINGS, folder);

      // One more than the tries an app whose data does not sync has.
      await waitFor(async () => givenUp(mark).length > 0 || unfinished(mark).length >= 4, {
        timeout: 420000, interval: 2000, label: 'a fourth repair that did not finish',
      });
      expect(givenUp(mark), 'given up').to.deep.equal([]);
      expect((await client(A).installedApps()).data.map((app) => app.name)).to.include(name);

      await allowFullRepairs(container);
      await repairedForBoth(name, folder, mark, 180000);
    } finally {
      await allowFullRepairs(container);
    }
  });

  // Every copy of an s: component runs and sends, whatever it holds.
  describe('a copy of an app that sends from every node', () => {
    const filesOn = async (i, folder) => (await listFolderFiles(client(i), `${folderVolumeRoot(folder)}/appdata`)).split(' ');

    // An s: app on A and B, each holding the file A wrote.
    async function placeSharedApp(name) {
      const folder = appId(name);
      await pushImage(name, 'v1');
      await installOnNodes(env, await buildSeedableSyncthingApp({ name, mode: 's', instances: 2 }), [A, B]);
      await waitFor(async () => (await Promise.all([A, B].map((i) => getFolderStatus(client(i), folder)))).every(({ state }) => state === 'idle'), {
        timeout: 240000, interval: 3000, label: 'both nodes sync the folder',
      });
      await seedFolderFile(client(A).container, folder, KEPT, name);
      await scanFolder(client(A), folder);
      await waitFor(async () => (await filesOn(B, folder)).includes('kept') && isFolderSynced(client(B), folder), {
        timeout: 240000, interval: 3000, label: 'the file reaches the other node',
      });
      return folder;
    }

    it('is given up unrepaired when the other node holds all of it, which keeps the file', async function () {
      this.timeout(900000);
      const name = `e2esharedwhole${stamp}`;
      const folder = await placeSharedApp(name);
      const mark = await damageAcrossRestart(A, [[folder, FilesystemDamage.SUPERBLOCK]]);
      await client(A).waitForEvent('app:volumeUnusable', (d) => d.appName === name, 240000, { afterId: mark });
      await waitForAppRemoved(client(A), name, 180000, { afterId: mark });
      expect(repairsOf(A, folder, mark), 'the repairs made').to.deep.equal([]);
      expect(await keptOn(B, folder), 'the file on the other node').to.equal(name);
      await waitForUp(client(B), name, 'the other copy runs');
    });

    // The other node's file goes in place, read by no scan: its index lists the file and needs
    // nothing, and only a look at its volume says the file is gone.
    it('is repaired, not given up, beside a node that lists a file its volume has lost, and both end with the file', async function () {
      this.timeout(1500000);
      const name = `e2esharedlisted${stamp}`;
      const folder = await placeSharedApp(name);
      await stopWatching(client(B), folder);
      const emptied = await execInContainer(client(B).container, `find ${folderVolumeRoot(folder)}/appdata -mindepth 1 -delete`);
      expect(emptied.exitCode, `fixture: ${emptied.output}`).to.equal(0);
      const listed = await getFolderStatus(client(B), folder);
      expect(listed.localBytes, 'fixture: bytes the other node\'s index still lists').to.be.above(0);
      expect(listed.needFiles, 'fixture: files the other node\'s index needs').to.equal(0);

      const mark = await damageAcrossRestart(A, [[folder, FilesystemDamage.SUPERBLOCK]]);
      const givenUp = () => since(A, mark, 'app:volumeUnusable', (d) => d.appName === name);
      await waitFor(() => givenUp().length > 0 || repairsOf(A, folder, mark).length > 0, {
        timeout: 600000, interval: 500, label: 'the damaged copy is repaired, or its app given up',
      });
      expect(givenUp(), 'given up for a node whose volume lost the file it lists').to.deep.equal([]);
      await repairedForBoth(name, folder, mark, 60000);
      expect(await keptOn(B, folder), 'the file back on the node that lost it').to.equal(name);
      await waitForUp(client(A), name, 'the repaired copy runs', { timeout: 300000 });
      await waitForUp(client(B), name, 'the copy that lost its file runs', { timeout: 300000 });
    });

    it('is left as it is while the other node holds only a part', async function () {
      this.timeout(900000);
      const name = `e2esharedpart${stamp}`;
      const folder = await placeSharedApp(name);
      await limitSendRate(client(A), 500);
      try {
        const wrote = await execInContainer(client(A).container, `head -c 200000000 /dev/urandom > ${folderVolumeRoot(folder)}/appdata/large`);
        expect(wrote.exitCode, `fixture: ${wrote.output}`).to.equal(0);
        await scanFolder(client(A), folder);
        await waitFor(async () => (await getFolderStatus(client(B), folder)).needBytes > 0, { timeout: 60000, interval: 500, label: 'the other node knows of the large file' });
        const mark = await damageAcrossRestart(A, [[folder, FilesystemDamage.SUPERBLOCK]]);
        await leftAsItIs(A, name, mark, 'while the other node lacks a file');
        expect((await getFolderStatus(client(B), folder)).needBytes, 'fixture: the other node holds every file').to.be.above(0);
        expect(removalsOf(A, name, mark), 'the app was removed').to.deep.equal([]);
      } finally {
        await limitSendRate(client(A), 0);
      }
    });
  });

  // An r: copy sends once it is whole, and receives until then: what it has taken is in the
  // cluster's index, and none of it is a change of its own.
  describe('a copy that sends, beside a copy that is still receiving', () => {
    it('is left as it is while the other node holds only a part', async function () {
      this.timeout(900000);
      const name = `e2ereceivespart${stamp}`;
      const folder = appId(name);
      await pushImage(name, 'v1');
      const built = await buildSeedableSyncthingApp({ name, mode: 'r', instances: 2 });
      await installOnNodes(env, built, [A]);
      await waitFor(async () => (await getFolderConfig(client(A), folder))?.type === 'sendreceive', {
        timeout: 240000, interval: 3000, label: 'the first copy sends',
      });
      await seedFolderFile(client(A).container, folder, KEPT, name);
      await scanFolder(client(A), folder);
      await limitSendRate(client(A), 500);
      try {
        const wrote = await execInContainer(client(A).container, `head -c 200000000 /dev/urandom > ${folderVolumeRoot(folder)}/appdata/large`);
        expect(wrote.exitCode, `fixture: ${wrote.output}`).to.equal(0);
        await scanFolder(client(A), folder);
        await installOnNodes(env, built, [B]);
        await waitFor(async () => (await keptOn(B, folder)) === name && (await getFolderStatus(client(B), folder)).needBytes > 0, {
          timeout: 240000, interval: 1000, label: 'the other node holds one file and lacks the large one',
        });
        expect((await getFolderConfig(client(B), folder)).type, 'fixture: the folder of the copy that holds a part').to.equal('receiveonly');
        const mark = await damageAcrossRestart(A, [[folder, FilesystemDamage.SUPERBLOCK]]);
        await leftAsItIs(A, name, mark, 'while the other node holds a part');
        expect((await getFolderStatus(client(B), folder)).needBytes, 'fixture: the other node holds every file').to.be.above(0);
        expect(removalsOf(A, name, mark), 'the app was removed').to.deep.equal([]);
      } finally {
        await limitSendRate(client(A), 0);
      }
    });
  });
});
