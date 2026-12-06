/*
 * A node's location records name its address, so boot checks an app's place only
 * once it knows that address: it is one of the conditions boot's deadline waits on.
 * While the node has none, boot decides nothing - no app it found stopped is started
 * or removed. Once the address comes back boot decides as usual; if it has not come
 * back by the deadline, the node is held out of service naming the address, and that
 * hold's removal unloads the apps.
 *
 * Without an address: the holder's FluxOS is killed and held, its app's container
 * stopped, its own record of the app made to outlive the restart, and FluxOS comes
 * back with boot held just before its wait for the app database and the address.
 * Once the database is ready the benchmark stops reporting the node's address; once
 * the node has lost it (ownAddress:lost), boot is let go. The benchmark's own ask
 * interval is far inside the window held here, so the node would read no address if
 * it looked.
 *
 * Never an address: the benchmark reports none from before FluxOS comes back, past a
 * shortened deadline. This case runs last: the hold removes the app.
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
import { waitFor } from '../framework/wait.js';
import { sleepUnlessInfraDead } from '../framework/infra-death.js';
import { dbClient } from '../framework/db-client.js';
import { setBenchmarkUnresolved } from '../framework/daemon-control.js';
import { socketAddr } from '../framework/state-events.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const HOLDER = 1;
const RECORD_OUTLIVES_MS = 60 * 60 * 1000;
const BEFORE_WAIT = 'boot:beforeSyncWait';
// Far past every wait the address case holds boot through.
const LONG_DEADLINE_MS = 600000;
// Longer than the node takes to boot with its address withheld from the start.
const SHORT_DEADLINE_MS = 120000;
// Many benchmark asks: the case watches boot, not the node going out of service for
// having no public address.
const PUBLIC_IP_ASKS_BEFORE_DOS = 200;
// Boot, let go without an address, is watched this long for a decision it must not make.
const UNDECIDED_WINDOW_MS = 45000;

describe('boot checks its apps\' places only once it knows its address', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eaddressboot${Date.now()}`;
  let holder;
  let holderDb;
  let holderAddress;

  const isUp = async () => (await listAppContainers(holder.container))
    .some((c) => c.name === `flux${appName}_${appName}` && c.status?.startsWith('Up'));

  async function restartStopped(patch) {
    await crashFluxos(holder.container, { hold: true });
    const stopped = await stopAppContainer(holder.container, appName, appName);
    if (stopped.exitCode !== 0) throw new Error(`could not stop ${appName}: ${stopped.output}`);
    await patchConfigAtNextStart(holder.container, { fluxapps: { publicIpAsksBeforeDos: PUBLIC_IP_ASKS_BEFORE_DOS }, ...patch });
    if (await holderDb.extendAppLocation(appName, holder.ip, RECORD_OUTLIVES_MS) < 1) {
      throw new Error('the holder has no location record of the app to keep');
    }
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: NODES, tickerAutostart: false });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];
    holderDb = dbClient(HOLDER + 1);
    holderAddress = socketAddr(HOLDER + 1);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'boot without an address',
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
    if (holderAddress) await setBenchmarkUnresolved(holderAddress, false).catch(() => {});
    if (holder) await restoreStartConfig(holder.container).catch(() => {});
    await env?.teardown();
  });

  describe('an address lost while boot waits', function () {
    let anchor;
    let lost;
    let upWhileUndecided;
    let installedWhileUndecided;
    let settledWithoutAddress;
    let settled;

    before(async function () {
      this.timeout(900000);
      await restartStopped({ testCheckpointsHeldAtStart: [BEFORE_WAIT], system: { bootDeadlineMs: LONG_DEADLINE_MS } });
      anchor = holder.getLastEventId();
      await releaseFluxos(holder.container, { readyTimeoutMs: 180000 });
      await holder.waitForEvent('checkpoint:held', (d) => d.name === BEFORE_WAIT, 180000, { afterId: anchor });
      await waitFor(async () => (await holder.getTestState('orchestrator'))?.dbReady === true, {
        timeout: 300000, interval: 2000, label: 'the holder\'s app database is ready',
      });
      const lostFrom = holder.getLastEventId();
      await setBenchmarkUnresolved(holderAddress, true);
      lost = await holder.waitForEvent('ownAddress:lost', () => true, 180000, { afterId: lostFrom }).catch(() => null);
      const releasedFrom = holder.getLastEventId();
      await holder.releaseCheckpoint(BEFORE_WAIT);
      await sleepUnlessInfraDead(UNDECIDED_WINDOW_MS);
      settledWithoutAddress = holder.getEventBuffer().find((e) => e.id > releasedFrom && e.event === 'boot:settled')?.data ?? null;
      upWhileUndecided = await isUp();
      installedWhileUndecided = await holderDb.localAppNames();
      await setBenchmarkUnresolved(holderAddress, false);
      settled = (await holder.waitForEvent('boot:settled', () => true, 180000, { afterId: releasedFrom }).catch(() => null))?.data ?? null;
      await restoreStartConfig(holder.container);
    });

    it('lost its address before boot looked for it', function () {
      expect(lost, 'the holder never lost its address, so boot was never without one').to.not.equal(null);
    });

    it('decides nothing while it has no address: the app neither started nor removed', function () {
      expect(settledWithoutAddress, 'boot decided its apps without an address').to.equal(null);
      expect(upWhileUndecided, 'boot started the app without checking its place').to.equal(false);
      expect(installedWhileUndecided, 'boot removed the app without checking its place').to.include(appName);
    });

    it('decides once the address is back, and keeps the app', async function () {
      this.timeout(240000);
      expect(settled?.decision).to.equal('reconciled');
      await waitFor(isUp, { timeout: 200000, interval: 3000, label: 'the kept app runs' });
    });
  });

  // Runs last: the hold removes the app.
  describe('an address that never comes by the deadline', function () {
    let settled;
    let dos;

    before(async function () {
      this.timeout(600000);
      await restartStopped({ system: { bootDeadlineMs: SHORT_DEADLINE_MS } });
      await setBenchmarkUnresolved(holderAddress, true);
      const anchor = holder.getLastEventId();
      await releaseFluxos(holder.container, { readyTimeoutMs: 180000 });
      settled = (await holder.waitForEvent('boot:settled', () => true, SHORT_DEADLINE_MS + 120000, { afterId: anchor }).catch(() => null))?.data ?? null;
      ({ data: dos } = await holder.getDOSState());
    });

    it('is held out of service by its boot deadline, naming its address', function () {
      expect(settled?.decision, 'boot did not end out of service by its deadline').to.equal('outOfService');
      expect(dos.dosMessage).to.match(/^boot did not meet .*this node's address/);
    });

    it('has the app removed by that hold', async function () {
      this.timeout(240000);
      await waitFor(async () => !(await holderDb.localAppNames()).includes(appName), {
        timeout: 200000, interval: 3000, label: 'the hold removed the app',
      });
    });
  });
});
