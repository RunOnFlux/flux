// weight: heavy
/*
 * Residential evacuation: a primary that stood down and cannot hand the app back
 * stands for election again.
 *
 * Node 1, FDM's primary of a fresh g: app, drains until it stands down. With no
 * peer holding the folder any more it cannot leave, and once a whole turn it owns
 * has passed since it stood down it is released (OWNED_TURN_PASSED). A node that
 * stops draining is released at once (NOT_LEAVING). Either way it keeps the app.
 *
 * A fleet of its own, so the stood-down app stays on node 1 beside nothing else.
 * On the harness clock: each turn is reached by moving the clock to it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { dbClient } from '../framework/db-client.js';
import {
  advanceBlocks, driveUntil, startTicker, stopTicker, setSystemSecure, clearSystemSecure,
} from '../framework/daemon-control.js';
import { waitFor } from '../framework/wait.js';
import { setNoPeerData, setPeerHasData, setSynced } from '../framework/syncthing-control.js';
import { electMaster } from '../framework/fdm-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import {
  subnet, TARGET, bootResidentialFleet, seedApp, returnToService, elapseSettleWindow, runningComponents,
  fleetNodes, TURN_BLOCKS, retireSeededApps, expectHoldsOnly, driveOwnedTurns,
} from '../framework/residential-fleet.js';
import { turnHoldersOf, ownsTurn } from '../framework/handback-turns.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('2108: residential evacuation, a stand-down that cannot finish', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await bootResidentialFleet(this, { nodes: 3, harnessClock: true });
  });

  afterTeardown(async function () {
    await clearSystemSecure().catch(() => {});
    await stopTicker().catch(() => {});
    if (env) await env.teardown();
  });

  // Node TARGET, the elected primary of a fresh g: app, drains until it stands down.
  async function standDown(appName) {
    const folder = `flux${appName}_${appName}`;
    await retireSeededApps(env);
    await returnToService(env, TARGET);
    await electMaster(appName, subnet.nodeIp(TARGET));
    await seedApp(env, appName, { instances: env.nodeCount, containerData: 'g:/appdata' });
    await setSynced({ folder });
    await setPeerHasData({ folder });
    await advanceBlocks(3);
    await waitFor(async () => (await dbClient(2).getAppLocations(appName)).length >= env.nodeCount,
      { timeout: 300000, label: `${appName} reaches its instance count across the fleet` });
    await expectHoldsOnly(env, TARGET, appName);
    await waitFor(async () => (await runningComponents(env, TARGET)).includes(folder),
      { timeout: 300000, label: 'the elected primary is running the g: component' });

    await setSystemSecure(subnet.nodeIp(TARGET), false);
    await waitFor(async () => (await dbClient(TARGET).residentialMarker()) !== null,
      { timeout: 120000, label: 'the settling window starts' });
    await elapseSettleWindow(TARGET);

    const client = env.clients[TARGET - 1];
    const anchor = client.getLastEventId();
    const stoodDown = () => client.getEventBuffer().find((e) => e.id > anchor && e.event === 'giveUp:standDown'
      && e.data?.appName === appName);
    await driveOwnedTurns(env, [TARGET], async () => stoodDown() !== undefined, { label: `node 1 stands down from ${appName}` });
    return { event: stoodDown(), folder };
  }

  it('stands for election again once it has owned a turn since without being able to leave', async function () {
    this.timeout(900000);
    const client = env.clients[TARGET - 1];
    const { event, folder } = await standDown('releaseapp');
    await setNoPeerData({ folder });
    const turnOf = (id) => client.getEventBuffer()
      .filter((e) => e.event === 'giveUp:turn' && e.data?.appName === 'releaseapp' && e.id < id).pop().data.turn;
    const stoodDownTurn = turnOf(event.id);
    const released = () => client.getEventBuffer().find((e) => e.id > event.id && e.event === 'giveUp:standDownReleased'
      && e.data?.identifier === 'releaseapp_releaseapp');

    await driveOwnedTurns(env, [TARGET], async () => released() !== undefined, { turns: 2, label: 'node 1 stands for election again' });
    await startTicker();

    expect(released().data.reason).to.equal('OWNED_TURN_PASSED');
    // Released in a turn after a whole one it owned: it had that turn to leave in.
    const owned = Array.from({ length: turnOf(released().id) - stoodDownTurn - 1 }, (_, i) => stoodDownTurn + 1 + i)
      .filter((turn) => ownsTurn(turnHoldersOf(fleetNodes(env)), turnHoldersOf([TARGET])[0], turn));
    expect(owned, 'released before it owned a whole turn').to.not.be.empty;
    const installed = await client.get('/apps/installedapps');
    expect(installed.data.map((a) => a.name)).to.include('releaseapp');
  });

  it('stands for election again once the node stops evacuating', async function () {
    this.timeout(900000);
    const client = env.clients[TARGET - 1];
    const { event } = await standDown('returnapp');
    await setSystemSecure(subnet.nodeIp(TARGET), true);
    const released = () => client.getEventBuffer().find((e) => e.id > event.id && e.event === 'giveUp:standDownReleased'
      && e.data?.identifier === 'returnapp_returnapp');

    // Released on the next pass, whoever owns the turn.
    await driveUntil(client, async () => released() !== undefined, { blocks: TURN_BLOCKS, label: 'node 1 stands for election again' });
    await startTicker();

    expect(released().data.reason).to.equal('NOT_LEAVING');
  });
});
