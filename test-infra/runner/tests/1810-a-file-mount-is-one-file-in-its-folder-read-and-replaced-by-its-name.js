/*
 * A file mount is one plain file: the file of its name in the volume's
 * file-mounts folder, which its container mounts, and the same file under its
 * name at the volume's top. Through the file API it is read and replaced by its
 * name, and it cannot be taken away.
 *
 * Two nodes hold the app, because where a file mount is kept follows the
 * network's floor and the two answers behave differently at rest:
 *   node 1  an earlier release can still hold the app (the harness floor is below
 *           fileMountsInFolderFrom): the top folder of a volume with file mounts
 *           is fixed for each start and open at rest;
 *   node 2  every holder keeps file mounts in the folder (fileMountsInFolderFrom
 *           is at its floor): the top folder is fixed at rest.
 * The app is not replicated, so what each node shows is its own.
 *
 * The app is busybox, so what its container sees is read from inside it.
 *
 * Not established here: two holders replicating the file (1811), a container
 * created by an earlier release (1813), and a file mount that is not a plain file
 * (1812).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { waitFor, waitForOperation } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer } from '../framework/container.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { volumeRoot } from '../framework/volume-fixture.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const BRIDGING = 1;
const FINAL = 2;
const KINDS = [[BRIDGING, 'while an earlier release can hold the app'], [FINAL, 'once every holder keeps file mounts in the folder']];
const FILE = 'settings.json';

describe('a file mount is one file in its folder, read and replaced by its name', function () {
  let env;
  let auth = {};
  dumpLogsOnFailure(() => env);

  const appName = `e2efilemount${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const container = `flux${appName}_${appName}`;
  const volume = volumeRoot(appName);

  const sh = async (node, command) => (await execInContainer(env.clients[node].container, `sh -c '${command}'`)).stdout.trim();
  const inApp = (node, command) => sh(node, `docker exec ${container} /bin/busybox ${command}`);
  const inode = (node, relative) => sh(node, `stat -c "%i %F" ${volume}/${relative}`);
  const topIsFixed = async (node) => (await sh(node, `lsattr -d ${volume}`)).split(' ')[0].includes('i');
  const headers = (node) => ({ zelidauth: auth[node].zelidauth });
  const get = (node, path) => env.clients[node].request('GET', path, { headers: headers(node) });
  const post = (node, path, body) => env.clients[node].request('POST', path, { body, headers: headers(node) });
  const upload = (node, folder, files) => env.clients[node].upload(
    `/ioutils/fileupload/volume/${appName}/${appName}/${encodeURIComponent(folder)}`, files, headers(node),
  );
  // These routes answer a refusal as an error envelope, whatever the status line.
  const refusedAsFixed = (response, what) => {
    const answer = response.data ?? response.body;
    expect(answer?.status, `${what}: ${JSON.stringify(answer)}`).to.equal('error');
    expect(answer.data, what).to.include({ code: 409, name: 'TopLevelFixed' });
  };
  const settled = async (node, response) => {
    if (response.status !== 202) return response;
    return { status: 202, job: await waitForOperation(env.clients[node], response.data.data.jobId, auth[node].zelidauth) };
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
      nodeConfigOverrides: { [FINAL]: { fileMountsInFolderFrom: '8.0.0' } },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });

    await pushBusybox(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      compose: [{
        name: appName,
        description: 'a file mount and a folder mount',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: `/appdata|f:${FILE}:/etc/${FILE}|m:mods:/mods`,
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    const marks = KINDS.map(([node]) => env.clients[node].getLastEventId());
    await installOnNodes(env, app, KINDS.map(([node]) => node));
    await Promise.all(KINDS.map(async ([node], k) => {
      // The first-run proof starts or heals whatever it finds: every case acts after it.
      await env.clients[node].waitForEvent(
        'reconciler:actuated', (d) => d.identifier === identifier && d.action === 'firstRunProven', 240000, { afterId: marks[k] },
      );
      auth[node] = await authenticate(env.clients[node].url, appOwnerKey());
      expect(await inode(node, `file-mounts/${FILE}`), `node ${node}: the file mount's file was made with the volume`).to.match(/regular/);
    }));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  KINDS.forEach(([node, when]) => {
    describe(when, function () {
      it('keeps the file in the file-mounts folder and under its name at the top, as one file open to any user', async function () {
        this.timeout(60000);
        expect(await inode(node, FILE)).to.equal(await inode(node, `file-mounts/${FILE}`));
        expect(await sh(node, `stat -c %a ${volume}/file-mounts/${FILE}`)).to.equal('777');
        expect(await sh(node, `stat -c "%a %F" ${volume}/file-mounts`)).to.equal('777 directory');
      });

      it('mounts the folder\'s file into the container as a subpath of the app\'s docker volume', async function () {
        this.timeout(60000);
        const mounts = JSON.parse(await sh(node, `docker inspect -f "{{json .HostConfig.Mounts}}" ${container}`));
        const file = mounts.find((mount) => mount.Target === `/etc/${FILE}`);
        expect(file, JSON.stringify(mounts)).to.include({ Type: 'volume', Source: `fluxvolume_flux${appName}_${appName}` });
        expect(file.VolumeOptions.Subpath).to.equal(`file-mounts/${FILE}`);

        // What the app writes through its mount is the folder's file, and the name at the top.
        await inApp(node, `sh -c "echo written-by-the-app > /etc/${FILE}"`);
        expect(await sh(node, `cat ${volume}/file-mounts/${FILE}`)).to.equal('written-by-the-app');
        expect(await sh(node, `cat ${volume}/${FILE}`)).to.equal('written-by-the-app');
      });

      it(node === FINAL ? 'keeps the top folder fixed at rest' : 'leaves the top folder open at rest', async function () {
        this.timeout(60000);
        expect(await topIsFixed(node)).to.equal(node === FINAL);
        // Both ways the folder mount is as writable to the app as it was.
        await inApp(node, 'sh -c "echo mod > /mods/one.txt"');
        expect(await sh(node, `cat ${volume}/mods/one.txt`)).to.equal('mod');
      });

      it('lists the file in its folder, and not again at the top', async function () {
        this.timeout(60000);
        const names = async (folder) => (await get(node, `/apps/getfolderinfo/${appName}/${appName}/${encodeURIComponent(folder)}`)).data.data.map((entry) => entry.name);
        expect(await names('')).to.include.members(['appdata', 'mods', 'file-mounts']);
        expect(await names('')).to.not.include(FILE);
        expect(await names('file-mounts')).to.deep.equal([FILE]);
      });

      it('serves the file by its name', async function () {
        this.timeout(60000);
        await sh(node, `printf served > ${volume}/file-mounts/${FILE}`);
        const response = await get(node, `/apps/downloadfile/${appName}/${appName}/${encodeURIComponent(FILE)}`);
        expect(response.status).to.equal(200);
        expect(typeof response.data === 'string' ? response.data : JSON.stringify(response.data)).to.equal('served');
      });

      it('replaces the file by its name, and its name at the top follows', async function () {
        this.timeout(180000);
        const before = await inode(node, `file-mounts/${FILE}`);
        const staged = await upload(node, 'mods', { 'settings.staged': 'saved-from-the-dashboard' });
        expect(staged.status, JSON.stringify(staged.body)).to.equal(200);

        const mark = env.clients[node].getLastEventId();
        const move = await settled(node, await post(node, '/apps/moveobject', {
          appname: appName, component: appName, source: 'mods/settings.staged', destination: FILE, overwrite: true,
        }));
        expect(move.job?.status ?? move.status, JSON.stringify(move.job ?? move.data)).to.be.oneOf(['Succeeded', 200]);

        await env.clients[node].waitForEvent(
          'volume:fileMountSettled', (d) => d.volume === container && d.name === FILE && d.file === 'folder', 60000, { afterId: mark },
        );
        expect(await sh(node, `cat ${volume}/file-mounts/${FILE}`)).to.equal('saved-from-the-dashboard');
        expect(await inode(node, FILE)).to.equal(await inode(node, `file-mounts/${FILE}`));
        expect(await inode(node, FILE), 'the file was replaced, not written into').to.not.equal(before);
        expect(await topIsFixed(node), 'the top folder is back as it is kept at rest').to.equal(node === FINAL);
      });

      it('gives the container the replaced file at its next start', async function () {
        this.timeout(240000);
        const mark = env.clients[node].getLastEventId();
        const restart = await get(node, `/apps/apprestart/${appName}`);
        expect(restart.status, JSON.stringify(restart.data)).to.equal(200);
        await env.clients[node].waitForEvent(
          'reconciler:actuated', (d) => d.identifier === identifier && d.action === 'restarted', 180000, { afterId: mark },
        );
        await waitFor(async () => (await inApp(node, `cat /etc/${FILE}`)) === 'saved-from-the-dashboard', {
          timeout: 60000, interval: 2000, label: `node ${node}: the restarted container reads the replaced file`,
        });
      });

      it('refuses to take the file mount away, by its name or as the folder\'s file, and removes what is beside it', async function () {
        this.timeout(120000);
        for (const path of [FILE, `file-mounts/${FILE}`]) {
          // eslint-disable-next-line no-await-in-loop
          const removal = await get(node, `/apps/removeobject/${appName}/${appName}/${encodeURIComponent(path)}`);
          refusedAsFixed(removal, path);
        }
        // The folder itself, and a name in it that is no file mount's, are not the owner's to write.
        for (const route of [`removeobject/${appName}/${appName}/file-mounts`, `createfolder/${appName}/${appName}/${encodeURIComponent('file-mounts/extra')}`]) {
          // eslint-disable-next-line no-await-in-loop
          const answer = await get(node, `/apps/${route}`);
          expect(answer.data?.status, `${route}: ${JSON.stringify(answer.data)}`).to.equal('error');
        }
        const extra = await upload(node, 'file-mounts', { 'extra.txt': 'x' });
        expect(JSON.stringify(extra.body), 'an upload of another name into the folder').to.match(/not an application/);
        expect(await sh(node, `ls -A ${volume}/file-mounts | tr "\\n" " "`)).to.equal(FILE);
        const rename = await get(node, `/apps/renameobject/${appName}/${appName}/${encodeURIComponent(FILE)}/elsewhere.json`);
        refusedAsFixed(rename, 'a rename of the file mount');
        expect(await inode(node, `file-mounts/${FILE}`)).to.match(/regular/);

        // The same route removes an entry that is the owner's.
        const beside = await settled(node, await get(node, `/apps/removeobject/${appName}/${appName}/${encodeURIComponent('mods/one.txt')}`));
        expect(beside.job?.status ?? beside.status).to.be.oneOf(['Succeeded', 200]);
        expect(await sh(node, `test -e ${volume}/mods/one.txt && echo there || echo gone`)).to.equal('gone');
      });

      it('refuses a new entry at the volume\'s top, and makes one inside appdata', async function () {
        this.timeout(120000);
        const atTop = await get(node, `/apps/createfolder/${appName}/${appName}/${encodeURIComponent('new-at-top')}`);
        refusedAsFixed(atTop, 'a folder at the top');
        const uploaded = await upload(node, '', { 'at-top.txt': 'x' });
        expect(JSON.stringify(uploaded.body), 'an upload at the top').to.include('TopLevelFixed');
        expect(await sh(node, `ls -A ${volume} | sort | tr "\\n" " "`)).to.not.match(/new-at-top|at-top\.txt/);

        const inside = await settled(node, await get(node, `/apps/createfolder/${appName}/${appName}/${encodeURIComponent('appdata/made')}`));
        expect(inside.job?.status ?? inside.status).to.be.oneOf(['Succeeded', 200]);
        expect(await sh(node, `stat -c %F ${volume}/appdata/made`)).to.equal('directory');
      });
    });
  });
});
