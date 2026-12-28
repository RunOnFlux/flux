/*
 * Where FluxOS runs as an ordinary account, it writes and removes what is in a
 * volume's backup folders: a backup, the removal of its archive, a second backup
 * and a restore from a URL all work.
 *
 * One app on a node whose FluxOS is `fluxuser`. The archive is packed and unpacked
 * by the file operation container, which is root; FluxOS itself removes an archive
 * and writes a download, so the folders they are in belong to its account.
 *
 * The removal of local archives a day old runs on the suite's clock, moved a day on.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { componentDir, localArchiveOf } from '../framework/restore-fixture.js';
import { stageArtifact, artifactUrl } from '../framework/external-http-control.js';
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
  const present = async (path) => (await sh(`test -e ${path} && echo yes || echo no`)) === 'yes';
  const ownerOf = (path) => sh(`stat -c %U ${path}`);
  const running = () => waitFor(() => isAppContainerRunning(holder().container, appName), { timeout: 120000, interval: 2000, label: 'the app runs again' });
  async function backUp() {
    const body = await holder().appendBackupTask(appName, [appName], zelidauth);
    await running();
    return body;
  }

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
    expect(await ownerOf(`${volume}/backup`)).to.equal(ACCOUNT);
    expect(await ownerOf(`${volume}/backup/local`)).to.equal(ACCOUNT);
    expect(await ownerOf(`${volume}/backup/remote`)).to.equal(ACCOUNT);
  });

  it('a backup writes its archive', async function () {
    this.timeout(300000);
    expect(await backUp(), 'the backup').to.not.match(/Error|Refused/);
    expect(await sh(`tar -xzOf ${archive} ./marker.txt`), 'the data in the archive').to.equal('original');
    expect(await ownerOf(`${volume}/backup/local`), 'the folder after a backup').to.equal(ACCOUNT);
  });

  it('the owner removes the archive', async function () {
    this.timeout(60000);
    const answer = await holder().getAuthed(`/backup/removebackupfile?filepath=${encodeURIComponent(archive)}&appname=${appName}`, zelidauth);
    expect(answer.status, JSON.stringify(answer)).to.equal('success');
    expect(answer.data?.message, 'what the removal answered').to.equal(true);
    expect(await present(archive), 'the archive after its removal').to.equal(false);
  });

  it('a second backup writes a new archive', async function () {
    this.timeout(300000);
    await sh(`printf changed > ${volume}/appdata/marker.txt`);
    expect(await backUp(), 'the backup').to.not.match(/Error|Refused/);
    expect(await sh(`tar -xzOf ${archive} ./marker.txt`), 'the data in the archive').to.equal('changed');
  });

  it('a restore from a URL downloads its archive, replaces the data and removes the download', async function () {
    this.timeout(300000);
    const built = await execInContainer(holder().container,
      'rm -rf /tmp/pub && mkdir -p /tmp/pub && printf from-the-wire > /tmp/pub/restored.txt && tar -czf - -C /tmp/pub . | base64 -w0');
    expect(built.exitCode, `building the archive: ${built.output}`).to.equal(0);
    const staged = await stageArtifact(`${appName}-archive`, built.stdout.trim());
    expect(staged.ok, `staging the archive: ${JSON.stringify(staged)}`).to.equal(true);

    const body = await holder().appendRestoreTask(appName, [{ component: appName, restore: true, url: artifactUrl(`${appName}-archive`) }], 'remote', zelidauth);
    await running();

    expect(body, 'the restore').to.not.match(/Error|Refused/);
    expect(await sh(`cat ${volume}/appdata/restored.txt`), 'the data after the restore').to.equal('from-the-wire');
    expect(await present(`${volume}/appdata/marker.txt`), 'the data the restore replaced').to.equal(false);
    expect(await present(remoteArchive), 'the downloaded archive after the restore').to.equal(false);
    expect(await ownerOf(`${volume}/backup/remote`), 'the folder after a restore').to.equal(ACCOUNT);
  });

  it('a local archive a day old is removed, and nothing else of the volume', async function () {
    this.timeout(600000);
    expect(await backUp(), 'the backup').to.not.match(/Error|Refused/);
    expect(await present(archive), 'fixture: the archive before the day passes').to.equal(true);
    const data = await sh(`cat ${volume}/appdata/restored.txt`);

    await advanceHarnessClock(25 * 60 * 60, { nodes: env.clients });
    await waitFor(async () => !(await present(archive)), { timeout: 180000, interval: 3000, label: 'the day-old archive is removed' });

    expect(await ownerOf(`${volume}/backup/local`), 'the folder the archive was in').to.equal(ACCOUNT);
    expect(await sh(`cat ${volume}/appdata/restored.txt`), 'the data').to.equal(data);
    expect(await isAppContainerRunning(holder().container, appName), 'the app').to.equal(true);
  });
});
