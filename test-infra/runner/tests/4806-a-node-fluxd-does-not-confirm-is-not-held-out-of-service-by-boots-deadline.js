/*
 * A node fluxd does not confirm keeps no app locations, and its apps are removed for
 * it. Boot's deadline has nothing to keep for it, so it does not hold the node out of
 * service, and a hold it set already lifts once fluxd stops confirming the node.
 * Held, such a node could never be confirmed again: an unconfirmed node has no peers,
 * so its app database is never ready by the deadline, and fluxbench signs no
 * confirmation for a node out of service.
 *
 * The holder runs an app, then FluxOS is killed and held, the app's container
 * stopped, and the holder started again with a short deadline, no block fallback,
 * no discovery of its own and every other node refused at its API port: nothing can
 * make its app database ready. Started expired, boot removes its app and the
 * deadline passes with no hold. Started confirmed, the deadline holds it; once fluxd
 * says it has expired, the hold lifts.
 *
 * The canaries: the app database is still not ready when each deadline passes, and
 * the confirmed start is held at its deadline.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  blockPeerAccess, crashFluxos, listAppContainers, patchConfigAtNextStart, releaseFluxos, restoreStartConfig, stopAppContainer, unblockPeerAccess,
} from '../framework/container.js';
import { setNodeStatus, clearNodeStatus } from '../framework/daemon-control.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const HOLDER = 1;
const API_PORT = 16127;
const BOOT_DEADLINE_MS = 60000;
// Past the deadline by more than a deadline check takes.
const PAST_DEADLINE_MS = BOOT_DEADLINE_MS + 20000;
const START_PATCH = { system: { bootDeadlineMs: BOOT_DEADLINE_MS }, fluxapps: { appSyncFallbackMinutes: 60 } };
const BOOT_HOLD = /^boot did not meet/;

describe('a node fluxd does not confirm is not held out of service by boot\'s deadline', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eunconf${Date.now()}`;
  let holder;
  let others;

  const isUp = async () => (await listAppContainers(holder.container))
    .some((c) => c.name === `flux${appName}_${appName}` && c.status?.startsWith('Up'));
  const dbReady = async () => (await holder.getTestState('orchestrator'))?.dbReady === true;

  // FluxOS started again with nothing able to make its app database ready, the app's
  // container stopped where it has one.
  async function restartPeerless({ stopApp }) {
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
      hookCtx: this, nodes: NODES, tickerAutostart: false, rejoinOnRestart: false,
    });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];
    others = env.clients.filter((_c, i) => i !== HOLDER).map((c) => c.ip);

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
    await blockPeerAccess(holder.container, others, API_PORT);
  });

  afterTeardown(async function () {
    if (holder) {
      await clearNodeStatus(holder.ip).catch(() => {});
      await unblockPeerAccess(holder.container, others, API_PORT).catch(() => {});
      await restoreStartConfig(holder.container).catch(() => {});
    }
    await env?.teardown();
  });

  describe('started expired', function () {
    let start;

    before(async function () {
      this.timeout(300000);
      await setNodeStatus(holder.ip, 'EXPIRED');
      start = await restartPeerless({ stopApp: true });
    });

    it('decides to remove every app, and removes them', async function () {
      this.timeout(180000);
      const settled = await holder.waitForEvent('boot:settled', () => true, 120000, { afterId: start.anchor });
      expect(settled.data.decision).to.equal('notConfirmed');
      await holder.waitForEvent('app:removed', (d) => d.name === appName, 120000, { afterId: start.anchor });
    });

    it('is not held out of service when its deadline passes with its app database not ready', async function () {
      this.timeout(PAST_DEADLINE_MS + 60000);
      await assertNoEvent(holder, 'dos:changed', (d) => BOOT_HOLD.test(d?.dosMessage ?? ''),
        Math.max(1000, start.releasedAt + PAST_DEADLINE_MS - Date.now()), { afterId: start.anchor });
      expect(await dbReady(), 'fixture: the app database became ready, so the deadline was met').to.equal(false);
      const { data: dos } = await holder.getDOSState();
      expect(dos.dosMessage ?? '', 'held out of service by boot').to.not.match(BOOT_HOLD);
    });
  });

  describe('started confirmed, then expired', function () {
    let start;

    before(async function () {
      this.timeout(300000);
      await clearNodeStatus(holder.ip);
      start = await restartPeerless({ stopApp: false });
    });

    it('is held out of service when its deadline passes with its app database not ready', async function () {
      this.timeout(PAST_DEADLINE_MS + 60000);
      await holder.waitForEvent('dos:changed', (d) => BOOT_HOLD.test(d?.dosMessage ?? ''),
        Math.max(1000, start.releasedAt + PAST_DEADLINE_MS - Date.now()), { afterId: start.anchor });
      expect(await dbReady(), 'fixture: the app database became ready').to.equal(false);
    });

    it('is no longer held once fluxd says it has expired', async function () {
      this.timeout(180000);
      const anchor = holder.getLastEventId();
      await setNodeStatus(holder.ip, 'EXPIRED');
      await holder.waitForEvent('confirmation:changed', (d) => d.confirmed === false, 90000, { afterId: anchor });
      await waitFor(async () => {
        const { data: dos } = await holder.getDOSState();
        return !BOOT_HOLD.test(dos.dosMessage ?? '');
      }, { timeout: 60000, interval: 2000, label: 'boot\'s hold lifted' });
      expect(await dbReady(), 'fixture: the app database became ready').to.equal(false);
    });
  });
});
