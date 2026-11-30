// weight: heavy
/*
 * Holders that sign with one key are counted as the nodes they are, and hand an
 * app whose update outgrows them back one at a time.
 *
 * One operator signs for many nodes with one key, so a holder is its collateral.
 * Three nodes hold one app wanting three. Node 1 is a nimbus; nodes 2 and 3 are
 * cumulus nodes on one signing key, each with 25 GB left for apps (240 GB disk,
 * 228 usable, 203 reserved). The owner's update asks for 30 GB of disk, which a
 * nimbus's 376 GB holds. A node's cpu and ram are the host's on every harness
 * node, so disk is what tells the tiers apart. Node 1 takes the update; nodes 2 and 3 keep the app at the
 * specification they run and give it up as OUTGROWN, each only in a turn it owns:
 * its key's turn, and on that key its collateral's. Counted by key, the app has
 * two holders and neither leaves; turned by key alone, nodes 2 and 3 own the same
 * turns and both leave in one.
 *
 * Once one has left the app is short of its count, and nothing can refill it:
 * node 1 already holds it and no other node can take it. The other cumulus node
 * keeps it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, waitForInstanceCount, installedInstanceIndices } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import {
  PASS_PERIOD_BLOCKS, PASS_MS, RESIDENTIAL_PACING, departureWaitMs, seedApp,
} from '../framework/residential-fleet.js';
import { turnHoldersOf } from '../framework/handback-turns.js';
import { allowFromNow } from '../framework/time-budget.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
// zero-based
const FITS = 0;
const OUTGROWN = [1, 2];
// a cumulus node with 25 GB left for apps
const ROOM_FOR_25_GB = { lockedSystemResources: { hdd: 0, extrahdd: 203 } };

describe('2011: holders on one key hand an outgrown app back one at a time', function () {
  let env;
  const appName = `e2eonekey${Date.now()}`;
  // each node's last event id once the update was stored
  let afterUpdate;
  let departed = null;
  let afterDeparture;

  const eventsOf = (index, name, predicate, afterId) => env.clients[index].getEventBuffer()
    .filter((e) => e.event === name && e.id > afterId && e.data.appName === appName && predicate(e.data));
  const gaveUp = (d) => d.reason === 'OUTGROWN' && d.giveUp === true;
  const collateralOf = (index) => turnHoldersOf([index + 1], env)[0].collateral;

  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      tickerAutostart: false,
      nodeTiers: { [FITS + 1]: 'NIMBUS' },
      sharedKeys: { [OUTGROWN[1] + 1]: OUTGROWN[0] + 1 },
      nodeConfigOverrides: Object.fromEntries(OUTGROWN.map((i) => [i, ROOM_FOR_25_GB])),
      configOverrides: {
        fluxapps: {
          // The give-up pass hangs off the last block of a burst; a cached height
          // refreshed at 1:1 with the block can keep the pass from landing.
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: RESIDENTIAL_PACING.handbackTurnMs,
        },
      },
    });
    const [first, second] = OUTGROWN.map((index) => turnHoldersOf([index + 1], env)[0]);
    expect(first.key, 'the outgrown nodes sign with one key').to.equal(second.key);
    expect(first.collateral, 'the outgrown nodes run on collaterals of their own').to.not.equal(second.collateral);
    await bootAndPeer(env);

    const app = await seedApp(env, appName, { instances: NODES });
    await waitForInstanceCount(env, appName, NODES, { timeout: 300000 });

    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose[0].hdd = 30;
    });
    await deliverApp(env, updated, [...Array(NODES).keys()]);
    afterUpdate = env.clients.map((client) => client.getLastEventId());
    await stopTicker();
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('each outgrown node counts all three holders, the two on one key apart', async function () {
    allowFromNow(this, (4 * PASS_MS) + 60000);
    await driveUntil(
      OUTGROWN.map((i) => env.clients[i]),
      async () => OUTGROWN.every((i) => eventsOf(i, 'giveUp:turn', () => true, afterUpdate[i]).length > 0),
      { timeoutMs: 4 * PASS_MS, label: 'each outgrown node judges a turn after the update' },
    );
    const holders = [...Array(NODES).keys()].map(collateralOf).sort();
    OUTGROWN.forEach((i) => {
      const [judged] = eventsOf(i, 'giveUp:turn', () => true, afterUpdate[i]);
      expect([...judged.data.holders].sort(), `node ${i} counted`).to.deep.equal(holders);
    });
  });

  it('one outgrown node gives the app up as OUTGROWN, in a turn it owns', async function () {
    const waitMs = departureWaitMs(OUTGROWN.map((i) => i + 1), NODES, env);
    allowFromNow(this, waitMs + 240000);
    await driveUntil(
      OUTGROWN.map((i) => env.clients[i]),
      async () => {
        departed = OUTGROWN.find((i) => eventsOf(i, 'giveUp:considered', gaveUp, afterUpdate[i]).length > 0) ?? null;
        return departed !== null;
      },
      { timeoutMs: waitMs, label: `an outgrown node gives ${appName} up` },
    );
    const [decision] = eventsOf(departed, 'giveUp:considered', gaveUp, afterUpdate[departed]);
    const judged = eventsOf(departed, 'giveUp:turn', () => true, afterUpdate[departed])
      .filter((e) => e.id < decision.id).pop();
    expect(judged.data.owner, 'the turn it left in').to.equal(collateralOf(departed));
    await driveUntil(
      env.clients[FITS],
      async () => !(await installedInstanceIndices(env, appName)).includes(departed),
      { timeoutMs: 120000, label: `node ${departed} no longer holds ${appName}` },
    );
    afterDeparture = env.clients.map((client) => client.getLastEventId());
  });

  it('the other outgrown node keeps the app while it is short of its count', async function () {
    allowFromNow(this, (4 * PASS_MS) + 60000);
    const stayed = OUTGROWN.find((i) => i !== departed);
    await driveUntil(
      env.clients[stayed],
      async () => eventsOf(stayed, 'giveUp:considered', (d) => d.reason === 'OUTGROWN', afterDeparture[stayed]).length >= 2,
      { timeoutMs: 4 * PASS_MS, label: `node ${stayed} judges ${appName} twice after the departure` },
    );
    const judged = eventsOf(stayed, 'giveUp:considered', (d) => d.reason === 'OUTGROWN', afterDeparture[stayed]);
    expect(judged.every((e) => e.data.giveUp === false && e.data.code === 'BELOW_INSTANCE_COUNT'), JSON.stringify(judged.map((e) => e.data)))
      .to.equal(true);
    expect(await installedInstanceIndices(env, appName)).to.include(stayed);
    // A decision the safety gate then refused still names a turn the node
    // believed it owned: two decisions are two owners of one turn.
    const decided = OUTGROWN.filter((i) => eventsOf(i, 'giveUp:considered', gaveUp, afterUpdate[i]).length > 0);
    expect(decided, 'the outgrown nodes that decided to give the app up').to.deep.equal([departed]);
  });
});
