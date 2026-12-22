// weight: heavy
/*
 * A specification a node found it cannot run, whose image is then republished
 * with a build for the node, is no longer one the node hands back.
 *
 * Three nodes hold one app, nodes 1 to 3: node 0 has no room for it. Every give-up
 * pass is held at its start. The
 * owner's update adds a component, extra, whose tag is moved to an s390x image
 * once the update is delivered: each holder's update pass declines the update
 * and finds the registered specification is one it cannot run. extra's tag is
 * then moved back to an amd64 image, and each holder, asking again, checks every
 * image, finds them runnable and is ready to switch (update:ready). Switches are
 * held at update:afterTeardown, before the app's new row is written: the first
 * holder whose group's slot comes is held there, down, and the others wait for it.
 * The give-up passes are released there: the specification is still the registered
 * one and every node still runs the one before it, so a holder that still counted
 * it unrunnable would report the app UNSUITED and hand it back in its turn.
 * Released, the update installs extra on every holder, a group at a time.
 *
 * A drive is budgeted by the product's rule for three holders and a declined update
 * (updateBlocks).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, waitForInstanceCount } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getAppContainerId } from '../framework/container.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { updateBlocks } from '../framework/update-rollout.js';
import { dbClient } from '../framework/db-client.js';
import { GIVE_UP_PERIOD_BLOCKS, PASS_PERIOD_BLOCKS, RESIDENTIAL_PACING, seedApp } from '../framework/residential-fleet.js';
import { allowFromNow } from '../framework/time-budget.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 4;
const GIVEUP_BEFORE_PASS = 'giveUp:beforePass';
const UPDATE_AFTER_TEARDOWN = 'update:afterTeardown';
// The app's holders, off node 0, which has no room for it (NO_ROOM).
const HOLDERS = [1, 2, 3];
const NO_ROOM = { lockedSystemResources: { hdd: 0, extrahdd: 228 } };
// a declined update asked again, then each of the holders' groups in its slot
const UPDATE_BLOCKS = updateBlocks({ holders: HOLDERS.length, declined: true });
// two give-up passes
const GIVEUP_PASS_BLOCKS = 2 * GIVE_UP_PERIOD_BLOCKS;

describe('2029: an update whose image is fixed is not handed back as one the node cannot run', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2earchfixed${stamp}`;
  const extraRepo = `${appName}x`;
  let updated;
  let afterUpdate;

  const client = (index) => env.clients[index];
  const eventsOf = (index, name, predicate, afterId) => client(index).getEventBuffer()
    .filter((e) => e.id > afterId && e.event === name && predicate(e.data));
  const declinedUnrunnable = (index) => eventsOf(index, 'app:updateDeclined',
    (d) => d.name === appName && d.hash === updated.hash && d.unrunnable === true, afterUpdate[index]).length > 0;
  const readyToSwitch = (index, afterId) => eventsOf(index, 'update:ready',
    (d) => d.name === appName && d.hash === updated.hash, afterId).length > 0;

  before(async function () {
    this.timeout(1500000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      tickerAutostart: false,
      nodeTiers: { 1: 'CUMULUS' },
      nodeConfigOverrides: { 0: NO_ROOM },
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
    await bootAndPeer(env);

    const app = await seedApp(env, appName, { instances: HOLDERS.length });
    await waitForInstanceCount(env, appName, HOLDERS.length, { timeout: 300000 });
    const holding = await Promise.all(env.clients.map(async (c, i) => Boolean(await dbClient(i + 1).localApp(appName))));
    expect(holding, 'fixture: the app is on nodes 1 to 3 and not on node 0').to.deep.equal(env.clients.map((c, i) => HOLDERS.includes(i)));

    await Promise.all(HOLDERS.map((i) => client(i).holdCheckpoint(GIVEUP_BEFORE_PASS)));
    await pushImage(extraRepo, 'v1');
    updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose.push({
        ...spec.compose[0],
        name: 'extra',
        description: 'a component whose image is published for this node only once fixed',
        repotag: `${REGISTRY_REPO_HOST}/${extraRepo}:v1`,
        containerPorts: [],
      });
    });
    await deliverApp(env, updated, HOLDERS);
    afterUpdate = env.clients.map((each) => each.getLastEventId());
    await pushImage(extraRepo, 'v1', 'another architecture', { architecture: 's390x' });
    await stopTicker();
    await driveUntil(HOLDERS.map(client), async () => HOLDERS.every(declinedUnrunnable), {
      blocks: UPDATE_BLOCKS, label: 'every holder declines the update as one it cannot run',
    });

    // The image is fixed: every holder, asking again, finds it runnable and is ready
    // to switch, and every switch is held before it writes the new row.
    await Promise.all(HOLDERS.map((i) => client(i).holdCheckpoint(UPDATE_AFTER_TEARDOWN, appName)));
    const beforeRecheck = env.clients.map((each) => each.getLastEventId());
    await pushImage(extraRepo, 'v1', 'fixed');
    await driveUntil(HOLDERS.map(client), async () => HOLDERS.every((i) => readyToSwitch(i, beforeRecheck[i])), {
      blocks: UPDATE_BLOCKS, label: 'every holder checks the fixed image and is ready to switch',
    });
    // eslint-disable-next-line no-restricted-syntax
    for (const index of HOLDERS) {
      // eslint-disable-next-line no-await-in-loop
      expect((await dbClient(index + 1).localApp(appName))?.hash, `fixture: node ${index} wrote the new row`).to.equal(app.hash);
    }
  });

  afterTeardown(async function () {
    await Promise.all((env?.clients ?? []).map((each) => each?.releaseAllCheckpoints().catch(() => {})));
    await env?.teardown();
  });

  it('no holder counts the app as one it cannot run once it has found the image runnable', async function () {
    allowFromNow(this, 600000);
    const released = env.clients.map((each) => each.getLastEventId());
    await Promise.all(HOLDERS.map((i) => client(i).releaseCheckpoint(GIVEUP_BEFORE_PASS)));
    const firstDecision = (index) => eventsOf(index, 'giveUp:considered', (d) => d.appName === appName, released[index])[0];
    await driveUntil(HOLDERS.map(client), async () => HOLDERS.every(firstDecision), {
      blocks: GIVEUP_PASS_BLOCKS, label: 'every holder\'s give-up pass decides on the app',
    });
    // eslint-disable-next-line no-restricted-syntax
    for (const index of HOLDERS) {
      const decision = firstDecision(index).data;
      expect(decision.reason, `node ${index} still counts the app as one it cannot run: ${JSON.stringify(decision)}`).to.not.equal('UNSUITED');
      expect(decision.giveUp, `node ${index} gave the app up`).to.equal(false);
    }
  });

  it('every holder then installs the component it found runnable', async function () {
    allowFromNow(this, 600000);
    await Promise.all(HOLDERS.map((i) => client(i).releaseCheckpoint(UPDATE_AFTER_TEARDOWN, appName)));
    await driveUntil(HOLDERS.map(client), async () => {
      const done = await Promise.all(HOLDERS.map(async (i) => (await dbClient(i + 1).localApp(appName))?.hash === updated.hash
        && Boolean(await getAppContainerId(client(i).container, appName, 'extra'))));
      return done.every(Boolean);
    }, { blocks: UPDATE_BLOCKS, label: 'every holder writes the new row and runs extra' });
  });
});
