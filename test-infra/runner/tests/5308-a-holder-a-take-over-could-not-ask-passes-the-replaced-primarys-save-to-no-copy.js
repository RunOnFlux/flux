// weight: heavy

/*
 * A holder the take-over could not ask to join passes nothing of the replaced
 * primary's to the new primary, and comes in only through a reset.
 *
 * Three holders: B the primary, A and C its standbys. B's FluxOS stops and stays
 * down while its app and syncthing run on, so it neither fences nor answers; its
 * syncthing is cut off from A, and A's connections to it close. C's ask is held
 * past the asker's timeout, so A starts on a generation that admits A alone. B
 * saves; C, which never joined, still shares with B and receives the save. A holds
 * no generation in common with C, so the save goes no further. Once C's ask is let
 * through it joins a generation A no longer admits it to; A puts it outside, C
 * resets, and A admits it. B, back, is put outside, stops, resets and is admitted.
 * The save is then on no copy.
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { execInContainer, crashFluxos, releaseFluxos } from '../framework/container.js';
import { clearMaster, electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { readPath, scanFolder } from '../framework/syncthing-real.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B, C } from '../framework/silent-primary.js';
import { resetConnections, cutSyncthing, restoreSyncthing } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const TAKEOVER_MS = 4 * 60 * 1000;
const BEFORE_TAKE = 'generation:beforeTake';

describe('a holder a take-over could not ask passes the replaced primary\'s save to no copy', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2eask${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const saved = `/mnt/appdata/flux-apps/${folder}/appdata/replaced-save`;
  const client = (i) => fleet.env.clients[i];
  const socket = (i) => `${client(i).ip}:16127`;
  const event = (i, name, from) => client(i).getEventBuffer().find((e) => e.id > from && e.event === name && e.data?.appName === appName);
  let held = false;
  let cut = false;

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({
      hookCtx: this, appName, sigtermExpiryS: 30, thirdHolder: true,
    });
  });

  // C's hold spans the first two tests: it is released by the third, or here.
  afterTeardown(async function () {
    if (fleet) await client(C)?.releaseAllCheckpoints().catch(() => {});
    fleet?.stop();
    if (cut) await restoreSyncthing(fleet.env, B, [A]).catch(() => {});
    if (held) await releaseFluxos(client(B).container).catch(() => {});
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('starts on a generation admitting itself alone when the second standby cannot be asked', async function () {
    this.timeout(TAKEOVER_MS + 300000);
    const standbyFrom = client(A).getLastEventId();

    await crashFluxos(client(B).container, { hold: true });
    held = true;
    await cutSyncthing(fleet.env, B, [A]);
    cut = true;
    await resetConnections(fleet.env, B, [A]);
    await client(C).holdCheckpoint(BEFORE_TAKE, appName);
    await clearMaster(appName);

    const promoted = await client(A).waitForEvent('primaryRole:changed', (d) => d.identifier === fleet.identifier && d.to === 'promoting',
      TAKEOVER_MS, { afterId: standbyFrom });
    const started = event(A, 'generation:started', standbyFrom);
    expect(started?.id, 'started on the generation before the component started').to.be.below(promoted.id);
    expect(started.data.generation.members, 'the generation\'s holders: not the one that could not be asked').to.deep.equal([socket(A)]);
    await waitForUp(client(A), appName, 'the new primary runs the app', { timeout: TAKEOVER_MS, interval: 3000 });
    await electMaster(appName, client(A).ip);
  });

  it('gets the replaced primary\'s save no further than the holder that never joined', async function () {
    this.timeout(400000);
    const judgedBefore = await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'evaluated');

    const wrote = await execInContainer(client(B).container, `echo replaced > ${saved}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);
    await scanFolder(client(B), folder);
    await waitFor(async () => (await readPath(client(C), saved)) === 'replaced\n', {
      timeout: 180000, interval: 2000, label: 'the replaced primary\'s save on the holder that never joined',
    });
    await waitFor(async () => await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'evaluated') >= judgedBefore + 4, {
      timeout: 240000, interval: 2000, label: 'the new primary judging the app four times since',
    });
    expect(await readPath(client(A), saved), 'the replaced primary\'s save on the new primary').to.equal(null);
  });

  it('lets the holder that never joined in only through a reset, which drops the save', async function () {
    this.timeout(500000);
    const secondFrom = client(C).getLastEventId();
    const newFrom = client(A).getLastEventId();

    await client(C).releaseCheckpoint(BEFORE_TAKE, appName);
    await client(C).waitForEvent('copy:ready', (d) => d.appName === appName, 300000, { afterId: secondFrom });
    await client(A).waitForEvent('generation:admitted', (d) => d.appName === appName && d.peer === socket(C), 180000, { afterId: newFrom });
    await client(C).waitForEvent('copy:reset', (d) => d.appName === appName, 180000, { afterId: secondFrom });
    await waitFor(async () => (await readPath(client(C), saved)) === null, {
      timeout: 180000, interval: 3000, label: 'the save reverted on the holder that never joined',
    });
    expect(await readPath(client(A), saved)).to.equal(null);
  });

  it('lets the replaced primary in only through a reset, and the save is on no copy', async function () {
    this.timeout(500000);
    const oldFrom = client(B).getLastEventId();
    const newFrom = client(A).getLastEventId();

    await restoreSyncthing(fleet.env, B, [A]);
    cut = false;
    await releaseFluxos(client(B).container);
    held = false;
    await client(B).waitForEvent('copy:ready', (d) => d.appName === appName, 300000, { afterId: oldFrom });
    await client(A).waitForEvent('generation:admitted', (d) => d.appName === appName && d.peer === socket(B), 180000, { afterId: newFrom });
    await client(B).waitForEvent('copy:reset', (d) => d.appName === appName, 180000, { afterId: oldFrom });
    await waitFor(async () => (await readPath(client(B), saved)) === null, {
      timeout: 180000, interval: 3000, label: 'the save reverted on the replaced primary',
    });
    expect(await readPath(client(A), saved)).to.equal(null);
    expect(await readPath(client(C), saved)).to.equal(null);
    expect((await dbClient(A + 1).folderGeneration(appName)).generation.members).to.have.members([socket(A), socket(C), socket(B)]);
  });
});
