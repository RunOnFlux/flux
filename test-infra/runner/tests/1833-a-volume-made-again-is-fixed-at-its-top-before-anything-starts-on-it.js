/*
 * The top folder of a volume whose filesystem is a new one is fixed without a container
 * having started on it.
 *
 * A start fixes the top folder of every volume its container uses, so the copy to look at
 * is one nothing starts: the standby of a `g:` app of one component, without a file mount.
 * The flag is the filesystem's, and a new one comes with it off. Two things put a new
 * filesystem at the path of a volume the node has already fixed:
 *   - a forced redeploy, which makes the volume again;
 *   - an update that shrinks it, which puts a smaller copy in its place.
 * After each, the standby's container has never run and the volume's filesystem is another
 * one, with its top folder fixed.
 *
 * Real syncthing, which is what the standby's data comes back through.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { isDaemonUp, scanFolder } from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { folderVolumeImage } from '../framework/volume-fixture.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';

const PRIMARY = 1;
const STANDBY = 2;
const HOLDERS = [PRIMARY, STANDBY];
const SYNC_MS = 300000;
const SAVE = 'appdata/world.sav';
const NEVER_STARTED = /^0001-01-01/;

describe('a volume made again on a copy nothing starts', function () {
  let env;
  let built;
  dumpLogsOnFailure(() => env);

  const appName = `e2emadeagain${Date.now()}`;
  const app = fileMountHolders(() => env, { appName, file: 'unused', syncMs: SYNC_MS });
  const passes = strayEntries(() => env, app, SYNC_MS);
  const client = (node) => env.clients[node];
  const filesystem = () => app.sh(STANDBY, `blkid -c /dev/null -o value -s UUID ${folderVolumeImage(app.folderId)}`);
  const gib = () => app.sh(STANDBY, `stat -c %s ${folderVolumeImage(app.folderId)}`).then((bytes) => Number(bytes) / 1024 ** 3);

  // The standby at rest: its data there, a reconcile pass run to its end, nothing started.
  const atRest = async () => {
    await app.arrives(STANDBY, SAVE, 'world-1', 'the save');
    await app.inSync(STANDBY);
    await passes.reconciled(STANDBY, await passes.reconcilePasses(STANDBY));
    expect(await app.startedAt(STANDBY), 'when the standby\'s container last started').to.match(NEVER_STARTED);
  };

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(client(i)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await resetFdm();
    await pushBusybox(appName, 'v1');
    built = await buildSeedableSyncthingApp({ name: appName, mode: 'g', instances: 2, hdd: 3 });
    await electMaster(appName, client(PRIMARY).ip);
    await installOnNodes(env, built, [PRIMARY]);
    await waitForUp(client(PRIMARY), appName, 'the primary runs the app', { timeout: 300000, interval: 3000 });
    await installOnNodes(env, built, [STANDBY]);
    await passes.types(HOLDERS, ['sendreceive', 'receiveonly'], 'the primary sends and the standby receives');
    await app.sh(PRIMARY, `echo world-1 > ${app.volume}/${SAVE}`);
    await scanFolder(client(PRIMARY), app.folderId);
    await atRest();
    await waitFor(() => app.topIsFixed(STANDBY), { timeout: 120000, interval: 2000, label: 'fixture: the node has fixed the top of the volume it made first' });
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('is fixed at its top after a forced redeploy', async function () {
    this.timeout(3 * SYNC_MS + 300000);
    const before = await filesystem();
    const { zelidauth } = await authenticate(client(STANDBY).url, appOwnerKey());
    const body = await client(STANDBY).redeployComponent(appName, appName, zelidauth, { force: true });
    const statuses = [...body.matchAll(/"status"\s*:\s*"([^"]*)"/g)].map((match) => match[1]);
    expect(statuses.at(-1), `the redeploy did not finish: ${body.slice(-500)}`).to.equal('success');

    await atRest();
    expect(await filesystem(), 'canary: the volume is a new filesystem').to.not.equal(before);
    expect(await app.topIsFixed(STANDBY), 'the top folder is fixed').to.equal(true);
  });

  it('is fixed at its top after an update shrinks it by a copy', async function () {
    this.timeout(3 * SYNC_MS + 300000);
    const before = await filesystem();
    const mark = client(STANDBY).getLastEventId();
    const smaller = await buildSeedableUpdate(built, (spec) => { spec.compose[0].hdd = 2; });
    await deliverApp(env, smaller, HOLDERS);
    await client(STANDBY).waitForEvent('volume:resized', (d) => d.identifier === app.folderId && d.method === 'copy', SYNC_MS, { afterId: mark });

    await atRest();
    expect(await filesystem(), 'canary: the volume is a new filesystem').to.not.equal(before);
    expect(await gib(), 'canary: the volume is the smaller one').to.equal(2);
    expect(await app.topIsFixed(STANDBY), 'the top folder is fixed').to.equal(true);
  });
});
