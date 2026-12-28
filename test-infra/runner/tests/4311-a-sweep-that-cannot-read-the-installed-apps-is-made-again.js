/*
 * Docker restarts under a running FluxOS, which cannot read its installed apps when it comes to
 * start them again. They run once it can, without waiting for the next sweep.
 *
 * No pass acts while Docker is away or unchecked, so the sweep that follows its check is all that
 * brings the app back. FluxOS is held before it watches Docker's events again while the node's
 * reads of its installed apps are made to fail, and one sweep then fails before they work again.
 *
 * Every other sweep is ruled out: the announcements that bring one are an hour apart, as in
 * production, and the app's first run is proven, so no pass of its own is due.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { getAppContainerStatus, restartDockerd } from '../framework/container.js';
import { bootAndPeer, installSimpleAppOn } from '../framework/reconciler-suite.js';
import { failCommands } from '../framework/mongo-control.js';
import {
  assertNoEvent, waitForReconcileActuated, waitForReconcileSwept, waitForUp,
} from '../framework/wait.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODE = 1;
const RESUBSCRIBE = 'dockerEvents:beforeResubscribe';

describe('a sweep that cannot read the installed apps is made again', function () {
  let env;
  let node;
  let release = null;
  dumpLogsOnFailure(() => env);
  const appName = `e2esweep${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const reconnect = (d) => d.reason === 'reconnect';

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this, nodes: 3, tickerAutostart: false, configOverrides: { fluxapps: PRODUCTION_LOCATION_EXPIRIES },
    });
    await bootAndPeer(env);
    node = env.clients[NODE];
    await installSimpleAppOn(env, appName, [NODE]);
    await waitForReconcileActuated(node, identifier, 'firstRunProven', 180000);
  });

  afterEach(async () => {
    await release?.();
    release = null;
    await node?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('and the app Docker stopped runs once it can', async function () {
    this.timeout(420000);
    const mark = node.getLastEventId();
    await node.holdCheckpoint(RESUBSCRIBE, 'docker');
    await restartDockerd(node.container);
    await node.waitForEvent('checkpoint:held', (d) => d.name === RESUBSCRIBE && d.key === 'docker', 60000, { afterId: mark });
    const down = await getAppContainerStatus(node.container, appName, { all: true });
    expect(down?.status?.startsWith('Up'), 'the restart stopped the app').to.equal(false);

    release = await failCommands(NODE + 1, 'localzelapps', 'zelappsinformation', { commands: ['find'] });
    await node.releaseCheckpoint(RESUBSCRIBE, 'docker');
    await node.waitForEvent('dockerChecked:back', () => true, 60000, { afterId: mark });
    await assertNoEvent(node, 'reconciler:swept', reconnect, 8000, { afterId: mark });
    const readable = node.getLastEventId();
    const failed = await release();
    release = null;
    expect(failed, 'reads of the installed apps that failed').to.be.above(0);

    await waitForReconcileSwept(node, 'reconnect', 30000, { afterId: readable });
    await waitForUp(node, appName, 'the app runs again', { timeout: 60000 });
  });
});
