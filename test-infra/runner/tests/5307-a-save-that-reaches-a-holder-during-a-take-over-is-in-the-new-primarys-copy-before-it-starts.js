// weight: heavy

/*
 * A save the replaced primary gets to another holder while a standby is taking
 * the app over is in the new primary's copy before it starts, never delivered into
 * its running world.
 *
 * Three holders: B the primary, A and C its standbys. B's FluxOS stops and stays
 * down while its app and its syncthing run on, so B neither fences nor answers; its
 * syncthing is cut off from A and C, and only A's connections to it close. B saves
 * and scans; the save is unsent. A judges
 * B gone and opens a generation, and is held there before asking C to join. B's
 * syncthing link to C comes back and C, which has not joined and shares with B as
 * before, receives the save. A asks; C joins and answers with its folder's
 * sequence, which counts the save. A holds that sequence before it starts: held as
 * the component is about to run, A's copy holds the save. Started without it, A
 * would be given it later by C, inside the world it runs.
 *
 * FDM names no primary throughout, so nothing but the generation stops B: once
 * B's FluxOS is back, A hands it the generation, and B, outside it, stops, resets
 * and is admitted; what it saved after the take-over reaches neither copy.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { execInContainer, crashFluxos, releaseFluxos } from '../framework/container.js';
import { clearMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { readPath, scanFolder } from '../framework/syncthing-real.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B, C } from '../framework/silent-primary.js';
import { resetConnections, cutSyncthing, restoreSyncthing } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const TAKEOVER_MS = 4 * 60 * 1000;
const BEFORE_ASKS = 'generation:beforeAsks';
const BEFORE_RUN = 'masterSlave:beforeRun';

describe('a save reaching a holder during a take-over is in the new primary before it starts', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2erace${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const unsent = `/mnt/appdata/flux-apps/${folder}/appdata/unsent`;
  const later = `/mnt/appdata/flux-apps/${folder}/appdata/after-takeover`;
  const client = (i) => fleet.env.clients[i];
  const socket = (i) => `${client(i).ip}:16127`;
  let held = false;
  let cut = [];

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({
      hookCtx: this, appName, sigtermExpiryS: 30, thirdHolder: true,
    });
  });

  afterEach(async function () {
    await Promise.all([A, C].map((i) => client(i)?.releaseAllCheckpoints().catch(() => {})));
  });

  afterTeardown(async function () {
    fleet?.stop();
    if (cut.length) await restoreSyncthing(fleet.env, B, cut).catch(() => {});
    if (held) await releaseFluxos(client(B).container).catch(() => {});
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('holds a save the replaced primary sent a holder before that holder joined, before it starts', async function () {
    this.timeout(TAKEOVER_MS + 400000);
    const standbyFrom = client(A).getLastEventId();
    const secondFrom = client(C).getLastEventId();

    await crashFluxos(client(B).container, { hold: true });
    held = true;
    await cutSyncthing(fleet.env, B, [A, C]);
    cut = [A, C];
    // Only A's connections close: C's stay open on a silent link, so C never counts
    // B gone and takes the app over itself.
    await resetConnections(fleet.env, B, [A]);
    const wrote = await execInContainer(client(B).container, `echo unsent > ${unsent}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);
    await scanFolder(client(B), folder);
    expect(await fleet.isUp(B), 'the replaced primary\'s app running on').to.equal(true);

    await client(A).holdCheckpoint(BEFORE_ASKS, appName);
    await client(A).holdCheckpoint(BEFORE_RUN, fleet.identifier);
    await clearMaster(appName);
    await client(A).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_ASKS && d.key === appName, TAKEOVER_MS, { afterId: standbyFrom });
    expect(await readPath(client(C), unsent), 'the save on the second standby before the take-over').to.equal(null);

    await restoreSyncthing(fleet.env, B, [C]);
    cut = [A];
    await waitFor(async () => (await readPath(client(C), unsent)) === 'unsent\n', {
      timeout: 180000, interval: 2000, label: 'the replaced primary\'s save on the second standby, which has not joined',
    });

    await client(A).releaseCheckpoint(BEFORE_ASKS, appName);
    const joined = await client(C).waitForEvent('generation:joined', (d) => d.appName === appName && d.member === true, 120000, { afterId: secondFrom });
    expect(joined.data.generation.by).to.equal(socket(A));
    await client(A).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_RUN && d.key === fleet.identifier, TAKEOVER_MS, { afterId: standbyFrom });
    expect(await readPath(client(A), unsent), 'the save in the new primary\'s copy as it starts').to.equal('unsent\n');

    await client(A).releaseCheckpoint(BEFORE_RUN, fleet.identifier);
    await waitForUp(client(A), appName, 'the new primary runs the app', { timeout: TAKEOVER_MS, interval: 3000 });
  });

  it('gets nothing the replaced primary saves after the take-over to either copy, and lets it back once it reset', async function () {
    this.timeout(500000);
    await restoreSyncthing(fleet.env, B, [A]);
    cut = [];
    const wrote = await execInContainer(client(B).container, `echo later > ${later}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);
    await scanFolder(client(B), folder);

    const oldFrom = client(B).getLastEventId();
    const newFrom = client(A).getLastEventId();
    await releaseFluxos(client(B).container);
    held = false;

    await client(B).waitForEvent('generation:outside', (d) => d.appName === appName, 300000, { afterId: oldFrom });
    expect(await readPath(client(A), later), 'the later save on the new primary').to.equal(null);
    expect(await readPath(client(C), later), 'the later save on the second standby').to.equal(null);
    await client(B).waitForEvent('copy:ready', (d) => d.appName === appName, 300000, { afterId: oldFrom });
    await client(A).waitForEvent('generation:admitted', (d) => d.appName === appName && d.peer === socket(B), 180000, { afterId: newFrom });
    await client(B).waitForEvent('copy:reset', (d) => d.appName === appName, 180000, { afterId: oldFrom });
    await waitFor(async () => (await readPath(client(B), later)) === null && (await readPath(client(B), unsent)) === 'unsent\n', {
      timeout: 180000, interval: 3000, label: 'the replaced primary holding the new primary\'s copy',
    });
    expect(await readPath(client(A), later)).to.equal(null);
    expect(await readPath(client(C), later)).to.equal(null);
    expect((await dbClient(A + 1).folderGeneration(appName)).generation.members).to.have.members([socket(A), socket(C), socket(B)]);
  });
});
