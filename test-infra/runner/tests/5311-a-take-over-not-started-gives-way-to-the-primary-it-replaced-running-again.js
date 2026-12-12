// weight: heavy

/*
 * A take-over that has not started gives its generation up when it finds the
 * primary it replaced running the app: the world it would replace is alive.
 *
 * The app has two holders: B the primary, A its standby. B freezes whole and A's
 * connections to it are reset; A waits out the fence and opens a generation
 * without B, and is held before it asks any holder to join. B wakes still running
 * the app: its fence is held before it does anything, as a fence that has not
 * landed yet. A, released, asks B, finds it running, goes back to no generation
 * and never starts; B keeps the app.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { clearMaster, resetFdm } from '../framework/fdm-control.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B } from '../framework/silent-primary.js';
import { freeze, wake, resetConnections } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const TAKEOVER_MS = 4 * 60 * 1000;
const BEFORE_ASKS = 'generation:beforeAsks';
const BEFORE_FENCE = 'fence:beforeApply';

describe('a take-over not started gives way to the primary it replaced, running again', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2egive${Date.now()}`;
  const client = (i) => fleet.env.clients[i];
  const socket = (i) => `${client(i).ip}:16127`;
  const event = (i, name, from) => client(i).getEventBuffer().find((e) => e.id > from && e.event === name && e.data?.appName === appName);
  const idOf = (g) => ({ n: g.n, by: g.by });
  let frozen = false;

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({ hookCtx: this, appName, sigtermExpiryS: 30 });
  });

  afterTeardown(async function () {
    if (frozen) await wake(fleet.env, B).catch(() => {});
    await client(A)?.releaseAllCheckpoints().catch(() => {});
    await client(B)?.releaseAllCheckpoints().catch(() => {});
    fleet?.stop();
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('goes back to the generation it opened from, never starting, and the primary keeps the app', async function () {
    this.timeout(TAKEOVER_MS + 300000);
    const standbyFrom = client(A).getLastEventId();
    await client(A).holdCheckpoint(BEFORE_ASKS, appName);
    await client(B).holdCheckpoint(BEFORE_FENCE, appName);

    await freeze(fleet.env, B);
    frozen = true;
    await resetConnections(fleet.env, B, [A]);
    await clearMaster(appName);
    await client(A).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_ASKS && d.key === appName, TAKEOVER_MS, { afterId: standbyFrom });
    const opened = event(A, 'generation:opened', standbyFrom);
    expect(opened?.data.freed, 'the holders the standby opened a generation without').to.deep.equal([socket(B)]);

    await wake(fleet.env, B);
    frozen = false;
    expect(await fleet.isUp(B), 'fixture: the woken primary runs the app').to.equal(true);
    const folder = `flux${appName}_${appName}`;
    await waitFor(async () => (await client(B).get('/apps/heldcomponents'))?.data?.includes?.(folder) === true, {
      timeout: 180000, interval: 2000, label: 'the woken primary answering that it holds the app',
    });

    const askFrom = client(A).getLastEventId();
    await client(A).releaseCheckpoint(BEFORE_ASKS, appName);
    const gave = await client(A).waitForEvent('generation:gaveWay', (d) => d.appName === appName, 180000, { afterId: askFrom });
    expect(gave.data, 'the generation given up, and the one gone back to').to.deep.equal({
      appName, generation: idOf(opened.data.generation), to: null,
    });
    expect(event(A, 'generation:started', standbyFrom), 'a start on the generation it gave up').to.equal(undefined);
    expect((await dbClient(A + 1).folderGeneration(appName)).generation, 'the standby\'s generation').to.equal(null);
    expect(await fleet.isUp(A), 'the standby runs the app').to.equal(false);
    expect(await fleet.isUp(B), 'the primary runs the app').to.equal(true);
    expect(fleet.twoRan, 'times both ran the app').to.deep.equal([]);
  });
});
