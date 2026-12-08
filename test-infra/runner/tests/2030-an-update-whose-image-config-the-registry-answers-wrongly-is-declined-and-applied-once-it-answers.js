// weight: heavy
/*
 * An update whose image config the registry answers with something other than
 * the config is declined as a registry failure, not as one this node cannot run:
 * the app runs on as it is, the give-up pass never finds it unsuited, and the
 * update is applied once the registry answers.
 *
 * App on node 1 runs web from the registry under REGISTRY_FAULTS_HOST, which passes
 * every request to the fleet's registry. An update moves web to a new tag; once the
 * update is delivered, the registry answers every blob of the repository with 200
 * and `{}`, a body that reads as a config naming no architecture. The node's update
 * pass checks the image and declines the update; the give-up pass considers the app
 * and keeps it. The fault is then cleared and the next update pass applies the
 * update.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85), so
 * each drive is budgeted at three passes; the give-up pass runs every
 * PASS_PERIOD_BLOCKS. The image update check never runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_FAULTS_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getAppContainerId } from '../framework/container.js';
import { clearRegistryFaults, registryFaultState, setRegistryFault } from '../framework/external-http-control.js';
import { GIVE_UP_PERIOD_BLOCKS, PASS_PERIOD_BLOCKS, RESIDENTIAL_PACING } from '../framework/residential-fleet.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;
// two give-up passes
const GIVE_UP_PASS_BLOCKS = 2 * GIVE_UP_PERIOD_BLOCKS;

describe('2030: an update whose image config the registry answers wrongly is declined and applied once it answers', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2ebadconfig${Date.now()}`;
  const subject = () => env.clients[SUBJECT];
  const containerOf = () => getAppContainerId(subject().container, appName, 'web');
  const rowHash = async () => (await dbClient(SUBJECT + 1).localApp(appName))?.hash ?? null;
  const component = (tag) => ({
    name: 'web',
    description: 'web component',
    repotag: `${REGISTRY_FAULTS_HOST}/${appName}:${tag}`,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });
  const eventsAfter = (mark, name, predicate) => subject().getEventBuffer()
    .filter((e) => e.id > mark && e.event === name && predicate(e.data));

  let app;
  let updated;
  let web;
  let mark;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: {
        fluxapps: {
          imageUpdateInitialDelayMinMs: A_DAY_MS,
          imageUpdateInitialDelayMaxMs: A_DAY_MS + 1,
          // The give-up pass hangs off the last block of a burst; a cached height
          // refreshed at 1:1 with the block can keep the pass from landing.
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: RESIDENTIAL_PACING.handbackTurnMs,
        },
      },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    await pushImage(appName, 'v2', 'v2');
    app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('v1')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf()), {
      timeout: 180000, interval: 2000, label: 'web runs, pulled through the registry under REGISTRY_FAULTS_HOST',
    });
    web = await containerOf();
    await stopTicker();

    updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose = [component('v2')];
    });
    // Delivered while the registry answers: a node admits an update only once it has
    // checked its images.
    await deliverApp(env, updated, [SUBJECT]);
    await setRegistryFault(appName, { on: 'blobs', status: 200, body: '{}', contentType: 'application/octet-stream' });
    mark = subject().getLastEventId();
  });

  afterTeardown(async function () {
    await clearRegistryFaults().catch(() => {});
    await env?.teardown();
  });

  it('declines the update as a registry failure and keeps the app as it is', async function () {
    this.timeout(900000);
    await driveUntil(subject(), async () => eventsAfter(mark, 'app:updateDeclined', (d) => d.name === appName && d.hash === updated.hash).length > 0, {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update pass declines the update',
    });
    const faulted = (await registryFaultState()).requests
      .some((r) => r.faulted && r.path.startsWith(`/v2/${appName}/blobs/`));
    expect(faulted, 'fixture: the registry answered the new image\'s config with {}').to.equal(true);

    const [declined] = eventsAfter(mark, 'app:updateDeclined', (d) => d.name === appName && d.hash === updated.hash);
    expect(declined.data.unrunnable, `the node marked the update as one it cannot run: ${declined.data.reason}`).to.equal(false);

    const considered = subject().getLastEventId();
    await driveUntil(subject(), async () => eventsAfter(considered, 'giveUp:considered', (d) => d.appName === appName).length > 0, {
      blocks: GIVE_UP_PASS_BLOCKS, label: 'the give-up pass considers the app',
    });
    const unsuited = eventsAfter(mark, 'giveUp:considered', (d) => d.appName === appName && d.reason === 'UNSUITED');
    expect(unsuited.map((e) => e.data), 'the give-up pass found the app unsuited').to.deep.equal([]);
    expect(await rowHash(), 'the node took the update it declined').to.equal(app.hash);
    expect(await containerOf(), 'web was replaced').to.equal(web);
  });

  it('applies the update once the registry answers', async function () {
    this.timeout(900000);
    await clearRegistryFaults();
    await driveUntil(subject(), async () => (await rowHash()) === updated.hash && Boolean(await containerOf()), {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update pass applies the update',
    });
  });
});
