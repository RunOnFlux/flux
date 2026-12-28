/*
 * An app an operation holds while the syncthing monitor makes its first pass after a
 * FluxOS start has its mount checked by the first pass after the operation ends.
 *
 * Three r: apps on one node, each a syncing component and a plain sibling, each
 * sending and running. With FluxOS down, the plain sibling's container of two of
 * them is removed, and one of those two has its data taken off the volume while its
 * index still lists it. FluxOS starts with the installer held before its image pull:
 * the reconciler's recreate of each missing sibling takes its app and waits there,
 * so the monitor's first pass passes both apps over and checks the third. The pull
 * is then let go.
 *
 *   stale: sibling removed, data gone, index lists data. Checked once released:
 *          turned to receive-only and its container held.
 *   sound: sibling removed, data intact. Checked once released: left sending and running.
 *   free:  untouched. Checked by the first pass.
 *
 * The syncthing stub moves no data: the index is what the suite tells the stub.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  execInContainer, crashFluxos, releaseFluxos, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import {
  setSyncState, setSynced, setSyncing, getSyncthingState, resetSyncState,
} from '../framework/syncthing-control.js';
import {
  waitFor, waitForFolderTakenOn, waitForReconcilerDesiredChanged, waitForReconcileActuated, assertNoEvent,
} from '../framework/wait.js';
import { bootAndPeer, installOnNodes, seedSyncScopedData } from '../framework/reconciler-suite.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { MONITOR_BEFORE_FOLDERS } from '../framework/stray-entries.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const INSTALL_BEFORE_PULL = 'install:beforePull';
const SUBJECT = 1;
const WAIT_MS = 120000;

describe('a mount check owed since start waits for the operation holding its app', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const ts = Date.now();
  const names = { stale: `e2estale${ts}`, sound: `e2esound${ts}`, free: `e2efree${ts}` };
  const folder = (name) => `flux${name}_${name}`;
  const identifier = (name) => `${name}_${name}`;
  const sibling = (name) => `${name}sib_${name}`;
  const ip = subnet.nodeIp(SUBJECT + 1);
  const subject = () => env.clients[SUBJECT];
  let restartedAt;

  const folderType = async (name) => {
    const state = await getSyncthingState();
    return state.nodes.find((n) => n.ip === ip)?.folders?.find((f) => f.id === folder(name))?.type ?? null;
  };
  const running = async (container) => {
    const r = await execInContainer(subject().container, `docker inspect -f '{{.State.Running}}' flux${container}`);
    return r.exitCode === 0 && r.stdout.trim() === 'true';
  };
  const exists = async (container) => (await execInContainer(subject().container, `docker inspect -f ok flux${container}`)).exitCode === 0;
  const count = (name, decision) => subject().getDecisionCount('syncthing:folderPass', folder(name), decision);
  const heldAt = (checkpoint, afterId) => subject().waitForEvent('checkpoint:held', (d) => d.name === checkpoint, WAIT_MS, { afterId });

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    await resetSyncState();

    // eslint-disable-next-line no-restricted-syntax
    for (const name of Object.values(names)) {
      // eslint-disable-next-line no-await-in-loop
      await pushImage(name, 'v1');
      // eslint-disable-next-line no-await-in-loop
      const app = await buildSeedableSyncthingApp({ name, mode: 'r', sibling: true });
      const installAfter = subject().getLastEventId();
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, app, [SUBJECT]);
      // eslint-disable-next-line no-await-in-loop
      await waitForFolderTakenOn(subject(), identifier(name), WAIT_MS, { afterId: installAfter });
      // eslint-disable-next-line no-await-in-loop
      await seedSyncScopedData(env, name, SUBJECT);
      // eslint-disable-next-line no-await-in-loop
      await setSynced({ ip, folder: folder(name) });
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => (await folderType(name)) === 'sendreceive', { timeout: WAIT_MS, interval: 3000, label: `${name} sending` });
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => (await running(identifier(name))) && (await running(sibling(name))), { timeout: WAIT_MS, interval: 2000, label: `both components of ${name} running` });
    }

    // FluxOS down: two apps lose their plain sibling's container, and one of them its data.
    await crashFluxos(subject().container, { hold: true });
    // eslint-disable-next-line no-restricted-syntax
    for (const name of [names.stale, names.sound]) {
      // eslint-disable-next-line no-await-in-loop
      const removed = await execInContainer(subject().container, `docker rm -f flux${sibling(name)}`);
      expect(removed.exitCode, `fixture: the sibling of ${name} was not removed: ${removed.output}`).to.equal(0);
    }
    const emptied = await execInContainer(subject().container,
      `sh -c 'rm -rf /mnt/appdata/flux-apps/${folder(names.stale)}/appdata/* && mountpoint -q /mnt/appdata/flux-apps/${folder(names.stale)} && ls -A /mnt/appdata/flux-apps/${folder(names.stale)}/appdata | wc -l'`);
    expect(emptied.exitCode, `fixture: the volume of stale is not mounted and emptied: ${emptied.output}`).to.equal(0);
    expect(emptied.stdout.trim(), 'fixture: appdata of stale still holds entries').to.equal('0');
    await setSyncState({
      ip, folder: folder(names.stale), state: 'idle', globalBytes: 100000, globalFiles: 12, inSyncBytes: 100000, receiveOnlyChangedFiles: 0, onDisk: false,
    });

    restartedAt = subject().getLastEventId();
    await patchConfigAtNextStart(subject().container, { testCheckpointsHeldAtStart: [INSTALL_BEFORE_PULL, MONITOR_BEFORE_FOLDERS] });
    await releaseFluxos(subject().container);
  });

  afterEach(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    if (env) await restoreStartConfig(subject().container).catch(() => {});
    await resetSyncState().catch(() => {});
    await env?.teardown();
  });

  it('gives no verdict to an app a recreate holds during the first pass, and checks the others', async function () {
    this.timeout(300000);
    // The monitor has read its folders and waits; both recreates hold their apps.
    await heldAt(MONITOR_BEFORE_FOLDERS, restartedAt);
    await waitFor(() => subject().getEventBuffer()
      .filter((e) => e.id > restartedAt && e.event === 'checkpoint:held' && e.data.name === INSTALL_BEFORE_PULL).length >= 2,
    { timeout: WAIT_MS, interval: 1000, label: 'the recreate of each missing sibling holds before its pull' });
    expect(await exists(sibling(names.stale)), 'fixture: the sibling of stale was made before the hold').to.equal(false);

    const released = subject().getLastEventId();
    await subject().releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    await subject().waitForEvent('syncthing:passComplete', () => true, WAIT_MS, { afterId: released });

    expect(await count(names.free, 'mountVerified'), 'the first pass did not check the app nothing holds').to.equal(1);
    expect(await count(names.stale, 'mountVerified') + await count(names.stale, 'mountUnsafe'), 'verdicts given to stale while held').to.equal(0);
    expect(await count(names.sound, 'mountVerified') + await count(names.sound, 'mountUnsafe'), 'verdicts given to sound while held').to.equal(0);
    expect(await count(names.stale, 'mountLeftToOperation'), 'the first pass did not reach stale').to.be.at.least(1);
    expect(await count(names.sound, 'mountLeftToOperation'), 'the first pass did not reach sound').to.be.at.least(1);
    expect(await folderType(names.stale)).to.equal('sendreceive');
  });

  it('turns the folder whose data is gone to receive-only and holds its container once the recreate ends', async function () {
    this.timeout(300000);
    const released = subject().getLastEventId();
    // Held from the start, so held for every app: let go with no key.
    await subject().releaseCheckpoint(INSTALL_BEFORE_PULL);
    await waitForReconcileActuated(subject(), sibling(names.stale), 'recreated', WAIT_MS, { afterId: released });

    await waitFor(async () => (await folderType(names.stale)) === 'receiveonly', { timeout: WAIT_MS, interval: 2000, label: 'stale turned to receive-only' });
    await waitForReconcilerDesiredChanged(subject(), identifier(names.stale), 'stopped', WAIT_MS, { afterId: released });
    expect(await count(names.stale, 'mountUnsafe'), 'unsafe verdicts on stale').to.be.at.least(1);
    // The stub's index would read as synced and the folder be promoted again:
    // a real syncthing scans the folder when its type changes.
    await setSyncing({ ip, folder: folder(names.stale), percent: 40 });
    await waitFor(async () => !(await running(identifier(names.stale))), { timeout: WAIT_MS, interval: 2000, label: 'the container of stale stopped' });
  });

  it('checks the folder whose data is intact once, and leaves it sending and running', async function () {
    this.timeout(300000);
    await waitFor(async () => (await count(names.sound, 'mountVerified')) >= 1, { timeout: WAIT_MS, interval: 2000, label: 'sound checked' });
    await waitFor(() => exists(sibling(names.sound)), { timeout: WAIT_MS, interval: 2000, label: 'the sibling of sound made again' });

    const from = subject().getLastEventId();
    await assertNoEvent(subject(), 'reconciler:desiredChanged', (d) => d.identifier === identifier(names.sound) && d.state === 'stopped', 15000, { afterId: restartedAt });
    await subject().waitForEvent('syncthing:passComplete', () => true, WAIT_MS, { afterId: from });
    expect(await count(names.sound, 'mountVerified'), 'checks of sound since the start').to.equal(1);
    expect(await count(names.sound, 'mountUnsafe')).to.equal(0);
    expect(await count(names.free, 'mountVerified'), 'checks of free since the start').to.equal(1);
    expect(await folderType(names.sound)).to.equal('sendreceive');
    expect(await running(identifier(names.sound)), 'the container of sound').to.equal(true);
  });
});
