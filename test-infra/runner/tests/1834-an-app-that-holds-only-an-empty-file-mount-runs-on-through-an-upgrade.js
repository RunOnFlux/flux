// upgrades-from: release
/*
 * An app that holds nothing but an empty file mount goes on running on a holder that
 * takes this build.
 *
 * An `r:` app and a `g:` app, each with a file mount nothing was ever written to and no
 * other file, installed on the release. The release makes the file mount as an empty
 * file at the volume's top and no file-mounts folder, so what the holder's index lists
 * is one empty file that is the node's own, under that name alone. The holder that runs
 * both takes this build: neither folder is held out as one whose data is gone, both go
 * on sending, and both components run.
 *
 * Real syncthing, because what the holder's index lists is the subject.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { isAppContainerRunning } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { isDaemonUp, getFolders, getFolderStatus } from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const OTHER = 1; // stays on the release
const UPGRADED = 2; // runs both apps, and takes this build
const FILE = 'settings.conf';
const SYNC_MS = 300000;

describe('an app that holds only an empty file mount, through an upgrade', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const app = (mode) => {
    const name = `e2eonlymount${mode}${stamp}`;
    return { mode, name, ...fileMountHolders(() => env, { appName: name, file: FILE, syncMs: SYNC_MS }) };
  };
  const apps = [app('r'), app('g')];
  const client = (node) => env.clients[node];
  const folderType = async (node, a) => (await getFolders(client(node))).find((folder) => folder.id === a.folderId)?.type;
  const count = (a, name, decision) => client(UPGRADED).getDecisionCount(name, a.folderId, decision);

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      nodeImageTags: { [OTHER]: BASE_TAG, [UPGRADED]: BASE_TAG },
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all([OTHER, UPGRADED].map((i) => waitFor(() => isDaemonUp(client(i)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await resetFdm();
    // eslint-disable-next-line no-restricted-syntax
    for (const a of apps) {
      /* eslint-disable no-await-in-loop */
      await pushBusybox(a.name, 'v1');
      const built = await buildSeedableSyncthingApp({
        name: a.name, mode: a.mode, instances: 2, extraMounts: [`f:${FILE}:/etc/${FILE}`],
      });
      await electMaster(a.name, client(UPGRADED).ip);
      await installOnNodes(env, built, [UPGRADED]);
      await waitForUp(client(UPGRADED), a.name, `${a.mode}: runs on the holder to be upgraded`, { timeout: SYNC_MS, interval: 3000 });
      await installOnNodes(env, built, [OTHER]);
      await waitFor(async () => (await folderType(UPGRADED, a)) === 'sendreceive' && Boolean(await folderType(OTHER, a)), {
        timeout: SYNC_MS, interval: 3000, label: `${a.mode}: the holder to be upgraded sends, and the other has the folder`,
      });
      await waitFor(async () => (await getFolderStatus(client(UPGRADED), a.folderId)).localFiles === 1, {
        timeout: SYNC_MS, interval: 2000, label: `${a.mode}: the holder's index lists the file mount`,
      });
      const status = await getFolderStatus(client(UPGRADED), a.folderId);
      expect({ localFiles: status.localFiles, globalFiles: status.globalFiles }, `fixture: ${a.mode}: files in the index`).to.deep.equal({ localFiles: 1, globalFiles: 1 });
      expect(await a.inode(UPGRADED, FILE), `fixture: ${a.mode}: the file mount at the top`).to.match(/regular empty file$/);
      expect(await a.inode(UPGRADED, `file-mounts/${FILE}`), `fixture: ${a.mode}: a file-mounts entry, on the release`).to.equal('');
      /* eslint-enable no-await-in-loop */
    }
    await env.upgradeNode(UPGRADED, { tag: env.nodeImageTag(RING) });
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  apps.forEach((a) => {
    it(`${a.mode}: its folder goes on sending and its component runs`, async function () {
      this.timeout(SYNC_MS + 120000);
      // The first pass after the start judges the folder: it holds it out as unsafe, or goes on to evaluate it.
      await waitFor(async () => (await count(a, 'syncthing:folderPass', 'mountUnsafe')) > 0
        || (await count(a, 'syncthing:folderPass', 'evaluated')) >= 3, {
        timeout: SYNC_MS, interval: 2000, label: `${a.name}: the monitor has judged the folder since the start`,
      });
      expect(await count(a, 'syncthing:folderPass', 'mountUnsafe'), 'passes that held the folder out as one whose data is gone').to.equal(0);
      expect(await folderType(UPGRADED, a), 'the folder').to.equal('sendreceive');
      expect(await isAppContainerRunning(client(UPGRADED).container, a.name), 'the component runs').to.equal(true);
    });
  });
});
