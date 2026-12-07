// weight: heavy
/*
 * Residential evacuation: only one holder gives an app up at a time.
 *
 * Nodes 1 and 3 are published residential and both lose attestation, so both
 * drain the app every node holds. A departure takes the app below its instance
 * count, and the other draining holder refuses on a turn it owns while the app is
 * short (BELOW_INSTANCE_COUNT), before the pass asks whether its data is safe
 * elsewhere.
 *
 * On the harness clock: each turn is reached by moving the clock to it
 * (driveOwnedTurns), so the case runs the same passes whichever turns the nodes
 * draw.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { dbClient } from '../framework/db-client.js';
import { advanceBlocks, setSystemSecure, clearSystemSecure, stopTicker } from '../framework/daemon-control.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import {
  subnet, TARGET, SECOND_TARGET, bootResidentialFleet, seedApp, returnToService, elapseSettleWindow,
  expectHoldsOnly, driveOwnedTurns,
} from '../framework/residential-fleet.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const LEAVING = [TARGET, SECOND_TARGET];

describe('2109: residential evacuation, one holder at a time', function () {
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

  it('only one residential node gives up an app at a time', async function () {
    this.timeout(900000);
    await returnToService(env, TARGET);
    await seedApp(env, 'sharedapp', { instances: env.nodeCount });
    await advanceBlocks(3);
    await waitFor(async () => (await dbClient(2).getAppLocations('sharedapp')).length >= env.nodeCount,
      { timeout: 300000, label: 'sharedapp reaches its instance count across the fleet' });
    await Promise.all(LEAVING.map((node) => expectHoldsOnly(env, node, 'sharedapp')));

    await Promise.all(LEAVING.map((node) => setSystemSecure(subnet.nodeIp(node), false)));
    await Promise.all(LEAVING.map((node) => waitFor(
      async () => (await dbClient(node).residentialMarker()) !== null,
      { timeout: 120000, label: `node ${node} starts its settling window` },
    )));
    await Promise.all(LEAVING.map((node) => elapseSettleWindow(node)));

    const anchors = new Map(LEAVING.map((node) => [node, env.clients[node - 1].getLastEventId()]));
    const considered = (node, predicate) => env.clients[node - 1].getEventBuffer()
      .filter((e) => e.id > anchors.get(node) && e.event === 'giveUp:considered' && e.data?.appName === 'sharedapp' && predicate(e.data));
    const departed = () => LEAVING.filter((node) => considered(node, (d) => d.giveUp === true).length > 0);

    await driveOwnedTurns(env, LEAVING, async () => departed().length > 0, { label: 'a draining holder gives sharedapp up' });
    const [first] = departed();
    const other = LEAVING.find((node) => node !== first);
    const refused = () => considered(other, (d) => d.giveUp === false && d.code === 'BELOW_INSTANCE_COUNT');

    await driveOwnedTurns(env, [other], async () => refused().length > 0 || departed().length > 1, {
      label: `node ${other} judges sharedapp on a turn it owns`,
    });

    expect(departed(), 'both holders handed the same app back').to.deep.equal([first]);
    const [verdict] = refused();
    expect(verdict.data.detail).to.contain('below its instance count');
  });
});
