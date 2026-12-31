// weight: heavy
/*
 * A redeploy waits for a restart the reconciler has under way on its app.
 *
 * An update that replaces one component asks the reconciler to restart the one it
 * kept, and the reconciler does so once the update has let the app go. That
 * restart is held where it is about to happen, and the owner redeploys the app.
 * The redeploy takes the app and, before it takes anything down, waits for the
 * restart: the container stays as it was while the restart is held, and the node
 * says what the redeploy is waiting for. Released, the restart ends, and the
 * redeploy replaces the container. Taken down while the restart is under way, the
 * container would be started again by the restart, and the redeploy's removal of
 * it refused.
 *
 * A component an update kept that does not run when the others are back is asked no
 * restart: the update's switch ends whatever the reconciler's next pass over it has
 * to do, and however long that takes.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks (suite 85), so
 * the drive is budgeted at three passes.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer, getAppContainerId, isComponentRunning } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
const BEFORE_RESTART = 'reconciler:beforeRestart';
const BEFORE_START = 'reconciler:beforeStart';
const AFTER_TEARDOWN = 'update:afterTeardown';
// three update passes at the longest period (suite 85)
const PASS_BLOCKS = 108;

describe('a redeploy waits for a restart under way', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2ewaitrs${Date.now()}`;
  const [KEPT, REPLACED] = ['db', 'web'];
  const identifier = `${KEPT}_${appName}`;
  const subject = () => env.clients[SUBJECT];
  let app;
  const container = () => getAppContainerId(subject().container, appName, KEPT);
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
    app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [KEPT, REPLACED].map((name) => ({
        name,
        description: 'an app updated and redeployed at once',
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
      })),
    });
    await installOnNodes(env, app, [SUBJECT]);
    await stopTicker();
    await waitFor(async () => Boolean(await container()), { timeout: 120000, interval: 2000, label: 'the app runs' });
  });

  afterEach(async function () {
    this.timeout(60000);
    await subject()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('takes nothing down until the restart has ended, then replaces the container', async function () {
    // a backstop: the drive below is budgeted in blocks
    this.timeout(1500000);
    const ownerAuth = (await authenticate(subject().url, appOwnerKey())).zelidauth;

    const mark = subject().getLastEventId();
    await subject().holdCheckpoint(BEFORE_RESTART, identifier);
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[1].environmentParameters = ['CHANGED=1']; });
    await deliverApp(env, updated, [SUBJECT]);
    const restartHeld = async () => subject().getEventBuffer()
      .some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data.name === BEFORE_RESTART && e.data.key === identifier);
    await driveUntil(subject(), restartHeld, { blocks: PASS_BLOCKS, label: 'the update\'s restart reaches the reconciler' });
    const before = await container();
    // the update's own switch may have waited for the reconciler too
    const held = subject().getLastEventId();

    const redeploy = subject().redeployApp(appName, ownerAuth, { force: false });
    // the redeploy says it waits, or takes the container down
    await waitFor(async () => eventsAfter(held, 'app:operationWaiting', (d) => d.appName === appName && d.for === 'reconciler').length > 0
      || await container() !== before, { timeout: 120000, interval: 1000, label: 'the redeploy to wait for the restart or take the app down' });
    expect(await container(), 'the redeploy took the app down while the reconciler was restarting it').to.equal(before);
    expect(eventsAfter(held, 'app:operationWaiting', (d) => d.appName === appName && d.for === 'reconciler'), 'canary: the redeploy is not waiting for the restart')
      .to.have.lengthOf(1);

    await subject().releaseCheckpoint(BEFORE_RESTART, identifier);
    await redeploy;
    const redeployed = await subject().waitForEvent('app:softRedeployed', (d) => d.name === appName, 60000, { afterId: mark });
    expect(redeployed.data.outcome, 'the redeploy did not bring the app back').to.equal('installed');
    expect(await container(), 'canary: the redeploy did not replace the container').to.not.equal(before);
    app = updated;
  });

  // The update is held once its teardown is done, and the component it keeps is stopped
  // there: the app is held, so its start is the reconciler's once the update lets go,
  // and that start is held in turn.
  it('ends an update\'s switch while the start of a component it kept, which did not run, is held', async function () {
    this.timeout(1500000);
    const mark = subject().getLastEventId();
    const isHeld = (name, key) => () => subject().getEventBuffer()
      .some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data.name === name && e.data.key === key);
    await subject().holdCheckpoint(AFTER_TEARDOWN, appName);
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[1].environmentParameters = ['CHANGED=2']; });
    await deliverApp(env, updated, [SUBJECT]);
    await driveUntil(subject(), isHeld(AFTER_TEARDOWN, appName), { blocks: PASS_BLOCKS, label: 'the update is in its switch, its teardown done' });

    await subject().holdCheckpoint(BEFORE_START, identifier);
    const stopped = await execInContainer(subject().container, `docker stop -t 2 flux${identifier}`);
    expect(stopped.exitCode, stopped.output).to.equal(0);
    await subject().releaseCheckpoint(AFTER_TEARDOWN, appName);

    await waitFor(isHeld(BEFORE_START, identifier), { timeout: 120000, interval: 250, label: 'canary: the start of the kept component is held' });
    await waitFor(() => eventsAfter(mark, 'update:switched', (d) => d.name === appName).length > 0, {
      timeout: 30000, interval: 250, label: 'the switch ends while the start of the kept component is held',
    });
    expect(eventsAfter(mark, 'update:switched', (d) => d.name === appName).map((e) => e.data.outcome)).to.deep.equal(['switched']);
    expect(await isComponentRunning(subject().container, appName, KEPT), 'canary: the kept component is still to be started').to.equal(false);

    await subject().releaseCheckpoint(BEFORE_START, identifier);
    await waitFor(() => isComponentRunning(subject().container, appName, KEPT), { timeout: 120000, interval: 1000, label: 'the kept component runs' });
  });
});
