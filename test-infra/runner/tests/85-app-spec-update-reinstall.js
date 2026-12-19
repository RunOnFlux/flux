// weight: heavy
/*
 * An owner changes a running app's specification, and the node reinstalls it.
 *
 * The change arrives as hash sync leaves it: the app's global row is replaced and
 * the new permanent message and hash seeded beside it. Storing the specification
 * in force makes the node evaluate the app; it compares the hash it installed with
 * the one the global row carries. The node is the app's only holder, so it applies
 * the update as soon as it has pulled its images.
 *
 * The change is to the component's description: a change the per-component
 * detector acts on, by the SOFT path. The component is softly uninstalled and
 * reinstalled through softRegisterAppLocally, and its data volume survives.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getAppContainerId } from '../framework/container.js';
import { waitFor, waitForComponentRedeployed } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const UPDATE_MS = 180000;

describe('an app whose specification changed is reinstalled at the new specification', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2especupd${Date.now()}`;
  let holder;
  let app;
  let containerBefore;

  async function localSpec(client) {
    const res = await client.getInstalledApps();
    if (res.status !== 'success') return null;
    return (res.data ?? []).find((a) => a.name === appName) ?? null;
  }

  before(async function () {
    this.timeout(420000);

    env = await createTestEnv({ hookCtx: this, nodes: 5, tickerAutostart: false });
    await bootAndPeer(env);
    [holder] = env.clients;

    await pushImage(appName, 'v1');
    app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'spec update test container',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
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

    await installOnNodes(env, app, [0]);
    // The container id recorded before the change is the only thing that
    // separates "reinstalled" from "left alone": the row's hash could be
    // rewritten by anything, the container being a different container could not.
    await waitFor(async () => {
      containerBefore = await getAppContainerId(holder.container, appName, appName);
      return Boolean(containerBefore);
    }, { timeout: 120000, interval: 2000, label: 'the app is running before its spec changes' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('notices the new specification and reinstalls the component at it', async function () {
    this.timeout(600000);

    const updated = await buildSeedableUpdate(app, (spec) => {
      // A change the detector must act on, and the cheapest one that leaves
      // everything else about the app alone.
      spec.compose[0].description = 'spec update test container, second specification';
    });
    expect(updated.hash, 'an update that hashes the same is not an update').to.not.equal(app.hash);

    const beforeUpdate = holder.getLastEventId();
    await deliverApp(env, updated, [0]);

    // The node records the new specification before it builds the replacement,
    // so the row is not the finish line. The announcement is: it is published
    // once every replaced component is back and the app restarted.
    await waitForComponentRedeployed(holder, appName, appName, false, UPDATE_MS, { afterId: beforeUpdate });

    const installed = await localSpec(holder);
    expect(installed, 'the app is still installed').to.not.be.null;
    expect(installed.hash, 'the row is at the new specification').to.equal(updated.hash);
    expect(installed.compose[0].description, 'the row carries the new specification, not just its hash')
      .to.equal('spec update test container, second specification');

    // A row rewritten without the container being replaced is the failure this
    // exists to catch: the node would report the new specification while running
    // the old one.
    const containerAfter = await getAppContainerId(holder.container, appName, appName);
    expect(containerAfter, 'the app is running after the reinstall').to.be.a('string');
    expect(containerAfter, 'the component was replaced, not just re-recorded').to.not.equal(containerBefore);
  });
});
