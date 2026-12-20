/*
 * A node whose app database is not ready by boot's deadline is not held out of
 * service. Its apps are removed, as their locations lapse before it could announce
 * them, and the node serves on: fluxbench gets its login phrase, so its benchmark
 * passes and it goes on confirming. Held, a confirmed node could not confirm again,
 * and an unconfirmed one has no peers to build its database from.
 *
 * The holder runs an app, then FluxOS is killed and held and started again with a
 * short deadline and the build of its app database held at its checkpoint from the
 * start: the node rejoins its peers and is reachable, and its app database is not
 * ready by the deadline. Started confirmed, boot removes its app at the deadline.
 * Started expired, with no app left, boot decides at once that the node may run
 * none. Neither start is held.
 *
 * The daemon stub's scheduled confirmations do not ask for the benchmark, so the
 * login phrase fluxbench asks for stands for the confirmation.
 *
 * The canary: the app database is still not ready when each deadline passes.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  crashFluxos, listAppContainers, patchConfigAtNextStart, releaseFluxos, restoreStartConfig, stopAppContainer,
} from '../framework/container.js';
import { setNodeStatus, clearNodeStatus } from '../framework/daemon-control.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const HOLDER = 1;
const BOOT_DEADLINE_MS = 60000;
// Past the deadline by more than a deadline check takes.
const PAST_DEADLINE_MS = BOOT_DEADLINE_MS + 20000;
const BEFORE_REBUILD = 'appSync:beforeRebuild';
const START_PATCH = { system: { bootDeadlineMs: BOOT_DEADLINE_MS }, testCheckpointsHeldAtStart: [BEFORE_REBUILD] };
const BOOT_HOLD = /^boot did not meet/;

describe('a node whose app database is not ready by boot\'s deadline', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eunconf${Date.now()}`;
  let holder;

  const isUp = async () => (await listAppContainers(holder.container))
    .some((c) => c.name === `flux${appName}_${appName}` && c.status?.startsWith('Up'));
  const appDatabaseCurrent = async () => (await holder.getTestState('orchestrator'))?.appDatabase === true;

  // FluxOS started again with the build of its app database held, the app's container
  // stopped where it has one.
  async function restartUnbuilt({ stopApp }) {
    await crashFluxos(holder.container, { hold: true });
    if (stopApp) {
      const stopped = await stopAppContainer(holder.container, appName, appName);
      if (stopped.exitCode !== 0) throw new Error(`could not stop ${appName}: ${stopped.output}`);
    }
    await restoreStartConfig(holder.container);
    await patchConfigAtNextStart(holder.container, START_PATCH);
    const anchor = holder.getLastEventId();
    const releasedAt = Date.now();
    await releaseFluxos(holder.container, { readyTimeoutMs: 120000 });
    return { anchor, releasedAt };
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this, nodes: NODES, tickerAutostart: false,
    });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];

    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'unconfirmed boot',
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
    await installOnNodes(env, app, [HOLDER]);
    await waitFor(isUp, { timeout: 300000, interval: 3000, label: 'the app runs on the holder' });
  });

  afterTeardown(async function () {
    if (holder) {
      await clearNodeStatus(holder.ip).catch(() => {});
      await restoreStartConfig(holder.container).catch(() => {});
    }
    await env?.teardown();
  });

  describe('started confirmed', function () {
    let start;

    before(async function () {
      this.timeout(300000);
      start = await restartUnbuilt({ stopApp: true });
    });

    it('is not held out of service when its deadline passes', async function () {
      this.timeout(PAST_DEADLINE_MS + 60000);
      await assertNoEvent(holder, 'dos:changed', (d) => BOOT_HOLD.test(d?.dosMessage ?? ''),
        Math.max(1000, start.releasedAt + PAST_DEADLINE_MS - Date.now()), { afterId: start.anchor });
      expect(await appDatabaseCurrent(), 'fixture: the app database became ready, so the deadline was met').to.equal(false);
      const { data: dos } = await holder.getDOSState();
      expect(dos.dosMessage ?? '', 'held out of service by boot').to.not.match(BOOT_HOLD);
    });

    it('removes its apps at the deadline, and settles', async function () {
      this.timeout(180000);
      const settled = await holder.waitForEvent('boot:settled', () => true, 120000, { afterId: start.anchor });
      expect(settled.data.decision).to.equal('appsUndecided');
      await holder.waitForEvent('app:removed', (d) => d.name === appName, 120000, { afterId: start.anchor });
    });

    it('gives fluxbench its login phrase', async function () {
      this.timeout(60000);
      const phrase = await holder.request('GET', '/id/loginphrase');
      expect(phrase.status).to.equal(200);
      expect(phrase.data?.status, JSON.stringify(phrase.data)).to.equal('success');
    });
  });

  describe('started expired', function () {
    let start;

    before(async function () {
      this.timeout(300000);
      await setNodeStatus(holder.ip, 'EXPIRED');
      start = await restartUnbuilt({ stopApp: false });
    });

    it('decides it may run no app', async function () {
      this.timeout(180000);
      const settled = await holder.waitForEvent('boot:settled', () => true, 120000, { afterId: start.anchor });
      expect(settled.data.decision).to.equal('notConfirmed');
    });

    it('is not held out of service when its deadline passes', async function () {
      this.timeout(PAST_DEADLINE_MS + 60000);
      await assertNoEvent(holder, 'dos:changed', (d) => BOOT_HOLD.test(d?.dosMessage ?? ''),
        Math.max(1000, start.releasedAt + PAST_DEADLINE_MS - Date.now()), { afterId: start.anchor });
      expect(await appDatabaseCurrent(), 'fixture: the app database became ready, so the deadline was met').to.equal(false);
      const { data: dos } = await holder.getDOSState();
      expect(dos.dosMessage ?? '', 'held out of service by boot').to.not.match(BOOT_HOLD);
    });
  });
});
