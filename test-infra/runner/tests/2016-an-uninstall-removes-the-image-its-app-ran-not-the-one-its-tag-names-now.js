// weight: medium
/*
 * An uninstall removes the image its app ran, not the one its tag names now.
 *
 * App A runs a tag on node 1. The registry moves the tag, and app B is installed
 * on node 1 from it, so the node holds both images: the one A runs, which the tag
 * no longer names, and the one B runs, which it does. A is removed. The image A
 * ran is the one offered for removal, and it is gone; the image B runs stays, and
 * B still runs it. What the node decided for each image offered is its
 * images:reaped. The image update check never runs (its first check is a day
 * away), so nothing moves the first app onto the new image, and the block ticker
 * is stopped once both apps run, so no other image removal runs in the suite.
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
import { waitFor, waitForAppRemoved } from '../framework/wait.js';
import { stopTicker } from '../framework/daemon-control.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// what the uninstall's own removal is given to finish once the app is removed
const REMOVAL_MS = 30000;

describe('an uninstall removes the image its app ran', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const imageName = `e2eunin${stamp}`;
  const repository = `${REGISTRY_REPO_HOST}/${imageName}`;
  const appA = `e2eunina${stamp}`;
  const appB = `e2euninb${stamp}`;
  const subject = () => env.clients[SUBJECT];
  let moved;
  // the image the first app runs, by id
  let ran;

  const inNode = (command) => execInContainer(subject().container, command);
  const imageIdOf = async (appName) => (await inNode(`docker inspect --format '{{.Image}}' flux${appName}_${appName}`)).stdout.trim();
  const held = async (imageId) => (await inNode(`docker image inspect ${imageId} >/dev/null 2>&1; echo $?`)).stdout.trim() === '0';
  const runs = (appName, digest) => containerRunsImage(subject().container, appName, appName, `${repository}@${digest}`);

  const app = (name) => buildSeedableApp({
    env,
    name,
    instances: 1,
    compose: [{
      name,
      description: 'an app on a tag that moves',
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
    const first = await pushImage(imageName, 'v1');
    await installOnNodes(env, await app(appA), [SUBJECT]);
    // read while the tag names it: once the tag moves, docker on the containerd
    // store no longer finds the image by its registry digest
    expect(await runs(appA, first), 'fixture: the first app does not run the image it was installed from').to.equal(true);
    ran = await imageIdOf(appA);

    moved = await pushUpdatedImage(imageName, 'v1');
    await installOnNodes(env, await app(appB), [SUBJECT]);
    await stopTicker();

    expect(await imageIdOf(appA), 'fixture: the first app no longer runs the image it was installed from').to.equal(ran);
    expect(await runs(appB, moved), 'fixture: the second app does not run the image the tag names now').to.equal(true);
    expect(await imageIdOf(appB), 'fixture: the apps run one image').to.not.equal(ran);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('removes the image the app ran and keeps the one its tag names now, which another app runs', async function () {
    this.timeout(600000);
    const named = await imageIdOf(appB);
    const teamAuth = (await authenticate(subject().url, fluxTeamKey())).zelidauth;

    expect(await imageIdOf(appA), 'canary: the first app no longer runs the image it was installed from').to.equal(ran);
    const mark = subject().getLastEventId();
    await subject().removeAppLocally(appA, teamAuth);
    await waitForAppRemoved(subject(), appA, 180000, { afterId: mark });

    let gone = true;
    await waitFor(async () => !await held(ran), { timeout: REMOVAL_MS, interval: 1000, label: 'the image the app ran to leave the node' })
      .catch(() => { gone = false; });
    expect(gone, 'the image the removed app ran is still on the node').to.equal(true);
    expect(await held(named), 'the image another app runs was removed').to.equal(true);
    expect(await runs(appB, moved), 'the other app no longer runs the image the tag names').to.equal(true);

    const offered = (await subject().waitForEvent('images:reaped', (d) => d.cause === 'uninstall', 60000, { afterId: mark })).data;
    expect(offered.images, 'the uninstall did not offer exactly the image the app ran')
      .to.deep.equal([{ id: ran, outcome: 'removed' }]);
  });
});
