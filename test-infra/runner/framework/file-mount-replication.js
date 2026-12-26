// A file mount on two holders of one replicated app, on real syncthing: what a
// suite reads and does on a holder's volume, and the suite body shared by the
// fleet in which an earlier release can still hold the app and the fleet in which
// every holder keeps file mounts in the folder.
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from './test-env.js';
import { execInContainer } from './container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from './registry-helper.js';
import { buildSeedableSyncthingApp } from './seed-helper.js';
import { waitFor, waitForFolderTakenOn, waitForOperation } from './wait.js';
import { bootAndPeer, installOnNodes } from './reconciler-suite.js';
import { isDaemonUp, getFolders, isFolderSynced, scanFolder } from './syncthing-real.js';
import { dumpLogsOnFailure } from './log-on-failure.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from './keys.js';
import { afterTeardown } from './teardown-hook.js';

/**
 * What a suite reads and does on the holders of a one-component app with a file
 * mount at /etc/<file>, whose image is busybox alone.
 * @param {function(): object} getEnv The suite's environment, once it is made.
 * @param {{appName: string, file: string, syncMs: number}} app The app, its file mount's name, and how long a change may take to cross.
 * @returns {object}
 */
export function fileMountHolders(getEnv, { appName, file, syncMs }) {
  const identifier = `${appName}_${appName}`;
  const folderId = `flux${appName}_${appName}`;
  const container = folderId;
  const volume = `/mnt/appdata/flux-apps/${folderId}`;
  const client = (node) => getEnv().clients[node];

  const sh = async (node, command) => (await execInContainer(client(node).container, `sh -c '${command}'`)).stdout.trim();
  const inApp = (node, command) => sh(node, `docker exec ${container} /bin/busybox ${command}`);
  const read = (node, relative) => sh(node, `cat ${volume}/${relative} 2>/dev/null`);
  const inode = (node, relative) => sh(node, `stat -c "%i %F" ${volume}/${relative} 2>/dev/null`);
  const atTop = async (node) => (await sh(node, `ls -A ${volume} | sort | tr "\\n" " "`)).split(' ').filter(Boolean);
  const topIsFixed = async (node) => (await sh(node, `lsattr -d ${volume}`)).split(' ')[0].includes('i');
  const ignores = async (node) => (await read(node, '.stignore')).split('\n').map((line) => line.trim()).filter(Boolean);
  const conflicts = (node) => sh(node, `find ${volume} -name "*sync-conflict*" | wc -l`);
  const startedAt = (node) => sh(node, `docker inspect -f "{{.State.StartedAt}} {{.State.Running}}" ${container}`);
  const arrives = (node, relative, content, what) => waitFor(async () => (await read(node, relative)) === content, {
    timeout: syncMs, interval: 2000, label: `node ${node} holds ${what} at ${relative}`,
  });
  const oneFile = (node) => waitFor(async () => {
    const [top, inFolder] = await Promise.all([inode(node, file), inode(node, `file-mounts/${file}`)]);
    return /regular/.test(inFolder) && top === inFolder;
  }, { timeout: syncMs, interval: 2000, label: `node ${node}: the file in the folder and the name at the top are one file` });
  const inSync = (node) => waitFor(() => isFolderSynced(client(node), folderId), {
    timeout: syncMs, interval: 2000, label: `node ${node}'s folder reads as in sync`,
  });
  async function restartApp(node) {
    const auth = await authenticate(client(node).url, appOwnerKey());
    const mark = client(node).getLastEventId();
    const answer = await client(node).request('GET', `/apps/apprestart/${appName}`, { headers: { zelidauth: auth.zelidauth } });
    expect(answer.status, JSON.stringify(answer.data)).to.equal(200);
    await client(node).waitForEvent(
      'reconciler:actuated', (d) => d.identifier === identifier && d.action === 'restarted', 180000, { afterId: mark },
    );
  }
  // A container holds the file it was started on. One whose holder has since taken
  // a replacement of the file from the other holder is started again first, as an
  // app is when its holder takes over, so that what it writes is the file on disk.
  async function appWrites(node, content) {
    const kept = await inode(node, `file-mounts/${file}`);
    const onDisk = (kept || await inode(node, file)).split(' ')[0];
    if ((await inApp(node, `stat -c %i /etc/${file}`)) !== onDisk) await restartApp(node);
    await inApp(node, `sh -c "echo ${content} > /etc/${file}"`);
    await scanFolder(client(node), folderId);
  }
  return {
    identifier, folderId, container, volume, sh, inApp, read, inode, atTop, topIsFixed, ignores, conflicts, startedAt, arrives, oneFile, inSync, restartApp, appWrites,
  };
}

const FILE = 'settings.json';
const HOLDERS = [1, 2];
const SYNC_MS = 240000;

/**
 * Declares the suite.
 * @param {string} title The property, as a sentence.
 * @param {{keptInFolder: boolean}} fleet Whether every holder keeps file mounts in the folder.
 */
export function describeFileMountReplication(title, { keptInFolder }) {
  describe(title, function () {
    let env;
    const auth = {};
    dumpLogsOnFailure(() => env);

    const appName = `e2efmsync${Date.now()}`;
    const [a, b] = HOLDERS;
    const {
      identifier, folderId, volume, sh, inApp, read, atTop, topIsFixed, conflicts, arrives, inSync,
    } = fileMountHolders(() => env, { appName, file: FILE, syncMs: SYNC_MS });

    before(async function () {
      this.timeout(900000);
      env = await createTestEnv({
        hookCtx: this,
        nodes: 3,
        syncthing: 'binary',
        tickerAutostart: false,
        configOverrides: {
          fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
          ...(keptInFolder ? { fileMountsInFolderFrom: '8.0.0' } : {}),
        },
      });
      await mirrorExecutorImage();
      await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
      await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(env.clients[i]), {
        timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
      })));

      await pushBusybox(appName, 'v1');
      const app = await buildSeedableSyncthingApp({
        name: appName, mode: 'r', extraMounts: [`f:${FILE}:/etc/${FILE}`, 'm:mods:/mods', 'ml:cache:/cache'],
      });
      const marks = HOLDERS.map((i) => env.clients[i].getLastEventId());
      await installOnNodes(env, app, HOLDERS);
      await Promise.all(HOLDERS.map((i, k) => waitForFolderTakenOn(env.clients[i], identifier, 180000, { afterId: marks[k] })));
      // Both copies sending and receiving, with something in the index, before any case writes.
      await waitFor(async () => {
        const types = await Promise.all(HOLDERS.map(async (i) => (await getFolders(env.clients[i]).catch(() => []))
          .find((folder) => folder.id === folderId)?.type));
        return types.every((type) => type === 'sendreceive');
      }, { timeout: 420000, interval: 5000, label: 'both holders send and receive the folder' });
      await Promise.all(HOLDERS.map(async (i) => { auth[i] = await authenticate(env.clients[i].url, appOwnerKey()); }));
      await inApp(a, 'sh -c "echo world-1 > /appdata/world.sav"');
      await arrives(b, 'appdata/world.sav', 'world-1', 'the first save');
    });

    afterTeardown(async function () {
      await env?.teardown();
    });

    it('names what replicates at the top of the volume, and ignores every other name there', async function () {
      this.timeout(120000);
      const expected = [
        '/backup', '/lost+found', '/.flux-op', '/.flux-op-*', '/cache',
        '!/appdata', '!/mods', '!/file-mounts', ...(keptInFolder ? [] : [`!/${FILE}`]),
        '/*',
      ];
      await Promise.all(HOLDERS.map(async (i) => {
        const lines = (await read(i, '.stignore')).split('\n').map((line) => line.trim()).filter(Boolean);
        expect(lines, `node ${i}`).to.deep.equal(expected);
      }));
    });

    it(keptInFolder ? 'keeps the top folder fixed at rest on every holder' : 'leaves the top folder of a volume with file mounts open at rest', async function () {
      this.timeout(60000);
      expect(await Promise.all(HOLDERS.map(topIsFixed))).to.deep.equal(HOLDERS.map(() => keptInFolder));
    });

    it('carries what the app writes to its file mount to the other holder, which stays in sync', async function () {
      this.timeout(SYNC_MS + 120000);
      await inApp(a, `sh -c "echo set-by-the-app-on-a > /etc/${FILE}"`);
      await scanFolder(env.clients[a], folderId);

      await arrives(b, `file-mounts/${FILE}`, 'set-by-the-app-on-a', 'the settings the app wrote');
      await inSync(b);
      await inSync(a);
      if (!keptInFolder) await arrives(b, FILE, 'set-by-the-app-on-a', 'the settings under the name an earlier release reads');
    });

    it('carries a file mount replaced through the file API, and a save beside it, back the other way', async function () {
      this.timeout(SYNC_MS + 180000);
      const client = env.clients[b];
      const headers = { zelidauth: auth[b].zelidauth };
      const staged = await client.upload(
        `/ioutils/fileupload/volume/${appName}/${appName}/${encodeURIComponent('mods')}`, { 'settings.staged': 'saved-on-b' }, headers,
      );
      expect(staged.status, JSON.stringify(staged.body)).to.equal(200);
      const accepted = await client.request('POST', '/apps/moveobject', {
        headers,
        body: {
          appname: appName, component: appName, source: 'mods/settings.staged', destination: FILE, overwrite: true,
        },
      });
      if (accepted.status === 202) {
        const job = await waitForOperation(client, accepted.data.data.jobId, auth[b].zelidauth);
        expect(job.status, job.error).to.equal('Succeeded');
      } else {
        expect(accepted.status, JSON.stringify(accepted.data)).to.equal(200);
      }
      await inApp(b, 'sh -c "echo world-2 > /appdata/world.sav"');
      await scanFolder(client, folderId);

      await arrives(a, `file-mounts/${FILE}`, 'saved-on-b', 'the settings saved on the other holder');
      await arrives(a, 'appdata/world.sav', 'world-2', 'the second save');
      await inSync(a);
      await inSync(b);
      if (!keptInFolder) await arrives(a, FILE, 'saved-on-b', 'the settings under the name an earlier release reads');
    });

    it('neither sends nor takes an entry at the top that nothing names, and still reads in sync', async function () {
      this.timeout(SYNC_MS + 240000);
      const mark = env.clients[a].getLastEventId();
      // As a holder on a release that let an owner write at the top would hold it.
      await sh(a, `chattr -i ${volume}; mkdir ${volume}/stray && echo x > ${volume}/stray/f.txt && echo y > ${volume}/note.txt; ${keptInFolder ? `chattr +i ${volume}` : 'true'}`);
      await scanFolder(env.clients[a], folderId);
      // The canary that replication is running while the stray is there.
      await inApp(a, 'sh -c "echo world-3 > /appdata/world.sav"');
      await scanFolder(env.clients[a], folderId);
      await arrives(b, 'appdata/world.sav', 'world-3', 'the save made beside the stray');
      await inSync(b);

      expect(await atTop(b), 'the other holder has neither entry').to.not.include.members(['stray', 'note.txt']);
      await env.clients[a].waitForEvent(
        'volume:unclaimedMoved', (d) => d.identifier === identifier && d.names.includes('stray') && d.names.includes('note.txt'), 180000, { afterId: mark },
      );
      expect(await read(a, 'backup/unclaimed/stray/f.txt')).to.equal('x');
      expect(await sh(b, `ls -A ${volume}/backup 2>/dev/null | tr "\\n" " "`), 'what was moved stays on the holder that had it').to.not.include('unclaimed');
      await inSync(a);
    });

    it('leaves one copy of every file on both holders', async function () {
      this.timeout(60000);
      expect(await Promise.all(HOLDERS.map(conflicts))).to.deep.equal(HOLDERS.map(() => '0'));
    });
  });
}
