// weight: heavy
/*
 * An app with a g: component and one whose data does not sync, on three holders. The volume of
 * the unsynced one does not mount on the standby next in the order.
 *
 *   the primary leaves          the holder after it takes over: it can run the whole app
 *   that one cannot any more    no holder can: it stays the primary, and the app runs on
 *   it leaves too               the one that is left takes over, with what it can run
 *
 * The spawner places nothing, so no other node takes the app.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { resetFdm } from '../framework/fdm-control.js';
import { waitForAppRemoved } from '../framework/wait.js';
import { bootHandoverFleet, createHandoverFleet, placeHandoverApp } from '../framework/handover-fleet.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const [PRIMARY, NEXT, LAST] = [0, 1, 2];
const THREE = [PRIMARY, NEXT, LAST];
const SPAWNER_BEFORE_PASS = 'spawner:beforePass';

describe('a standby that cannot run the whole app', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let app;
  let mark;
  const client = (i) => env.clients[i];
  const leave = async (i) => {
    const afterId = client(i).getLastEventId();
    const { zelidauth } = await authenticate(client(i).url, fluxTeamKey());
    await client(i).removeAppLocally(app.appName, zelidauth);
    await waitForAppRemoved(client(i), app.appName, 180000, { afterId });
  };
  const chosen = (i) => client(i).getEventBuffer().filter((e) => e.event === 'reconciler:desiredChanged'
    && e.id > mark && e.data.identifier === app.identifier && e.data.state === 'running');

  before(async function () {
    this.timeout(1500000);
    env = await createHandoverFleet({ hookCtx: this, env: { nodes: 4 } });
    await bootHandoverFleet(env);
    app = await placeHandoverApp(env, `e2enext${Date.now()}`, ['game'], { unsynced: ['cache'], holders: THREE });
    await Promise.all(env.clients.map((c) => c.holdCheckpoint(SPAWNER_BEFORE_PASS)));
    mark = client(NEXT).getLastEventId();
    await app.loseVolume(NEXT, 'cache');
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('leaves the app to the holder after it once the primary has gone', async function () {
    this.timeout(900000);
    await leave(PRIMARY);
    await app.waitForRunsAll(LAST, 600000);
    expect(chosen(NEXT), 'the standby that cannot run all of it was chosen').to.deep.equal([]);
    expect(await app.read(LAST, 'game', 'game.txt')).to.equal('game');
  });

  it('the holder that took over stays the primary when it cannot run all of it either', async function () {
    this.timeout(600000);
    const from = client(LAST).getLastEventId();
    await app.loseVolume(LAST, 'cache');
    await app.waitForStayed(LAST, from, async () => {
      expect(await app.runningOn(LAST), 'the app runs on').to.deep.equal(['game']);
    });
  });

  it('takes the app over with what it can run once no other holder is left', async function () {
    this.timeout(900000);
    await leave(LAST);
    await app.waitForRunsAll(NEXT, 600000);
    expect(await app.read(NEXT, 'game', 'game.txt')).to.equal('game');
  });
});
