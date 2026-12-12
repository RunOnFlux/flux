// weight: heavy

/*
 * A holder placed after a take-over, which no one asked to join, passes nothing of
 * the replaced primary's to the copies in the generation, and comes in only through
 * a reset.
 *
 * Four nodes: B the primary, A and C its standbys, and D, which is given the app
 * only once the take-over is done. D is booted with the fleet so the ring keeps A's
 * peer set once B is gone: a standby whose own peer set has collapsed starts nothing. B's FluxOS stops and stays down while its app and syncthing run
 * on; its syncthing is cut off from A, and A's connections to it close. A opens a
 * generation C joins, and starts. B saves, and its FluxOS comes back with the
 * generation held away from it: B holds none, so it shares with every holder that
 * holds none. D is then given the app, the generation held away from D too:
 * D holds none, and receives B's save. A and C do not admit D, so the save goes no
 * further. D then takes the generation A hands it, resets and is admitted, and holds
 * A's copy. B, once it takes the generation, stops, resets and is admitted.
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import {
  execInContainer, crashFluxos, releaseFluxos, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { clearMaster, electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp, waitForFolderTakenOn } from '../framework/wait.js';
import { isDaemonUp, readPath, scanFolder } from '../framework/syncthing-real.js';
import { installOnNodes } from '../framework/reconciler-suite.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B, C } from '../framework/silent-primary.js';
import { resetConnections, cutSyncthing, restoreSyncthing } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const TAKEOVER_MS = 4 * 60 * 1000;
const BEFORE_TAKE = 'generation:beforeTake';
const D = 3;

describe('a holder placed after a take-over passes the replaced primary\'s save to no copy', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2elate${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const saved = `/mnt/appdata/flux-apps/${folder}/appdata/replaced-save`;
  const client = (i) => fleet.env.clients[i];
  const socket = (i) => `${client(i).ip}:16127`;
  let held = false;
  let cut = false;
  let opened;

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({
      hookCtx: this,
      appName,
      sigtermExpiryS: 30,
      thirdHolder: true,
      instances: 4,
      env: { nodes: 4, nodeConfigOverrides: { [D]: { testCheckpointsHeldAtStart: [BEFORE_TAKE] } } },
    });
    await waitFor(() => isDaemonUp(client(D)), { timeout: 180000, interval: 3000, label: 'syncthing daemon up on the node placed later' });
  });

  afterTeardown(async function () {
    if (fleet) await client(D)?.releaseAllCheckpoints().catch(() => {});
    fleet?.stop();
    if (cut) await restoreSyncthing(fleet.env, B, [A]).catch(() => {});
    if (held) await releaseFluxos(client(B).container).catch(() => {});
    if (fleet) await restoreStartConfig(client(B).container).catch(() => {});
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('takes the app over on a generation the second standby joins', async function () {
    this.timeout(TAKEOVER_MS + 300000);
    const standbyFrom = client(A).getLastEventId();

    await crashFluxos(client(B).container, { hold: true });
    held = true;
    await cutSyncthing(fleet.env, B, [A]);
    cut = true;
    await resetConnections(fleet.env, B, [A]);
    await clearMaster(appName);

    await client(A).waitForEvent('primaryRole:changed', (d) => d.identifier === fleet.identifier && d.to === 'promoting', TAKEOVER_MS, { afterId: standbyFrom });
    opened = client(A).getEventBuffer().find((e) => e.id > standbyFrom && e.event === 'generation:started' && e.data?.appName === appName);
    expect(opened?.data.generation.members).to.have.members([socket(A), socket(C)]);
    await waitForUp(client(A), appName, 'the new primary runs the app', { timeout: TAKEOVER_MS, interval: 3000 });
    await electMaster(appName, client(A).ip);
  });

  it('gets the replaced primary\'s save to the holder placed later, and no further', async function () {
    this.timeout(900000);
    const wrote = await execInContainer(client(B).container, `echo replaced > ${saved}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);
    await scanFolder(client(B), folder);
    await patchConfigAtNextStart(client(B).container, { testCheckpointsHeldAtStart: [BEFORE_TAKE] });
    await releaseFluxos(client(B).container);
    held = false;

    const lateFrom = client(D).getLastEventId();
    await installOnNodes(fleet.env, fleet.app, [D]);
    await waitForFolderTakenOn(client(D), fleet.identifier, 300000, { afterId: lateFrom });
    await waitFor(async () => (await readPath(client(D), saved)) === 'replaced\n', {
      timeout: 240000, interval: 3000, label: 'the replaced primary\'s save on the holder placed later',
    });

    const judgedBefore = await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'evaluated');
    await waitFor(async () => await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'evaluated') >= judgedBefore + 4, {
      timeout: 240000, interval: 2000, label: 'the new primary judging the app four times since',
    });
    expect(await readPath(client(A), saved), 'the replaced primary\'s save on the new primary').to.equal(null);
    expect(await readPath(client(C), saved), 'the replaced primary\'s save on the second standby').to.equal(null);
  });

  it('lets the holder placed later in only through a reset, which drops the save', async function () {
    this.timeout(500000);
    const lateFrom = client(D).getLastEventId();
    const newFrom = client(A).getLastEventId();

    await client(D).releaseCheckpoint(BEFORE_TAKE);
    const told = await client(D).waitForEvent('generation:joined', (d) => d.appName === appName && d.member === false, 240000, { afterId: lateFrom });
    expect(told.data.generation).to.deep.equal({ n: opened.data.generation.n, by: opened.data.generation.by });
    await client(D).waitForEvent('copy:ready', (d) => d.appName === appName, 300000, { afterId: lateFrom });
    await client(A).waitForEvent('generation:admitted', (d) => d.appName === appName && d.peer === socket(D), 180000, { afterId: newFrom });
    await client(D).waitForEvent('copy:reset', (d) => d.appName === appName, 180000, { afterId: lateFrom });
    await waitFor(async () => (await readPath(client(D), saved)) === null && (await readPath(client(D), `/mnt/appdata/flux-apps/${folder}/appdata/seed-data`)) !== null, {
      timeout: 240000, interval: 3000, label: 'the holder placed later holding the new primary\'s copy and not the save',
    });
    expect(await readPath(client(A), saved)).to.equal(null);
    expect(await readPath(client(C), saved)).to.equal(null);
  });

  it('lets the replaced primary in only through a reset once it takes the generation', async function () {
    this.timeout(500000);
    const oldFrom = client(B).getLastEventId();
    const newFrom = client(A).getLastEventId();

    await restoreSyncthing(fleet.env, B, [A]);
    cut = false;
    await client(B).releaseCheckpoint(BEFORE_TAKE);
    await client(B).waitForEvent('copy:ready', (d) => d.appName === appName, 300000, { afterId: oldFrom });
    await client(A).waitForEvent('generation:admitted', (d) => d.appName === appName && d.peer === socket(B), 180000, { afterId: newFrom });
    await client(B).waitForEvent('copy:reset', (d) => d.appName === appName, 180000, { afterId: oldFrom });
    await waitFor(async () => (await readPath(client(B), saved)) === null, {
      timeout: 180000, interval: 3000, label: 'the save reverted on the replaced primary',
    });
    expect(await readPath(client(A), saved)).to.equal(null);
    expect(await readPath(client(C), saved)).to.equal(null);
    expect(await readPath(client(D), saved)).to.equal(null);
    expect((await dbClient(A + 1).folderGeneration(appName)).generation.members).to.have.members([socket(A), socket(C), socket(D), socket(B)]);
  });
});
