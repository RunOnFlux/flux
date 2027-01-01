// upgrades-from: release
/*
 * A folder and a file that only another component mounts replicate with the
 * volume they are on, and the file is a file mount of that volume like one its
 * own component declares.
 *
 * Two nodes hold an app of two components, both on the release. `data` is
 * replicated (`r:`) and declares no mount but its own. `web` mounts a folder and
 * a file from `data`'s volume (`c:0:shared`, `cf:0:cfg.ini`), which `data` never
 * names. Then, in order:
 *   - one holder takes this build. What `web` writes into the folder on either
 *     holder still reaches the other, and the folder's lines on the upgraded
 *     holder admit both names;
 *   - `web` is made again on the upgraded holder, so it reads the file from the
 *     file-mounts folder. A change to the file on the holder still on the release
 *     reaches it there, and `web` reads the change at its next start;
 *   - the other holder takes this build, and what `web` writes to the file and
 *     the folder on one holder reaches the other.
 *
 * Real syncthing, because every claim is about what crossed between two nodes.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { isDaemonUp, getFolders, scanFolder } from '../framework/syncthing-real.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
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
const FILE = 'cfg.ini';
const SYNC_MS = 300000;

describe('a folder and a file only another component mounts replicate with the volume they are on', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2esiblingmounts${Date.now()}`;
  const folderId = `fluxdata_${appName}`;
  const volume = `/mnt/appdata/flux-apps/${folderId}`;
  const web = `fluxweb_${appName}`;
  const client = (node) => env.clients[node];

  const sh = async (node, command) => (await execInContainer(client(node).container, `sh -c '${command}'`)).stdout.trim();
  const read = (node, relative) => sh(node, `cat ${volume}/${relative} 2>/dev/null`);
  const inode = (node, relative) => sh(node, `stat -c %i ${volume}/${relative} 2>/dev/null`);
  const ignores = async (node) => (await read(node, '.stignore')).split('\n').map((line) => line.trim()).filter(Boolean);
  const webState = (node) => sh(node, `docker inspect -f "{{.Id}} {{.State.StartedAt}} {{.State.Running}}" ${web} 2>/dev/null`);
  const webReads = (node, inContainer) => sh(node, `docker exec ${web} /bin/busybox cat ${inContainer}`);
  // What web writes lands on data's volume on that holder; the scan sends it on.
  async function webWrites(node, inContainer, content) {
    await sh(node, `docker exec ${web} /bin/busybox sh -c "echo ${content} > ${inContainer}"`);
    await scanFolder(client(node), folderId);
  }
  const arrives = (node, relative, content, what) => waitFor(async () => (await read(node, relative)) === content, {
    timeout: SYNC_MS, interval: 2000, label: `node ${node} holds ${what} at ${relative}`,
  });
  const webRunsAfter = (node, earlier, what) => waitFor(async () => {
    const now = await webState(node);
    return now.endsWith(' true') && now !== earlier;
  }, { timeout: SYNC_MS, interval: 3000, label: `node ${node}: ${what}` });
  async function restartApp(node) {
    const earlier = await webState(node);
    const auth = await authenticate(client(node).url, appOwnerKey());
    const answer = await client(node).request('GET', `/apps/apprestart/${appName}`, { headers: { zelidauth: auth.zelidauth } });
    expect(answer.status, JSON.stringify(answer.data)).to.equal(200);
    await webRunsAfter(node, earlier, 'web runs after the restart');
  }

  const component = (name, containerData) => ({
    name,
    description: 'a component of an app whose second component mounts from the first',
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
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
  });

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
    await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(client(i)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));

    await pushBusybox(appName, 'v1');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 2,
      compose: [component('data', 'r:/appdata'), component('web', `/appdata|c:0:shared:/shared|cf:0:${FILE}:/etc/${FILE}`)],
    });
    await installOnNodes(env, app, HOLDERS);
    await waitFor(async () => {
      const types = await Promise.all(HOLDERS.map(async (i) => (await getFolders(client(i)).catch(() => []))
        .find((folder) => folder.id === folderId)?.type));
      return types.every((type) => type === 'sendreceive');
    }, { timeout: 600000, interval: 5000, label: 'both holders, on the release, send and receive data\'s folder' });
    await Promise.all(HOLDERS.map((i) => webRunsAfter(i, '', 'web runs on the release')));

    // On the release both are at the top of data's volume, and replicate with it.
    await webWrites(LATER, '/shared/on-the-release.txt', 'shared-on-the-release');
    await webWrites(LATER, `/etc/${FILE}`, 'set-on-the-release');
    await arrives(FIRST, 'shared/on-the-release.txt', 'shared-on-the-release', 'the file in the folder web mounts');
    await arrives(FIRST, FILE, 'set-on-the-release', 'the file web mounts');
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('still carries the folder both ways once one holder has taken this build', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    await env.upgradeNode(FIRST, { tag: env.nodeImageTag(RING) });
    await waitFor(async () => (await ignores(FIRST)).includes('/*'), {
      timeout: SYNC_MS, interval: 3000, label: 'the upgraded holder\'s folder ignores every name its lines do not admit',
    });
    expect(await ignores(FIRST), 'the lines of data\'s folder on the upgraded holder').to.include.members(['!/shared', `!/${FILE}`, '!/file-mounts']);

    await webWrites(LATER, '/shared/from-the-release.txt', 'from-the-release');
    await arrives(FIRST, 'shared/from-the-release.txt', 'from-the-release', 'what web wrote on the holder still on the release');
    await webWrites(FIRST, '/shared/from-this-build.txt', 'from-this-build');
    await arrives(LATER, 'shared/from-this-build.txt', 'from-this-build', 'what web wrote on the upgraded holder');
  });

  it('gives a web made on this build a change to the file from the holder still on the release', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    const earlier = await webState(FIRST);
    await sh(FIRST, `docker rm -f ${web}`);
    await webRunsAfter(FIRST, earlier, 'web is made again on this build');
    expect(await sh(FIRST, `docker inspect -f "{{json .HostConfig}}{{json .Mounts}}" ${web}`), 'what the new web is bound to').to.match(/file-mounts|fluxvolume_/);
    expect(await webReads(FIRST, `/etc/${FILE}`), 'what the new web reads').to.equal('set-on-the-release');

    await webWrites(LATER, `/etc/${FILE}`, 'changed-on-the-release');
    await arrives(FIRST, FILE, 'changed-on-the-release', 'the change, under the name the release replicates');
    await arrives(FIRST, `file-mounts/${FILE}`, 'changed-on-the-release', 'the change, as the folder\'s file');
    expect(await inode(FIRST, `file-mounts/${FILE}`), 'the folder\'s file and the name at the top are one file').to.equal(await inode(FIRST, FILE));

    await restartApp(FIRST);
    expect(await webReads(FIRST, `/etc/${FILE}`), 'what web reads after its start').to.equal('changed-on-the-release');
  });

  it('carries the file and the folder between two holders on this build', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    await env.upgradeNode(LATER, { tag: env.nodeImageTag(RING) });
    await waitFor(async () => (await ignores(LATER)).includes('/*') && (await inode(LATER, `file-mounts/${FILE}`)) !== '', {
      timeout: SYNC_MS, interval: 3000, label: 'the second holder ignores other names and keeps the file in the folder',
    });

    await webWrites(FIRST, `/etc/${FILE}`, 'set-on-this-build');
    await arrives(LATER, `file-mounts/${FILE}`, 'set-on-this-build', 'the file web wrote on the other holder');
    await webWrites(FIRST, '/shared/both-on-this-build.txt', 'both-on-this-build');
    await arrives(LATER, 'shared/both-on-this-build.txt', 'both-on-this-build', 'the folder\'s new file');
    expect(await sh(FIRST, `find ${volume} -name "*sync-conflict*" | wc -l`)).to.equal('0');
    expect(await sh(LATER, `find ${volume} -name "*sync-conflict*" | wc -l`)).to.equal('0');
  });
});
