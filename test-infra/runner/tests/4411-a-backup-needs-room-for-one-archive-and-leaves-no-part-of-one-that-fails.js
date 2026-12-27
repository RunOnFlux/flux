/*
 * A local backup needs room on the app's volume for one archive beside the data,
 * whether or not an earlier backup left one; and a backup that runs out of room
 * leaves nothing that looks like an archive.
 *
 * The volume is 1 GB and the data 380 MB of random bytes, which an archive does
 * not make smaller: the data and one archive fit, the data and two do not. The
 * first backup leaves its archive. The second runs over it. Then the data grows
 * past half the volume, so that not even one archive of it fits, and a third runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { componentDir, localArchiveOf, archiveDigest } from '../framework/restore-fixture.js';
import { seedLargeFile, volumeRoot } from '../framework/volume-fixture.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1;
const DATA_MB = 380;
const GROWN_MB = 150;

describe('a backup needs room for one archive and leaves no part of one that fails', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eoneroom${Date.now()}`;
  const holder = () => env.clients[HOLDER];
  const archive = localArchiveOf(appName);
  const sh = async (command) => {
    const result = await execInContainer(holder().container, `sh -c '${command}'`);
    expect(result.exitCode, `${command}: ${result.output}`).to.equal(0);
    return result.stdout.trim();
  };
  const freeMb = async () => Number(await sh(`df -B1M --output=avail ${componentDir(appName)} | tail -1`));
  const inBackupFolder = async () => (await sh(`ls -A ${componentDir(appName)}/backup/local | tr "\\n" " "`)).split(' ').filter(Boolean);
  const dataDigest = () => sh(`cd ${componentDir(appName)}/appdata && find . -type f | sort | xargs md5sum | md5sum`);
  async function backUp() {
    const { zelidauth } = await authenticate(holder().url, appOwnerKey());
    const body = await holder().appendBackupTask(appName, [appName], zelidauth);
    await waitFor(() => isAppContainerRunning(holder().container, appName), { timeout: 120000, interval: 2000, label: 'the app runs after the backup' });
    return body;
  }
  const expectWholeArchive = async () => {
    expect(await inBackupFolder(), 'what the backup folder holds').to.deep.equal([archive.split('/').at(-1)]);
    const packed = await sh(`tar -xzOf ${archive} ./work/world.bin | md5sum`);
    expect(packed, 'the data in the archive').to.equal(await sh(`md5sum < ${volumeRoot(appName)}/appdata/work/world.bin`));
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: { fluxapps: { volumeOperations: { image: executorImageReference() } } },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env);
    await installOnNodes(env, await buildSeedableApp({ name: appName, env, instances: 1 }), [HOLDER]);
    await waitForUp(holder(), appName, `${appName} runs`, { timeout: 180000, interval: 2000 });
    await seedLargeFile(holder().container, appName, 'world.bin', DATA_MB);
    expect(await freeMb(), 'fixture: one archive fits').to.be.above(DATA_MB + 20);
    expect(await backUp(), 'the first backup').to.not.match(/Error|Refused/);
    await expectWholeArchive();
    expect(await freeMb(), 'fixture: a second archive does not fit beside the first').to.be.below(DATA_MB);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('a second backup replaces the first where the volume has room for only one', async function () {
    this.timeout(300000);
    const first = await archiveDigest(holder(), appName);
    await seedLargeFile(holder().container, appName, 'world.bin', DATA_MB);

    expect(await backUp(), 'the second backup').to.not.match(/Error|Refused/);

    await expectWholeArchive();
    expect(await archiveDigest(holder(), appName), 'canary: the archive is the second one').to.not.equal(first);
  });

  it('a backup with no room says so, leaves no archive and no part of one, and the data as it was', async function () {
    this.timeout(300000);
    await seedLargeFile(holder().container, appName, 'more.bin', GROWN_MB);
    const data = await dataDigest();
    // The root user may use the 5% of the filesystem that df leaves out.
    const reserved = Number(await sh(`df -B1M --output=size ${componentDir(appName)} | tail -1`)) * 0.06;
    expect(await freeMb() + DATA_MB + reserved, 'fixture: MB for an archive once the earlier one is gone').to.be.below(DATA_MB + GROWN_MB);

    const body = await backUp();

    expect(body, body.slice(-400)).to.match(/Error: Failed to create backup archive/);
    expect(await inBackupFolder(), 'what the failed backup left').to.deep.equal([]);
    expect(await dataDigest(), 'the app\'s data').to.equal(data);
  });
});
