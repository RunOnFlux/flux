/*
 * An installed app whose volume image is not on this node is given up, whatever its data:
 * an r: copy, whose other copy runs on, and an app with no synced data. An image on a
 * disk that is not mounted is not on this node either.
 *
 * Each image is removed and its mount dropped while the node's FluxOS is down, and found
 * gone when it starts: a node that lost the disk holding it, rebooted. The syncthing stub
 * stands in for the sync, so the r: case establishes the decision, not what the other
 * copy keeps - suite 4304 holds that with real syncthing.
 *
 * For the absent disk the image is moved onto a second disk - a device-mapper device,
 * which the image search reads as a disk, unlike a loop mount - and the node restarts
 * with that disk unmounted. The app is given up at once: nothing waits for the disk.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { setSynced, resetSyncState } from '../framework/syncthing-control.js';
import { crashFluxos, releaseFluxos, getAppContainerStatus } from '../framework/container.js';
import {
  destroyFolderVolume, appId, mountDisk, unmountDisk, moveFolderImage, unmountFolderVolume,
} from '../framework/volume-fixture.js';
import { waitForUp, waitForAppRemoved } from '../framework/wait.js';
import { bootAndPeer, installSimpleAppOn, seedSyncthingApp } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';

const R_COPY = 2;
const UNSYNCED = 3;
const ON_SECOND_DISK = 4;
const SECOND_DISK = '/mnt/disk2';

describe('an app whose volume is not on this node is given up', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();

  async function gaveUp(client, appName, afterId) {
    const given = await client.waitForEvent('app:volumeUnusable', (d) => d.appName === appName, 180000, { afterId });
    await waitForAppRemoved(client, appName, 180000, { afterId });
    return given.data.reason;
  }

  before(async function () {
    this.timeout(300000);
    // Each node restarts with its apps installed, which the harness does not compress.
    env = await createTestEnv({
      hookCtx: this, nodes: 5, configOverrides: { fluxapps: PRODUCTION_LOCATION_EXPIRIES },
    });
    await bootAndPeer(env);
    await resetSyncState();
  });

  after(async function () {
    this.timeout(60000);
    await resetSyncState().catch(() => {});
    await env?.teardown();
  });

  it('an r: copy whose volume is gone is given up, and the other copy runs on', async function () {
    this.timeout(600000);
    const appName = `e2elostr${stamp}`;
    const { folder, peerIndex } = await seedSyncthingApp(env, {
      name: appName, mode: 'r', forceNonLeader: true, index: R_COPY,
    });
    const client = env.clients[R_COPY];
    const peer = env.clients[peerIndex];
    await setSynced({ folder });
    await waitForUp(client, appName, 'the r: copy runs', { timeout: 120000 });
    await waitForUp(peer, appName, 'the other copy runs', { timeout: 120000 });

    const beforeLoss = client.getLastEventId();
    const peerMark = peer.getLastEventId();
    await crashFluxos(client.container, { hold: true });
    await destroyFolderVolume(client.container, folder);
    await releaseFluxos(client.container);

    expect(await gaveUp(client, appName, beforeLoss)).to.equal('volume_file_missing');
    expect(peer.getEventBuffer().filter((e) => e.event === 'app:removed' && e.id > peerMark && e.data.name === appName), 'the other copy was removed').to.deep.equal([]);
    expect((await getAppContainerStatus(peer.container, appName))?.status, 'the other copy').to.match(/^Up/);
  });

  it('an app with no synced data whose volume is gone is given up', async function () {
    this.timeout(420000);
    const appName = `e2elostplain${stamp}`;
    await installSimpleAppOn(env, appName, [UNSYNCED]);
    const client = env.clients[UNSYNCED];

    const beforeLoss = client.getLastEventId();
    await crashFluxos(client.container, { hold: true });
    await destroyFolderVolume(client.container, appId(appName));
    await releaseFluxos(client.container);

    expect(await gaveUp(client, appName, beforeLoss)).to.equal('volume_file_missing');
  });

  it('an app whose volume is on a disk that is not mounted is given up', async function () {
    this.timeout(900000);
    const appName = `e2elostdisk${stamp}`;
    const folder = appId(appName);
    await installSimpleAppOn(env, appName, [ON_SECOND_DISK]);
    const client = env.clients[ON_SECOND_DISK];

    // The image moves to the second disk, and the node mounts it from there.
    await crashFluxos(client.container, { hold: true });
    await mountDisk(client.container, SECOND_DISK);
    await moveFolderImage(client.container, folder, SECOND_DISK);
    await releaseFluxos(client.container);
    await waitForUp(client, appName, 'the app runs from its image on the second disk', { timeout: 240000 });

    // The node restarts without the second disk.
    const beforeAbsent = client.getLastEventId();
    await crashFluxos(client.container, { hold: true });
    await unmountFolderVolume(client.container, folder, `${SECOND_DISK}/${folder}FLUXFSVOL`);
    await unmountDisk(client.container, SECOND_DISK);
    await releaseFluxos(client.container);

    expect(await gaveUp(client, appName, beforeAbsent)).to.equal('host_filesystem_absent');
  });
});
