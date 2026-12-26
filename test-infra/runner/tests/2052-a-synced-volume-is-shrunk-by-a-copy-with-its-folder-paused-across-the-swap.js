// weight: heavy
/*
 * A synced volume (a syncthing folder) shrunk by a copy has its folder paused across the last
 * pass and the swap, so syncthing writes nothing the copy would miss, and resumed afterwards,
 * whether the swap worked or not.
 *
 * One holder of an r: app. An update grows its volume first, so a second can shrink it. The
 * swap is held where the volume and its copy are unmounted and the copy not yet renamed over
 * the image: the folder must be paused there. The stub records each write to a folder's
 * config, so the pause and the resume are read in order.
 */
import {
  describe, it, before, after, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, seedSyncthingApp } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { stopTicker } from '../framework/daemon-control.js';
import { mineFleetBlock } from '../framework/fleet-chain.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import { getFolderConfig, getPauseWrites, resetFolderWrites } from '../framework/syncthing-control.js';
import { contentOf, folderVolumeRoot, seedFolderFile } from '../framework/volume-fixture.js';
import { markEvents, untilUpdated } from '../framework/update-rollout.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDER = 1;
const GIB = 1024 ** 3;
const UPDATED_MS = 300000;
// in backup, beside appdata: the top folder of a volume takes no new entry
const MARKER = 'backup/marker';

describe('a synced volume shrunk by a copy', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2esyncshrink${stamp}`;
  const folder = `flux${appName}_${appName}`;
  const root = folderVolumeRoot(folder);
  const markerText = `kept ${stamp}`;
  const client = () => env.clients[HOLDER];
  const node = () => client().container;
  const ip = () => getSubnetConfig().nodeIp(HOLDER + 1);
  const running = () => isAppContainerRunning(node(), appName);
  const pauses = async () => (await getPauseWrites(ip())).filter((w) => w.id === folder).map((w) => w.paused);
  let app;

  async function filesystemGib() {
    const result = await execInContainer(node(), `stat -f -c '%b %S' ${root} | awk '{print $1 * $2}'`);
    expect(result.exitCode, result.output).to.equal(0);
    return Math.ceil(Number(result.stdout.trim()) / GIB);
  }

  async function updateTo(hdd) {
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0].hdd = hdd; });
    const mark = markEvents(env, [HOLDER])[HOLDER];
    await deliverApp(env, updated, [HOLDER]);
    app = updated;
    return { updated, mark };
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    ({ app } = await seedSyncthingApp(env, { name: appName, mode: 'r', index: HOLDER }));
    await waitFor(running, { timeout: 300000, interval: 2000, label: 'the app runs' });
    await stopTicker();
    const { updated } = await updateTo(4);
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    await waitFor(async () => (await filesystemGib()) === 4, { timeout: 120000, interval: 2000, label: 'the volume grows to 4 GB' });
    await seedFolderFile(node(), folder, MARKER, markerText);
    expect(await getFolderConfig(ip(), folder), 'fixture: syncthing holds the volume\'s folder').to.include({ id: folder, paused: false });
  });

  afterEach(async function () {
    this.timeout(60000);
    await client().releaseAllCheckpoints().catch(() => {});
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('pauses the folder across the last pass and the swap, and resumes it', async function () {
    this.timeout(900000);
    await resetFolderWrites(ip());
    await client().holdCheckpoint('shrink:beforeRename', folder);
    const { updated, mark } = await updateTo(2);

    await waitFor(async () => {
      if (client().getEventBuffer().some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data?.name === 'shrink:beforeRename')) return true;
      await mineFleetBlock(env, { label: 'until the swap is held' });
      return false;
    }, { timeout: UPDATED_MS, interval: 2000, label: 'the swap reaches its rename' });
    expect(await getFolderConfig(ip(), folder), 'the folder at the swap').to.include({ paused: true });
    expect(await pauses()).to.deep.equal([true]);

    await client().releaseCheckpoint('shrink:beforeRename', folder);
    await client().waitForEvent('volume:resized', (d) => d.identifier === folder && d.method === 'copy', UPDATED_MS, { afterId: mark });
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });

    expect(await pauses(), 'paused for the swap, then resumed').to.deep.equal([true, false]);
    expect(await getFolderConfig(ip(), folder)).to.include({ paused: false });
    expect(await filesystemGib()).to.equal(2);
    expect(await contentOf(node(), `${root}/${MARKER}`)).to.equal(markerText);
  });
});
