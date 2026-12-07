// weight: medium
/*
 * A redeploy waits for a restart the reconciler has under way on its app.
 *
 * An owner's restart of an app on node 1 is carried out by the reconciler, which
 * restarts the app's container. The pass is held where it is about to restart it,
 * and the owner redeploys the app. The redeploy takes the app and, before it takes
 * anything down, waits for the restart: the container stays as it was while the
 * restart is held, and the node says what the redeploy is waiting for. Released,
 * the restart ends, and the redeploy replaces the container. Taken down while the
 * restart is under way, the container would be started again by the restart, and
 * the redeploy's removal of it refused.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { getAppContainerId } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
const BEFORE_RESTART = 'reconciler:beforeRestart';

describe('a redeploy waits for a restart under way', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2ewaitrs${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const subject = () => env.clients[SUBJECT];
  const container = () => getAppContainerId(subject().container, appName, appName);
  const eventsAfter = (mark, name, predicate) => subject().getEventBuffer()
    .filter((e) => e.id > mark && e.event === name && predicate(e.data));

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'an app restarted and redeployed at once',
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
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await container()), { timeout: 120000, interval: 2000, label: 'the app runs' });
  });

  afterTeardown(async function () {
    if (env) await subject().releaseCheckpoint(BEFORE_RESTART, identifier).catch(() => {});
    await env?.teardown();
  });

  it('takes nothing down until the restart has ended, then replaces the container', async function () {
    this.timeout(600000);
    const ownerAuth = (await authenticate(subject().url, appOwnerKey())).zelidauth;
    const before = await container();

    const mark = subject().getLastEventId();
    await subject().holdCheckpoint(BEFORE_RESTART, identifier);
    // the restart's answer waits for the reconciler's pass, which the checkpoint holds
    const restart = subject().appControl('apprestart', appName, ownerAuth);
    await subject().waitForEvent('checkpoint:held', (d) => d.name === BEFORE_RESTART && d.key === identifier, 120000, { afterId: mark });

    const redeploy = subject().redeployApp(appName, ownerAuth, { force: false });
    // the redeploy says it waits, or takes the container down
    await waitFor(async () => eventsAfter(mark, 'app:operationWaiting', (d) => d.appName === appName && d.for === 'reconciler').length > 0
      || await container() !== before, { timeout: 120000, interval: 1000, label: 'the redeploy to wait for the restart or take the app down' });
    expect(await container(), 'the redeploy took the app down while the reconciler was restarting it').to.equal(before);
    expect(eventsAfter(mark, 'app:operationWaiting', (d) => d.appName === appName && d.for === 'reconciler'), 'canary: the redeploy is not waiting for the restart')
      .to.have.lengthOf(1);

    await subject().releaseCheckpoint(BEFORE_RESTART, identifier);
    const restarted = await restart;
    expect(restarted.data?.status, `canary: the restart was refused: ${JSON.stringify(restarted.data)}`).to.equal('success');
    await redeploy;
    const redeployed = await subject().waitForEvent('app:softRedeployed', (d) => d.name === appName, 60000, { afterId: mark });
    expect(redeployed.data.outcome, 'the redeploy did not bring the app back').to.equal('installed');
    expect(await container(), 'canary: the redeploy did not replace the container').to.not.equal(before);
  });
});
