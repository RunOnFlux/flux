// weight: heavy
/*
 * An app's holders are counted by what each node signed, and an announcement
 * made at an address before the node the list shows there became active is not
 * counted for that node.
 *
 * One operator signs for many nodes with one key. Node 2 dies without a word
 * (FluxOS killed, no SIGTERM) and the chain then lists another node of its
 * operator at its address: the same key, a collateral of its own, active since
 * now. Node 2's announcement of the app still stands; the location TTL is
 * raised so it outlives the fixture. Read as the new node's, it would count a
 * holder the app does not have.
 *
 * Three nodes hold one app wanting three. Node 1 is a cumulus node with 25 GB
 * left for apps; the owner's update asks for 30 GB, so node 1 has outgrown the
 * app and hands it back only while the app is at its count. Counting the dead
 * node's announcement for the new node, it reads three holders and may leave;
 * counting what was signed by the nodes that hold the app, it reads two, below
 * the count, and stays. Once the new node starts FluxOS at that address and
 * announces the app, it is counted.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, waitForInstanceCount } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { driveUntil, listAnotherNodeAt, stopTicker } from '../framework/daemon-control.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import {
  PASS_PERIOD_BLOCKS, PASS_MS, RESIDENTIAL_PACING, seedApp,
} from '../framework/residential-fleet.js';
import { turnHoldersOf } from '../framework/handback-turns.js';
import { allowFromNow } from '../framework/time-budget.js';
import { waitFor, waitForNetworkState } from '../framework/wait.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
// zero-based
const FITS = 0;
const OUTGROWN = 1;
const REPLACED = 2;
// a cumulus node with 25 GB left for apps
const ROOM_FOR_25_GB = { lockedSystemResources: { hdd: 0, extrahdd: 203 } };
// Every announcement stands for 30 minutes, longer than the fixture takes.
const LOCATION_TTL_S = 30 * 60;

describe('2012: an announcement older than the node at its address is not its', function () {
  let env;
  const appName = `e2eaddrreuse${Date.now()}`;
  let replacedIp;
  let newNode;
  let afterUpdate;

  const eventsOf = (name, afterId) => env.clients[OUTGROWN].getEventBuffer()
    .filter((e) => e.event === name && e.id > afterId && e.data.appName === appName);
  const collateralOf = (index) => turnHoldersOf([index + 1], env)[0].collateral;
  const standingAt = async (ip) => (await dbClient(OUTGROWN + 1).appStateEvents({ type: 'apprunning', expireAt: { $gt: new Date() } }))
    .filter((e) => String(e.ip).split(':')[0] === ip && (e.data?.apps ?? []).some((app) => app.name === appName));

  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      tickerAutostart: false,
      nodeTiers: { [FITS + 1]: 'NIMBUS', [REPLACED + 1]: 'NIMBUS' },
      nodeConfigOverrides: { [OUTGROWN]: ROOM_FOR_25_GB },
      configOverrides: {
        fluxapps: {
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: RESIDENTIAL_PACING.handbackTurnMs,
          locationTtlS: LOCATION_TTL_S,
        },
      },
    });
    replacedIp = env.clients[REPLACED].ip;
    await bootAndPeer(env);

    const app = await seedApp(env, appName, { instances: NODES });
    await waitForInstanceCount(env, appName, NODES, { timeout: 300000 });
    await waitFor(async () => (await standingAt(replacedIp)).length > 0, {
      timeout: 120000, interval: 2000, label: `node ${OUTGROWN} holds node ${REPLACED}'s announcement of the app`,
    });

    await crashFluxos(env.clients[REPLACED].container, { hold: true });
    const beforeListing = env.clients[OUTGROWN].getLastEventId();
    newNode = await listAnotherNodeAt(REPLACED + 1);
    // The second refresh after the change began after the first had finished: it read the new list.
    const refreshed = await waitForNetworkState(env.clients[OUTGROWN], () => true, 120000, { afterId: beforeListing });
    await waitForNetworkState(env.clients[OUTGROWN], () => true, 120000, { afterId: refreshed.id });
    expect((await standingAt(replacedIp)).length, `fixture: node ${REPLACED}'s announcement still stands on node ${OUTGROWN}`)
      .to.be.greaterThan(0);

    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose[0].hdd = 30;
    });
    await deliverApp(env, updated, [FITS, OUTGROWN]);
    afterUpdate = env.clients[OUTGROWN].getLastEventId();
    await stopTicker();
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('counts the two holders, not the dead node\'s announcement for the node now at its address, and stays', async function () {
    allowFromNow(this, (4 * PASS_MS) + 60000);
    await driveUntil(
      env.clients[OUTGROWN],
      async () => eventsOf('giveUp:considered', afterUpdate).some((e) => e.data.reason === 'OUTGROWN'),
      { timeoutMs: 4 * PASS_MS, label: `node ${OUTGROWN} judges ${appName} after the update` },
    );
    const [judged] = eventsOf('giveUp:turn', afterUpdate);
    expect([...judged.data.holders].sort(), `node ${OUTGROWN} counted`).to.deep.equal([FITS, OUTGROWN].map(collateralOf).sort());
    const decisions = eventsOf('giveUp:considered', afterUpdate).filter((e) => e.data.reason === 'OUTGROWN');
    expect(decisions.map((e) => [e.data.giveUp, e.data.code]), `node ${OUTGROWN} decided`)
      .to.deep.equal(decisions.map(() => [false, 'BELOW_INSTANCE_COUNT']));
    expect((await standingAt(replacedIp)).length, `node ${REPLACED}'s announcement stood while node ${OUTGROWN} judged`)
      .to.be.greaterThan(0);
  });

  it('counts the node at that address once it announces the app there', async function () {
    allowFromNow(this, 300000 + (6 * PASS_MS));
    const mark = env.clients[OUTGROWN].getLastEventId();
    await releaseFluxos(env.clients[REPLACED].container);
    await driveUntil(
      env.clients[OUTGROWN],
      async () => eventsOf('giveUp:turn', mark).some((e) => e.data.holders.includes(newNode)),
      { timeoutMs: 300000 + (4 * PASS_MS), label: `node ${OUTGROWN} counts the new node at node ${REPLACED}'s address` },
    );
    const judged = eventsOf('giveUp:turn', mark).find((e) => e.data.holders.includes(newNode));
    expect([...judged.data.holders].sort(), `node ${OUTGROWN} counted`)
      .to.deep.equal([collateralOf(FITS), collateralOf(OUTGROWN), newNode].sort());
  });
});
