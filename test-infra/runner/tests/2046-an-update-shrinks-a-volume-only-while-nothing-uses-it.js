// weight: heavy
/*
 * An update that shrinks a volume does it while nothing has the volume mounted, and the
 * volume keeps what it holds. A container keeps a volume it mounts in use through the
 * node's own unmount of it, and a filesystem shrunk in use is destroyed.
 *
 * One holder, an app of two components: `data`, and `reader`, which mounts data's volume
 * beside its own. Each update shrinks data's volume by 1 GB, and nothing of reader's
 * changes:
 *
 *   reader is taken down with data, and both come back on the shrunk volume;
 *   a file operation is running on the volume when the update is to switch: the update
 *     waits, asking once a block, with both components running, and is applied once the
 *     operation has ended;
 *   a file operation asked for while the update has the components down is refused as busy,
 *     and is taken once the volume has its new size.
 *
 * A file operation runs in a container of its own that mounts the volume. It is held at its
 * checkpoint once its container has started, so it is still running when the update comes.
 *
 * The volume is checked by e2fsck, and by the checksum of a file of FILE_MB on it, read
 * through the mount of each component's container.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { execInContainer, getAppContainerId } from '../framework/container.js';
import { folderVolumeImage, folderVolumeRoot } from '../framework/volume-fixture.js';
import { mineAsAsked } from '../framework/fleet-chain.js';
import {
  rolloutComponent, installForRollout, markEvents, appEvents, installedHash, untilUpdated, updateWaitsFor,
} from '../framework/update-rollout.js';
import { waitFor, waitForOperation } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1;
const GIB = 1024 ** 3;
const FILE_MB = 300;
const UPDATED_MS = 240000;
const AFTER_TEARDOWN = 'update:afterTeardown';

describe('an update shrinks a volume only while nothing uses it', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eshrink${Date.now()}`;
  const dataId = `fluxdata_${appName}`;
  const root = folderVolumeRoot(dataId);
  const COMPONENTS = ['data', 'reader'];
  let app;
  let auth;
  let checksum;

  const client = () => env.clients[HOLDER];
  const node = () => client().container;
  async function inNode(command, what) {
    const result = await execInContainer(node(), command);
    expect(result.exitCode, `${what}: ${result.output}`).to.equal(0);
    return result.stdout.trim();
  }
  const imageGib = async () => Number(await inNode(`stat -c %s ${folderVolumeImage(dataId)}`, 'the size of data\'s volume')) / GIB;
  const containers = async () => Object.fromEntries(await Promise.all(COMPONENTS.map(async (name) => [name, await getAppContainerId(node(), appName, name)])));
  const onFile = (operation, destination) => client().request('POST', `/apps/${operation}`, {
    body: {
      appname: appName, component: 'data', source: 'appdata/file.bin', destination: `appdata/${destination}`,
    },
    headers: { zelidauth: auth.zelidauth },
  });

  // The path the file has in a component's own container, through that container's mounts.
  const pathIn = { data: '/data/file.bin', reader: '/shared/file.bin' };
  async function checksumIn(name) {
    const pid = await inNode(`docker inspect --format '{{.State.Pid}}' flux${name}_${appName}`, `${name}'s process`);
    return (await inNode(`md5sum /proc/${pid}/root${pathIn[name]}`, `the file as ${name} reads it`)).split(' ')[0];
  }

  // The volume at its new size, whole, with the file on it as each component reads it.
  async function expectWhole(gib) {
    expect(await imageGib(), 'the size of data\'s volume in GB').to.equal(gib);
    await waitFor(async () => (await Promise.all(COMPONENTS.map(checksumIn).map((read) => read.catch(() => null)))).every((read) => read === checksum), {
      timeout: 60000, interval: 2000, label: 'each component reads the file whole from its own mount',
    });
    const check = await execInContainer(node(), `sync && e2fsck -fn $(findmnt -no SOURCE ${root})`);
    expect(check.output, 'the filesystem is damaged').to.not.match(/bad geometry|corrupt|Superblock.*invalid|Illegal|duplicate|UNEXPECTED INCONSISTENCY/i);
  }

  async function shrinkTo(hdd) {
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0].hdd = hdd; });
    const mark = markEvents(env, [HOLDER]);
    await deliverApp(env, updated, [HOLDER]);
    return { updated, mark };
  }

  const applied = async (updated) => {
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    app = updated;
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { volumeOperations: { image: executorImageReference() } } },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env);
    app = await installForRollout(env, {
      appName,
      holders: [HOLDER],
      compose: [
        rolloutComponent(appName, 'v1', { name: 'data', hdd: 5 }),
        rolloutComponent(appName, 'v1', { name: 'reader', containerData: '/own|0:/shared' }),
      ],
    });
    auth = await authenticate(client().url, appOwnerKey());
    await inNode(`dd if=/dev/urandom of=${root}/appdata/file.bin bs=1M count=${FILE_MB} status=none && sync`, 'seeding the file');
    checksum = (await inNode(`md5sum ${root}/appdata/file.bin`, 'the file\'s checksum')).split(' ')[0];
    expect(await checksumIn('data'), 'fixture: data does not read the file').to.equal(checksum);
    expect(await checksumIn('reader'), 'fixture: reader does not mount data\'s volume').to.equal(checksum);
    expect(await imageGib(), 'fixture: the volume is made at 5 GB').to.equal(5);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('takes the component that mounts it down with its own, and brings both back on it', async function () {
    this.timeout(600000);
    const before = await containers();
    const { updated, mark } = await shrinkTo(4);
    await applied(updated);

    const [done] = appEvents(env, HOLDER, 'app:updated', appName, mark);
    expect(done.replaced, 'the components taken down').to.have.members(COMPONENTS);
    const now = await containers();
    COMPONENTS.forEach((name) => expect(now[name], `${name}'s container`).to.not.equal(before[name]));
    await expectWhole(4);
  });

  it('waits for the file operation running on it, asking once a block', async function () {
    this.timeout(900000);
    // The operation is held once its container has started, for as long as the case needs.
    await client().holdCheckpoint('fileop:running', dataId);
    const heldFrom = client().getLastEventId();
    const started = await onFile('compressobject', 'packed.tar.gz');
    expect(started.status, JSON.stringify(started.data)).to.equal(202);
    await client().waitForEvent('checkpoint:held', (d) => d.name === 'fileop:running' && d.key === dataId, 60000, { afterId: heldFrom });
    const before = await containers();
    const installed = app.hash;

    const { updated, mark } = await shrinkTo(3);
    const busy = () => appEvents(env, HOLDER, 'update:retry', appName, mark).filter((d) => d.kind === 'busy' && d.hash === updated.hash);
    await mineAsAsked(env, () => busy().length >= 3, {
      waitingFor: () => updateWaitsFor(env, HOLDER, appName, mark), label: 'the update found the volume in use three times',
    });

    const running = await client().request('GET', `/apps/operations/${started.data.data.jobId}`, { headers: { zelidauth: auth.zelidauth } });
    expect(running.data?.data?.status, 'fixture: the file operation still runs').to.equal('Running');
    const switches = appEvents(env, HOLDER, 'update:switching', appName, mark);
    const heights = switches.map(({ height }) => height);
    expect(new Set(heights).size, `switches tried at heights ${heights.join()}`).to.equal(heights.length);
    expect(await containers(), 'the components while the update waits').to.deep.equal(before);
    expect(await installedHash(HOLDER, appName), 'the installed version').to.equal(installed);
    expect(await imageGib()).to.equal(4);

    await client().releaseCheckpoint('fileop:running', dataId);
    const job = await waitForOperation(client(), started.data.data.jobId, auth.zelidauth);
    expect(job.status, JSON.stringify(job.error)).to.equal('Succeeded');
    await applied(updated);
    await expectWhole(3);
    await inNode(`gzip -t ${root}/appdata/packed.tar.gz`, 'the archive the operation made');
  });

  it('refuses a file operation until it has its new size', async function () {
    this.timeout(900000);
    await client().holdCheckpoint(AFTER_TEARDOWN, appName);
    const { updated, mark } = await shrinkTo(2);
    let refused;
    try {
      await mineAsAsked(env, () => client().getEventBuffer()
        .some((e) => e.id > mark[HOLDER] && e.event === 'checkpoint:held' && e.data.name === AFTER_TEARDOWN && e.data.key === appName), {
        waitingFor: () => updateWaitsFor(env, HOLDER, appName, mark), label: 'the update has the components down',
      });
      refused = await onFile('copyobject', 'refused.bin');
    } finally {
      await client().releaseCheckpoint(AFTER_TEARDOWN, appName);
    }
    expect(refused.status, JSON.stringify(refused.data)).to.equal(503);
    expect(JSON.stringify(refused.data)).to.match(/is in use by the node/);
    expect(refused.headers['retry-after']).to.match(/^\d+$/);

    await applied(updated);
    await expectWhole(2);
    const taken = await onFile('copyobject', 'taken.bin');
    expect(taken.status, JSON.stringify(taken.data)).to.equal(202);
    const job = await waitForOperation(client(), taken.data.data.jobId, auth.zelidauth);
    expect(job.status, JSON.stringify(job.error)).to.equal('Succeeded');
  });
});
