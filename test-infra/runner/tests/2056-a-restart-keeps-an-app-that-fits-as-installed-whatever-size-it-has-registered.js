// weight: heavy
/*
 * When FluxOS starts, a node keeps the apps it can hold as they are installed. The size an
 * app has registered since does not remove it; the size it is installed at does.
 *
 * Node 2 (client index 1) is a cumulus node with 25 GB left for apps (240 GB disk, 228 usable,
 * 203 reserved). It runs an app of 10 GB, 12 with its volume's overhead, whose owner registers
 * 30. The node declines the update and runs the app on at 10. Sized by what is registered, the
 * app does not fit at the next start; sized by what is installed, it does.
 *
 * The node then starts with 8 GB left for apps, where the installed 12 does not fit, and removes
 * it. That is what shows the check judges an app's size here at all.
 *
 * Not covered: an enterprise app, whose installed record is decrypted before it is sized.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import {
  crashFluxos, getAppContainerId, patchConfigAtNextStart, releaseFluxos, restoreStartConfig,
} from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const ROOM_FOR_25_GB = { lockedSystemResources: { hdd: 0, extrahdd: 203 } };
const ROOM_FOR_8_GB = { lockedSystemResources: { hdd: 0, extrahdd: 220 } };

describe('2056: a start keeps an app that fits as installed', function () {
  let env;
  let app;
  let containerBefore;
  dumpLogsOnFailure(() => env);

  const appName = `e2ebootfit${Date.now()}`;
  const subject = () => env.clients[SUBJECT];

  async function installedRow() {
    const res = await subject().installedApps();
    expect(res.status, `installed apps: ${JSON.stringify(res.data)}`).to.equal('success');
    return res.data.find((a) => a.name === appName) ?? null;
  }

  // What the boot hardware check of a FluxOS started with `config` answered.
  async function hardwareCheckOfAStart(config) {
    const mark = subject().getLastEventId();
    await crashFluxos(subject().container, { hold: true });
    if (config) await patchConfigAtNextStart(subject().container, config);
    await releaseFluxos(subject().container);
    const { data } = await subject().waitForEvent('boot:hardwareValidated', () => true, 120000, { afterId: mark });
    return data;
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      nodeTiers: { [SUBJECT + 1]: 'CUMULUS' },
      nodeConfigOverrides: { [SUBJECT]: ROOM_FOR_25_GB },
    });
    await bootAndPeer(env);

    await pushImage(appName, 'v1');
    app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'fits as installed, not as registered',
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
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => {
      containerBefore = await getAppContainerId(subject().container, appName, appName);
      return Boolean(containerBefore);
    }, { timeout: 180000, interval: 2000, label: 'the app is running before its owner registers a larger size' });

    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose[0].hdd = 30;
    });
    const mark = subject().getLastEventId();
    await deliverApp(env, updated, [SUBJECT]);
    await subject().waitForEvent('app:updateDeclined', (d) => d.name === appName && d.hash === updated.hash, 120000, { afterId: mark });
    const row = await installedRow();
    expect(row?.hash, 'fixture: the node runs the specification it installed').to.equal(app.hash);
    expect(row.compose[0].hdd).to.equal(10);
  });

  afterEach(async function () {
    if (env) await restoreStartConfig(subject().container);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('keeps an app whose registered size does not fit and whose installed size does', async function () {
    this.timeout(300000);
    const checked = await hardwareCheckOfAStart();
    expect(checked).to.deep.equal({ appsChecked: 1, appsRemoved: [], appsFailed: [] });
    expect((await installedRow())?.hash, 'the row is the specification the app runs').to.equal(app.hash);
    expect(await getAppContainerId(subject().container, appName, appName), 'the app\'s container').to.equal(containerBefore);
  });

  it('removes an app whose installed size does not fit', async function () {
    this.timeout(300000);
    const checked = await hardwareCheckOfAStart(ROOM_FOR_8_GB);
    expect(checked).to.deep.equal({ appsChecked: 1, appsRemoved: [appName], appsFailed: [] });
    expect(await installedRow(), 'the app\'s row').to.equal(null);
  });
});
