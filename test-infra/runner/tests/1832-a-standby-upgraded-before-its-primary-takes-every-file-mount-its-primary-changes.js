// upgrades-from: release
/*
 * The standby of a `g:` app, upgraded before its primary, takes each file mount its
 * primary changes, and takes the app over with the last of them.
 *
 * Two nodes hold a `g:` app with a file mount, both on the release, whose volumes have
 * no file-mounts folder: a node on this build makes one, and only where its folder
 * sends. The standby takes this build first, so it has file mounts and no folder for
 * them until its primary's reaches it, and syncthing is what puts either at the top of
 * its volume.
 *
 * On a fleet where the release can still hold the app:
 *   - the primary, on the release, changes the file: the standby has the change;
 *   - the primary takes this build and makes the folder: the standby has the folder,
 *     and the next change under both names;
 *   - the primary goes: the standby runs the app on the last change.
 *
 * On a fleet whose holders go straight to keeping file mounts in the folder
 * (fileMountsInFolderFrom at their floor), where the name at the top does not replicate:
 *   - the primary takes this build and makes the folder: the standby has the folder and
 *     its file, and its top folder is fixed from then on;
 *   - the next change reaches it in the folder, and it runs the app on that change.
 *
 * Real syncthing, because what it can put into the standby's volume is the subject.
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
import { isDaemonUp } from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const PRIMARY = 1;
const STANDBY = 2;
const FILE = 'settings.json';
const IN_FOLDER = `file-mounts/${FILE}`;
const SYNC_MS = 180000;

function describeStandbyFirst(fleet, { keptInFolder }) {
  describe(`a standby upgraded before its primary, ${fleet}`, function () {
    let env;
    let mark;
    dumpLogsOnFailure(() => env);

    const appName = `e2estandbyfirst${keptInFolder ? 'floor' : ''}${Date.now()}`;
    const app = fileMountHolders(() => env, { appName, file: FILE, syncMs: SYNC_MS });
    const passes = strayEntries(() => env, app, SYNC_MS);
    const client = (node) => env.clients[node];
    const upgrade = (node) => env.upgradeNode(node, {
      tag: env.nodeImageTag(RING), ...(keptInFolder ? { startPatch: { fileMountsInFolderFrom: '8.0.0' } } : {}),
    });

    before(async function () {
      this.timeout(1200000);
      env = await createTestEnv({
        hookCtx: this,
        nodes: 3,
        syncthing: 'binary',
        tickerAutostart: false,
        nodeImageTags: { [PRIMARY]: BASE_TAG, [STANDBY]: BASE_TAG },
        configOverrides: {
          fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
        },
      });
      await mirrorExecutorImage();
      await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
      await Promise.all([PRIMARY, STANDBY].map((i) => waitFor(() => isDaemonUp(client(i)), {
        timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
      })));
      await resetFdm();

      await pushBusybox(appName, 'v1');
      const built = await buildSeedableSyncthingApp({
        name: appName, mode: 'g', instances: 2, extraMounts: [`f:${FILE}:/etc/${FILE}`],
      });
      await electMaster(appName, client(PRIMARY).ip);
      await installOnNodes(env, built, [PRIMARY]);
      await waitForUp(client(PRIMARY), appName, 'the primary runs the app', { timeout: 300000, interval: 3000 });
      await installOnNodes(env, built, [STANDBY]);
      await passes.types([PRIMARY, STANDBY], ['sendreceive', 'receiveonly'], 'the primary sends and the standby receives, on the release');
      await app.appWrites(PRIMARY, 'one');
      await app.arrives(STANDBY, FILE, 'one', 'the file written while both are on the release');

      mark = client(STANDBY).getLastEventId();
      await upgrade(STANDBY);
      // What this build makes of the volume is made: its ignore lines, and a reconcile pass.
      await waitFor(async () => (await app.ignores(STANDBY)).includes('/*'), {
        timeout: SYNC_MS, interval: 2000, label: 'the standby ignores every name nothing names',
      });
      await passes.reconciled(STANDBY, await passes.reconcilePasses(STANDBY));
      expect(await app.inode(STANDBY, IN_FOLDER), 'fixture: a file-mounts entry on the standby, which the primary has none of').to.equal('');
      expect(await app.inode(PRIMARY, IN_FOLDER), 'fixture: a file-mounts entry on the primary, on the release').to.equal('');
    });

    afterTeardown(async function () {
      if (env) {
        await Promise.all([PRIMARY, STANDBY].map((i) => restoreStartConfig(client(i).container).catch(() => {})));
        await releaseFluxos(client(PRIMARY).container).catch(() => {});
      }
      await resetFdm().catch(() => {});
      await env?.teardown();
    });

    // The primary's FluxOS and its container go, with no announcement.
    const takesOverOn = async (content) => {
      await crashFluxos(client(PRIMARY).container, { hold: true });
      await app.sh(PRIMARY, `docker kill ${app.container}`);
      await electMaster(appName, client(STANDBY).ip);
      await waitForUp(client(STANDBY), appName, 'the standby runs the app', { timeout: 300000, interval: 3000 });
      expect(await app.inApp(STANDBY, `cat /etc/${FILE}`), 'the file its app reads').to.equal(content);
    };
    // The standby has taken all of it from its primary, and nothing it made of its own was undone.
    const standsWhole = async () => {
      await app.inSync(STANDBY);
      expect(passes.reverts(STANDBY, mark), 'reverts of the standby\'s folder').to.have.lengthOf(0);
      expect(await app.conflicts(STANDBY), 'conflict copies on the standby').to.equal('0');
    };

    if (keptInFolder) {
      it('has the folder its primary makes when that takes this build too, and is fixed from then on', async function () {
        this.timeout(3 * SYNC_MS + 300000);
        await upgrade(PRIMARY);
        await app.oneFile(PRIMARY);
        await app.arrives(STANDBY, IN_FOLDER, 'one', 'the file in the folder its primary made');
        await standsWhole();
        await waitFor(() => app.topIsFixed(STANDBY), {
          timeout: SYNC_MS, interval: 2000, label: 'the standby\'s top folder is fixed once it has the folder',
        });
      });

      it('takes the next change into the folder, and the app over with it', async function () {
        this.timeout(3 * SYNC_MS + 300000);
        await app.appWrites(PRIMARY, 'two');
        await app.arrives(STANDBY, IN_FOLDER, 'two', 'the change');
        await standsWhole();
        await takesOverOn('two');
      });
      return;
    }

    it('takes a file mount its primary changes while on the release', async function () {
      this.timeout(3 * SYNC_MS);
      await app.appWrites(PRIMARY, 'two');
      await app.arrives(STANDBY, FILE, 'two', 'the change made on the release');
      await standsWhole();
    });

    it('has the folder its primary makes when that takes this build too, and the next change under both names', async function () {
      this.timeout(4 * SYNC_MS + 300000);
      await upgrade(PRIMARY);
      await app.oneFile(PRIMARY);
      await app.arrives(STANDBY, IN_FOLDER, 'two', 'the file in the folder its primary made');
      await app.appWrites(PRIMARY, 'three');
      await app.arrives(STANDBY, FILE, 'three', 'the change at the top');
      await app.arrives(STANDBY, IN_FOLDER, 'three', 'the change in the folder');
      await standsWhole();
    });

    it('takes the app over with the last change', async function () {
      this.timeout(600000);
      await takesOverOn('three');
    });
  });
}

describeStandbyFirst('while the release can hold the app', { keptInFolder: false });
describeStandbyFirst('where every holder comes to keep file mounts in the folder', { keptInFolder: true });
