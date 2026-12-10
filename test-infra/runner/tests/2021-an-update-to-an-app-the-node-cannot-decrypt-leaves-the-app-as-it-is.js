// weight: heavy
/*
 * An update to an enterprise app the node cannot decrypt leaves that app as it is,
 * and the update pass goes on to the other apps.
 *
 * Node 1 runs a one-component enterprise app. An update changing the component is
 * delivered, and fluxbench is made to refuse the key of the INSTALLED
 * specification alone (daemon-control refuseDecryption): the registered one still
 * decrypts. FluxOS is restarted so nothing it decrypted before is held. An
 * enterprise row holds its components only in its encrypted blob, so the update
 * pass cannot read what is installed; it declines the update
 * (app:updateDeclined) and takes nothing down. With the key given again, the next
 * pass applies the update.
 *
 * Then a second enterprise app and a plain app, installed after it, each get an
 * update, and fluxbench refuses the key of the second enterprise app's NEW
 * specification. That app's update is declined, and the plain app's is applied in
 * the same pass.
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
import { getAppContainerId, restartFluxos } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import {
  clearDecryptionRefusals, driveUntil, refuseDecryption, stopTicker,
} from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;

describe('2021: an update to an app the node cannot decrypt leaves the app as it is', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const subject = () => env.clients[SUBJECT];
  const nodeIp = () => getSubnetConfig().nodeIp(SUBJECT + 1);
  const rowHash = async (name) => (await dbClient(SUBJECT + 1).localApp(name))?.hash ?? null;
  const containerOf = (name) => getAppContainerId(subject().container, name, 'web');
  const declinedAfter = (mark, name, hash, reason) => subject().getEventBuffer().some((e) => e.id > mark
    && e.event === 'app:updateDeclined' && e.data.name === name && e.data.hash === hash && reason.test(e.data.reason));
  const web = (appName, description) => ({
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
  const enterpriseApp = (name) => buildSeedableApp({
    env, name, instances: 1, compose: [], enterprise: buildEnterpriseBlob([web(name, 'first')]),
  });
  const enterpriseUpdate = (app) => buildSeedableUpdate(app, (spec) => {
    spec.enterprise = buildEnterpriseBlob([web(app.spec.name, 'second')]);
  });
  async function install(app) {
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf(app.spec.name)), {
      timeout: 180000, interval: 2000, label: `${app.spec.name} runs`,
    });
  }

  const appName = `e2eencup${stamp}`;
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
    app = await enterpriseApp(appName);
    await install(app);
    container = await containerOf(appName);
    await stopTicker();

    updated = await enterpriseUpdate(app);
    await deliverApp(env, updated, [SUBJECT]);
    await refuseDecryption({ appName, blob: app.spec.enterprise, ip: nodeIp() });
    await restartFluxos(subject().container);
  });

  afterTeardown(async function () {
    await clearDecryptionRefusals().catch(() => {});
    await env?.teardown();
  });

  it('declines the update and takes nothing down while it cannot decrypt the installed app', async function () {
    this.timeout(900000);
    const mark = subject().getLastEventId();
    const declined = () => declinedAfter(mark, appName, updated.hash, /installed specification could not be decrypted/);
    await driveUntil(subject(), async () => declined() || (await rowHash(appName)) !== app.hash, {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update pass judges the update it cannot read the installed app for',
    });
    expect(await rowHash(appName), 'the node took the update it could not read the installed app for').to.equal(app.hash);
    expect(await containerOf(appName), 'the update replaced web').to.equal(container);
    expect(declined(), 'the update pass did not say why it left the app').to.equal(true);
  });

  it('applies the update once it can decrypt again', async function () {
    this.timeout(900000);
    await clearDecryptionRefusals();
    await driveUntil(subject(), async () => (await rowHash(appName)) === updated.hash, {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update pass applies the update',
    });
  });

  it('updates another app in the pass that declines one whose new specification it cannot decrypt', async function () {
    this.timeout(900000);
    const sealed = `e2eencnew${stamp}`;
    const plain = `e2eplain${stamp}`;
    await Promise.all([pushImage(sealed, 'v1'), pushImage(plain, 'v1')]);
    const sealedApp = await enterpriseApp(sealed);
    await install(sealedApp);
    const plainApp = await buildSeedableApp({
      env, name: plain, instances: 1, compose: [web(plain, 'first')],
    });
    await install(plainApp);

    const sealedUpdate = await enterpriseUpdate(sealedApp);
    const plainUpdate = await buildSeedableUpdate(plainApp, (spec) => { spec.compose[0].description = 'second'; });
    await deliverApp(env, sealedUpdate, [SUBJECT]);
    await deliverApp(env, plainUpdate, [SUBJECT]);
    await refuseDecryption({ appName: sealed, blob: sealedUpdate.spec.enterprise, ip: nodeIp() });

    const mark = subject().getLastEventId();
    await driveUntil(subject(), async () => (await rowHash(plain)) === plainUpdate.hash
      && declinedAfter(mark, sealed, sealedUpdate.hash, /registered specification could not be decrypted/), {
      blocks: UPDATE_PASS_BLOCKS, label: 'the pass updates the plain app and declines the sealed one',
    });
    expect(await rowHash(sealed), 'the node took the update it declined').to.equal(sealedApp.hash);
  });
});
