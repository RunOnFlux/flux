// upgrades-from: release
/*
 * A download of a file mount from a standby is the file its primary has, asked for
 * by the mount's name or by its place in the file-mounts folder.
 *
 * Two nodes hold a `g:` app. The standby has both names, which a node makes one
 * file only while its folder sends, and syncthing brings it each name by itself:
 *   - the primary is on the release and writes the name at the top alone, so the
 *     standby's copy in the folder is the old one. The standby has that copy from
 *     when it was the primary, on this build;
 *   - every holder keeps file mounts in the folder, and the name at the top no
 *     longer replicates, so the standby's is the old one.
 * Each case first asserts, on the standby's disk, that the two differ.
 *
 * Real syncthing, because which name crossed is what makes the two differ.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { crashFluxos, patchConfigAtNextStart, releaseFluxos, restoreStartConfig } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { isDaemonUp, getFolders } from '../framework/syncthing-real.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const RELEASE = 1; // on the release until the last case; the primary of both
const SERVES = 2; // this build throughout; the standby the downloads ask
const HOLDERS = [RELEASE, SERVES];
const FILE = 'settings.json';
const SYNC_MS = 300000;

describe('a standby serves a file mount its primary changed by either name', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2efmserve${Date.now()}`;
  const {
    folderId, container, sh, read, arrives, oneFile, inSync, appWrites, topIsFixed,
  } = fileMountHolders(() => env, { appName, file: FILE, syncMs: SYNC_MS });
  const client = (i) => env.clients[i];
  const typed = (i, type, label) => waitFor(async () => (await getFolders(client(i)).catch(() => [])).find((folder) => folder.id === folderId)?.type === type, {
    timeout: 600000, interval: 3000, label,
  });
  const runs = (i, label) => waitForUp(client(i), appName, label, { timeout: 600000, interval: 3000 });
  async function downloaded(i, name) {
    const { zelidauth } = await authenticate(client(i).url, appOwnerKey());
    const response = await client(i).request('GET', `/apps/downloadfile/${appName}/${appName}/${encodeURIComponent(name)}`, { headers: { zelidauth } });
    expect(response.status, name).to.equal(200);
    return (typeof response.data === 'string' ? response.data : JSON.stringify(response.data)).trim();
  }
  const both = async (i) => ({ byName: await downloaded(i, FILE), byPlace: await downloaded(i, `file-mounts/${FILE}`) });
  // The node that runs the app goes, with no announcement, and the other takes over; it then returns as the standby.
  async function moveTo(primary, from) {
    await crashFluxos(client(from).container, { hold: true });
    await sh(from, `docker kill ${container}`);
    await electMaster(appName, client(primary).ip);
    await typed(primary, 'sendreceive', `node ${primary}'s folder sends`);
    await runs(primary, `node ${primary} runs the app`);
    await releaseFluxos(client(from).container);
    await typed(from, 'receiveonly', `node ${from}'s folder receives`);
    await inSync(from);
  }

  before(async function () {
    this.timeout(1800000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      nodeImageTags: { [RELEASE]: BASE_TAG, [SERVES]: BASE_TAG },
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(client(i)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await resetFdm();
    await pushBusybox(appName, 'v1');
    const app = await buildSeedableSyncthingApp({ name: appName, mode: 'g', instances: 2, extraMounts: [`f:${FILE}:/etc/${FILE}`] });
    await electMaster(appName, client(SERVES).ip);
    await installOnNodes(env, app, [SERVES]);
    await runs(SERVES, 'the first primary runs the app');
    await installOnNodes(env, app, [RELEASE]);
    await typed(RELEASE, 'receiveonly', 'the standby receives');

    // The primary on this build has both names, one file, and the other holder has both.
    await env.upgradeNode(SERVES, { tag: env.nodeImageTag(RING) });
    await oneFile(SERVES);
    await appWrites(SERVES, 'first');
    await arrives(RELEASE, FILE, 'first', 'the first settings');
    await moveTo(RELEASE, SERVES);
  });

  afterTeardown(async function () {
    await Promise.all(HOLDERS.map((i) => restoreStartConfig(client(i).container).catch(() => {})));
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('while the primary is on the release, whose container writes the name at the top alone', async function () {
    this.timeout(SYNC_MS + 300000);
    await appWrites(RELEASE, 'second');
    await arrives(SERVES, FILE, 'second', 'the settings under the name the release replicates');
    expect(await read(SERVES, `file-mounts/${FILE}`), 'fixture: the standby\'s copy in the folder is the old one').to.equal('first');

    expect(await both(SERVES)).to.deep.equal({ byName: 'second', byPlace: 'second' });
    expect(await read(SERVES, `file-mounts/${FILE}`), 'a download changed the standby\'s copy').to.equal('first');
    expect(await both(RELEASE), 'canary: the primary\'s own').to.deep.include({ byName: 'second' });
  });

  it('once every holder keeps file mounts in the folder, and the name at the top no longer replicates', async function () {
    this.timeout(4 * SYNC_MS + 900000);
    await env.upgradeNode(RELEASE, { tag: env.nodeImageTag(RING) });
    await oneFile(RELEASE);
    expect(await read(RELEASE, FILE), 'fixture: the primary kept its settings').to.equal('second');
    await arrives(SERVES, `file-mounts/${FILE}`, 'second', 'the settings, as the folder\'s file');
    // eslint-disable-next-line no-restricted-syntax
    for (const i of [SERVES, RELEASE]) {
      // eslint-disable-next-line no-await-in-loop
      await crashFluxos(client(i).container, { hold: true });
      // eslint-disable-next-line no-await-in-loop
      await patchConfigAtNextStart(client(i).container, { fileMountsInFolderFrom: '8.0.0' });
      // eslint-disable-next-line no-await-in-loop
      await releaseFluxos(client(i).container);
    }
    await waitFor(() => topIsFixed(RELEASE), { timeout: SYNC_MS, interval: 3000, label: 'the primary keeps file mounts in the folder' });
    await typed(RELEASE, 'sendreceive', 'the primary sends');
    await runs(RELEASE, 'the primary runs the app');

    await appWrites(RELEASE, 'third');
    await arrives(SERVES, `file-mounts/${FILE}`, 'third', 'the settings, as the folder\'s file');
    expect(await read(SERVES, FILE), 'fixture: the standby\'s name at the top is the old one').to.equal('second');

    expect(await both(SERVES)).to.deep.equal({ byName: 'third', byPlace: 'third' });
  });
});
