// weight: heavy
/*
 * A folder brought up alone to have its own index read, and set back while no other
 * node holds the app, is not removed and put again when a holder returns.
 *
 * An `r:` app on two holders. One holder's node goes down and comes back with the
 * folder paused and its volume without a file, so its FluxOS brings the folder up
 * shared with no other device to read its own index. That FluxOS is held before it
 * sets the folder back, the app is removed from the other holder, and the FluxOS is
 * stopped where it is held. The FluxOS that starts next finds the folder under the
 * marker name of an index read, held by nothing, with no other holder to name.
 *
 * It sets the folder back by the route the folder's marker name keeps: removed and put
 * where a syncthing that does not hear a device's whole list again (below 2.1.2)
 * brought it up, patched otherwise. Either way nothing is left for a later write to
 * act on. The component
 * then runs, writes two files and deletes one. When the app is installed on the other
 * holder again, the folder is patched: it is not removed under the running component,
 * the record of the deletion stays, and the returning holder takes the file that is left.
 *
 * Real syncthing, because what it keeps of a device that left a folder is the subject.
 * Locations outlive the time the node is down, so the app is not given up meanwhile.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { resetFdm } from '../framework/fdm-control.js';
import {
  isAppContainerRunning, crashFluxos, releaseFluxos, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getDaemonVersion, getFolderConfig, getFolderStatus, stopDaemon, startDaemon, hearsADeviceAgain, indexReadMarkerName,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';

const STAYS = 2;
const LEAVES = 3;
const HOLDERS = [STAYS, LEAVES];
const SYNC_MS = 240000;
const LOCATION_TTL_S = 30 * 60;
const BEFORE_OWN_INDEX_SET_BACK = 'syncthing:beforeOwnIndexSetBack';

describe('a folder set back from an index read with no other holder', function () {
  let env;
  let built;
  let mark;
  let hearsAgain;
  let startedAt;
  dumpLogsOnFailure(() => env);

  const name = `e2esetback${Date.now()}`;
  const app = fileMountHolders(() => env, { appName: name, file: 'unused', syncMs: SYNC_MS });
  const client = (node) => env.clients[node];
  const since = (event, matches) => client(STAYS).getEventBuffer().filter((e) => e.id > mark && e.event === event && matches(e.data ?? {}));
  const putAnew = () => since('syncthing:folderPutAnew', (d) => d.folder === app.folderId);
  const folder = (node) => getFolderConfig(client(node), app.folderId);
  const status = () => getFolderStatus(client(STAYS), app.folderId);
  const held = (node) => app.sh(node, `ls -A ${app.volume}/appdata 2>/dev/null | sort | tr "\\n" " "`);

  before(async function () {
    this.timeout(1500000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1, minIncoming: 1, locationTtlS: LOCATION_TTL_S, volumeOperations: { image: executorImageReference() },
        },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((node) => waitFor(() => isDaemonUp(client(node)), { timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}` })));
    hearsAgain = hearsADeviceAgain(await getDaemonVersion(client(STAYS)));
    await resetFdm();
    await pushBusybox(name, 'v1', 'busybox');
    built = await buildSeedableSyncthingApp({ name, mode: 'r', instances: HOLDERS.length });
    // eslint-disable-next-line no-restricted-syntax
    for (const node of HOLDERS) {
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, built, [node]);
      // eslint-disable-next-line no-await-in-loop
      await waitForUp(client(node), name, `${name} runs on node ${node}`, { timeout: SYNC_MS, interval: 3000 });
    }
    await waitFor(async () => (await Promise.all(HOLDERS.map(async (node) => (await folder(node))?.type))).every((type) => type === 'sendreceive'), {
      timeout: SYNC_MS, interval: 2000, label: 'every holder\'s folder sends',
    });

    // The node goes down and comes back with its folder paused; its FluxOS is held before it sets the folder back.
    const { container } = client(STAYS);
    mark = client(STAYS).getLastEventId();
    await crashFluxos(container, { hold: true });
    await stopDaemon(client(STAYS));
    await app.sh(STAYS, `docker stop -t 1 ${app.container}`);
    await startDaemon(client(STAYS), { paused: true });
    await patchConfigAtNextStart(container, { testCheckpointsHeldAtStart: [BEFORE_OWN_INDEX_SET_BACK] });
    await releaseFluxos(container);
    const parked = await client(STAYS).waitForEvent('checkpoint:held', (d) => d?.name === BEFORE_OWN_INDEX_SET_BACK, SYNC_MS, { afterId: mark });
    expect(parked.data.key, 'fixture: the folder held before it is set back').to.equal(app.folderId);
    const alone = await folder(STAYS);
    expect({ paused: alone.paused, devices: alone.devices.length, marker: alone.markerName }, 'fixture: the folder brought up alone').to.deep.equal({
      paused: false, devices: 1, marker: await indexReadMarkerName(client(STAYS), 'sendreceive'),
    });

    // The other holder leaves, and the held FluxOS stops where it is.
    const auth = await authenticate(client(LEAVES).url, appOwnerKey());
    await client(LEAVES).removeAppLocally(name, auth.zelidauth);
    await client(STAYS).waitForEvent('network:appremoved', (d) => d?.name === name, SYNC_MS, { afterId: mark });
    await crashFluxos(container, { hold: true });
    await restoreStartConfig(container);
    mark = client(STAYS).getLastEventId();
    await releaseFluxos(container);
  });

  afterTeardown(async function () {
    if (env) await restoreStartConfig(client(STAYS).container).catch(() => {});
    if (env) await releaseFluxos(client(STAYS).container).catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('is set back by the route its syncthing needs, before its component runs', async function () {
    this.timeout(3 * SYNC_MS);
    await waitFor(async () => {
      const now = await folder(STAYS);
      return now?.markerName === '.stfolder' && now.type === 'sendreceive';
    }, { timeout: SYNC_MS, interval: 2000, label: 'the folder is set back under its own marker name, sending' });
    await waitForUp(client(STAYS), name, `${name} runs again`, { timeout: SYNC_MS, interval: 3000 });
    startedAt = await app.startedAt(STAYS);

    const anew = putAnew();
    expect(anew.length, `folders put anew on a syncthing that ${hearsAgain ? 'hears' : 'does not hear'} a device's whole list again`).to.equal(hearsAgain ? 0 : 1);
    const started = since('reconciler:actuated', (d) => d.identifier === app.identifier && d.action === 'started');
    expect(started.length, 'canary: starts of the component by this FluxOS').to.be.at.least(1);
    if (!hearsAgain) expect(anew[0].id, 'the folder was put before the component was started').to.be.below(started[0].id);
    expect((await folder(STAYS)).devices.length, 'devices the folder is shared with').to.equal(1);
  });

  it('is patched, its deletions kept, when the holder that left has the app again', async function () {
    this.timeout(4 * SYNC_MS);
    await app.sh(STAYS, `echo kept > ${app.volume}/appdata/kept.txt && echo gone > ${app.volume}/appdata/gone.txt`);
    await waitFor(async () => (await status()).localFiles === 2, { timeout: SYNC_MS, interval: 1000, label: 'the folder\'s index lists both files' });
    await app.sh(STAYS, `rm ${app.volume}/appdata/gone.txt`);
    await waitFor(async () => (await status()).localDeleted === 1, { timeout: SYNC_MS, interval: 1000, label: 'the folder\'s index lists the deletion' });
    const before = putAnew().length;

    await installOnNodes(env, built, [LEAVES]);
    await waitFor(async () => (await folder(STAYS))?.devices?.length === HOLDERS.length, { timeout: SYNC_MS, interval: 1000, label: 'the returning holder is in the folder again' });
    await waitFor(async () => (await held(LEAVES)).includes('kept.txt'), { timeout: SYNC_MS, interval: 3000, label: 'the returning holder has the file that is left' });

    expect(putAnew().length - before, 'folders put anew since the holder returned').to.equal(0);
    expect((await status()).localDeleted, 'deletions the folder\'s index records').to.equal(1);
    expect(await held(LEAVES), 'what the returning holder holds').to.equal('kept.txt');
    expect(await held(STAYS), 'what the holder that stayed holds').to.equal('kept.txt');
    expect(await app.startedAt(STAYS), 'the component, started once and running').to.equal(startedAt);
    expect(await isAppContainerRunning(client(STAYS).container, name)).to.equal(true);
  });
});
