// weight: heavy
/*
 * Residential evacuation of a g: app this node is the elected primary of.
 *
 * The primary writes the app's volume, so a draining primary stands down first:
 * on a pass of a turn it owns it stops the component and leaves the election
 * (STAND_DOWN_REQUIRED), and on a later pass of a turn it owns, the role gone
 * and a connected peer holding the folder in full, it hands the app back. While
 * no FDM can name the primary it refuses (ELECTION_UNKNOWN) and keeps the app.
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

describe('2107: residential evacuation, standing down as the elected primary', function () {
  let env;
  dumpLogsOnFailure(() => env);

  // the pass primaryapp's stand-down was judged on, for the test that follows it
  let stoodDownPass = null;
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

  it('stands down as the elected primary rather than handing the app back from under itself', async function () {
    this.timeout(900000);
    await returnToService(env, SECOND_TARGET);
    await returnToService(env, TARGET);
    await placeAsPrimary('primaryapp');
    await startDraining();

    const client = env.clients[TARGET - 1];
    const anchor = client.getLastEventId();
    const stoodDown = () => client.getEventBuffer().find((e) => e.id > anchor && e.event === 'giveUp:safety'
      && e.data?.appName === 'primaryapp' && e.data?.safe === false && e.data?.code === 'STAND_DOWN_REQUIRED');
    await driveOwnedTurns(env, [TARGET], async () => stoodDown() !== undefined, { label: 'node 1 stands down' });
    await startTicker();

    const verdict = stoodDown();
    const turn = turnBefore(verdict.id);
    expect(turn?.data?.owner, JSON.stringify(turn?.data)).to.equal(ownCollateral());
    expect(turn.data.previousTurn, 'stood down on the first pass of its turn').to.equal(turn.data.turn);
    stoodDownPass = turn.id;

    // The reconciler's desired state, with the reason it was set: the stand-down
    // caused the stop. Anchored on the verdict; the install stops the component
    // too, for a reason of its own.
    const desired = await client.waitForEvent(
      'reconciler:desiredChanged',
      (d) => d.identifier === 'primaryapp_primaryapp' && d.state === 'stopped',
      180000,
      { afterId: verdict.id },
    );
    expect(desired.data.reason, 'the component stopped for another reason').to.contain('standing down');
    await waitFor(async () => !(await runningComponents(env, TARGET)).includes('fluxprimaryapp_primaryapp'),
      { timeout: 180000, label: 'the g: component is stopped on the standing-down node' });
    // The reconciler takes a g: component's desired state from the controller, so
    // a stand-down the controller did not record is undone on the next sweep.
    await advanceBlocks(3);
    expect(await runningComponents(env, TARGET)).to.not.include('fluxprimaryapp_primaryapp');
  });

  it('hands the app back on a later pass of a turn it owns, and the app survives elsewhere', async function () {
    this.timeout(900000);
    expect(stoodDownPass, 'the test above did not stand down').to.not.equal(null);
    const client = env.clients[TARGET - 1];
    const removal = () => client.getEventBuffer().find((e) => e.event === 'app:removed' && e.data?.name === 'primaryapp');
    await driveOwnedTurns(env, [TARGET], async () => removal() !== undefined, { turns: 2, label: 'node 1 hands primaryapp back' });
    await startTicker();

    const turn = turnBefore(removal().id);
    expect(turn?.data?.owner, JSON.stringify(turn?.data)).to.equal(ownCollateral());
    expect(turn.id, 'removed on the pass it stood down on').to.be.above(stoodDownPass);
    expect(turn.data.previousTurn, 'removed on the first pass of its turn').to.equal(turn.data.turn);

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
      const installed = await client.get('/apps/installedapps');
      expect(installed.data.map((a) => a.name)).to.include('lockedapp');
    } finally {
      await endFdmOutage();
    }
  });
});
