// weight: heavy
/*
 * A repaired copy that lacks a file waits, stopped, for a holder that has it, and is released as it
 * is once no holder of the app is left that lists it: it does not wait for ever.
 *
 * Two nodes hold an r: app on real syncthing, each with two files. The volume of one goes, and a
 * repair of its filesystem leaves out one of them, while the other holder is cut off from the rest
 * of the network. The copy waits. The other holder's location lapses, as that of a node that does
 * not come back: FluxOS takes its device out of the folder, and then nobody lists the file.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { dbClient } from '../framework/db-client.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { isAppContainerRunning } from '../framework/container.js';
import { waitFor, waitForUp, waitForDown } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, holdsEveryFile, scanFolder, stopWatching, dropConnections, getFolderConfig, getDeviceId,
} from '../framework/syncthing-real.js';
import { hideFolderVolume, showFolderVolume, damageHiddenVolume } from '../framework/volume-fixture.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const BYSTANDER = 0; // holds nothing, and keeps the holder in the network
const HOLDER = 1; // its volume is damaged
const OTHER = 2; // does not come back
const SYNC_MS = 240000;
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
// The location of the holder that is cut off outlives the passes it takes the copy to find it has no
// source, each of which waits out its ask of that holder, and lapses within the suite.
const LOCATION_TTL_S = 150;

describe('a repaired copy whose lost file only a holder that is gone has', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const name = `e2egone${Date.now()}`;
  const client = (node) => env.clients[node];
  const a = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
  const strays = strayEntries(() => env, a, SYNC_MS);
  const counted = (which) => client(HOLDER).getDecisionCount('syncthing:volumeRepaired', a.folderId, which);
  const stored = () => dbClient(HOLDER + 1).dataHold(a.identifier);
  const sharedWith = async (deviceId) => (await getFolderConfig(client(HOLDER), a.folderId)).devices.some(({ deviceID }) => deviceID === deviceId);
  let peer;

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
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
    await Promise.all([HOLDER, OTHER].map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    await pushBusybox(name, 'v1');
    const built = await buildSeedableSyncthingApp({
      name, mode: 'r', instances: 2, extraMounts: [FILE_MOUNT],
    });
    await installOnNodes(env, built, [HOLDER]);
    await waitForUp(client(HOLDER), name, 'the app runs on its first holder', { timeout: SYNC_MS, interval: 3000 });
    await installOnNodes(env, built, [OTHER]);
    await strays.types([HOLDER, OTHER], ['sendreceive', 'sendreceive'], 'both folders send');
    await a.inApp(HOLDER, 'sh -c "echo world-0 > /appdata/world.sav; echo players-0 > /appdata/players.sav"');
    await scanFolder(client(HOLDER), a.folderId);
    await a.arrives(OTHER, 'appdata/players.sav', 'players-0', 'its players');
    await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 2), { timeout: SYNC_MS, interval: 2000, label: 'the other holder\'s index lists both' });
    peer = await getDeviceId(client(OTHER));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('waits, stopped, while that holder has the app', async function () {
    this.timeout(3 * SYNC_MS);
    await stopWatching(client(HOLDER), a.folderId);
    await a.inApp(HOLDER, 'sh -c "echo world-1 > /appdata/world.sav"');
    await hideFolderVolume(client(HOLDER).container, a.folderId);
    await strays.types([HOLDER], ['receiveonly'], 'its folder receives while its volume is away');
    await waitForDown(client(HOLDER), name, 'the app is stopped', { timeout: 120000 });
    await damageHiddenVolume(client(HOLDER).container, a.folderId, ['appdata/players.sav']);
    await env.partitionGroups([BYSTANDER, HOLDER], [OTHER]);
    await dropConnections(client(HOLDER), [client(OTHER)]);
    await showFolderVolume(client(HOLDER).container, a.folderId);

    await waitFor(async () => (await counted('noSource')) >= 1, {
      timeout: SYNC_MS, interval: 1000, label: 'a pass that found no source for the missing file',
    });
    expect(await sharedWith(peer), 'fixture: the folder is still shared with the holder that is gone').to.equal(true);
    expect(await stored(), 'the hold as the node has it stored').to.equal('volumeRepaired');
    expect(await isAppContainerRunning(client(HOLDER).container, name), 'its component runs').to.equal(false);
  });

  it('is released as it is once that holder no longer has the app, and runs with what its app last wrote', async function () {
    this.timeout(4 * SYNC_MS);
    await waitFor(async () => !(await sharedWith(peer)), { timeout: SYNC_MS, interval: 2000, label: 'the folder is no longer shared with the holder that is gone' });
    await waitFor(async () => (await stored()) === false, { timeout: SYNC_MS, interval: 1000, label: 'nothing holds its data any more' });
    await waitForUp(client(HOLDER), name, 'the app runs again', { timeout: SYNC_MS, interval: 3000 });
    await strays.types([HOLDER], ['sendreceive'], 'its folder sends again');
    expect({ world: await a.read(HOLDER, 'appdata/world.sav'), players: await a.read(HOLDER, 'appdata/players.sav') }, 'what the copy has').to.deep.equal({ world: 'world-1', players: '' });
  });
});
