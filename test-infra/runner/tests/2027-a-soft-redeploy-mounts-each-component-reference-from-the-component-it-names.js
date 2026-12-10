/*
 * A soft redeploy mounts each component reference from the component it names.
 *
 * App on node 1 runs db, web and worker, and web mounts the data of the
 * component at position 0 (0:/db). A mount by position is bound when the
 * container is created, against the app's component list as created. A soft
 * redeploy takes the app's containers down and creates them again in place; web
 * must come back on db's data. Created against any other order of the list,
 * position 0 names another component: with worker after web, web mounts
 * worker's data and starts, so only the mount's source tells the two apart.
 *
 * Each case is one way a soft redeploy starts: the owner's redeploy without
 * force, and the image check finding a new image under the app's tag.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage, pushUpdatedImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  appMountSource, containerRunsImage, execInContainer, getAppContainerId,
} from '../framework/container.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const COMPONENTS = ['db', 'web', 'worker'];

describe('a soft redeploy mounts each component reference from the component it names', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2eredeployref${stamp}`;
  const repository = `${REGISTRY_REPO_HOST}/${appName}`;
  const subject = () => env.clients[SUBJECT];
  const node = () => subject().container;
  const containerOf = (component) => getAppContainerId(node(), appName, component);
  const webMountsFrom = () => appMountSource(node(), appName, 'web', '/db');
  const dataOf = (component) => appMountSource(node(), appName, component, '/data');
  const runs = async (component) => (await execInContainer(node(),
    `docker inspect --format '{{.State.Running}}' flux${component}_${appName}`)).stdout.trim() === 'true';
  const allRunning = async () => (await Promise.all(COMPONENTS.map(runs))).every(Boolean);

  const component = (name, containerData) => ({
    name,
    description: `${name} component`,
    repotag: `${repository}:v1`,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData,
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });

  // Waits for the soft redeploy the action starts, and returns its outcome.
  async function softRedeployed(mark) {
    const event = await subject().waitForEvent('app:softRedeployed', (d) => d.name === appName, 300000, { afterId: mark });
    return event.data.outcome;
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    await installOnNodes(env, await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [component('db', '/data'), component('web', '/data|0:/db'), component('worker', '/data')],
    }), [SUBJECT]);
    await waitFor(allRunning, { timeout: 120000, interval: 2000, label: 'db, web and worker run' });

    const dbData = await dataOf('db');
    expect(dbData, 'fixture: db has no data mount').to.not.equal('');
    expect(await dataOf('worker'), 'fixture: worker shares db\'s data').to.not.equal(dbData);
    expect(await webMountsFrom(), 'fixture: web does not mount db\'s data').to.equal(dbData);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('mounts db\'s data in web after the owner\'s redeploy without force', async function () {
    this.timeout(420000);
    const webBefore = await containerOf('web');
    const ownerAuth = (await authenticate(subject().url, appOwnerKey())).zelidauth;
    const mark = subject().getLastEventId();

    await subject().redeployApp(appName, ownerAuth, { force: false });

    expect(await softRedeployed(mark), 'canary: the redeploy did not run').to.equal('installed');
    expect(await containerOf('web'), 'canary: the redeploy did not replace web').to.not.equal(webBefore);
    expect(await webMountsFrom(), 'web mounts the data of a component other than db').to.equal(await dataOf('db'));
  });

  it('mounts db\'s data in web after the image check redeploys the app onto a new image', async function () {
    this.timeout(420000);
    const webBefore = await containerOf('web');
    const mark = subject().getLastEventId();

    const updated = await pushUpdatedImage(appName, 'v1');

    expect(await softRedeployed(mark), 'canary: the image check did not redeploy the app').to.equal('installed');
    expect(await containerOf('web'), 'canary: the redeploy did not replace web').to.not.equal(webBefore);
    expect(await containerRunsImage(node(), appName, 'web', `${repository}@${updated}`), 'canary: web does not run the new image').to.equal(true);
    expect(await webMountsFrom(), 'web mounts the data of a component other than db').to.equal(await dataOf('db'));
  });
});
