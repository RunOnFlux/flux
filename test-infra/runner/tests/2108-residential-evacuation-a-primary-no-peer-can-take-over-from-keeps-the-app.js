// weight: heavy
/*
 * Residential evacuation: a primary whose app no peer holds keeps the app, running.
 *
 * Node 1, FDM's primary of a fresh g: app, drains. With no peer holding the folder
 * the gate refuses before anything is stopped (NO_SYNCED_PEER), turn after turn,
 * and the component runs on. While it drains it carries the app's leaving mark, so
 * no copy counts it as staying; once it stops draining the mark ends.
 *
 * A fleet of its own, so the app stays on node 1 beside nothing else. On the
 * harness clock: each turn is reached by moving the clock to it.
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
  TURN_BLOCKS, retireSeededApps, expectHoldsOnly, driveOwnedTurns,
} from '../framework/residential-fleet.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('2108: residential evacuation, a primary no peer can take over from', function () {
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

  // Node TARGET, the elected primary of a fresh g: app, running it, then draining.
  async function placeAndDrain(appName) {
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
    return folder;
  }

  it('stops nothing and keeps the app running while no peer holds its folder', async function () {
    this.timeout(900000);
    const client = env.clients[TARGET - 1];
    const folder = await placeAndDrain('keptapp');
    await setNoPeerData({ folder });
    const anchor = client.getLastEventId();
    const after = (name, pred) => client.getEventBuffer().filter((e) => e.id > anchor && e.event === name && pred(e.data ?? {}));
    const refusals = () => after('giveUp:safety', (d) => d.appName === 'keptapp' && d.code === 'NO_SYNCED_PEER');

    await driveOwnedTurns(env, [TARGET], async () => refusals().length >= 2, { turns: 3, label: 'node 1 refused keptapp on two passes of its turns' });
    await startTicker();

    expect(after('giveUp:attempt', (d) => d.appName === 'keptapp'), 'an attempt stopped the component').to.deep.equal([]);
    expect(after('reconciler:desiredChanged', (d) => d.identifier === 'keptapp_keptapp' && d.state === 'stopped'),
      'the component was stopped').to.deep.equal([]);
    expect(await runningComponents(env, TARGET)).to.include(folder);
    expect((await client.installedApps()).data.map((a) => a.name)).to.include('keptapp');
    expect(await dbClient(TARGET).leaving('keptapp'), 'it carries the leaving mark while it drains').to.include({ reason: 'EVACUATION' });
  });

  it('ends its leaving mark once the node stops evacuating, and keeps the app', async function () {
    this.timeout(900000);
    const client = env.clients[TARGET - 1];
    await setSystemSecure(subnet.nodeIp(TARGET), true);
    const anchor = client.getLastEventId();
    const cleared = () => client.getEventBuffer().find((e) => e.id > anchor && e.event === 'giveUp:leavingCleared'
      && e.data?.appName === 'keptapp');

    // On the next pass, whoever owns the turn.
    await driveUntil(client, async () => cleared() !== undefined, { blocks: TURN_BLOCKS, label: 'node 1 ends its leaving mark' });
    await startTicker();

    expect(await dbClient(TARGET).leaving('keptapp')).to.equal(null);
    expect((await client.installedApps()).data.map((a) => a.name)).to.include('keptapp');
  });
});
