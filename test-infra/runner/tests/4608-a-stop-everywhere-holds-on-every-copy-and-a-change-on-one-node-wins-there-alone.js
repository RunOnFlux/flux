/*
 * "Stop everywhere" stops the app on every node holding it, and on a copy the network
 * places after the stop: the copy takes the instructed stop before anything starts it.
 * A start made later on one node with the owner's session grant wins on that node alone,
 * and that node reports the change it follows instead of the instructions, and keeps it
 * when its FluxOS boots again and brings every app it holds to its instructions.
 *
 * The app is pinned to A, B and C. C's spawner is held at its install of the app until
 * the stop is recorded on C, so C's copy is placed after the stop by the network's own
 * placement, as a node that takes the app later would be.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { assertNoEvent, waitFor, waitForInstallSettled } from '../framework/wait.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { crashFluxos, isAppContainerRunning, releaseFluxos } from '../framework/container.js';
import { appOwnerKey } from '../framework/keys.js';
import { sessionFor, sessionGrantsConfig, startSessionLog } from '../framework/session-grants.js';
import { startTicker } from '../framework/daemon-control.js';
import { instruct, readInstructions } from '../framework/app-instructions.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';
import { getSubnetConfig } from '../framework/subnet-config.js';

// Never index 0 (every backward arc wraps onto it). C takes its copy after the stop.
const A = 1;
const B = 2;
const C = 3;
const BEFORE_INSTALL = 'spawner:beforeInstall';

const subnet = getSubnetConfig();

describe('a stop everywhere holds on every copy', function () {
  let env;
  let stop;
  const grants = sessionGrantsConfig();
  const appName = `e2estop${Date.now()}`;
  dumpLogsOnFailure(() => env);

  const running = (index) => isAppContainerRunning(env.clients[index].container, appName);
  const instanceAt = async (index) => {
    const answer = (await readInstructions(env.clients[B], appName)).data?.data;
    return answer?.instances?.find((instance) => instance.ip === `${env.clients[index].ip}:${env.clients[index].port}`);
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 5, configOverrides: grants });
    await bootAndPeer(env);
    await startSessionLog(env.clients, grants);
    // The chain goes on making blocks, as it does on the network.
    await startTicker();
    await env.clients[C].holdCheckpoint(BEFORE_INSTALL, appName);
    const mark = env.clients[C].getLastEventId();
    const app = await buildSeedableApp({
      name: appName, env, instances: 3, nodes: [A, B, C].map((index) => `${subnet.nodeIp(index + 1)}:16127`),
    });
    await deliverToFleet(env, app);
    await env.clients[C].waitForEvent('checkpoint:held', (d) => d.name === BEFORE_INSTALL && d.key === appName, 180000, { afterId: mark });
    await waitFor(async () => (await running(A)) && (await running(B)), {
      timeout: 300000, interval: 3000, label: 'A and B run the app',
    });
  });

  after(async function () {
    this.timeout(30000);
    if (env) await env.clients[C].releaseCheckpoint(BEFORE_INSTALL, appName).catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('stops the app on every node holding it', async function () {
    this.timeout(180000);
    const marks = env.clients.map((c) => c.getLastEventId());
    let res;
    ({ signed: stop, res } = await instruct(env.clients[A], appOwnerKey(), appName, 'stopped'));
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await Promise.all([A, B].map((index) => env.clients[index].waitForEvent(
      'apps:instructionApplied', (d) => d.app === appName && d.kind === 'runState' && d.change === 'stopped' && d.done === 'carried out', 60000, { afterId: marks[index] },
    )));
    await waitFor(async () => !(await running(A)) && !(await running(B)), {
      timeout: 120000, interval: 2000, label: 'A and B stopped the app',
    });
    await env.clients[C].waitForEvent('apps:instructionRecorded', (d) => d.line === stop.line, 60000, { afterId: marks[C] });
  });

  it('keeps stopped a copy the network places after the stop', async function () {
    this.timeout(300000);
    const mark = env.clients[C].getLastEventId();
    await env.clients[C].releaseCheckpoint(BEFORE_INSTALL, appName);
    await env.clients[C].waitForEvent(
      'apps:instructionApplied', (d) => d.app === appName && d.change === 'stopped' && d.done === 'at install', 240000, { afterId: mark },
    );
    await waitForInstallSettled(env.clients[C], appName, 240000, { afterId: mark });
    expect(await running(C), 'C started the stopped app').to.equal(false);
  });

  it('runs the app again on the one node a start is made on with the owner\'s grant, and on no other', async function () {
    this.timeout(180000);
    const owner = sessionFor(appOwnerKey());
    const res = await owner.request(env.clients[A], 'GET', `/apps/appstart/${appName}`);
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await waitFor(() => running(A), { timeout: 120000, interval: 2000, label: 'A runs the app' });
    expect(await running(B), 'B started on A\'s start').to.equal(false);
  });

  it('reports the start made on that node as overriding the instructions', async function () {
    this.timeout(180000);
    await waitFor(async () => {
      const a = await instanceAt(A);
      return Boolean(a?.instructionsOverridden && a.instructionsOverridden > a.instructionsApplied);
    }, { timeout: 150000, interval: 3000, label: 'A reports a change on the node newer than the instructions it applied' });
    // Each holder announces a spread of its own after it applied the stop, up to 30 s.
    const applied = Number(/date=(\d+)/.exec(stop.line)[1]);
    await waitFor(async () => (await instanceAt(B))?.instructionsApplied === applied, {
      timeout: 60000, interval: 2000, label: 'B reports the stop applied',
    });
    const b = await instanceAt(B);
    expect(b).to.not.have.property('instructionsOverridden');
    expect(b.ownerStopped, 'B reports its stopped component').to.be.an('array').that.is.not.empty;
  });

  it('keeps the start made on that node when its FluxOS boots again and brings its apps to their instructions', async function () {
    this.timeout(300000);
    const mark = env.clients[A].getLastEventId();
    await crashFluxos(env.clients[A].container, { hold: true });
    await releaseFluxos(env.clients[A].container);
    // The canary that A's boot pass looked at the app: a pass over it ran to its end,
    // after anything it carried out was published.
    await waitFor(async () => ((await env.clients[A].getTestCounters())['apps:instructionPass']?.[appName] ?? 0) > 0, {
      timeout: 180000, interval: 2000, label: 'A ran its boot pass over the app',
    });
    await assertNoEvent(env.clients[A], 'apps:instructionApplied', (d) => d.app === appName, 15000, { afterId: mark });
    expect(await running(A), 'A\'s boot pass stopped the app the owner started on A').to.equal(true);
  });
});
