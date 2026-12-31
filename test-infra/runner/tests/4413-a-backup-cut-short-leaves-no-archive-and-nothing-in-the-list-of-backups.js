/*
 * A local backup that does not finish leaves nothing an owner can take for a
 * backup: the archive it was writing is removed, and is never in the list of
 * backups while it is being written.
 *
 * tar writes the archive under the name it has while unfinished and renames it
 * once whole. Three ways it stays unfinished, on one app whose appdata holds 700 MB
 * that does not compress, so tar is at work for seconds:
 *  - it is still being written when the owner asks for the list;
 *  - the container writing it is killed, FluxOS running: the backup fails;
 *  - FluxOS is killed, and started again: nobody is left to fail it.
 *
 * FluxOS is an ordinary account on the node and the container that writes the
 * archive is root: the removal is FluxOS's own, of a file root wrote into a folder
 * of its account.
 *
 * And a backup told to stop before its container was started writes nothing: a
 * removal that arrives while the container is being made finds the archive of the
 * backup before as it was.
 *
 * Beside the archive the backup folder holds a link and a folder whose names end
 * as an unfinished archive's does, and a file of the owner's: none is the node's
 * to remove, and each is there at the end.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  execInContainer, isAppContainerRunning, crashFluxos, releaseFluxos,
} from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { waitFor, waitForFileOpsRecovered } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { appId, volumeRoot } from '../framework/volume-fixture.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const OWNERS_ENTRIES = ['folder.tar.gz.partial', 'link.tar.gz.partial', 'notes.partial'];

describe('a backup cut short', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const name = `e2ecutshort${Date.now()}`;
  const volume = volumeRoot(name);
  const local = `${volume}/backup/local`;
  const archive = `backup_${name}.tar.gz`;
  const unfinished = `${archive}.partial`;
  const subject = () => env.clients[SUBJECT];

  const sh = async (command) => (await execInContainer(subject().container, `sh -c '${command}'`)).stdout.trim();
  const held = async () => (await sh(`ls -A ${local}`)).split('\n').filter(Boolean).sort();
  const running = () => isAppContainerRunning(subject().container, name);
  const owner = async () => (await authenticate(subject().url, appOwnerKey())).zelidauth;
  // The names the owner's list of local backups answers; a folder with nothing to list answers an error.
  const listed = async (zelidauth) => {
    const answer = await subject().request('GET', `/backup/getlocalbackuplist/${encodeURIComponent(local)}/B/0/true/${name}`, { headers: { zelidauth } });
    return answer.data.status === 'success' ? answer.data.data.map((entry) => entry.name).sort() : [];
  };
  // A backup under way, tar writing its archive. Returned wrapped: an async function that returns a promise waits for it.
  const backupWriting = async (zelidauth) => {
    const backingUp = subject().appendBackupTask(name, [name], zelidauth);
    backingUp.catch(() => {});
    await waitFor(async () => (await held()).includes(unfinished), { timeout: 180000, interval: 300, label: 'tar is writing the archive' });
    return { backingUp };
  };
  const whole = async () => Number(await sh(`gzip -t ${local}/${archive} && stat -c %s ${local}/${archive}`));

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      unprivilegedNodes: [SUBJECT],
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } } },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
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
        containerData: '/appdata',
        cpu: 0.1,
        ram: 100,
        hdd: 3,
        repoauth: '',
      }],
    }), [SUBJECT]);
    await waitFor(running, { timeout: 300000, interval: 3000, label: 'the app runs' });
    await sh(`dd if=/dev/urandom of=${volume}/appdata/bulk.bin bs=1M count=700`);
    expect(Number(await sh(`stat -c %s ${volume}/appdata/bulk.bin`)), 'FIXTURE: the bytes in appdata').to.equal(700 * 1024 * 1024);
    // What an owner can put in the backup folder through a file operation.
    await sh(`mkdir ${local}/${OWNERS_ENTRIES[0]} && ln -s /etc/hostname ${local}/${OWNERS_ENTRIES[1]} && echo mine > ${local}/${OWNERS_ENTRIES[2]}`);
    expect(await held(), 'FIXTURE: the backup folder').to.deep.equal(OWNERS_ENTRIES);
  });

  afterEach(async function () {
    await subject().releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is not in the list of backups while it is being written, and is the one backup once it is whole', async function () {
    this.timeout(600000);
    const zelidauth = await owner();
    const { backingUp } = await backupWriting(zelidauth);
    const during = await listed(zelidauth);
    const stillWriting = await held();
    // whatever the list answered, the next case meets no backup under way
    const answer = await backingUp;
    // the canary: the archive was still unfinished after the list was read
    expect(stillWriting, 'the backup folder once the list was read').to.include(unfinished);
    expect(during, 'the list of backups while the archive is written').to.deep.equal([]);

    expect(answer).to.not.match(/Error|Refused|Unauthorized/);
    expect(await held(), 'the backup folder').to.deep.equal([archive, ...OWNERS_ENTRIES].sort());
    expect(await whole(), 'the archive\'s bytes').to.be.above(600 * 1024 * 1024);
    expect(await listed(zelidauth), 'the list of backups').to.deep.equal([archive]);
    await waitFor(running, { timeout: 180000, interval: 3000, label: 'the app runs again after the backup' });
  });

  it('is removed when the container writing it is killed, FluxOS running, and the app runs again', async function () {
    this.timeout(600000);
    const zelidauth = await owner();
    const { backingUp } = await backupWriting(zelidauth);
    const writer = await sh(`docker ps -q --filter label=runonflux.role=fileop --filter label=runonflux.app=${appId(name)}`);
    expect(writer.split('\n').filter(Boolean), 'FIXTURE: the containers working on the volume').to.have.lengthOf(1);
    await sh(`docker kill ${writer}`);

    expect(await backingUp, 'the backup').to.match(/Failed to create backup archive/);
    // the archive of the backup before went when this one began
    expect(await held(), 'the backup folder').to.deep.equal(OWNERS_ENTRIES);
    expect(await listed(zelidauth), 'the list of backups').to.deep.equal([]);
    await waitFor(running, { timeout: 180000, interval: 3000, label: 'the app runs again after the failed backup' });
  });

  it('is removed when FluxOS, killed while it was written, starts again; the next backup is whole', async function () {
    this.timeout(900000);
    await backupWriting(await owner());
    // Held where it is, so that it has not finished when FluxOS is back, however long the start takes.
    await sh(`docker pause $(docker ps -q --filter label=runonflux.role=fileop --filter label=runonflux.app=${appId(name)})`);
    const mark = subject().getLastEventId();
    await crashFluxos(subject().container, { hold: true });
    expect(await held(), 'FIXTURE: the backup folder with FluxOS down').to.include(unfinished);

    await releaseFluxos(subject().container);
    const recovered = await waitForFileOpsRecovered(subject(), () => true, 180000, { afterId: mark });
    expect(recovered.data.removed, 'what the start reclaimed').to.be.above(0);
    expect(await held(), 'the backup folder').to.deep.equal(OWNERS_ENTRIES);
    const zelidauth = await owner();
    expect(await listed(zelidauth), 'the list of backups').to.deep.equal([]);
    await waitFor(running, { timeout: 300000, interval: 3000, label: 'the app runs again after the start' });

    expect(await subject().appendBackupTask(name, [name], zelidauth)).to.not.match(/Error|Refused|Unauthorized/);
    expect(await held(), 'the backup folder').to.deep.equal([archive, ...OWNERS_ENTRIES].sort());
    expect(await whole(), 'the archive\'s bytes').to.be.above(600 * 1024 * 1024);
    expect(await listed(zelidauth), 'the list of backups').to.deep.equal([archive]);
  });

  it('writes nothing when a removal stops it before its container is started', async function () {
    this.timeout(900000);
    const zelidauth = await owner();
    // when the file was made and last written: a file written anew can take the inode and the size of the one before
    const written = () => sh(`stat -c "%W %y" ${local}/${archive}`);
    const archiveBefore = await written();
    expect(archiveBefore, 'FIXTURE: the archive of the backup before').to.match(/^\d+ \d{4}-/);
    await subject().holdCheckpoint('archive:beforeStart', appId(name));
    await subject().holdCheckpoint('removal:beforeTeardown', name);
    const mark = subject().getLastEventId();
    const backingUp = subject().appendBackupTask(name, [name], zelidauth);
    backingUp.catch(() => {});
    await subject().waitForEvent('checkpoint:held', (d) => d.name === 'archive:beforeStart' && d.key === appId(name), 180000, { afterId: mark });

    const removing = subject().removeAppLocally(name, zelidauth);
    removing.catch(() => {});
    await subject().waitForEvent('app:operationPreempted', (d) => d.appName === name && d.operation === 'backup' && d.by === 'removal', 120000, { afterId: mark });
    await subject().releaseCheckpoint('archive:beforeStart', appId(name));

    expect(await backingUp, 'the backup').to.include(`${name}: stopped for its removal`);
    // the removal is held before it takes the volume away, so what the backup left can be read
    await subject().waitForEvent('checkpoint:held', (d) => d.name === 'removal:beforeTeardown' && d.key === name, 180000, { afterId: mark });
    expect(await written(), 'the archive of the backup before').to.equal(archiveBefore);
    expect(await held(), 'the backup folder').to.deep.equal([archive, ...OWNERS_ENTRIES].sort());

    await subject().releaseCheckpoint('removal:beforeTeardown', name);
    await removing;
    await waitFor(async () => !(await running()), { timeout: 180000, interval: 2000, label: 'the app is removed' });
  });
});
