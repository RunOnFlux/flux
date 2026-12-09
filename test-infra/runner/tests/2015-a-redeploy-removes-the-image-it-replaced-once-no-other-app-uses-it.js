// weight: medium
/*
 * A redeploy removes the image it replaced once no other app uses it, whichever
 * way it was asked for: an app's soft redeploy, its hard redeploy, and one
 * component's redeploy. An image a container still runs is kept by the node's own
 * check, without asking docker to remove it.
 *
 * Two apps on node 1 run one tag. First each kind of redeploy runs onto the image
 * the app already runs: the image is offered and kept as in use. Then the registry
 * moves the tag, and the apps are redeployed in turn: after the first, the image
 * it replaced still runs the other app and stays; after the second, nothing runs
 * it and it is gone. What the node decided for each image offered is its
 * images:reaped; docker refusing a removal is reported there as refused. The image
 * update check never runs (its first check is a day away) and the block ticker is
 * stopped once both apps run, so no other image removal runs in the suite.
 *
 * Run on both image stores (E2E_DOCKER_STORE=classic and the default containerd).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage, pushUpdatedImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer, containerRunsImage } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { stopTicker } from '../framework/daemon-control.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// what the redeploy's own removal is given to finish once its answer has ended
const REMOVAL_MS = 30000;

describe('a redeploy removes the image it replaced once no other app uses it', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const imageName = `e2erepl${stamp}`;
  const repository = `${REGISTRY_REPO_HOST}/${imageName}`;
  const appA = `e2erepla${stamp}`;
  const appB = `e2ereplb${stamp}`;
  const subject = () => env.clients[SUBJECT];
  const ownerAuth = async () => (await authenticate(subject().url, appOwnerKey())).zelidauth;

  const inNode = (command) => execInContainer(subject().container, command);
  const imageIdOf = async (appName) => (await inNode(`docker inspect --format '{{.Image}}' flux${appName}_${appName}`)).stdout.trim();
  const held = async (imageId) => (await inNode(`docker image inspect ${imageId} >/dev/null 2>&1; echo $?`)).stdout.trim() === '0';
  // the image is gone within REMOVAL_MS
  const leaves = async (imageId) => {
    try {
      await waitFor(async () => !await held(imageId), { timeout: REMOVAL_MS, interval: 1000, label: 'the image to leave the node' });
      return true;
    } catch {
      return false;
    }
  };
  const runs = (appName, digest) => containerRunsImage(subject().container, appName, appName, `${repository}@${digest}`);
  // what the node decided for the images a redeploy offered, once it has
  const offeredByRedeploy = async (mark) => (await subject().waitForEvent('images:reaped', (d) => d.cause === 'redeploy', 300000, { afterId: mark })).data;
  const outcomeOf = (reaped, imageId) => reaped.images.find((image) => image.id === imageId)?.outcome;
  const refusedSince = (mark) => subject().getEventBuffer()
    .filter((e) => e.id > mark && e.event === 'images:reaped')
    .flatMap((e) => e.data.images)
    .filter((image) => image.outcome === 'refused');

  const app = (name) => buildSeedableApp({
    env,
    name,
    instances: 1,
    compose: [{
      name,
      description: 'an app on a shared tag',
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
  });

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    const pushed = await pushImage(imageName, 'v1');
    await installOnNodes(env, await app(appA), [SUBJECT]);
    await installOnNodes(env, await app(appB), [SUBJECT]);
    await stopTicker();

    expect(await runs(appA, pushed), 'fixture: the first app does not run the pushed image').to.equal(true);
    expect(await runs(appB, pushed), 'fixture: the second app does not run the pushed image').to.equal(true);
    expect(await imageIdOf(appA), 'fixture: the apps run different images').to.equal(await imageIdOf(appB));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('a redeploy onto the image the app runs keeps it without asking docker to remove it', async function () {
    this.timeout(900000);
    const running = await imageIdOf(appA);
    const ontoTheSameImage = async (force) => {
      const kind = force ? 'hard' : 'soft';
      const mark = subject().getLastEventId();
      await subject().redeployApp(appA, await ownerAuth(), { force });
      const offered = await offeredByRedeploy(mark);
      expect(await imageIdOf(appA), `canary: the ${kind} redeploy moved the app to another image`).to.equal(running);
      expect(outcomeOf(offered, running), `canary: the ${kind} redeploy did not offer the image the app runs`).to.not.equal(undefined);
      expect(refusedSince(mark), `the ${kind} redeploy asked docker to remove an image a container runs`).to.deep.equal([]);
      expect(outcomeOf(offered, running), `the ${kind} redeploy did not keep the image the app runs as in use`).to.equal('inUse');
    };

    await ontoTheSameImage(false);
    await ontoTheSameImage(true);
    expect(await held(running), 'the image the app runs left the node').to.equal(true);
  });

  it('a soft redeploy keeps the image it replaced while another app runs it, and the second removes it', async function () {
    this.timeout(600000);
    const replaced = await imageIdOf(appA);
    const updated = await pushUpdatedImage(imageName, 'v1');

    let mark = subject().getLastEventId();
    await subject().redeployApp(appA, await ownerAuth(), { force: false });
    expect(await runs(appA, updated), 'canary: the first app was not redeployed onto the update').to.equal(true);
    expect(outcomeOf(await offeredByRedeploy(mark), replaced), 'the image another app runs was not kept as in use').to.equal('inUse');
    expect(await leaves(replaced), 'the image went while another app runs it').to.equal(false);

    mark = subject().getLastEventId();
    await subject().redeployApp(appB, await ownerAuth(), { force: false });
    expect(await runs(appB, updated), 'canary: the second app was not redeployed onto the update').to.equal(true);
    expect(outcomeOf(await offeredByRedeploy(mark), replaced), 'the image nothing runs was not removed').to.equal('removed');
    expect(await leaves(replaced), 'the image the redeploy replaced is still on the node').to.equal(true);
  });

  it('a hard redeploy and a component redeploy do the same', async function () {
    this.timeout(600000);
    const replaced = await imageIdOf(appA);
    const updated = await pushUpdatedImage(imageName, 'v1');

    await subject().redeployApp(appA, await ownerAuth(), { force: true });
    await waitFor(() => runs(appA, updated), { timeout: 300000, interval: 2000, label: 'the first app to run the update after its hard redeploy' });
    expect(await leaves(replaced), 'the image went while another app runs it').to.equal(false);

    const mark = subject().getLastEventId();
    await subject().redeployComponent(appB, appB, await ownerAuth(), { force: false });
    await subject().waitForEvent('app:componentRedeployed', (d) => d.name === appB, 300000, { afterId: mark });
    expect(await runs(appB, updated), 'canary: the component was not redeployed onto the update').to.equal(true);
    expect(await leaves(replaced), 'the image the component redeploy replaced is still on the node').to.equal(true);
  });
});
