// upgrades-from: release
/*
 * A file mount whose two names have come apart is settled on a volume that never
 * replicated by the file in the file-mounts folder, and syncthing is not asked; on a
 * volume that replicates, a restart waits until syncthing says which changed last.
 *
 * One node holds an app that does not replicate and an `r:` app, each with a file mount,
 * installed on the release and running on through an upgrade: their containers bind the
 * name at the top, so a start settles it with the file in the folder. The names are parted
 * as root, by a rename onto the folder's file, as a file operation leaves them on a node
 * that stopped before the name at the top followed.
 *   - with syncthing down, the app that does not replicate is started again on the file
 *     put in the folder;
 *   - with syncthing up it is the same: syncthing's having no record of a volume it does
 *     not replicate decides nothing;
 *   - with syncthing down, a restart of the `r:` app is refused, its container runs on as
 *     it was and both its files are left as they are; once syncthing is back the restart is
 *     carried out, on the file put in the folder.
 *
 * Real syncthing, whose being down and whose having no record are the subject.
 */
import { fileURLToPath } from 'node:url';
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { isAppContainerRunning } from '../framework/container.js';
import { pushBusybox } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { installOnNodes } from '../framework/reconciler-suite.js';
import { isDaemonUp, startDaemon, stopDaemon } from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import {
  bootReleaseHolders, FILE, RING, HOLDER, SYNC_MS,
} from '../framework/release-volumes.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));
const IN_FOLDER = `file-mounts/${FILE}`;

describe('a file mount whose two names have come apart', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const app = (tag, mode) => {
    const name = `e2eapart${tag}${stamp}`;
    return { name, mode, ...fileMountHolders(() => env, { appName: name, file: FILE, syncMs: SYNC_MS }) };
  };
  const local = app('local', '');
  const replicated = app('r', 'r:');
  const client = () => env.clients[HOLDER];

  // Another file is put in the folder, by a rename, and the name at the top keeps the old one.
  const put = (a, content) => a.sh(HOLDER, `cd ${a.volume} && echo ${content} > ${IN_FOLDER}.new && mv -T ${IN_FOLDER}.new ${IN_FOLDER}`);
  const syncthingDown = async () => {
    await stopDaemon(client());
    await waitFor(async () => !(await isDaemonUp(client())), { timeout: 30000, interval: 500, label: 'syncthing is down' });
  };
  // Logged in while syncthing is up: a node whose syncthing is down is out of service, and lets nobody log in.
  let zelidauth;
  const askRestart = (a) => client().appControl('apprestart', a.name, zelidauth);
  const runsOn = async (a, content) => {
    await waitFor(async () => (await isAppContainerRunning(client().container, a.name)) && (await a.inApp(HOLDER, `cat /etc/${FILE}`)) === content, {
      timeout: SYNC_MS, interval: 2000, label: `${a.name} runs on the file put in the folder`,
    });
    await a.oneFile(HOLDER);
    expect(await a.read(HOLDER, FILE), 'the file under the name at the top').to.equal(content);
  };

  before(async function () {
    this.timeout(1200000);
    env = await bootReleaseHolders(this, BASE_TAG);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [local, replicated]) {
      /* eslint-disable no-await-in-loop */
      await pushBusybox(a.name, 'v1');
      const built = await buildSeedableApp({
        env,
        name: a.name,
        instances: 1,
        compose: [{
          name: a.name,
          description: 'busybox with a file mount',
          repotag: `${REGISTRY_REPO_HOST}/${a.name}:v1`,
          ports: [],
          domains: [''],
          environmentParameters: [],
          commands: [],
          containerPorts: [80],
          containerData: `${a.mode}/appdata|f:${FILE}:/etc/${FILE}`,
          cpu: 0.1,
          ram: 100,
          hdd: 1,
          repoauth: '',
        }],
      });
      await installOnNodes(env, built, [HOLDER]);
      await waitForUp(client(), a.name, `${a.name} runs on the release`, { timeout: SYNC_MS, interval: 3000 });
      /* eslint-enable no-await-in-loop */
    }
    await env.upgradeNode(HOLDER, { tag: env.nodeImageTag(RING) });
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [local, replicated]) {
      /* eslint-disable no-await-in-loop */
      await a.oneFile(HOLDER);
      expect(await a.sh(HOLDER, `docker inspect -f "{{json .HostConfig}}" ${a.container}`), `fixture: ${a.name}: the container binds the name at the top`).to.include(`${a.volume}/${FILE}`);
      /* eslint-enable no-await-in-loop */
    }
    ({ zelidauth } = await authenticate(client().url, appOwnerKey()));
    expect([await local.inode(HOLDER, '.stfolder'), await local.inode(HOLDER, '.stignore')], 'fixture: what syncthing keeps in the volume that never replicated').to.deep.equal(['', '']);
  });

  // Every case starts with syncthing up, whatever the last one left.
  afterEach(async function () {
    this.timeout(120000);
    if (!(await isDaemonUp(client()))) await startDaemon(client());
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('starts an app that does not replicate on the file put in the folder, with syncthing down', async function () {
    this.timeout(SYNC_MS + 120000);
    await syncthingDown();
    await put(local, 'put-while-down');
    const answer = await askRestart(local);
    expect(answer.status, JSON.stringify(answer.data)).to.equal(200);
    await runsOn(local, 'put-while-down');
    expect(await isDaemonUp(client()), 'canary: syncthing is still down').to.equal(false);
  });

  it('starts it on the file put in the folder, with syncthing up', async function () {
    this.timeout(SYNC_MS + 120000);
    await put(local, 'put-while-up');
    const answer = await askRestart(local);
    expect(answer.status, JSON.stringify(answer.data)).to.equal(200);
    await runsOn(local, 'put-while-up');
  });

  it('does not restart an app that replicates until syncthing can be asked, and leaves its container and both its files', async function () {
    this.timeout(2 * SYNC_MS + 120000);
    const before = await replicated.read(HOLDER, FILE);
    await syncthingDown();
    await put(replicated, 'put-while-down');
    const started = await replicated.startedAt(HOLDER);
    const mark = client().getLastEventId();
    await askRestart(replicated);
    await client().waitForEvent('reconciler:actuated', (d) => d.identifier === replicated.identifier && d.action === 'restartRequestFailed'
      && String(d.reason).includes('syncthing could not be asked which changed last'), SYNC_MS, { afterId: mark });
    expect(await replicated.startedAt(HOLDER), 'its container').to.equal(started);
    expect(await isDaemonUp(client()), 'canary: syncthing is still down').to.equal(false);
    expect([await replicated.read(HOLDER, FILE), await replicated.read(HOLDER, IN_FOLDER)], 'its two files').to.deep.equal([before, 'put-while-down']);

    await startDaemon(client());
    await runsOn(replicated, 'put-while-down');
  });
});
