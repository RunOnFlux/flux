// weight: heavy
/*
 * A node that found it cannot run an app's registered specification hands the
 * app back only while the image's tag still names the build it found: a tag
 * republished since keeps the app on the node, and the update then installs it.
 *
 * Three nodes hold one app, and every give-up pass is held at its start. The
 * owner's update adds a component, extra, whose tag is moved to an s390x image
 * once the update is delivered: each holder declines the update and records the
 * specification as one it cannot run. Every step of the app's update is then held
 * before it reaches the app (reinstall:beforeUpdate), so no holder checks the image
 * again, and extra's tag is moved to an amd64 image. The give-up passes are
 * released: each holder, in its turn, finds the tag names another build, keeps the
 * app and forgets the finding. Released, the updates install extra.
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
import { dbClient } from '../framework/db-client.js';
import {
  PASS_PERIOD_BLOCKS, RESIDENTIAL_PACING, departureWaitMs, seedApp,
} from '../framework/residential-fleet.js';
import { allowFromNow } from '../framework/time-budget.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const GIVEUP_BEFORE_PASS = 'giveUp:beforePass';
const REINSTALL_BEFORE_UPDATE = 'reinstall:beforeUpdate';
const HOLDERS = [0, 1, 2];
// An update declined is asked again after 1, 2, 4 ... blocks; applied, it switches in its slot.
const UPDATE_PASS_BLOCKS = 40;
// Its next retry, then its half's slot, timed from the update's block.
const SWITCHED_MS = 300000;

describe('2035: an image republished before the hand-back keeps the app on the node', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2earchrepub${stamp}`;
  const extraRepo = `${appName}x`;
  let app;
  let updated;
  let afterUpdate;

  const client = (index) => env.clients[index];
  const eventsOf = (index, name, predicate, afterId = afterUpdate[index]) => client(index).getEventBuffer()
    .filter((e) => e.id > afterId && e.event === name && predicate(e.data));
  const declinedUnrunnable = (index) => eventsOf(index, 'app:updateDeclined',
    (d) => d.name === appName && d.hash === updated.hash && d.unrunnable === true).length > 0;
  const removed = (index) => eventsOf(index, 'app:removed', (d) => d.name === appName).length > 0;
  const imageChecked = (index) => eventsOf(index, 'giveUp:unrunnableImage', (d) => d.appName === appName)[0]?.data;

  before(async function () {
    this.timeout(1500000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      tickerAutostart: false,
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

    app = await seedApp(env, appName, { instances: NODES });
    await waitForInstanceCount(env, appName, NODES, { timeout: 300000 });

    await Promise.all(HOLDERS.map((i) => client(i).holdCheckpoint(GIVEUP_BEFORE_PASS)));
    await pushImage(extraRepo, 'v1');
    updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose.push({
        ...spec.compose[0],
        name: 'extra',
        description: 'a component whose tag is republished with a build for this node',
        repotag: `${REGISTRY_REPO_HOST}/${extraRepo}:v1`,
        containerPorts: [],
      });
    });
    await deliverApp(env, updated, HOLDERS);
    afterUpdate = env.clients.map((each) => each.getLastEventId());
    await pushImage(extraRepo, 'v1', 'another architecture', { architecture: 's390x' });
    await stopTicker();
    await driveUntil(HOLDERS.map(client), async () => HOLDERS.every(declinedUnrunnable), {
      blocks: UPDATE_PASS_BLOCKS, label: 'every holder declines the update as one it cannot run',
    });

    // No step of the update reaches the app again until the give-up passes have
    // decided, so the only check of the republished tag is the give-up pass's own.
    await Promise.all(HOLDERS.map((i) => client(i).holdCheckpoint(REINSTALL_BEFORE_UPDATE, appName)));
    await pushImage(extraRepo, 'v1', 'republished for this node');
  });

  afterTeardown(async function () {
    await Promise.all((env?.clients ?? []).map((each) => each?.releaseAllCheckpoints().catch(() => {})));
    await env?.teardown();
  });

  it('every holder keeps the app in its turn, finding the tag republished', async function () {
    const waitMs = Math.max(...HOLDERS.map((i) => departureWaitMs([i + 1], NODES)));
    allowFromNow(this, waitMs + 240000);
    await Promise.all(HOLDERS.map((i) => client(i).releaseCheckpoint(GIVEUP_BEFORE_PASS)));
    await driveUntil(HOLDERS.map(client), async () => HOLDERS.some(removed) || HOLDERS.every(imageChecked), {
      timeoutMs: waitMs, label: 'every holder decides on the app in its turn',
    });
    // eslint-disable-next-line no-restricted-syntax
    for (const index of HOLDERS) {
      expect(removed(index), `node ${index} handed back an app whose image was republished for it`).to.equal(false);
      expect(imageChecked(index).now, `node ${index} read the tag as ${JSON.stringify(imageChecked(index))}`).to.equal('republished');
      // eslint-disable-next-line no-await-in-loop
      expect((await dbClient(index + 1).localApp(appName))?.hash, `fixture: node ${index} took the update while held`).to.equal(app.hash);
    }
  });

  it('every holder then installs the component it found runnable', async function () {
    allowFromNow(this, 600000);
    await Promise.all(HOLDERS.map((i) => client(i).releaseCheckpoint(REINSTALL_BEFORE_UPDATE, appName)));
    await driveUntil(HOLDERS.map(client), async () => {
      const done = await Promise.all(HOLDERS.map(async (i) => (await dbClient(i + 1).localApp(appName))?.hash === updated.hash
        && Boolean(await getAppContainerId(client(i).container, appName, 'extra'))));
      return done.every(Boolean);
    }, { timeoutMs: SWITCHED_MS, label: 'every holder writes the new row and runs extra' });
  });
});
