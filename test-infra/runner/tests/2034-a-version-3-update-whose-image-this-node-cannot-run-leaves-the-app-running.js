// weight: heavy
/*
 * A version 3 app's update whose image has no build for this node's
 * architecture is declined before the app comes down, and the specification is
 * marked as one this node cannot run.
 *
 * App on node 1 is a version 3 app, one container from v1 of its repository. The
 * owner's update moves it to v2, which is moved to an s390x image once the update
 * is delivered (the node admits an update only once it has checked its images).
 * The update pass checks the image while the app runs, finds no build for amd64,
 * and declines the update: the container the app ran keeps running, and the row
 * keeps the specification it had.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * so the drive is budgeted at three passes. The image update check never runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableLegacyApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getLegacyAppContainerId, isAppContainerRunning } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;

describe('2034: a version 3 update whose image this node cannot run leaves the app running', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2ev3arch${Date.now()}`;
  const subject = () => env.clients[SUBJECT];
  const containerOf = () => getLegacyAppContainerId(subject().container, appName);
  const rowHash = async () => (await dbClient(SUBJECT + 1).localApp(appName))?.hash ?? null;

  let app;
  let updated;
  let container;
  let mark;

  const declinedUnrunnable = () => subject().getEventBuffer()
    .some((e) => e.id > mark && e.event === 'app:updateDeclined' && e.data.name === appName
      && e.data.hash === updated.hash && e.data.unrunnable === true);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    await pushImage(appName, 'v2', 'v2');
    app = await buildSeedableLegacyApp({ env, name: appName });
    expect(app.spec.version, 'fixture: the app is not a version 3 app').to.equal(3);
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf()), {
      timeout: 180000, interval: 2000, label: 'the version 3 app runs',
    });
    container = await containerOf();
    await stopTicker();

    updated = await buildSeedableUpdate(app, (spec) => {
      spec.repotag = `${REGISTRY_REPO_HOST}/${appName}:v2`;
    });
    await deliverApp(env, updated, [SUBJECT]);
    mark = subject().getLastEventId();
    await pushImage(appName, 'v2', 'another architecture', { architecture: 's390x' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('declines the update as one this node cannot run, before the app comes down', async function () {
    this.timeout(900000);
    await driveUntil(subject(), async () => declinedUnrunnable() || (await containerOf()) !== container, {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update pass acts on the update',
    });
    expect(await containerOf(), 'the app was taken down for an image this node cannot run').to.equal(container);
    expect(declinedUnrunnable(), 'the update was not declined as one this node cannot run').to.equal(true);
  });

  it('runs the app as it was', async function () {
    this.timeout(60000);
    expect(await isAppContainerRunning(subject().container, appName), 'the app is not running').to.equal(true);
    expect(await rowHash(), 'the node took the update it declined').to.equal(app.hash);
  });
});
