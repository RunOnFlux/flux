// weight: heavy
/*
 * An update that adds or drops a component keeps the data of the components it
 * keeps, and a redeploy rebuilds the app as it is installed.
 *
 * App on node 1 runs one component, web, with a marker file on its volume. An
 * update adds a second component, db: db is installed with a volume of its own,
 * and web is left running - the same container, the marker on its volume. An
 * update then drops db: db's container and volume go, and web is left running
 * as before. Removed and installed again as a whole, the app would come back with
 * a new web container on a new, empty volume.
 *
 * Last, an update adding a third component is delivered while the node holds its
 * updates (reinstall:beforeUpdate), and the owner redeploys the app: the redeploy
 * rebuilds web at the installed specification and installs nothing the newer one
 * adds. Released, the update applies it. A hard redeploy then writes the app's row
 * again, with the hash and height it had.
 *
 * The node is the app's only holder, so it applies each update as soon as it has
 * pulled its images. The image update check never runs (its first check is a day
 * away).
 *
 * Run on both image stores (E2E_DOCKER_STORE=classic and the default containerd).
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
import {
  seedFolderFile, folderVolumeImage, folderVolumeRoot, contentOf, exists,
} from '../framework/volume-fixture.js';
import { waitFor } from '../framework/wait.js';
import { stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
const UPDATE_MS = 180000;
const BEFORE_UPDATE = 'reinstall:beforeUpdate';
// in backup, beside appdata: the top folder of a volume takes no new entry
const MARKER = 'backup/marker';

describe('an update that adds or drops a component keeps the components it keeps', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2ecomp${stamp}`;
  const repotag = `${REGISTRY_REPO_HOST}/${appName}:v1`;
  const subject = () => env.clients[SUBJECT];
  const node = () => subject().container;
  const folderId = (component) => `flux${component}_${appName}`;
  const containerOf = (component) => getAppContainerId(node(), appName, component);
  const installedHash = async () => (await dbClient(SUBJECT + 1).localApp(appName))?.hash ?? null;
  const updatedAfter = (mark) => subject().getEventBuffer()
    .filter((e) => e.id > mark && e.event === 'app:updated' && e.data.name === appName)
    .map((e) => e.data);

  // the app as the node runs it now, and its web container with the marker on its volume
  let app;
  let web;
  const markerText = `web data ${stamp}`;

  const component = (name) => ({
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

  // Delivers the update to the subject and waits until `applied`.
  async function update(mutate, applied, label) {
    const updated = await buildSeedableUpdate(app, mutate);
    const mark = subject().getLastEventId();
    await deliverApp(env, updated, [SUBJECT]);
    await waitFor(applied, { timeout: UPDATE_MS, interval: 1000, label });
    app = updated;
    return mark;
  }

  // web is the container it was, and its volume still holds the marker
  async function expectWebKept(what) {
    expect(await containerOf('web'), `${what} replaced web, which it keeps`).to.equal(web);
    expect(await contentOf(node(), `${folderVolumeRoot(folderId('web'))}/${MARKER}`), `${what} left web on a volume without its data`)
      .to.equal(markerText);
  }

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
      env, name: appName, instances: 1, compose: [component('web')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await stopTicker();

    await waitFor(async () => {
      web = await containerOf('web');
      return Boolean(web);
    }, { timeout: 120000, interval: 2000, label: 'web runs before the updates' });
    await seedFolderFile(node(), folderId('web'), MARKER, markerText);
  });

  afterTeardown(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('installs a component the update adds with its own volume, and leaves the one it keeps running', async function () {
    this.timeout(1500000);
    const mark = await update(
      (spec) => { spec.compose.push(component('db')); },
      async () => Boolean(await containerOf('db')),
      'the update installs db',
    );

    await expectWebKept('the update adding db');
    expect(await exists(node(), folderVolumeImage(folderId('db'))), 'db has no volume of its own').to.equal(true);
    await waitFor(() => updatedAfter(mark).length > 0, { timeout: 120000, interval: 1000, label: 'the update to finish' });
    expect(updatedAfter(mark), 'what the update did').to.deep.equal([{
      name: appName, hash: app.hash, added: ['db'], dropped: [], replaced: [],
    }]);
    expect(await installedHash(), 'canary: the node is not at the update').to.equal(app.hash);
  });

  it('removes a component the update drops with its volume, and leaves the one it keeps running', async function () {
    this.timeout(1500000);
    expect(await containerOf('db'), 'fixture: db is not running').to.be.a('string');
    const mark = await update(
      (spec) => { spec.compose = spec.compose.filter((c) => c.name !== 'db'); },
      async () => !(await containerOf('db')),
      'the update removes db',
    );

    await expectWebKept('the update dropping db');
    await waitFor(() => updatedAfter(mark).length > 0, { timeout: 120000, interval: 1000, label: 'the update to finish' });
    expect(await exists(node(), folderVolumeImage(folderId('db'))), 'db\'s volume is still on the node').to.equal(false);
    expect(updatedAfter(mark), 'what the update did').to.deep.equal([{
      name: appName, hash: app.hash, added: [], dropped: ['db'], replaced: [],
    }]);
  });

  it('redeploys the app as it is installed while a newer specification waits to be applied', async function () {
    this.timeout(1500000);
    const installed = app;
    const newer = await buildSeedableUpdate(app, (spec) => { spec.compose.push(component('cache')); });
    const held = subject().getLastEventId();
    await subject().holdCheckpoint(BEFORE_UPDATE, appName);
    await deliverApp(env, newer, [SUBJECT]);
    await waitFor(() => subject().getEventBuffer().some((e) => e.id > held && e.event === 'checkpoint:held' && e.data.name === BEFORE_UPDATE && e.data.key === appName), {
      timeout: UPDATE_MS, interval: 500, label: 'the node holds the newer specification\'s update',
    });
    const ownerAuth = (await authenticate(subject().url, appOwnerKey())).zelidauth;

    // the redeploy's answer ends when the redeploy has
    const mark = subject().getLastEventId();
    await subject().redeployApp(appName, ownerAuth, { force: false });
    expect(await containerOf('cache'), 'the redeploy installed a component only the newer specification has').to.equal(null);
    expect(await installedHash(), 'the redeploy moved the app to the newer specification').to.equal(installed.hash);
    const redeployed = await subject().waitForEvent('app:softRedeployed', (d) => d.name === appName, 60000, { afterId: mark });
    expect(redeployed.data.outcome, 'canary: the redeploy did not run').to.equal('installed');
    expect(await containerOf('web'), 'canary: the redeploy did not replace web').to.not.equal(web);

    await subject().releaseCheckpoint(BEFORE_UPDATE, appName);
    await waitFor(async () => Boolean(await containerOf('cache')), {
      timeout: UPDATE_MS, interval: 1000, label: 'the update applies the newer specification',
    });
    expect(await installedHash(), 'the update did not move the app to the newer specification').to.equal(newer.hash);
    app = newer;
  });

  it('keeps the app\'s hash and height through a hard redeploy', async function () {
    this.timeout(600000);
    const ownerAuth = (await authenticate(subject().url, appOwnerKey())).zelidauth;
    const before = await containerOf('web');
    const rowBefore = await dbClient(SUBJECT + 1).localApp(appName);
    expect(rowBefore?.hash, 'fixture: the app\'s row is not at the update').to.equal(app.hash);
    expect(rowBefore?.height, 'fixture: the app\'s row has no height').to.be.a('number');

    // the redeploy's answer ends when the redeploy does
    await subject().redeployApp(appName, ownerAuth, { force: true });

    expect(await containerOf('web'), 'canary: the hard redeploy did not replace web').to.not.equal(before);
    const row = await dbClient(SUBJECT + 1).localApp(appName);
    expect(row?.hash, 'the hard redeploy left the app\'s row without its hash').to.equal(rowBefore.hash);
    expect(row?.height, 'the hard redeploy left the app\'s row without its height').to.equal(rowBefore.height);
  });
});
