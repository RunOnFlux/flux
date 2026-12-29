/*
 * A component whose description carries `stopTimeout:<seconds>` has that long to end when FluxOS
 * stops it, and one that names none has Docker's 10 seconds.
 *
 * One app of two components on one node. Each saves a file on SIGTERM and takes 15 s over it
 * (test-app WRITE_ON_SIGNAL_DELAY_MS): longer than Docker's 10 s, shorter than the 40 s asked for,
 * so the file is there after a stop only where the component had the longer time. `asks` names it in
 * its own description, `bare` nowhere, until an update names it in the app's.
 *
 * A container keeps the stop time it was made with. The update therefore replaces `bare`, which
 * takes its time from the app, and not `asks`; and one that rewords the app's description
 * replaces neither.
 *
 * Out of reach: dockerd's own end, which stops containers without FluxOS.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { installedHash } from '../framework/update-rollout.js';
import { execInContainer, getAppContainerId } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const SAVE_TAKES_MS = 15 * 1000;
const ASKED_SECONDS = 40;
const SAVE = 'saved-on-stop.txt';
const COMPONENTS = ['asks', 'bare'];

describe('a component that asks for longer to stop ends cleanly', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2estoptime${Date.now()}`;
  let app;
  let ownerAuth;

  const subject = () => env.clients[SUBJECT];
  const sh = (command) => execInContainer(subject().container, command);
  const savePath = (name) => `/mnt/appdata/flux-apps/flux${name}_${appName}/appdata/${SAVE}`;
  const containerOf = (name) => getAppContainerId(subject().container, appName, name);
  const containers = async () => Object.fromEntries(await Promise.all(COMPONENTS.map(async (name) => [name, await containerOf(name)])));

  // The components that have saved since the saves were last removed.
  const saved = async () => {
    const answers = await Promise.all(COMPONENTS.map((name) => sh(`cat ${savePath(name)} 2>/dev/null; true`)));
    return COMPONENTS.filter((name, i) => answers[i].stdout.includes('written on signal'));
  };
  const stopTimes = async () => {
    const answers = await Promise.all(COMPONENTS.map((name) => sh(`docker inspect --format '{{.Config.StopTimeout}}' flux${name}_${appName}`)));
    return Object.fromEntries(COMPONENTS.map((name, i) => [name, answers[i].stdout.trim()]));
  };

  // The owner restarts the app; returns once the reconciler has restarted both components.
  const restart = async () => {
    await Promise.all(COMPONENTS.map((name) => sh(`rm -f ${savePath(name)}`)));
    const mark = subject().getLastEventId();
    const { data } = await subject().appControl('apprestart', appName, ownerAuth);
    expect(data?.status, `the owner's restart: ${JSON.stringify(data)}`).to.equal('success');
    await Promise.all(COMPONENTS.map((name) => subject().waitForEvent(
      'reconciler:actuated',
      (d) => d.identifier === `${name}_${appName}` && d.action === 'restarted',
      120000,
      { afterId: mark },
    )));
  };

  // An update of the app's own description, returned once the node has applied it.
  const describeApp = async (description) => {
    const mark = subject().getLastEventId();
    const updated = await buildSeedableUpdate(app, (spec) => { spec.description = description; });
    await deliverApp(env, updated, [SUBJECT]);
    await waitFor(async () => await installedHash(SUBJECT, appName) === updated.hash, {
      timeout: 240000, interval: 2000, label: `the node holds the app described as "${description}"`,
    });
    app = updated;
    return mark;
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    await pushTestApp(appName, 'v1');
    const component = (name, description) => ({
      name,
      description,
      repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
      ports: [],
      domains: [''],
      environmentParameters: [`WRITE_ON_SIGNAL=/appdata/${SAVE}`, `WRITE_ON_SIGNAL_DELAY_MS=${SAVE_TAKES_MS}`],
      commands: [],
      containerPorts: [80],
      containerData: '/appdata',
      cpu: 0.1,
      ram: 100,
      hdd: 1,
      repoauth: '',
    });
    app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [component('asks', `slow to save, stopTimeout:${ASKED_SECONDS}`), component('bare', 'slow to save')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    ownerAuth = (await authenticate(subject().url, appOwnerKey())).zelidauth;
    await waitFor(async () => Object.values(await containers()).every(Boolean), { timeout: 120000, interval: 2000, label: 'both components run' });
    expect(await saved(), 'a component saved before it was stopped').to.deep.equal([]);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('gives the component that asks its time, and the other Docker\'s own', async function () {
    this.timeout(300000);
    await restart();
    expect(await saved()).to.deep.equal(['asks']);
  });

  it('replaces no container when the app\'s description is only reworded', async function () {
    this.timeout(300000);
    const before = await containers();
    await describeApp('the same app in other words');
    expect(await containers()).to.deep.equal(before);
  });

  it('replaces the component that takes its time from the app when the app\'s description names one', async function () {
    this.timeout(300000);
    const before = await containers();
    const mark = await describeApp(`the app, stopTimeout:${ASKED_SECONDS}`);
    await subject().waitForEvent('app:updated', (d) => d.name === appName && d.hash === app.hash, 120000, { afterId: mark });
    const after = await containers();
    expect(after.asks, 'the component with a time of its own').to.equal(before.asks);
    expect(after.bare).to.be.a('string').and.not.equal(before.bare);
    expect(await stopTimes()).to.deep.equal({ asks: String(ASKED_SECONDS), bare: String(ASKED_SECONDS) });
  });

  it('gives that component the app\'s time from then on', async function () {
    this.timeout(300000);
    await restart();
    await waitFor(async () => (await saved()).length === COMPONENTS.length, { timeout: 60000, interval: 1000, label: 'both components to have saved' });
  });
});
