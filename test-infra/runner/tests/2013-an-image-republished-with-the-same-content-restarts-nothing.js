/*
 * An image its registry publishes again with the same content restarts nothing,
 * and later checks find it current without a pull.
 *
 * The app runs one image from the harness registry, tagged v1 and pushed as a
 * single manifest. The tag is then pointed at an OCI index around that same
 * manifest: a new digest for the same image, which is what a registry holds after
 * an image is re-pushed under a fresh index. The node's image check sees a digest
 * it has never pulled; it pulls it with the app running, finds the container
 * already runs that image, and takes nothing down. From then the digest is one
 * docker knows for the running image, so every later check ends at the registry's
 * HEAD. The node removes the images nothing wants at every block (imageReapPeriod
 * 1), and keeps the one the tag names: the container runs it.
 *
 * Run on both image stores (E2E_DOCKER_STORE=classic and the default containerd):
 * on the classic store the image then carries two registry digests, on the
 * containerd store two image records share one platform manifest.
 *
 * The app is delivered to node 1 alone, so no other node's spawner takes it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage, republishImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  getAppContainerId, containerStartedAt, containerRunsImage, execInContainer,
} from '../framework/container.js';
import { waitFor, waitForImageUpdateChecked } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const MATCH_COUNTER = 'imageUpdate:imageMatch';
const UPDATE_OUTCOMES = ['imageUpdate:imageUnchanged', 'imageUpdate:redeployed', 'imageUpdate:redeployNotStarted', 'imageUpdate:redeployFailed'];

describe('an image republished with the same content restarts nothing', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2erepub${stamp}`;
  const repository = `${REGISTRY_REPO_HOST}/${appName}`;
  const containerName = `flux${appName}_${appName}`;
  const subject = () => env.clients[SUBJECT];
  let containerId;
  let startedAt;

  const matches = (decision) => subject().getDecisionCount(MATCH_COUNTER, containerName, decision);
  const published = (event, afterId) => subject().getEventBuffer().some((e) => e.id > afterId && e.event === event && e.data?.appName === appName);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, configOverrides: { fluxapps: { imageReapPeriod: 1 } } });
    await bootAndPeer(env);
    const pushed = await pushImage(appName, 'v1');

    await installOnNodes(env, await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'republished image',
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

    containerId = await getAppContainerId(subject().container, appName);
    startedAt = await containerStartedAt(subject().container, containerName);
    expect(containerId, 'fixture: the app has no container').to.be.a('string');
    expect(await containerRunsImage(subject().container, appName, appName, `${repository}@${pushed}`), 'fixture: the container does not run the pushed image').to.equal(true);
    // a whole check of the installed app that redeploys nothing, before anything moves
    const installed = subject().getLastEventId();
    await waitForImageUpdateChecked(subject(), 60000, { afterId: installed });
    const checking = subject().getLastEventId();
    const checked = await subject().waitForEvent('imageUpdate:checked', () => true, 60000, { afterId: checking });
    expect(checked.data.appsChecked, 'fixture: the image check did not cover the app').to.be.at.least(1);
    expect(checked.data.updatesTriggered, 'fixture: the image check redeployed before the republish').to.equal(0);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('takes nothing down when the tag moves to the same image under a new digest', async function () {
    this.timeout(300000);
    const mark = subject().getLastEventId();
    await republishImage(appName, 'v1');

    // a check skips an app another check is redeploying, so the wait is for the
    // check that acted on it: an outcome, or the container replaced
    await waitFor(async () => UPDATE_OUTCOMES.some((event) => published(event, mark))
      || await getAppContainerId(subject().container, appName) !== containerId, {
      timeout: 180000, interval: 1000, label: 'a check to act on the republished image',
    });

    expect(await getAppContainerId(subject().container, appName), 'the container was replaced').to.equal(containerId);
    expect(await containerStartedAt(subject().container, containerName), 'the container was restarted').to.equal(startedAt);
    expect(published('imageUpdate:imageUnchanged', mark), 'the check did not find the image unchanged').to.equal(true);
  });

  it('keeps the image the tag names through a pass that removes the images nothing wants', async function () {
    this.timeout(180000);
    const mark = subject().getLastEventId();
    const pass = await subject().waitForEvent('images:reaped', (d) => d.cause === 'pass', 120000, { afterId: mark });
    const tagged = await execInContainer(subject().container, `docker image inspect --format '{{.Id}}' ${repository}:v1`);
    expect(tagged.exitCode, 'a pass removed the image the tag names').to.equal(0);
    const offered = pass.data.images.find((image) => image.id === tagged.stdout.trim());
    expect(offered?.outcome, 'the pass did not keep the image the tag names as one the container runs').to.equal('inUse');
  });

  it('finds the image current at later checks without pulling it again', async function () {
    this.timeout(180000);
    const mark = subject().getLastEventId();
    const sameBefore = await matches('same');
    const absentBefore = await matches('absent');
    const differentBefore = await matches('different');

    // two whole checks after this point
    await waitForImageUpdateChecked(subject(), 60000, { afterId: mark });
    const second = subject().getLastEventId();
    await waitForImageUpdateChecked(subject(), 60000, { afterId: second });

    expect(await getAppContainerId(subject().container, appName), 'the container was replaced').to.equal(containerId);
    expect(UPDATE_OUTCOMES.filter((event) => published(event, mark)), 'a later check updated the app').to.deep.equal([]);
    expect(await matches('same'), 'the checks did not reach the app').to.be.at.least(sameBefore + 1);
    expect(await matches('absent'), 'a check found the republished digest missing from the node').to.equal(absentBefore);
    expect(await matches('different'), 'a check found the republished digest to be another image').to.equal(differentBefore);
  });
});
