// weight: heavy

/*
 * A primary whose host froze, and that wakes after another holder took the app
 * over, gets nothing it writes to any copy, and is let back in only once it has
 * reset its folder.
 *
 * The app has three holders: B the primary, A and C its standbys. B freezes whole
 * (FluxOS, syncthing, its docker and the game), and A's and C's connections to it
 * are reset. Its peer set cannot collapse while it is frozen, so it never fences.
 * A waits out the fence and takes over, and before it starts takes B out of the
 * app's folder on itself and on C: C would otherwise pass on to A whatever it
 * received from B. FDM then names A. B wakes and saves at once. Its election stands
 * it down for A, A tells it it was replaced, it drops its folder and takes it back
 * receiving, and only then do A and C share the folder with it again.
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

const TAKEOVER_MS = 4 * 60 * 1000;

describe('a frozen primary\'s save reaches no copy once another took the app over', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2efrz${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const onWake = `/mnt/appdata/flux-apps/${folder}/appdata/on-wake`;
  const client = (i) => fleet.env.clients[i];
  let frozen = false;

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({
      hookCtx: this, appName, sigtermExpiryS: 30, thirdHolder: true,
    });
  });

  afterTeardown(async function () {
    fleet?.stop();
    if (frozen) await wake(fleet.env, B).catch(() => {});
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('takes the frozen primary out of the folder on every other holder before the standby starts', async function () {
    this.timeout(TAKEOVER_MS + 300000);
    const standbyFrom = client(A).getLastEventId();
    const secondFrom = client(C).getLastEventId();

    await freeze(fleet.env, B);
    frozen = true;
    await resetConnections(fleet.env, B, [A, C]);
    await clearMaster(appName);

    const promoted = await client(A).waitForEvent('primaryRole:changed', (d) => d.identifier === fleet.identifier && d.to === 'promoting',
      TAKEOVER_MS, { afterId: standbyFrom });
    const excludedHere = client(A).getEventBuffer().find((e) => e.id > standbyFrom && e.event === 'copy:excluded' && e.data?.appName === appName);
    expect(excludedHere, 'the frozen primary out of the standby\'s folder').to.not.equal(undefined);
    expect(excludedHere.id, 'excluded before the start').to.be.below(promoted.id);
    expect(excludedHere.data.peer.split(':')[0]).to.equal(client(B).ip);
    await waitFor(() => client(C).getEventBuffer().some((e) => e.id > secondFrom && e.event === 'copy:excluded' && e.data?.appName === appName), {
      timeout: 60000, interval: 1000, label: 'the frozen primary out of the second standby\'s folder',
    });
    await waitForUp(client(A), appName, 'the standby runs the app', { timeout: TAKEOVER_MS, interval: 3000 });
    await electMaster(appName, client(A).ip);
  });

  it('gets nothing it saves on waking to either copy', async function () {
    this.timeout(400000);
    const judgedBefore = await client(C).getDecisionCount('masterSlave:decision', fleet.identifier, 'evaluated');

    await wake(fleet.env, B);
    frozen = false;
    const wrote = await execInContainer(client(B).container, `echo woke > ${onWake}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);
    await scanFolder(client(B), folder);

    await waitFor(async () => await client(C).getDecisionCount('masterSlave:decision', fleet.identifier, 'evaluated') >= judgedBefore + 4, {
      timeout: 240000, interval: 2000, label: 'the second standby judging the app four times since the wake',
    });
    expect(await readPath(client(A), onWake), 'the woken primary\'s save on the new primary').to.equal(null);
    expect(await readPath(client(C), onWake), 'the woken primary\'s save on the second standby').to.equal(null);
  });

  it('is let back in only once it has reset its folder, and then holds the new primary\'s copy', async function () {
    this.timeout(400000);
    const oldFrom = client(B).getLastEventId();
    const newFrom = client(A).getLastEventId();

    await client(B).waitForEvent('copy:reset', (d) => d.appName === appName, 300000, { afterId: oldFrom });
    expect(await fleet.isUp(B), 'the woken primary running when it reset').to.equal(false);
    await client(A).waitForEvent('copy:readmitted', (d) => d.appName === appName, 180000, { afterId: newFrom });
    await waitFor(async () => (await readPath(client(B), onWake)) === null, {
      timeout: 180000, interval: 3000, label: 'the woken primary\'s own save reverted',
    });
    expect(await readPath(client(A), onWake)).to.equal(null);
    expect(await readPath(client(C), onWake)).to.equal(null);
    expect(await dbClient(A + 1).excludedCopies(appName), 'the new primary\'s exclusions').to.deep.equal([]);
  });
});
