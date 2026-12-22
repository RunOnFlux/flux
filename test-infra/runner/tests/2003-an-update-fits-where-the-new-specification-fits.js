// weight: heavy
/*
 * A node with room for an app's new specification takes the update, though it has no room
 * for the old and new specifications together.
 *
 * Before an update takes anything down the node checks it can hold the new specification
 * in place of the installed one. The app's row still holds the old specification then, so
 * a check that counted every installed row would count the app twice, and decline an
 * update the node can take.
 *
 * The node is sized so the difference decides it. A cumulus node's disk is 240 GB, 228
 * usable; reserving 203 of that for the system leaves 25 for apps. The app reserves 10 GB
 * plus the 2 GB filesystem minimum, and its update asks for 20, 22 with it: counted alone
 * it fits (22 of 25), counted beside the old row it does not (22 of 25 - 12). The update
 * grows the app's volume in place. An update the node cannot take at all is 2006.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { execInContainer, getAppContainerId } from '../framework/container.js';
import { volumeImage } from '../framework/volume-fixture.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { updateBlocks } from '../framework/update-rollout.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// The holder, in the middle of the ring: a cumulus node with 25 GB left for apps.
const HOLDER = 2;
const ROOM_FOR_ONE_COPY = { lockedSystemResources: { hdd: 0, extrahdd: 203 } };
const GIB = 1024 ** 3;
// The node is the app's only holder, and the update changes one component.
const UPDATE_BLOCKS = updateBlocks();

describe('an update is taken by a node with room for its new specification alone', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eredeproom${Date.now()}`;
  let holder;
  let app;
  let containerBefore;

  async function localSpec(client) {
    const res = await client.installedApps();
    if (res.status !== 'success') return null;
    return (res.data ?? []).find((a) => a.name === appName) ?? null;
  }
  const volumeBytes = async () => Number((await execInContainer(holder.container, `stat -c %s ${volumeImage(appName)}`)).stdout.trim());

  before(async function () {
    this.timeout(420000);

    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      nodeTiers: { [HOLDER + 1]: 'CUMULUS' },
      nodeConfigOverrides: { [HOLDER]: ROOM_FOR_ONE_COPY },
    });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];

    await pushImage(appName, 'v1');
    app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'redeploy room test container',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1,
        ram: 100,
        hdd: 10,
        repoauth: '',
      }],
    });

    await installOnNodes(env, app, [HOLDER]);
    await waitFor(async () => {
      containerBefore = await getAppContainerId(holder.container, appName, appName);
      return Boolean(containerBefore);
    }, { timeout: 180000, interval: 2000, label: 'the app is running before its spec changes' });
    expect(await volumeBytes(), 'fixture: the volume at the installed size').to.equal(10 * GIB);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('applies the update, growing the volume, and keeps the app', async function () {
    this.timeout(600000);

    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose[0].hdd = 20;
    });
    const mark = holder.getLastEventId();
    await deliverApp(env, updated, [HOLDER]);
    await stopTicker();

    // The update's answer: applied, or declined with the node's reason.
    const answer = () => holder.getEventBuffer().find((e) => e.id > mark && e.data?.name === appName
      && ((e.event === 'app:updated' && e.data.hash === updated.hash) || e.event === 'app:updateDeclined'));
    await driveUntil(holder, async () => Boolean(answer()), { blocks: UPDATE_BLOCKS, label: 'the node applies or declines the update' });

    const { event, data } = answer();
    expect(event, `the node declined the update: ${data.reason}`).to.equal('app:updated');
    const installed = await localSpec(holder);
    expect(installed?.hash, 'the row is at the new specification').to.equal(updated.hash);
    expect(installed.compose[0].hdd).to.equal(20);
    expect(await volumeBytes(), 'the volume grew to the new size').to.equal(20 * GIB);

    const containerAfter = await getAppContainerId(holder.container, appName, appName);
    expect(containerAfter, 'the app is running after the update').to.be.a('string');
    expect(containerAfter, 'the component was replaced, not left as it was').to.not.equal(containerBefore);
  });
});
