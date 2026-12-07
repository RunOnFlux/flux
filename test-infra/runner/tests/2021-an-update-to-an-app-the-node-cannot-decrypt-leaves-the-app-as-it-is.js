// weight: heavy
/*
 * An update to an enterprise app whose installed specification the node cannot
 * decrypt leaves the app as it is, and is applied once the node can decrypt it.
 *
 * Node 1 runs a one-component enterprise app. An update changing the component is
 * delivered while the node can decrypt, as a node judges an update when it arrives.
 * FluxOS is then restarted with the benchmark refusing the decryption key, so the
 * update pass finds the installed row unreadable: an enterprise row holds its
 * components only in the encrypted blob. The pass declines the update
 * (app:updateDeclined) and takes nothing down. Once the key is given again the
 * next pass applies the update.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * so each drive is budgeted at three passes. The image update check never runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { buildEnterpriseBlob } from '../framework/enterprise-helper.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { crashFluxos, getAppContainerId, releaseFluxos } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import {
  clearRpcFailures, driveUntil, failRpc, stopTicker,
} from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;
const DECRYPT = 'decryptrsamessage';

describe('2021: an update to an app the node cannot decrypt leaves the app as it is', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eencup${Date.now()}`;
  const subject = () => env.clients[SUBJECT];
  const nodeIp = () => getSubnetConfig().nodeIp(SUBJECT + 1);
  const rowHash = async () => (await dbClient(SUBJECT + 1).localApp(appName))?.hash ?? null;
  const web = (description) => ({
    name: 'web',
    description,
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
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
  let updated;
  let container;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [], enterprise: buildEnterpriseBlob([web('first')]),
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => {
      container = await getAppContainerId(subject().container, appName, 'web');
      return Boolean(container);
    }, { timeout: 180000, interval: 2000, label: 'web runs before the update' });
    await stopTicker();

    updated = await buildSeedableUpdate(app, (spec) => {
      spec.enterprise = buildEnterpriseBlob([web('second')]);
    });
    await deliverApp(env, updated, [SUBJECT]);

    await crashFluxos(subject().container, { hold: true });
    await failRpc(nodeIp(), DECRYPT, { times: 1000000 });
    await releaseFluxos(subject().container);
  });

  afterTeardown(async function () {
    await clearRpcFailures(nodeIp()).catch(() => {});
    await env?.teardown();
  });

  it('declines the update and takes nothing down while it cannot decrypt the installed app', async function () {
    this.timeout(900000);
    const mark = subject().getLastEventId();
    const declined = () => subject().getEventBuffer().some((e) => e.id > mark && e.event === 'app:updateDeclined'
      && e.data.name === appName && e.data.hash === updated.hash && /could not be decrypted/.test(e.data.reason));
    await driveUntil(subject(), async () => declined(), {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update pass declines the update it cannot read the installed app for',
    });

    expect(await getAppContainerId(subject().container, appName, 'web'), 'the update replaced web').to.equal(container);
    expect(await rowHash(), 'the node took the update it declined').to.equal(app.hash);
  });

  it('applies the update once it can decrypt again', async function () {
    this.timeout(900000);
    await clearRpcFailures(nodeIp());
    await driveUntil(subject(), async () => (await rowHash()) === updated.hash, {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update pass applies the update',
    });
  });
});
