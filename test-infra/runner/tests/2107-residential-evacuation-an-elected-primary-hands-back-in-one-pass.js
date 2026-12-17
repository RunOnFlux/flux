// weight: heavy
/*
 * Residential evacuation of a g: app this node is the elected primary of.
 *
 * The primary writes the app's volume, so a draining primary stops it first: on a
 * pass of a turn it owns it holds the component stopped (STAND_DOWN_REQUIRED),
 * scans the folder, waits for a connected peer to hold it in full, and hands the
 * app back on that same pass. While no FDM can name the primary it refuses
 * (ELECTION_UNKNOWN) and keeps the app.
 *
 * A fleet of its own: the node drains one app per departure interval, and here it
 * holds only the app under test. On the harness clock: each turn is reached by
 * moving the clock to it, and the election verdict goes stale by moving the clock
 * past PRIMARY_ELECTION_STALE_MS (ten masterSlaveIntervalMs).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { dbClient } from '../framework/db-client.js';
import {
  advanceBlocks, startTicker, stopTicker, setSystemSecure, clearSystemSecure,
} from '../framework/daemon-control.js';
import { waitFor } from '../framework/wait.js';
import { setPeerHasData, setSynced } from '../framework/syncthing-control.js';
import { electMaster, startFdmOutage, endFdmOutage } from '../framework/fdm-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { loadSharedConfig } from '../framework/coupled-knobs.js';
import { advanceHarnessClock } from '../framework/harness-clock.js';
import {
  subnet, TARGET, SECOND_TARGET, bootResidentialFleet, seedApp, returnToService, elapseSettleWindow,
  runningComponents, retireSeededApps, expectHoldsOnly, driveOwnedTurns,
} from '../framework/residential-fleet.js';
import { turnHoldersOf } from '../framework/handback-turns.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('2107: residential evacuation, an elected primary hands back in one pass', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const turnBefore = (beforeId) => env.clients[TARGET - 1].getEventBuffer()
    .filter((e) => e.event === 'giveUp:turn' && e.data?.appName === 'primaryapp' && e.id < beforeId)
    .pop();
  const ownCollateral = () => turnHoldersOf([TARGET])[0].collateral;

  // Node TARGET is FDM's primary of a fresh g: app, running its component, with a
  // peer holding the folder in full.
  async function placeAsPrimary(appName) {
    const folder = `flux${appName}_${appName}`;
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
  }

  async function startDraining() {
    await setSystemSecure(subnet.nodeIp(TARGET), false);
    await waitFor(async () => (await dbClient(TARGET).residentialMarker()) !== null,
      { timeout: 120000, label: 'the settling window starts' });
    await elapseSettleWindow(TARGET);
  }

  before(async function () {
    this.timeout(600000);
    env = await bootResidentialFleet(this, { nodes: 3, harnessClock: true });
  });

  afterTeardown(async function () {
    await clearSystemSecure().catch(() => {});
    await stopTicker().catch(() => {});
    if (env) await env.teardown();
  });

  it('stops its component, proves it held elsewhere and hands the app back in one pass of a turn it owns', async function () {
    this.timeout(900000);
    await returnToService(env, SECOND_TARGET);
    await returnToService(env, TARGET);
    await placeAsPrimary('primaryapp');
    await startDraining();

    const client = env.clients[TARGET - 1];
    const anchor = client.getLastEventId();
    const after = (name, pred = () => true) => client.getEventBuffer()
      .find((e) => e.id > anchor && e.event === name && pred(e.data ?? {}));
    const removal = () => after('app:removed', (d) => d.name === 'primaryapp');
    await driveOwnedTurns(env, [TARGET], async () => removal() !== undefined, { turns: 2, label: 'node 1 hands primaryapp back' });
    await startTicker();

    const standDown = after('giveUp:safety', (d) => d.appName === 'primaryapp' && d.code === 'STAND_DOWN_REQUIRED');
    const attempt = after('giveUp:attempt', (d) => d.appName === 'primaryapp');
    expect(standDown, 'the gate asked the primary to stop first').to.not.equal(undefined);

    // One pass: the turn the stop was judged on is the turn the removal was.
    const turnOfStop = turnBefore(standDown.id);
    const turnOfRemoval = turnBefore(removal().id);
    expect(turnOfStop?.data?.owner, JSON.stringify(turnOfStop?.data)).to.equal(ownCollateral());
    expect(turnOfRemoval.id, 'removed on the pass it stopped on').to.equal(turnOfStop.id);

    expect(attempt?.data?.components, 'the attempt stopped the g: component').to.include('primaryapp_primaryapp');
    expect(attempt.data.proven, 'its copy was proven held elsewhere').to.equal(true);
    expect(attempt.id).to.be.below(removal().id);

    // The hold kept the component stopped while the attempt ran.
    const held = await client.waitForEvent(
      'reconciler:desiredChanged',
      (d) => d.identifier === 'primaryapp_primaryapp' && d.state === 'stopped' && d.reason === 'leavingCopy',
      60000,
      { afterId: anchor },
    );
    expect(held.id).to.be.below(removal().id);

    await waitFor(async () => !(await dbClient(2).getAppLocations('primaryapp'))
      .map((l) => l.ip.split(':')[0]).includes(subnet.nodeIp(TARGET)), {
      timeout: 120000, label: 'the departure reaches the rest of the fleet',
    });
    expect((await dbClient(2).getAppLocations('primaryapp')).length).to.be.greaterThan(0);
  });

  it('will not hand back a g: app it is running while no FDM can name the primary', async function () {
    this.timeout(900000);
    await retireSeededApps(env);
    await returnToService(env, TARGET);
    await placeAsPrimary('lockedapp');

    // A refused connection, not an empty answer: an empty answer is FDM saying
    // nobody is primary, which the gate may act on.
    await startFdmOutage('refuse');
    try {
      // The verdict goes stale before the node drains: a draining node whose
      // verdict is still fresh stands down instead.
      const { masterSlaveIntervalMs } = loadSharedConfig().fluxapps;
      await advanceHarnessClock(Math.ceil((11 * masterSlaveIntervalMs) / 1000), { nodes: env.clients });
      await startDraining();

      const client = env.clients[TARGET - 1];
      const anchor = client.getLastEventId();
      const unknownRefusal = () => client.getEventBuffer().find((e) => e.id > anchor && e.event === 'giveUp:safety'
        && e.data?.appName === 'lockedapp' && e.data?.safe === false && e.data?.code === 'ELECTION_UNKNOWN');
      await driveOwnedTurns(env, [TARGET], async () => unknownRefusal() !== undefined, { label: 'node 1 refuses on an unknown election' });
      await startTicker();

      expect(unknownRefusal().data.detail).to.contain('cannot say who is primary');
      const installed = await client.installedApps();
      expect(installed.data.map((a) => a.name)).to.include('lockedapp');
    } finally {
      await endFdmOutage();
    }
  });
});
