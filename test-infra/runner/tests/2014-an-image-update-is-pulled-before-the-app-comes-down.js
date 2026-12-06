/*
 * An image update is pulled before the app comes down, and one the node cannot
 * have leaves the app running as it was.
 *
 * The app runs one image from the harness registry, tag v1. Pushing a new image
 * under v1 is an update: the node's image check redeploys the app onto it. The
 * redeploy's pull is held at the checkpoint before it starts, keyed by the app,
 * and the app's container must still be running there; released, the app comes
 * back on the new image.
 *
 * Then v1 is pointed at an image built for an architecture the node does not run,
 * which the node's image verification refuses. The redeploy stops at that
 * refusal, and the container the app ran before is still the one running.
 *
 * The app is delivered to node 1 alone, so no other node's spawner takes it.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage, pushUpdatedImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { getAppContainerId, isAppContainerRunning, containerRunsImage } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const BEFORE_PULL = 'install:beforePull';
const UPDATE_OUTCOMES = ['imageUpdate:imageUnchanged', 'imageUpdate:redeployed', 'imageUpdate:redeployNotStarted', 'imageUpdate:redeployFailed'];

describe('an image update is pulled before the app comes down', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2eimgpull${stamp}`;
  const repository = `${REGISTRY_REPO_HOST}/${appName}`;
  const subject = () => env.clients[SUBJECT];
  let updated;

  const published = (event, afterId) => subject().getEventBuffer().some((e) => e.id > afterId && e.event === event && e.data?.appName === appName);
  const outcome = (afterId) => UPDATE_OUTCOMES.some((event) => published(event, afterId));

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');

    await installOnNodes(env, await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'updated image',
        repotag: `${repository}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    }), [SUBJECT]);
    expect(await isAppContainerRunning(subject().container, appName), 'fixture: the app is not running').to.equal(true);
  });

  afterEach(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('pulls the update while the app\'s container still runs', async function () {
    this.timeout(300000);
    const before = await getAppContainerId(subject().container, appName);
    const mark = subject().getLastEventId();
    await subject().holdCheckpoint(BEFORE_PULL, appName);
    updated = await pushUpdatedImage(appName, 'v1');

    await subject().waitForEvent('checkpoint:held', (d) => d.name === BEFORE_PULL && d.key === appName, 180000, { afterId: mark });

    expect(await getAppContainerId(subject().container, appName), 'the container was taken down before the pull').to.equal(before);
    expect(await isAppContainerRunning(subject().container, appName), 'the container stopped before the pull').to.equal(true);
  });

  it('then runs the app on the update', async function () {
    this.timeout(300000);
    const mark = subject().getLastEventId();
    await subject().releaseCheckpoint(BEFORE_PULL);

    await waitFor(async () => outcome(mark), { timeout: 240000, interval: 1000, label: 'the held check to finish its redeploy' });

    expect(await containerRunsImage(subject().container, appName, appName, `${repository}@${updated}`), 'the app does not run the update').to.equal(true);
    expect(await isAppContainerRunning(subject().container, appName), 'the app is not running').to.equal(true);
    expect(published('imageUpdate:redeployed', mark), 'the check did not report the app redeployed').to.equal(true);
  });

  it('leaves the app running as it was when the update cannot be verified', async function () {
    this.timeout(300000);
    const before = await getAppContainerId(subject().container, appName);
    const mark = subject().getLastEventId();
    await pushImage(appName, 'v1', 'another architecture', { architecture: 's390x' });

    // a check skips an app another check is redeploying, so the wait is for the
    // check that acted on it: an outcome, or the container taken down
    await waitFor(async () => outcome(mark) || await getAppContainerId(subject().container, appName) !== before, {
      timeout: 240000, interval: 1000, label: 'a check to act on the update the node refuses',
    });

    expect(await getAppContainerId(subject().container, appName), 'the container was taken down for an image the node refused').to.equal(before);
    expect(await isAppContainerRunning(subject().container, appName), 'the app is not running').to.equal(true);
    expect(await containerRunsImage(subject().container, appName, appName, `${repository}@${updated}`), 'the app no longer runs the image it ran').to.equal(true);
    expect(published('imageUpdate:redeployNotStarted', mark), 'the check did not report the redeploy not started').to.equal(true);
  });
});
