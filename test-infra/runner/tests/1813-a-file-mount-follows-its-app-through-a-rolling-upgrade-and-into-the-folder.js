// upgrades-from: release
/*
 * A file mount stays one file, and reaches every holder, while its holders move
 * from the release to this build one at a time, and again when every holder
 * comes to keep file mounts in the folder.
 *
 * Two nodes hold an `r:` app with a file mount, both on the release: the file is
 * at the volume's top and each container binds it by that path. Then, in order:
 *   - one holder takes this build. Its file keeps what it held and gets its place
 *     in the file-mounts folder, with its container running throughout;
 *   - what the app writes on the upgraded holder reaches the holder still on the
 *     release, and the other way round, the upgraded holder's folder copy
 *     following the name the release replicates. A container keeps the file it
 *     was started on, on the release as on this build, so the app on a holder
 *     that has taken a replacement from the other is started again before it
 *     writes;
 *   - the file replaced through the file API on the upgraded holder is what its
 *     container, created on the release, reads at its next start;
 *   - the other holder takes this build, and both come to keep file mounts in the
 *     folder (fileMountsInFolderFrom at their floor, set for one restart). The
 *     top folder is then fixed at rest, the name at the top no longer replicates,
 *     and what the app writes still reaches the other holder and its container.
 *
 * Real syncthing, because every claim is about what crossed between two nodes.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  execInContainer, crashFluxos, releaseFluxos, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { waitFor, waitForOperation } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { isDaemonUp, getFolders, isFolderSynced, scanFolder } from '../framework/syncthing-real.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const LATER = 1; // stays on the release until the last case
const FIRST = 2; // takes this build first
const HOLDERS = [LATER, FIRST];
const FILE = 'settings.json';
const SYNC_MS = 300000;

describe('a file mount follows its app through a rolling upgrade and into the folder', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2efmroll${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const folderId = `flux${appName}_${appName}`;
  const container = folderId;
  const volume = `/mnt/appdata/flux-apps/${folderId}`;

  const sh = async (node, command) => (await execInContainer(env.clients[node].container, `sh -c '${command}'`)).stdout.trim();
  const inApp = (node, command) => sh(node, `docker exec ${container} /bin/busybox ${command}`);
  const read = (node, relative) => sh(node, `cat ${volume}/${relative} 2>/dev/null`);
  const inode = (node, relative) => sh(node, `stat -c "%i %F" ${volume}/${relative} 2>/dev/null`);
  const topIsFixed = async (node) => (await sh(node, `lsattr -d ${volume}`)).split(' ')[0].includes('i');
  const startedAt = (node) => sh(node, `docker inspect -f "{{.State.StartedAt}} {{.State.Running}}" ${container}`);
  const ignores = async (node) => (await read(node, '.stignore')).split('\n').map((line) => line.trim()).filter(Boolean);
  const arrives = (node, relative, content, what) => waitFor(async () => (await read(node, relative)) === content, {
    timeout: SYNC_MS, interval: 2000, label: `node ${node} holds ${what} at ${relative}`,
  });
  const oneFile = (node) => waitFor(async () => {
    const [atTop, inFolder] = await Promise.all([inode(node, FILE), inode(node, `file-mounts/${FILE}`)]);
    return /regular/.test(inFolder) && atTop === inFolder;
  }, { timeout: SYNC_MS, interval: 2000, label: `node ${node}: the file in the folder and the name at the top are one file` });
  const inSync = (node) => waitFor(() => isFolderSynced(env.clients[node], folderId), {
    timeout: SYNC_MS, interval: 2000, label: `node ${node}'s folder reads as in sync`,
  });
  async function restartApp(node) {
    const auth = await authenticate(env.clients[node].url, appOwnerKey());
    const mark = env.clients[node].getLastEventId();
    const answer = await env.clients[node].request('GET', `/apps/apprestart/${appName}`, { headers: { zelidauth: auth.zelidauth } });
    expect(answer.status, JSON.stringify(answer.data)).to.equal(200);
    await env.clients[node].waitForEvent(
      'reconciler:actuated', (d) => d.identifier === identifier && d.action === 'restarted', 180000, { afterId: mark },
    );
  }

  // A container holds the file it was started on. One whose holder has since taken
  // a replacement of the file from the other holder is started again first, as an
  // app is when its holder takes over, so that what it writes is the file on disk.
  const appWrites = async (node, content) => {
    const kept = await inode(node, `file-mounts/${FILE}`);
    const onDisk = (kept || await inode(node, FILE)).split(' ')[0];
    if ((await inApp(node, `stat -c %i /etc/${FILE}`)) !== onDisk) await restartApp(node);
    await inApp(node, `sh -c "echo ${content} > /etc/${FILE}"`);
    await scanFolder(env.clients[node], folderId);
  };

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

    await pushBusybox(appName, 'v1');
    const app = await buildSeedableSyncthingApp({ name: appName, mode: 'r', extraMounts: [`f:${FILE}:/etc/${FILE}`, 'm:mods:/mods'] });
    await installOnNodes(env, app, HOLDERS);
    await waitFor(async () => {
      const types = await Promise.all(HOLDERS.map(async (i) => (await getFolders(env.clients[i]).catch(() => []))
        .find((folder) => folder.id === folderId)?.type));
      return types.every((type) => type === 'sendreceive');
    }, { timeout: 600000, interval: 5000, label: 'both holders, on the release, send and receive the folder' });

    // The release keeps a file mount at the volume's top, and binds it there.
    await Promise.all(HOLDERS.map(async (i) => {
      expect(await inode(i, FILE), `node ${i}`).to.match(/^[0-9]+ regular( empty)? file$/);
      expect(await inode(i, `file-mounts/${FILE}`), `node ${i} has no file-mounts folder on the release`).to.equal('');
      expect(await sh(i, `docker inspect -f "{{json .HostConfig}}" ${container}`)).to.include(`${volume}/${FILE}`);
    }));
    await appWrites(LATER, 'set-on-the-release');
    await arrives(FIRST, FILE, 'set-on-the-release', 'the settings written on the release');
  });

  afterTeardown(async function () {
    await Promise.all(HOLDERS.map((i) => restoreStartConfig(env.clients[i].container).catch(() => {})));
    await env?.teardown();
  });

  it('gives the file its place in the folder on the holder that takes this build, keeping the file and its running container', async function () {
    this.timeout(SYNC_MS + 420000);
    const before = { file: await inode(FIRST, FILE), started: await startedAt(FIRST) };

    await env.upgradeNode(FIRST, { tag: env.nodeImageTag(RING) });
    await oneFile(FIRST);

    expect(await inode(FIRST, FILE), 'the file is the one the volume held').to.equal(before.file);
    expect(await read(FIRST, `file-mounts/${FILE}`)).to.equal('set-on-the-release');
    expect(await startedAt(FIRST), 'its container ran throughout').to.equal(before.started);
    expect(await topIsFixed(FIRST), 'a holder on the release still replaces the name at the top').to.equal(false);
    expect(await ignores(FIRST)).to.include.members(['!/appdata', '!/mods', '!/file-mounts', `!/${FILE}`, '/*']);
  });

  it('carries a change from the upgraded holder to the holder on the release, and back', async function () {
    this.timeout(2 * SYNC_MS + 120000);
    await appWrites(FIRST, 'set-on-this-build');
    await arrives(LATER, FILE, 'set-on-this-build', 'the settings written on the upgraded holder');

    await appWrites(LATER, 'set-on-the-release-again');
    await arrives(FIRST, FILE, 'set-on-the-release-again', 'the settings under the name the release replicates');
    // The folder's copy follows the name on a reconcile pass, which comes with every announcement.
    await arrives(FIRST, `file-mounts/${FILE}`, 'set-on-the-release-again', 'the settings in the folder');
    await oneFile(FIRST);
    await inSync(FIRST);
    await inSync(LATER);
  });

  it('gives a container created on the release the file replaced through the file API, at its next start', async function () {
    this.timeout(SYNC_MS + 420000);
    const client = env.clients[FIRST];
    const auth = await authenticate(client.url, appOwnerKey());
    const headers = { zelidauth: auth.zelidauth };
    const staged = await client.upload(
      `/ioutils/fileupload/volume/${appName}/${appName}/${encodeURIComponent('mods')}`, { 'settings.staged': 'saved-from-the-dashboard' }, headers,
    );
    expect(staged.status, JSON.stringify(staged.body)).to.equal(200);
    const accepted = await client.request('POST', '/apps/moveobject', {
      headers,
      body: {
        appname: appName, component: appName, source: 'mods/settings.staged', destination: FILE, overwrite: true,
      },
    });
    if (accepted.status === 202) {
      const job = await waitForOperation(client, accepted.data.data.jobId, auth.zelidauth);
      expect(job.status, job.error).to.equal('Succeeded');
    } else {
      expect(accepted.status, JSON.stringify(accepted.data)).to.equal(200);
    }
    await oneFile(FIRST);
    expect(await sh(FIRST, `docker inspect -f "{{json .HostConfig}}" ${container}`), 'the container is still the one the release created')
      .to.include(`${volume}/${FILE}`);

    await restartApp(FIRST);
    await waitFor(async () => (await inApp(FIRST, `cat /etc/${FILE}`)) === 'saved-from-the-dashboard', {
      timeout: 60000, interval: 2000, label: 'the restarted container reads the replaced file',
    });
    await arrives(LATER, FILE, 'saved-from-the-dashboard', 'the replaced settings, on the holder on the release');
  });

  it('replicates the folder\'s file alone, with the top folder fixed, once both holders keep file mounts in the folder', async function () {
    this.timeout(2 * SYNC_MS + 900000);
    await env.upgradeNode(LATER, { tag: env.nodeImageTag(RING) });
    await oneFile(LATER);

    // eslint-disable-next-line no-restricted-syntax
    for (const node of HOLDERS) {
      // eslint-disable-next-line no-await-in-loop
      await crashFluxos(env.clients[node].container, { hold: true });
      // eslint-disable-next-line no-await-in-loop
      await patchConfigAtNextStart(env.clients[node].container, { fileMountsInFolderFrom: '8.0.0' });
      // eslint-disable-next-line no-await-in-loop
      await releaseFluxos(env.clients[node].container);
    }
    await Promise.all(HOLDERS.map((node) => waitFor(async () => (await topIsFixed(node)) && !(await ignores(node)).includes(`!/${FILE}`), {
      timeout: SYNC_MS, interval: 3000, label: `node ${node}: the top folder is fixed and the name at the top no longer replicates`,
    })));
    await Promise.all(HOLDERS.map(oneFile));

    await appWrites(LATER, 'set-once-in-the-folder');
    await arrives(FIRST, `file-mounts/${FILE}`, 'set-once-in-the-folder', 'the settings, as the folder\'s file');
    await inSync(FIRST);
    await inSync(LATER);

    await restartApp(FIRST);
    await waitFor(async () => (await inApp(FIRST, `cat /etc/${FILE}`)) === 'set-once-in-the-folder', {
      timeout: 60000, interval: 2000, label: 'the container created on the release reads the folder\'s file after its start',
    });
    expect(await topIsFixed(FIRST), 'the start left the top folder fixed').to.equal(true);
    expect(await sh(FIRST, `find ${volume} -name "*sync-conflict*" | wc -l`)).to.equal('0');
    expect(await sh(LATER, `find ${volume} -name "*sync-conflict*" | wc -l`)).to.equal('0');
  });
});
