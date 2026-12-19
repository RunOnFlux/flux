/*
 * A node restarted while cut off from the network leaves its apps to their lapse.
 * With no peer it cannot sync, so its app database is not ready by boot's deadline;
 * boot then removes nothing. After a FluxOS restart its apps run on; after a reboot
 * (its app containers stopped) it starts none. A peer back before the app's location
 * record lapses brings the app database and boot decides the apps as usual: running
 * on, or started. No peer by then, and the app goes as its record lapses (its last
 * announcement the network heard, plus locationTtlS), started or not.
 *
 * The node is cut off at itself (env.isolate) before each restart. A FluxOS restart
 * leaves the app's container running; a reboot is FluxOS killed and held, the app's
 * container stopped, and FluxOS started again, as 4806 does. bootDeadlineMs is 60 s
 * here, and locationTtlS 300 s, so a record outlives boot's deadline: announcements
 * go out every 144 s, and a record lapses 141 to 285 s after the node's last one. The
 * cases set the app's record, on every node, while FluxOS is held stopped: to lapse 45 s
 * past boot's deadline where the lapse is the subject, an hour on where a peer comes
 * back first.
 *
 * Holding the network (the peers gate open) with the app database still not ready, boot
 * removes the apps: 4806.
 *
 * A node shut down while it cannot be heard neither sends nor records its shutdown, so
 * its own location records keep their expiry and match the network's; heard, it
 * records it, and its own records and its peers' are shortened alike. A shutdown is
 * staged as systemd stages one (shutdownFluxosGracefully).
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes, installSeededOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { pushImage } from '../framework/registry-helper.js';
import {
  containerStartedAt, crashFluxos, getAppContainerStatus, releaseFluxos, shutdownFluxosGracefully, stopAppContainer,
} from '../framework/container.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { dbClient, extendAppLocationEverywhere } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const SUBJECT = 1;
// test-infra/config/shared.js system.bootDeadlineMs.
const BOOT_DEADLINE_MS = 60000;
const LOCATION_TTL_S = 300;
// A lapse case sets its record to lapse this long after FluxOS comes back: past boot's
// deadline, so boot has left the app to its lapse first.
const LAPSE_AFTER_MS = BOOT_DEADLINE_MS + 45000;
// A case whose peer comes back before the lapse sets its record to lapse this long on.
const LASTS_MS = 60 * 60 * 1000;
const NODES = 4;
// appConstants ANNOUNCE_INTERVAL_MS for LOCATION_TTL_S.
const ANNOUNCE_MS = Math.floor((LOCATION_TTL_S * 1000 * 0.96) / 2 / 1000) * 1000;
// ownLocationLapse LAPSE_MARGIN_MS: the lapse acts this long before the record does.
const LAPSE_MARGIN_MS = 15000;
const PEERS_GONE_MS = 30000;

describe('a node restarted while cut off', function () {
  let env;
  let app;
  dumpLogsOnFailure(() => env);
  const subject = () => env.clients[SUBJECT];
  const nodeIp = subnet.nodeIp(SUBJECT + 1);
  const appName = `e2ecutboot${Date.now()}`;
  const containerName = `fluxweb_${appName}`;

  const peersOf = async () => {
    const [outbound, inbound] = await Promise.all([subject().getPeers(), subject().getIncomingPeers()]);
    return [...new Set([...(outbound.data || []), ...(inbound.data || [])])];
  };
  const untilPeered = () => waitFor(async () => (await peersOf()).length > 0, {
    timeout: 180000, interval: 1000, label: 'the node has a peer',
  });
  const untilAlone = () => waitFor(async () => (await peersOf()).length === 0, {
    timeout: PEERS_GONE_MS, interval: 500, label: 'the node has no peer',
  });
  const status = async () => (await getAppContainerStatus(subject().container, appName, { all: true }))?.status ?? null;
  const running = async () => (await status())?.startsWith('Up') ?? false;
  const installed = async () => (await dbClient(SUBJECT + 1).localAppNames()).includes(appName);
  const ownRow = async () => (await dbClient(SUBJECT + 1).getAppLocations(appName)).find((row) => row.ip.split(':')[0] === nodeIp);
  const peerRow = async () => (await dbClient(1).getAppLocations(appName)).find((row) => row.ip.split(':')[0] === nodeIp);
  // This node's own shutdowns in its event log, recorded after `since`.
  const ownShutdowns = async (since) => (await dbClient(SUBJECT + 1).getAppStateEvents({ ip: `${nodeIp}:16127`, type: 'sigterm' }))
    .filter((event) => new Date(event.createdAt ?? event.broadcastedAt ?? 0).getTime() >= since);
  const expiryOf = (row) => new Date(row?.expireAt ?? 0).getTime();
  const namesApp = (d) => (d.apps ?? []).some((a) => a.name === appName);
  const heardAnnouncing = (mark) => subject().waitForEvent('app:running', namesApp, ANNOUNCE_MS + 30000, { afterId: mark });
  const lapsedApp = (mark, timeout) => subject().waitForEvent('apps:ownLocationsLapsed', (d) => d.names.includes(appName), timeout, { afterId: mark });

  // Cut off once the app's record has just been renewed, so it outlives boot's deadline.
  async function cutOff() {
    await untilPeered();
    await heardAnnouncing(subject().getLastEventId());
    const mark = subject().getLastEventId();
    const lapsesAt = expiryOf(await ownRow());
    await env.isolate(SUBJECT);
    await untilAlone();
    return { mark, lapsesAt };
  }

  // Cut off, then FluxOS held stopped while the app's record, on every node, is set to
  // lapse `lapsesAfterMs` on: what its last announcement before the cut would leave,
  // without waiting out a record's whole life. With `reboot` the app's container is
  // stopped too. Resolves to when the record lapses.
  async function cutOffLapsing({ reboot: rebooted, lapsesAfterMs = LAPSE_AFTER_MS }) {
    await untilPeered();
    const mark = subject().getLastEventId();
    await env.isolate(SUBJECT);
    await untilAlone();
    await crashFluxos(subject().container, { hold: true });
    if (rebooted) {
      const stopped = await stopAppContainer(subject().container, appName, 'web');
      if (stopped.exitCode !== 0) throw new Error(`could not stop ${appName}: ${stopped.output}`);
    }
    const lapsesAt = Date.now() + lapsesAfterMs;
    if ((await extendAppLocationEverywhere(NODES, appName, nodeIp, lapsesAfterMs)).some((n) => n < 1)) throw new Error('a node has no record of the app');
    await releaseFluxos(subject().container, { readyTimeoutMs: 120000 });
    return { mark, lapsesAt };
  }

  // Boot's deadline passed with no peer, and boot removed nothing (canary: it waits).
  async function awaitingPeers(mark) {
    const waiting = await subject().waitForEvent('boot:awaitingAppDatabase', (d) => d.below === 'peers', BOOT_DEADLINE_MS + 90000, { afterId: mark });
    expect(waiting.data.unmet, 'what boot waits for').to.include('the app database ready');
    expect(await installed(), 'the app is installed').to.equal(true);
  }

  before(async function () {
    this.timeout(720000);
    env = await createTestEnv({
      hookCtx: this, nodes: NODES, configOverrides: { fluxapps: { locationTtlS: LOCATION_TTL_S } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: 'web',
        description: 'runs on a node restarted while cut off',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [],
        environmentParameters: [],
        commands: [],
        containerPorts: [],
        containerData: '/data',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await installOnNodes(env, app, [SUBJECT]);
  });

  afterEach(async function () {
    await env?.rejoin(SUBJECT).catch(() => {});
  });

  afterTeardown(async function () {
    await env?.rejoin(SUBJECT).catch(() => {});
    await env?.teardown();
  });

  it('runs its app on past boot\'s deadline after a FluxOS restart, and decides it once a peer is back', async function () {
    this.timeout(ANNOUNCE_MS + BOOT_DEADLINE_MS + 420000);
    const startedAt = await containerStartedAt(subject().container, containerName);
    const { mark } = await cutOffLapsing({ reboot: false, lapsesAfterMs: LASTS_MS });

    await awaitingPeers(mark);
    expect(await running(), 'the app runs past boot\'s deadline').to.equal(true);
    const backMark = subject().getLastEventId();

    await env.rejoin(SUBJECT);

    const settled = await subject().waitForEvent('boot:settled', () => true, 180000, { afterId: backMark });
    expect(settled.data.decision, 'what boot decided').to.equal('reconciled');
    await heardAnnouncing(backMark);
    expect(await containerStartedAt(subject().container, containerName), 'the app restarted').to.equal(startedAt);
  });

  it('starts no app after a reboot, and starts it once a peer is back', async function () {
    this.timeout(ANNOUNCE_MS + BOOT_DEADLINE_MS + 480000);
    const { mark } = await cutOffLapsing({ reboot: true, lapsesAfterMs: LASTS_MS });

    await awaitingPeers(mark);
    expect(await running(), 'the app started with no peer').to.equal(false);
    const backMark = subject().getLastEventId();

    await env.rejoin(SUBJECT);

    const settled = await subject().waitForEvent('boot:settled', () => true, 180000, { afterId: backMark });
    expect(settled.data.decision, 'what boot decided').to.equal('reconciled');
    await waitFor(running, { timeout: 120000, interval: 2000, label: 'the app is started' });
  });

  it('neither sends nor records its shutdown while cut off, its records keeping their expiry', async function () {
    this.timeout(ANNOUNCE_MS + 300000);
    const { mark, lapsesAt } = await cutOff();
    const shutDownAt = Date.now();

    await shutdownFluxosGracefully(subject().container, { hold: true });
    try {
      expect(await ownShutdowns(shutDownAt), 'its shutdown recorded').to.deep.equal([]);
      expect(expiryOf(await ownRow()), 'its own record shortened').to.equal(lapsesAt);
    } finally {
      await releaseFluxos(subject().container, { readyTimeoutMs: 120000 });
    }
    await awaitingPeers(mark);
    await env.rejoin(SUBJECT);
    await subject().waitForEvent('boot:settled', () => true, 180000, { afterId: mark });
    await heardAnnouncing(subject().getLastEventId());
  });

  it('removes its running app as its record lapses after a FluxOS restart', async function () {
    this.timeout(LAPSE_AFTER_MS + 300000);
    const { mark, lapsesAt } = await cutOffLapsing({ reboot: false });

    await awaitingPeers(mark);
    expect(await running(), 'the app runs past boot\'s deadline').to.equal(true);
    await lapsedApp(mark, lapsesAt - Date.now() + 60000);

    expect(Date.now(), 'removed before its record lapsed').to.be.at.least(lapsesAt - LAPSE_MARGIN_MS - 3000);
    await waitFor(async () => !(await installed()), { timeout: 120000, interval: 2000, label: 'the app is removed' });
  });

  it('removes its app unstarted as its record lapses after a reboot', async function () {
    this.timeout(LAPSE_AFTER_MS + 480000);
    await env.rejoin(SUBJECT);
    await untilPeered();
    // Back in service: a node whose network is lost refuses the login an install needs.
    await waitFor(async () => (await subject().getHealth())?.status === 'success', {
      timeout: 120000, interval: 2000, label: '/flux/health fit again',
    });
    await installSeededOnNodes(env, app, [SUBJECT]);
    const { mark, lapsesAt } = await cutOffLapsing({ reboot: true });

    await awaitingPeers(mark);
    expect(await running(), 'the app started with no peer').to.equal(false);
    await lapsedApp(mark, lapsesAt - Date.now() + 60000);

    expect(Date.now(), 'removed before its record lapsed').to.be.at.least(lapsesAt - LAPSE_MARGIN_MS - 3000);
    await waitFor(async () => !(await installed()), { timeout: 120000, interval: 2000, label: 'the app is removed' });
    const actuated = subject().getEventBuffer().filter((e) => e.id > mark && e.event === 'reconciler:actuated'
      && String(e.data?.identifier ?? '').includes(appName));
    expect(actuated, 'the reconciler acted on the app before its removal').to.deep.equal([]);
  });

  it('sends and records its shutdown when heard, its records and its peers\' shortened alike', async function () {
    this.timeout(ANNOUNCE_MS + 300000);
    await env.rejoin(SUBJECT);
    await untilPeered();
    await waitFor(async () => (await subject().getHealth())?.status === 'success', {
      timeout: 120000, interval: 2000, label: '/flux/health fit again',
    });
    if (!(await installed())) await installSeededOnNodes(env, app, [SUBJECT]);
    await heardAnnouncing(subject().getLastEventId());
    const lapsesAt = expiryOf(await ownRow());
    const shutDownAt = Date.now();

    await shutdownFluxosGracefully(subject().container, { hold: true });
    try {
      expect(await ownShutdowns(shutDownAt), 'its shutdown recorded').to.have.length(1);
      expect(expiryOf(await ownRow()), 'its own record shortened').to.be.below(lapsesAt);
      await waitFor(async () => expiryOf(await peerRow()) < lapsesAt, {
        timeout: 60000, interval: 2000, label: 'a peer shortens its record of the app on the node',
      });
      expect(expiryOf(await peerRow()), 'its record and a peer\'s agree').to.equal(expiryOf(await ownRow()));
    } finally {
      await releaseFluxos(subject().container, { readyTimeoutMs: 120000 });
    }
  });
});
