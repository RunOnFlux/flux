// weight: heavy
/*
 * A component an update adds and the node cannot install is not called tampering:
 * it never had a container here, so nothing vanished. A component that has run here
 * and whose container goes is.
 *
 * App on node 1 runs one component, web. An update adds a second, extra, whose tag
 * is moved to an s390x image after the update is delivered and before the update
 * pass runs: the node refuses it, the update ends with extra not installed, and the
 * reconciler tries to create it, fails, and keeps the app (web has run here). It
 * records no container_vanished. Then web's container is removed behind FluxOS's
 * back: the reconciler recreates it and records container_vanished.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85), so
 * the drive is budgeted at three passes. The image update check never runs (its
 * first check is a day away).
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
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const PASS_BLOCKS = 108;

describe('a component an update adds and cannot install is not tampering', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2eaddfail${stamp}`;
  const extraRepo = `${appName}x`;
  const subject = () => env.clients[SUBJECT];
  const node = () => subject().container;
  const actuated = (mark, identifier, action) => subject().getEventBuffer()
    .some((e) => e.id > mark && e.event === 'reconciler:actuated' && e.data.identifier === identifier && e.data.action === action);
  const vanishedSince = async (since) => (await dbClient(SUBJECT + 1).tamperingEvents(appName))
    .filter((e) => e.eventType === 'container_vanished' && Date.parse(e.lastSeen) >= since);

  const component = (name, repotag) => ({
    name,
    description: `${name} component`,
    repotag,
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

  let app;
  let web;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    await pushImage(extraRepo, 'v1');
    app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('web', `${REGISTRY_REPO_HOST}/${appName}:v1`)],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await stopTicker();
    await waitFor(async () => {
      web = await getAppContainerId(node(), appName, 'web');
      return Boolean(web);
    }, { timeout: 120000, interval: 2000, label: 'web runs before the update' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('tries to create a component the update added and could not install, and records no container_vanished', async function () {
    this.timeout(1500000);
    const since = Date.now();
    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose.push(component('extra', `${REGISTRY_REPO_HOST}/${extraRepo}:v1`));
    });
    const mark = subject().getLastEventId();
    await deliverApp(env, updated, [SUBJECT]);
    await pushImage(extraRepo, 'v1', 'another architecture', { architecture: 's390x' });

    await driveUntil(subject(), async () => actuated(mark, `extra_${appName}`, 'recreateFailedKept'), {
      blocks: PASS_BLOCKS, label: 'the reconciler tries to create extra and keeps the app',
    });

    expect((await dbClient(SUBJECT + 1).localApp(appName))?.hash, 'canary: the node is not at the update').to.equal(updated.hash);
    expect(await getAppContainerId(node(), appName, 'extra'), 'canary: extra was installed').to.equal(null);
    const vanished = await vanishedSince(since);
    expect(vanished, `a component that never ran here was called vanished: ${JSON.stringify(vanished)}`).to.have.lengthOf(0);
  });

  it('records container_vanished when the container of a component that has run here goes', async function () {
    this.timeout(300000);
    const since = Date.now();
    const mark = subject().getLastEventId();
    const removed = await execInContainer(node(), `docker rm -f fluxweb_${appName}`);
    expect(removed.exitCode, `fixture: web's container could not be removed: ${removed.output}`).to.equal(0);

    await waitFor(async () => actuated(mark, `web_${appName}`, 'recreated'), {
      timeout: 240000, interval: 2000, label: 'the reconciler recreates web',
    });
    expect(await vanishedSince(since), 'web\'s container went and nothing was recorded').to.have.lengthOf.at.least(1);
  });
});
