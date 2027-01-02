/*
 * A node starts with one app volume damaged, and the check of it lasts past boot's deadline. The
 * node keeps every app and runs the others: boot waits for no check. The app whose volume is
 * checked runs once the check ends, with its file, and what an interrupted file operation left on
 * that volume is reclaimed then.
 *
 * Boot removes every app when the app database is not ready by its deadline (bootDeadlineMs, 60 s
 * from FluxOS's start here), and the database is synced by a step that comes after the mounts. The
 * other two apps say what else waits behind them: one whose data does not sync, and an r: copy,
 * which runs only once the syncthing monitor has made a first pass over every folder.
 *
 * The damage is one the mount refuses and the check that loses nothing repairs. The check is the
 * node's own e2fsck, held before it reads anything. Several checks at once are unit-tested.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  crashFluxos, execInContainer, getAppContainerStatus, releaseFluxos,
} from '../framework/container.js';
import { bootAndPeer, installSimpleAppOn, seedSyncthingApp } from '../framework/reconciler-suite.js';
import { resetSyncState, setSynced } from '../framework/syncthing-control.js';
import {
  appId, contentOf, damageFolderVolume, FilesystemDamage, filesystemCheckWaits, folderVolumeRoot, holdFilesystemChecks,
  releaseFilesystemChecks, seedFolderFile,
} from '../framework/volume-fixture.js';
import {
  assertNoEvent, waitFor, waitForBootSettled, waitForUp,
} from '../framework/wait.js';
import { loadSharedConfig, PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODE = 2;
const BOOT_DEADLINE_MS = loadSharedConfig().system.bootDeadlineMs;
const KEPT = 'appdata/kept';
const LEFT_BY_AN_OPERATION = '.flux-op/3f0e2a4c-6b1d-4d7e-9a55-0c8f1b2d3e4f';

describe('a volume check that outlasts boot costs no app', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const damaged = `e2echecked${stamp}`;
  const plain = `e2eplain${stamp}`;
  const synced = `e2esynced${stamp}`;
  const all = [damaged, plain, synced];
  let node;
  let mark;
  let startedAt;

  const installed = async () => (await node.installedApps()).data.map((app) => app.name);
  const isUp = async (name) => !!(await getAppContainerStatus(node.container, name))?.status?.startsWith('Up');
  const leftover = async () => (await execInContainer(node.container, `test -e ${folderVolumeRoot(appId(damaged))}/${LEFT_BY_AN_OPERATION}`)).exitCode === 0;

  before(async function () {
    this.timeout(900000);
    // The node's apps must survive its restart, which the harness does not compress.
    env = await createTestEnv({
      hookCtx: this, nodes: 5, tickerAutostart: false, configOverrides: { fluxapps: PRODUCTION_LOCATION_EXPIRIES },
    });
    await bootAndPeer(env);
    await resetSyncState();
    node = env.clients[NODE];
    await Promise.all([damaged, plain].map((name) => installSimpleAppOn(env, name, [NODE])));
    const { folder } = await seedSyncthingApp(env, {
      name: synced, mode: 'r', forceNonLeader: true, index: NODE,
    });
    await setSynced({ folder });
    await Promise.all(all.map((name) => waitForUp(node, name, `${name} runs before the restart`)));
    await seedFolderFile(node.container, appId(damaged), KEPT, damaged);
    const left = await execInContainer(node.container, `mkdir -p ${folderVolumeRoot(appId(damaged))}/${LEFT_BY_AN_OPERATION}/data`);
    expect(left.exitCode, left.output).to.equal(0);

    mark = node.getLastEventId();
    await crashFluxos(node.container, { hold: true });
    await damageFolderVolume(node.container, appId(damaged), FilesystemDamage.JOURNAL);
    await holdFilesystemChecks(node.container);
    startedAt = Date.now();
    await releaseFluxos(node.container);
  });

  afterTeardown(async function () {
    if (node) await releaseFilesystemChecks(node.container).catch(() => {});
    await resetSyncState().catch(() => {});
    await env?.teardown();
  });

  it('the node keeps every app, and runs the ones it can, past boot\'s deadline', async function () {
    this.timeout(480000);
    await waitFor(() => filesystemCheckWaits(node.container), { timeout: 120000, interval: 1000, label: 'the check of the damaged volume' });
    const settled = await waitForBootSettled(node, 240000, { afterId: mark });
    expect(settled.data.decision, 'what boot decided').to.equal('reconciled');
    await Promise.all([plain, synced].map((name) => waitForUp(node, name, `${name} runs beside the check`, { timeout: 180000 })));

    // FluxOS started after startedAt, so its deadline has passed a margin after this one.
    const pastDeadline = Math.max(1000, (startedAt + BOOT_DEADLINE_MS + 20000) - Date.now());
    await assertNoEvent(node, 'app:removed', (d) => all.includes(d.name), pastDeadline, { afterId: mark });
    expect(await installed()).to.include.members(all);
    expect(await filesystemCheckWaits(node.container), 'the check goes on').to.equal(true);
    expect(await isUp(damaged), 'the app whose volume is checked').to.equal(false);
  });

  it('the app whose volume was checked runs with its file, and nothing an operation left is on it', async function () {
    this.timeout(240000);
    const beforeRelease = node.getLastEventId();
    await releaseFilesystemChecks(node.container);
    await node.waitForEvent('volume:repaired', (d) => d.identifier === appId(damaged) && d.full === false, 60000, { afterId: beforeRelease });
    await waitForUp(node, damaged, 'the app whose volume was checked runs', { timeout: 60000 });
    expect(await contentOf(node.container, `${folderVolumeRoot(appId(damaged))}/${KEPT}`)).to.equal(damaged);
    await waitFor(async () => !await leftover(), { timeout: 30000, interval: 1000, label: 'what the operation left is reclaimed' });
    expect(await installed()).to.include.members(all);
  });
});
