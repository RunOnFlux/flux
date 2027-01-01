// upgrades-from: release
/*
 * An app whose volume the release made, and which has filled it to the last block,
 * goes on being started after its node takes this build, and its volume gets the
 * node's folders when something first needs one and there is room.
 *
 * The release makes `appdata` alone in a volume, and a file mount as a file at its
 * top. This build keeps its staging folder, its backup folders and a folder of file
 * mounts there too and makes the ones a volume lacks; a volume with no block free has
 * no room for them. Each volume is filled from the node as root, which is what a
 * container's root is to the volume: the reserved blocks too.
 *
 * One app has no file mount, so its top folder is fixed at rest. After the upgrade it
 * is fixed without the folders, a stopped container is started with the top folder
 * left as it is, and a local backup and a new folder are refused for want of room.
 * Once the owner has removed a file, through the node, the next file operation makes
 * the node's folders and a backup is taken.
 *
 * The other has a file mount. Its stopped container, which binds the name at the top,
 * is started. A container made on this build mounts the folder's file: while the
 * volume is full none is made and the app is kept, and once the owner has removed a
 * file it is made, the file mount in its folder.
 *
 * FluxOS is not started again after the upgrade.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { appId, volumeRoot } from '../framework/volume-fixture.js';
import { createFolder, removeObject } from '../framework/file-api.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const SUBJECT = 1;
const NODE_FOLDERS = ['.flux-op', 'backup', 'backup/local', 'backup/remote'];
const FILLS = ['appdata/fill', 'appdata/fill-last'];
const FILE = 'settings.conf';

describe('a full volume from the release, after an upgrade', function () {
  let env;
  let auth;
  let upgraded;
  dumpLogsOnFailure(() => env);

  const subject = () => env.clients[SUBJECT];
  const sh = async (command) => (await execInContainer(subject().container, `sh -c '${command}'`)).stdout.trim();

  const stamp = Date.now();
  const fullVolume = (name, containerData) => {
    const identifier = `${name}_${name}`;
    const container = appId(name);
    const volume = volumeRoot(name);
    const kind = (relative) => sh(`stat -c %F ${volume}/${relative} 2>/dev/null`);
    const actuated = (mark) => subject().getEventBuffer()
      .filter((e) => e.id > mark && e.event === 'reconciler:actuated' && e.data?.identifier === identifier);
    const running = () => isAppContainerRunning(subject().container, name);
    return {
      name,
      container,
      volume,
      kind,
      running,
      actuated,
      since: (mark, action) => actuated(mark).find((e) => e.data.action === action),
      inode: (relative) => sh(`stat -c %i ${volume}/${relative} 2>/dev/null`),
      topIsFixed: async () => (await sh(`lsattr -d ${volume}`)).split(' ')[0].includes('i'),
      nodeFolders: async () => (await Promise.all(NODE_FOLDERS.map(kind))).filter((found) => found === 'directory').length,
      opened: () => subject().getDecisionCount('volume:topFolder', container, 'opened'),
      count: (counter, decision) => subject().getDecisionCount(counter, container, decision),
      held: async () => (await subject().installedApps()).data.some((app) => app.name === name),
      makeFolder: (relative) => createFolder(subject(), name, name, relative, auth.zelidauth),
      removeFills: async () => {
        // eslint-disable-next-line no-restricted-syntax
        for (const fill of FILLS) {
          // eslint-disable-next-line no-await-in-loop
          expect(await removeObject(subject(), name, name, fill, auth.zelidauth), `removing ${fill}`).to.include({ done: true });
        }
      },
      async install() {
        await pushBusybox(name, 'v1');
        await installOnNodes(env, await buildSeedableApp({
          name,
          compose: [{
            name,
            description: 'busybox',
            repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
            ports: [],
            domains: [''],
            environmentParameters: [],
            commands: [],
            containerPorts: [80],
            containerData,
            cpu: 0.1,
            ram: 100,
            hdd: 1,
            repoauth: '',
          }],
        }), [SUBJECT]);
        await waitFor(running, { timeout: 300000, interval: 3000, label: `${name} runs on the release` });
      },
      // Megabytes until none fits, then single blocks until none is left.
      async fill() {
        await sh(`dd if=/dev/zero of=${volume}/${FILLS[0]} bs=1M; dd if=/dev/zero of=${volume}/${FILLS[1]} bs=1k; sync`);
        // what the filesystem offers a writer: ext4 keeps some free blocks back for itself, so its free count never reaches 0
        expect(Number(await sh(`stat -f -c %a ${volume}`)), `FIXTURE: ${name}: blocks available in the volume`).to.equal(0);
        expect(await sh(`mkdir ${volume}/appdata/probe 2>&1 || echo refused`), `FIXTURE: ${name}: a folder made by root`).to.match(/No space left[^]*refused$/);
      },
      async startsAgain() {
        const mark = subject().getLastEventId();
        await sh(`docker stop -t 1 ${container}`);
        const refusal = () => actuated(mark).find((e) => ['volumeUnavailable', 'reconcileFailed', 'startFailed'].includes(e.data.action));
        await waitFor(() => Boolean(actuated(mark).find((e) => e.data.action === 'started') || refusal()), {
          timeout: 300000, interval: 2000, label: `the reconciler has started ${name}'s stopped container, or refused to`,
        });
        expect(refusal()?.data.reason, 'the start refused').to.equal(undefined);
        await waitFor(running, { timeout: 60000, interval: 2000, label: `${name}'s container runs again` });
      },
    };
  };
  const plain = fullVolume(`e2efullvol${stamp}`, '/appdata');
  const withFile = fullVolume(`e2efullfile${stamp}`, `/appdata|f:${FILE}:/etc/${FILE}`);
  const archive = `backup/local/backup_${plain.name}.tar.gz`;
  const backup = () => subject().appendBackupTask(plain.name, [plain.name], auth.zelidauth);

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      nodeImageTags: { [SUBJECT]: BASE_TAG },
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });

    await plain.install();
    await withFile.install();
    expect(await plain.nodeFolders(), 'FIXTURE: the node\'s folders in a volume the release made').to.equal(0);
    expect(await withFile.kind(FILE), 'FIXTURE: the file mount at the top, on the release').to.match(/^regular/);
    expect(await withFile.kind('file-mounts'), 'FIXTURE: a file-mounts folder, on the release').to.equal('');
    expect(await sh(`docker inspect -f "{{json .HostConfig}}" ${withFile.container}`), 'FIXTURE: the container binds the name at the top').to.include(`${withFile.volume}/${FILE}`);
    await plain.fill();
    await withFile.fill();

    upgraded = subject().getLastEventId();
    await env.upgradeNode(SUBJECT, { tag: env.nodeImageTag(RING) });
    auth = await authenticate(subject().url, appOwnerKey());
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('has its top folder fixed, without the folders there is no room for, and its container running', async function () {
    this.timeout(360000);
    await waitFor(async () => (await plain.topIsFixed()) || Boolean(plain.since(upgraded, 'volumeUnavailable')), {
      timeout: 300000, interval: 3000, label: 'the upgraded node has fixed the top folder, or found the volume unusable',
    });
    expect(plain.since(upgraded, 'volumeUnavailable')?.data.reason, 'the volume found unusable').to.equal(undefined);
    expect(await plain.topIsFixed(), 'the top folder is fixed').to.equal(true);
    // the canary: the node tried to make its folders here and had no room
    expect(await plain.count('volume:nodeFolders', 'notMade'), 'turns in which the folders could not be made').to.be.above(0);
    expect(await plain.nodeFolders(), 'the node\'s folders').to.equal(0);
    expect(await plain.running(), 'the container runs').to.equal(true);
  });

  it('starts its container again after it stops, without opening the top folder', async function () {
    this.timeout(360000);
    const opened = await plain.opened();
    expect(opened, 'the canary: the top folder was opened when the volume was first settled').to.be.above(0);
    await plain.startsAgain();
    expect(await plain.opened(), 'the times the top folder has been opened').to.equal(opened);
  });

  it('refuses a local backup and a new folder while there is no room, and runs the app again', async function () {
    this.timeout(420000);
    expect(await backup()).to.match(/node's folders could not be made/);
    expect(await plain.makeFolder('appdata/made'), 'making a folder').to.include({ done: false });
    await waitFor(plain.running, { timeout: 180000, interval: 3000, label: 'the app runs again after the refused backup' });
    expect(await plain.nodeFolders(), 'the node\'s folders').to.equal(0);
    // read once the app runs: the refused requests and the start have each put the top folder back
    expect(await plain.topIsFixed(), 'the top folder is fixed').to.equal(true);
  });

  it('makes a folder and takes a local backup once its owner has removed files, the node\'s folders made for the first', async function () {
    this.timeout(600000);
    await plain.removeFills();
    expect(await plain.makeFolder('appdata/made'), 'making a folder').to.include({ done: true });
    expect(await plain.kind('appdata/made'), 'the folder made').to.equal('directory');
    expect(await plain.nodeFolders(), 'the node\'s folders after the first operation that needs one').to.equal(NODE_FOLDERS.length);
    const answer = await backup();
    expect(answer).to.not.match(/could not be made|Error|Refused|Unauthorized/);
    expect(await plain.kind(archive), `${archive}: ${answer}`).to.equal('regular file');
    expect(await plain.topIsFixed(), 'the top folder is fixed').to.equal(true);
    await waitFor(plain.running, { timeout: 180000, interval: 3000, label: 'the app runs again after the backup' });
  });

  it('with a file mount: starts its container, which binds the name at the top, again after it stops', async function () {
    this.timeout(360000);
    expect(await withFile.running(), 'the container runs after the upgrade').to.equal(true);
    await withFile.startsAgain();
    // the canary: the start tried to make the folder of file mounts and had no room
    expect(await withFile.count('volume:fileMounts', 'folderNotMade'), 'settles in which the folder could not be made').to.be.above(0);
    expect(await withFile.kind('file-mounts'), 'a file-mounts folder').to.equal('');
  });

  it('with a file mount: makes no container while the volume is full, keeps the app, and makes one once its owner has removed files', async function () {
    this.timeout(900000);
    const mark = subject().getLastEventId();
    await sh(`docker rm -f ${withFile.container}`);
    await waitFor(() => withFile.actuated(mark).some((e) => /file-mounts/.test(String(e.data.reason))), {
      timeout: 300000, interval: 2000, label: 'a container was refused for the file mount\'s place in the folder',
    });
    expect(await withFile.running(), 'a container runs while the volume is full').to.equal(false);
    expect(await withFile.held(), 'the node holds the app').to.equal(true);

    await withFile.removeFills();
    await waitFor(withFile.running, { timeout: 420000, interval: 3000, label: 'a container runs once there is room' });
    expect(await withFile.held(), 'the node holds the app').to.equal(true);
    expect(await withFile.inode(`file-mounts/${FILE}`), 'the folder\'s file is the file at the top').to.equal(await withFile.inode(FILE));
    expect(await sh(`docker inspect -f "{{json .HostConfig}}" ${withFile.container}`), 'the container mounts the folder\'s file').to.include(`file-mounts/${FILE}`);
  });
});
