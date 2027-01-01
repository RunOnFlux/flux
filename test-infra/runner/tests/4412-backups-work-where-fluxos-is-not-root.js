/*
 * Where FluxOS runs as an ordinary account, it writes and removes what is in a
 * volume's backup folders: a backup, the removal of its archive, a second backup
 * and a restore from a URL all work.
 *
 * One app on a node whose FluxOS is `fluxuser`. The archive is packed and unpacked
 * by the file operation container, which is root; FluxOS itself removes an archive
 * and writes a download, so the folders they are in belong to its account.
 *
 * The backup folders are the node's: an owner works inside them and cannot take
 * one away or put anything at its name. A volume from an earlier release can hold
 * a file at such a name; the owner removes it, and the node makes the folder, as
 * its account, before the next backup or restore writes there.
 *
 * The removal of local archives a day old runs on the suite's clock, moved a day on.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import { ownerOf, exists, contentOf } from '../framework/volume-fixture.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  componentDir, localArchiveOf, takeBackup, publishArchive, TASK_COMPLETED_LINE,
} from '../framework/restore-fixture.js';
import { removeObject, renameObject, moveObject } from '../framework/file-api.js';
import { artifactUrl } from '../framework/external-http-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { advanceHarnessClock } from '../framework/harness-clock.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1;
const ACCOUNT = 'fluxuser';

describe('backups where FluxOS is not root', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2enotroot${Date.now()}`;
  const holder = () => env.clients[HOLDER];
  const volume = componentDir(appName);
  const archive = localArchiveOf(appName);
  const remoteArchive = `${volume}/backup/remote/backup_${appName.toLowerCase()}.tar.gz`;
  let zelidauth;

  const sh = async (command) => {
    const result = await execInContainer(holder().container, `sh -c '${command}'`);
    expect(result.exitCode, `${command}: ${result.output}`).to.equal(0);
    return result.stdout.trim();
  };
  const present = (path) => exists(holder().container, path);
  const owner = (path) => ownerOf(holder().container, path);
  const read = (path) => contentOf(holder().container, path);
  const running = () => waitFor(() => isAppContainerRunning(holder().container, appName), { timeout: 120000, interval: 2000, label: 'the app runs again' });
  const backUp = () => takeBackup(holder(), appName, zelidauth);
  const removeAsOwner = (relative) => removeObject(holder(), appName, appName, relative, zelidauth);
  const moveAsOwner = (source, destination) => moveObject(holder(), appName, appName, { source, destination }, zelidauth);
  // A file where one of the node's backup folders was, as a volume from an earlier release can hold.
  const leaveFileAt = (folder) => sh(`rmdir ${volume}/${folder} && printf stray > ${volume}/${folder}`);
  // The uid and gid of the account FluxOS runs under, as ownerOf gives an owner.
  let account;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      unprivilegedNodes: [HOLDER],
      harnessClock: true,
      tickerAutostart: false,
      configOverrides: { fluxapps: { volumeOperations: { image: executorImageReference() } } },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env);
    expect(await sh('ps -o user= -p $(systemctl show -p MainPID --value fluxos)'), 'fixture: the account FluxOS runs under').to.equal(ACCOUNT);
    account = await sh(`echo $(id -u ${ACCOUNT}):$(id -g ${ACCOUNT})`);
    expect(account, 'fixture: the account is not root').to.not.equal('0:0');
    await installOnNodes(env, await buildSeedableApp({ name: appName, env, instances: 1 }), [HOLDER]);
    await waitForUp(holder(), appName, `${appName} runs`, { timeout: 180000, interval: 2000 });
    await sh(`printf original > ${volume}/appdata/marker.txt`);
    ({ zelidauth } = await authenticate(holder().url, appOwnerKey()));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('a new volume has its backup folders owned by the FluxOS account', async function () {
    this.timeout(60000);
    expect(await owner(`${volume}/backup`)).to.equal(account);
    expect(await owner(`${volume}/backup/local`)).to.equal(account);
    expect(await owner(`${volume}/backup/remote`)).to.equal(account);
  });

  it('the owner cannot remove, rename or move away a backup folder, and removes a file in one', async function () {
    this.timeout(180000);
    await sh(`printf left > ${volume}/backup/local/left.txt`);

    expect((await removeAsOwner('backup/local')).refusal, 'removing backup/local').to.equal('NodeFolderFixed');
    expect((await renameObject(holder(), appName, appName, 'backup/remote', 'gone', zelidauth)).refusal, 'renaming backup/remote').to.equal('NodeFolderFixed');
    expect((await moveAsOwner('backup/local', 'appdata/taken')).refusal, 'moving backup/local away').to.equal('NodeFolderFixed');
    expect(await owner(`${volume}/backup/local`), 'backup/local after the refusals').to.equal(account);
    expect(await owner(`${volume}/backup/remote`), 'backup/remote after the refusals').to.equal(account);
    expect(await read(`${volume}/backup/local/left.txt`), 'what backup/local holds after the refusals').to.equal('left');

    expect(await removeAsOwner('backup/local/left.txt'), 'removing a file in backup/local').to.include({ done: true });
    expect(await present(`${volume}/backup/local/left.txt`), 'the file after its removal').to.equal(false);
  });

  it('a backup writes its archive', async function () {
    this.timeout(300000);
    expect(await backUp(), 'the backup').to.include(TASK_COMPLETED_LINE);
    expect(await sh(`tar -xzOf ${archive} ./marker.txt`), 'the data in the archive').to.equal('original');
    expect(await owner(`${volume}/backup/local`), 'the folder after a backup').to.equal(account);
  });

  it('the owner removes the archive', async function () {
    this.timeout(60000);
    const answer = await holder().getAuthed(`/backup/removebackupfile?filepath=${encodeURIComponent(archive)}&appname=${appName}`, zelidauth);
    expect(answer.status, JSON.stringify(answer)).to.equal('success');
    expect(answer.data?.message, 'what the removal answered').to.equal(true);
    expect(await present(archive), 'the archive after its removal').to.equal(false);
  });

  it('a file left at backup/local is removed by the owner, nothing else is put there, and the next backup has the folder as the account\'s', async function () {
    this.timeout(420000);
    await leaveFileAt('backup/local');
    await sh(`mkdir ${volume}/appdata/folder`);

    expect(await removeAsOwner('backup/local'), 'removing the file at backup/local').to.include({ done: true });
    expect(await present(`${volume}/backup/local`), 'the file after its removal').to.equal(false);
    expect((await moveAsOwner('appdata/folder', 'backup/local')).refusal, 'moving a folder onto the name').to.equal('NodeFolderFixed');
    expect(await present(`${volume}/backup/local`), 'the name after the refusal').to.equal(false);

    expect(await backUp(), 'the backup').to.include(TASK_COMPLETED_LINE);
    expect(await owner(`${volume}/backup/local`), 'the folder the node made').to.equal(account);
    expect(await sh(`tar -xzOf ${archive} ./marker.txt`), 'the data in the archive').to.equal('original');
    const answer = await holder().getAuthed(`/backup/removebackupfile?filepath=${encodeURIComponent(archive)}&appname=${appName}`, zelidauth);
    expect(answer.data?.message, 'what the removal of the archive answered').to.equal(true);
    expect(await present(archive), 'the archive after its removal').to.equal(false);
  });

  it('a second backup writes a new archive', async function () {
    this.timeout(300000);
    await sh(`printf changed > ${volume}/appdata/marker.txt`);
    expect(await backUp(), 'the backup').to.include(TASK_COMPLETED_LINE);
    expect(await sh(`tar -xzOf ${archive} ./marker.txt`), 'the data in the archive').to.equal('changed');
  });

  it('a restore from a URL downloads its archive, replaces the data and removes the download', async function () {
    this.timeout(300000);
    await publishArchive(holder(), `${appName}-archive`, { files: { 'restored.txt': 'from-the-wire' } });

    const body = await holder().appendRestoreTask(appName, [{ component: appName, restore: true, url: artifactUrl(`${appName}-archive`) }], 'remote', zelidauth);
    await running();

    expect(body, 'the restore').to.include(TASK_COMPLETED_LINE);
    expect(await read(`${volume}/appdata/restored.txt`), 'the data after the restore').to.equal('from-the-wire');
    expect(await present(`${volume}/appdata/marker.txt`), 'the data the restore replaced').to.equal(false);
    expect(await present(remoteArchive), 'the downloaded archive after the restore').to.equal(false);
    expect(await owner(`${volume}/backup/remote`), 'the folder after a restore').to.equal(account);
  });

  it('a file left at backup/remote is removed by the owner, and the next restore from a URL has the folder as the account\'s', async function () {
    this.timeout(420000);
    await leaveFileAt('backup/remote');
    expect(await removeAsOwner('backup/remote'), 'removing the file at backup/remote').to.include({ done: true });
    await publishArchive(holder(), `${appName}-second`, { files: { 'restored.txt': 'from-the-wire', 'second.txt': 'second' } });

    const body = await holder().appendRestoreTask(appName, [{ component: appName, restore: true, url: artifactUrl(`${appName}-second`) }], 'remote', zelidauth);

    expect(body, 'the restore').to.include(TASK_COMPLETED_LINE);
    await running();
    expect(await read(`${volume}/appdata/second.txt`), 'the data after the restore').to.equal('second');
    expect(await present(remoteArchive), 'the downloaded archive after the restore').to.equal(false);
    expect(await owner(`${volume}/backup/remote`), 'the folder the node made').to.equal(account);
  });

  it('a local archive a day old is removed, and nothing else of the volume', async function () {
    this.timeout(600000);
    expect(await backUp(), 'the backup').to.include(TASK_COMPLETED_LINE);
    expect(await present(archive), 'fixture: the archive before the day passes').to.equal(true);
    const data = await read(`${volume}/appdata/restored.txt`);

    await advanceHarnessClock(25 * 60 * 60, { nodes: env.clients });
    await waitFor(async () => !(await present(archive)), { timeout: 180000, interval: 3000, label: 'the day-old archive is removed' });

    expect(await owner(`${volume}/backup/local`), 'the folder the archive was in').to.equal(account);
    expect(await read(`${volume}/appdata/restored.txt`), 'the data').to.equal(data);
    expect(await isAppContainerRunning(holder().container, appName), 'the app').to.equal(true);
  });
});
