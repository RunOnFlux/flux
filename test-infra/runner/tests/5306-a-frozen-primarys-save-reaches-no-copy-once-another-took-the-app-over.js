// weight: heavy

/*
 * A primary whose host froze, and that wakes after another holder took the app
 * over, gets nothing it writes to any copy, and is let back in only once it has
 * stopped and reset its folder.
 *
 * The app has three holders: B the primary, A and C its standbys. B freezes whole
 * (FluxOS, syncthing, its docker and the game), and A's and C's connections to it
 * are reset. Its peer set cannot collapse while it is frozen, so it never fences.
 * A waits out the fence and opens a generation of the app's folders that C joins
 * and B is outside; only then does A start. FDM then names A. B wakes still running
 * and saves at once: it shares with no holder in the generation. Its peers gone, it
 * fences, or once A hands it the generation it stops as outside it; either way it
 * drops its folder holding the generation and takes it back receiving, and A
 * admits it. A's copy is then removed and FDM names C, which starts within the
 * generation, opening none: every other holder holds it.
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { execInContainer } from '../framework/container.js';
import { clearMaster, electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { readPath, scanFolder } from '../framework/syncthing-real.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B, C } from '../framework/silent-primary.js';
import { freeze, wake, resetConnections } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';

const TAKEOVER_MS = 4 * 60 * 1000;

describe('a frozen primary\'s save reaches no copy once another took the app over', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2efrz${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const onWake = `/mnt/appdata/flux-apps/${folder}/appdata/on-wake`;
  const client = (i) => fleet.env.clients[i];
  const socket = (i) => `${client(i).ip}:16127`;
  const event = (i, name, from) => client(i).getEventBuffer().find((e) => e.id > from && e.event === name && e.data?.appName === appName);
  const idOf = (g) => ({ n: g.n, by: g.by });
  let frozen = false;
  let opened;
  let oldFrom;
  let newFrom;

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({
      hookCtx: this, appName, sigtermExpiryS: 30, thirdHolder: true,
    });
  });

  afterTeardown(async function () {
    if (fleet) await client(A)?.releaseAllCheckpoints().catch(() => {});
    fleet?.stop();
    if (frozen) await wake(fleet.env, B).catch(() => {});
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('opens a generation the second standby joins and the frozen primary is outside, before the standby starts', async function () {
    this.timeout(TAKEOVER_MS + 300000);
    const standbyFrom = client(A).getLastEventId();
    const secondFrom = client(C).getLastEventId();

    await freeze(fleet.env, B);
    frozen = true;
    await resetConnections(fleet.env, B, [A, C]);
    await clearMaster(appName);

    const promoted = await client(A).waitForEvent('primaryRole:changed', (d) => d.identifier === fleet.identifier && d.to === 'promoting',
      TAKEOVER_MS, { afterId: standbyFrom });
    const begun = event(A, 'generation:opened', standbyFrom);
    expect(begun?.data.freed, 'the holders the standby opened a generation without').to.deep.equal([socket(B)]);
    opened = event(A, 'generation:started', standbyFrom);
    expect(opened?.id, 'started on the generation before the component started').to.be.below(promoted.id);
    expect(opened.data.generation.members, 'the generation\'s holders').to.have.members([socket(A), socket(C)]);
    const joined = event(C, 'generation:joined', secondFrom);
    expect(joined?.data, 'the second standby joined it').to.deep.include({ member: true, generation: idOf(opened.data.generation) });
    await waitForUp(client(A), appName, 'the standby runs the app', { timeout: TAKEOVER_MS, interval: 3000 });
    await electMaster(appName, client(A).ip);
  });

  it('gets nothing it saves on waking to either copy, and stops', async function () {
    this.timeout(400000);
    oldFrom = client(B).getLastEventId();

    await wake(fleet.env, B);
    frozen = false;
    newFrom = client(A).getLastEventId();
    const wrote = await execInContainer(client(B).container, `echo woke > ${onWake}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);
    await scanFolder(client(B), folder);

    const told = await client(B).waitForEvent('generation:joined', (d) => d.appName === appName && d.member === false, 240000, { afterId: oldFrom });
    expect(told.data.generation).to.deep.equal(idOf(opened.data.generation));
    // Woken with its peers gone it fences, or is stopped as outside the generation.
    await waitFor(async () => !(await fleet.isUp(B)), { timeout: 240000, interval: 2000, label: 'the woken primary stopped' });
    expect(client(B).getEventBuffer().some((e) => e.id > oldFrom && ['fence:applied', 'generation:outside'].includes(e.event)
      && e.data?.appName === appName), 'stopped by its fence or as outside the generation').to.equal(true);
    expect(await readPath(client(A), onWake), 'the woken primary\'s save on the new primary').to.equal(null);
    expect(await readPath(client(C), onWake), 'the woken primary\'s save on the second standby').to.equal(null);
  });

  it('is admitted once ready for the generation, empties its folder as it enters, and then holds the new primary\'s copy', async function () {
    this.timeout(400000);

    const ready = await client(B).waitForEvent('copy:ready', (d) => d.appName === appName, 300000, { afterId: oldFrom });
    expect(ready.data.generation, 'ready for the generation').to.deep.equal(idOf(opened.data.generation));
    expect(await fleet.isUp(B), 'the woken primary running when it was ready').to.equal(false);
    const admitted = await client(A).waitForEvent('generation:admitted', (d) => d.appName === appName && d.peer === socket(B), 180000, { afterId: newFrom });
    await client(B).waitForEvent('copy:reset', (d) => d.appName === appName, 180000, { afterId: oldFrom });
    expect(admitted.data.generation).to.deep.equal(idOf(opened.data.generation));
    await waitFor(async () => (await readPath(client(B), onWake)) === null, {
      timeout: 180000, interval: 3000, label: 'the woken primary\'s own save reverted',
    });
    await waitFor(async () => (await dbClient(C + 1).folderGeneration(appName)).generation?.members?.includes(socket(B)), {
      timeout: 120000, interval: 2000, label: 'the second standby holding the list that admits the woken primary',
    });
    expect(await readPath(client(A), onWake)).to.equal(null);
    expect(await readPath(client(C), onWake)).to.equal(null);
    expect((await dbClient(A + 1).folderGeneration(appName)).generation.members).to.have.members([socket(A), socket(C), socket(B)]);
  });

  it('starts within the generation, opening none, on the holder that takes the app once the primary\'s copy is removed', async function () {
    this.timeout(TAKEOVER_MS + 300000);
    const secondFrom = client(C).getLastEventId();
    const teamAuth = (await authenticate(client(A).url, fluxTeamKey())).zelidauth;

    // Its spawner would place the app again on the node it was just removed from.
    await client(A).holdCheckpoint('spawner:beforeInstall', appName);
    await client(A).removeAppLocally(appName, teamAuth);
    await waitFor(async () => !(await dbClient(C + 1).getAppLocations(appName)).some((row) => String(row.ip).split(':')[0] === client(A).ip), {
      timeout: 180000, interval: 2000, label: 'the removed primary gone from the second standby\'s locations',
    });
    await electMaster(appName, client(C).ip);
    await client(C).waitForEvent('primaryRole:changed', (d) => d.identifier === fleet.identifier && d.to === 'promoting', TAKEOVER_MS, { afterId: secondFrom });
    await waitForUp(client(C), appName, 'the holder FDM names runs the app', { timeout: TAKEOVER_MS, interval: 3000 });

    expect(event(C, 'generation:opened', secondFrom), 'a generation opened by a holder every other holder shares one with').to.equal(undefined);
    expect((await dbClient(C + 1).folderGeneration(appName)).generation).to.deep.include(idOf(opened.data.generation));
  });
});
