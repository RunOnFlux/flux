// weight: heavy
/*
 * An update that shrinks a volume copies it into a smaller one while its app runs, and its
 * switch puts the copy in the volume's place after a last pass made with nothing writing: the
 * new volume holds everything the old one did, the app's last write included, and a stop
 * between recording the swap's intent and recording the new image leaves the node on whichever
 * image the file is. A setgid folder owned by another group keeps its mode. A file rewritten after the copy was made, at its old size and with its old
 * modification time put back, is copied by the last pass.
 *
 * One holder, whose app appends a counter to a log every 50 ms, so the volume changes under
 * every pass. The swap is held where the copy and the volume are both unmounted and the copy is
 * not yet renamed over the image: both images are mounted read-only there and compared, which
 * no copy taken while the app wrote could pass. Each case shrinks the volume a step further.
 */
import {
  describe, it, before, after, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate, buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { holdExecutorImage, pushBusybox } from '../framework/registry-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { stopTicker } from '../framework/daemon-control.js';
import { mineFleetBlock } from '../framework/fleet-chain.js';
import { dbClient } from '../framework/db-client.js';
import {
  crashFluxos, execInContainer, getAppContainerId, isAppContainerRunning, releaseFluxos,
} from '../framework/container.js';
import {
  APP_UID, contentOf, folderVolumeImage, folderVolumeRoot, seedFolderFile,
} from '../framework/volume-fixture.js';
import { rolloutComponent, markEvents, untilUpdated } from '../framework/update-rollout.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDER = 1;
const GIB = 1024 ** 3;
const UPDATED_MS = 300000;
// in backup, beside appdata: the top folder of a volume takes no new entry
const MARKER = 'backup/marker';
const OLD_RO = '/tmp/e2e-shrink-old';
const SAME = 'same';
const COPY_RO = '/tmp/e2e-shrink-copy';
// Appends 1, 2, 3 ... to /data/log every 50 ms, continuing from the last line after a restart.
const WRITER = ['/bin/busybox', 'sh', '-c',
  'i=$(/bin/busybox tail -n1 /data/log 2>/dev/null); i=${i:-0}; while true; do i=$((i+1)); echo $i >> /data/log; /bin/busybox usleep 50000; done'];

// The holder on ArcaneOS, then on a legacy node.
for (const legacy of [false, true]) {
  describe(`an update shrinks a volume by a copy${legacy ? ', on a legacy node' : ''}`, function () {
    let env;
    dumpLogsOnFailure(() => env);
    const stamp = Date.now();
    const appName = `e2eshrink${stamp}`;
    const identifier = `web_${appName}`;
    const folderId = `flux${identifier}`;
    const image = folderVolumeImage(folderId);
    const copyImage = `${image}.shrink`;
    const root = folderVolumeRoot(folderId);
    const markerText = `kept ${stamp}`;
    const client = () => env.clients[HOLDER];
    const node = () => client().container;
    let app;

    async function inNode(command, what) {
      const result = await execInContainer(node(), command);
      expect(result.exitCode, `${what}: ${result.output}`).to.equal(0);
      return result.stdout.trim();
    }
    const imageGib = async () => Number(await inNode(`stat -c %s ${image}`, 'the image\'s size')) / GIB;
    const filesystemGib = async () => Math.ceil(Number(await inNode(`stat -f -c '%b %S' ${root} | awk '{print $1 * $2}'`, 'the filesystem\'s size')) / GIB);
    const uuidOf = (file) => inNode(`blkid -c /dev/null -o value -s UUID ${file}`, `the UUID of ${file}`);
    const logLines = async () => Number(await inNode(`wc -l < ${root}/appdata/log`, 'the app\'s log'));
    const running = () => isAppContainerRunning(node(), appName);
    const record = () => dbClient(HOLDER + 1).volumeRecord(identifier);
    const leftovers = () => inNode(`ls -A /flux/volumeshrink 2>/dev/null; ls ${copyImage} 2>/dev/null; true`, 'what a shrink left');

    async function updateTo(hdd) {
      const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0].hdd = hdd; });
      const mark = markEvents(env, [HOLDER]);
      await deliverApp(env, updated, [HOLDER]);
      return { updated, mark: mark[HOLDER] };
    }

    async function untilHeld(name, mark) {
      await waitFor(async () => {
        if (client().getEventBuffer().some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data?.name === name)) return true;
        await mineFleetBlock(env, { label: `until ${name} is reached` });
        return false;
      }, { timeout: UPDATED_MS, interval: 2000, label: `the swap reaches ${name}` });
    }

    before(async function () {
      this.timeout(600000);
      env = await createTestEnv({ hookCtx: this, nodes: 3, legacyNodes: legacy ? [HOLDER] : [] });
      await bootAndPeer(env);
      await holdExecutorImage(node());
      await pushBusybox(appName, 'v1', 'writer', { entrypoint: WRITER });
      app = await buildSeedableApp({
        env,
        name: appName,
        instances: 1,
        compose: [rolloutComponent(appName, 'v1', { hdd: 8, repotag: `${REGISTRY_REPO_HOST}/${appName}:v1` })],
      });
      await installOnNodes(env, app, [HOLDER]);
      await waitFor(running, { timeout: 300000, interval: 2000, label: 'the app runs' });
      await stopTicker();
      await seedFolderFile(node(), folderId, MARKER, markerText);
      await inNode(`head -c 200M /dev/urandom > ${root}/appdata/big && ln ${root}/appdata/big ${root}/appdata/big-link && chown -R ${APP_UID}:${APP_UID} ${root}/appdata/big`, 'seeding a big file with a hard link');
      await inNode(`mkdir ${root}/appdata/shared && chown 1000:1000 ${root}/appdata/shared && chmod 2775 ${root}/appdata/shared`, 'seeding a setgid folder owned by another group');
      await inNode(`head -c 1M /dev/urandom > ${root}/appdata/${SAME} && chown ${APP_UID}:${APP_UID} ${root}/appdata/${SAME} && touch -d '2026-01-01 00:00' ${root}/appdata/${SAME}`, 'seeding a file with an old modification time');
      expect(await filesystemGib(), 'fixture: the volume is made at 8 GB').to.equal(8);
      await waitFor(async () => (await logLines()) > 20, { timeout: 60000, interval: 1000, label: 'the app writes its log' });
    });

    afterEach(async function () {
      this.timeout(60000);
      await execInContainer(node(), `umount ${OLD_RO} ${COPY_RO} 2>/dev/null; true`);
      await client().releaseAllCheckpoints().catch(() => {});
    });

    after(async function () {
      this.timeout(60000);
      await env?.teardown();
    });

    it('copies the volume while the app runs, and puts in place a copy that holds everything, its last write included', async function () {
      this.timeout(900000);
      const before = await getAppContainerId(node(), appName, 'web');
      const oldUuid = await uuidOf(image);
      await client().holdCheckpoint('shrink:beforeRename', folderId);
      const { updated, mark } = await updateTo(6);

      await client().waitForEvent('update:copying', (d) => d.name === appName, UPDATED_MS, { afterId: mark });
      expect(await running(), 'the app runs while its volume is copied').to.equal(true);
      expect(await getAppContainerId(node(), appName, 'web')).to.equal(before);

      await untilHeld('shrink:beforeRename', mark);
      expect(await running(), 'canary: the app is down at the swap').to.equal(false);
      const copyUuid = await uuidOf(copyImage);
      await inNode(`mkdir -p ${OLD_RO} ${COPY_RO} && mount -o ro,noload,loop ${image} ${OLD_RO} && mount -o ro,noload,loop ${copyImage} ${COPY_RO}`, 'mounting both images read-only');
      const lastWrite = await inNode(`tail -n1 ${OLD_RO}/appdata/log`, 'the app\'s last write');
      await inNode(`diff -r ${OLD_RO} ${COPY_RO}`, 'the copy differs from the volume');
      expect(await inNode(`tail -n1 ${COPY_RO}/appdata/log`, 'the copy\'s last line')).to.equal(lastWrite);
      expect(Number(lastWrite), 'canary: the app wrote throughout').to.be.above(20);
      await inNode(`umount ${OLD_RO} ${COPY_RO}`, 'unmounting the read-only views');
      await client().releaseCheckpoint('shrink:beforeRename', folderId);

      await client().waitForEvent('volume:resized', (d) => d.identifier === folderId && d.method === 'copy', UPDATED_MS, { afterId: mark });
      await untilUpdated(env, {
        appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
      });
      app = updated;
      await waitFor(running, { timeout: 120000, interval: 1000, label: 'the app runs on the new volume' });

      expect(await filesystemGib()).to.equal(6);
      expect(await imageGib()).to.equal(6);
      expect(await uuidOf(image)).to.equal(copyUuid).and.not.equal(oldUuid);
      expect(await record()).to.include({ path: image, fsUuid: copyUuid, shrinkIntent: null, resizeOwed: null });
      expect(await contentOf(node(), `${root}/${MARKER}`)).to.equal(markerText);
      expect(await inNode(`stat -c '%h %u' ${root}/appdata/big`, 'the big file')).to.equal(`2 ${APP_UID}`);
      expect(await inNode(`stat -c '%a %g' ${root}/appdata/shared`, 'the setgid folder')).to.equal('2775 1000');
      const lines = await logLines();
      await waitFor(async () => (await logLines()) > lines, { timeout: 30000, interval: 500, label: 'the app writes on its new volume' });
      expect(await inNode(`awk 'NR != $1 { print NR ": " $1; exit 1 }' ${root}/appdata/log`, 'the log runs 1, 2, 3 ... with nothing lost')).to.equal('');
      expect(await leftovers(), 'what the shrink left').to.equal('');
    });

    it('comes back on the copy when FluxOS stops after the rename and before the record', async function () {
      this.timeout(900000);
      await client().holdCheckpoint('shrink:beforeRecord', folderId);
      const { updated, mark } = await updateTo(5);
      app = updated;
      await untilHeld('shrink:beforeRecord', mark);
      const copyUuid = await uuidOf(image);
      expect(await record(), 'fixture: the intent names the copy, the record the old image').to.include({ shrinkIntent: copyUuid });

      await crashFluxos(node(), { hold: true });
      const restart = client().getLastEventId();
      await releaseFluxos(node(), { readyTimeoutMs: 180000 });
      await client().waitForEvent('boot:settled', () => true, 180000, { afterId: restart });
      await waitFor(running, { timeout: 300000, interval: 2000, label: 'the app runs again' });

      expect(await record()).to.include({ fsUuid: copyUuid, shrinkIntent: null });
      expect(await filesystemGib()).to.equal(5);
      expect(await contentOf(node(), `${root}/${MARKER}`)).to.equal(markerText);
      expect(await leftovers()).to.equal('');
    });

    it('stays on the old volume, its shrink still owed, when FluxOS stops after the intent and before the rename', async function () {
      this.timeout(900000);
      const oldUuid = await uuidOf(image);
      await client().holdCheckpoint('shrink:beforeRename', folderId);
      const { mark } = await updateTo(4);
      await untilHeld('shrink:beforeRename', mark);
      expect((await record()).shrinkIntent, 'fixture: the intent is recorded').to.be.a('string').and.not.equal(oldUuid);
      expect(await inNode(`ls ${copyImage}`, 'fixture: the copy is beside the image')).to.equal(copyImage);

      await crashFluxos(node(), { hold: true });
      const restart = client().getLastEventId();
      await releaseFluxos(node(), { readyTimeoutMs: 180000 });
      await client().waitForEvent('boot:settled', () => true, 180000, { afterId: restart });
      await waitFor(running, { timeout: 300000, interval: 2000, label: 'the app runs again' });

      expect(await record()).to.include({ fsUuid: oldUuid, shrinkIntent: null, resizeOwed: 4 });
      expect(await uuidOf(image)).to.equal(oldUuid);
      expect(await filesystemGib()).to.equal(5);
      expect(await contentOf(node(), `${root}/${MARKER}`)).to.equal(markerText);
      expect(await leftovers(), 'the copy a stopped shrink left').to.equal('');
    });

    it('copies a file rewritten after the copy was made at its old size and modification time', async function () {
      this.timeout(900000);
      const file = `${root}/appdata/${SAME}`;
      const stamp = () => inNode(`stat -c '%s %Y' ${file}`, 'the file\'s size and modification time');
      const was = await stamp();
      await client().holdCheckpoint('update:afterTeardown', appName);
      await client().holdCheckpoint('shrink:beforeRename', folderId);
      const { updated, mark } = await updateTo(3);
      app = updated;

      await untilHeld('update:afterTeardown', mark);
      expect(await client().getEventBuffer().some((e) => e.id > mark && e.event === 'volume:shrinkCopy' && e.data?.appId === folderId && e.data?.state === 'ready'), 'fixture: the copy was made before the switch').to.equal(true);
      const rewritten = await inNode(`touch -r ${file} /tmp/e2e-same-ref && head -c 1M /dev/urandom > /tmp/e2e-same && cat /tmp/e2e-same > ${file} && touch -r /tmp/e2e-same-ref ${file} && md5sum < ${file}`, 'rewriting the file');
      expect(await stamp(), 'fixture: the rewrite keeps the size and modification time').to.equal(was);
      await client().releaseCheckpoint('update:afterTeardown', appName);

      await untilHeld('shrink:beforeRename', mark);
      await inNode(`mkdir -p ${COPY_RO} && mount -o ro,noload,loop ${copyImage} ${COPY_RO}`, 'mounting the copy read-only');
      expect(await inNode(`md5sum < ${COPY_RO}/appdata/${SAME}`, 'the copy of the file'), 'the copy holds the rewrite').to.equal(rewritten);
      await inNode(`umount ${COPY_RO}`, 'unmounting the copy');
      await client().releaseCheckpoint('shrink:beforeRename', folderId);

      await client().waitForEvent('volume:resized', (d) => d.identifier === folderId && d.method === 'copy', UPDATED_MS, { afterId: mark });
      await untilUpdated(env, {
        appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
      });
      expect(await filesystemGib()).to.equal(3);
      expect(await inNode(`md5sum < ${file}`, 'the file on the new volume')).to.equal(rewritten);
    });
  });
}
