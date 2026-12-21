/*
 * A node restarted without the network removes its apps at boot's deadline, and the
 * network does not hear it. With no peer it cannot sync, so its app database is not
 * ready by the deadline: it cannot know which apps it should run, and removes them,
 * as a node holding the network whose app database is not ready does (4806). Not
 * holding the network it cannot be heard, so its removals are not announced, and the
 * network keeps its records of the apps there until they lapse. After a FluxOS restart
 * the app it removes was running; after a reboot (its app containers stopped) it is
 * removed never started.
 *
 * The node is cut off at itself (env.isolate) before each restart. A FluxOS restart
 * leaves the app's container running; a reboot is FluxOS killed and held, the app's
 * container stopped, and FluxOS started again, as 4806 does. The removal cases set the
 * app's record, on every node, while FluxOS is held stopped, to last an hour: the app
 * goes at boot's deadline (bootDeadlineMs, 60 s here), not as its record lapses.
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
  crashFluxos, getAppContainerStatus, releaseFluxos, shutdownFluxosGracefully, stopAppContainer,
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
// A removal case sets the app's record to lapse this long on: past boot's deadline.
const LASTS_MS = 60 * 60 * 1000;
const NODES = 4;
// appConstants ANNOUNCE_INTERVAL_MS for LOCATION_TTL_S.
const ANNOUNCE_MS = Math.floor((LOCATION_TTL_S * 1000 * 0.96) / 2 / 1000) * 1000;
const PEERS_GONE_MS = 30000;

describe('a node restarted without the network', function () {
  let env;
  let app;
  dumpLogsOnFailure(() => env);
  const subject = () => env.clients[SUBJECT];
  const nodeIp = subnet.nodeIp(SUBJECT + 1);
  const appName = `e2ecutboot${Date.now()}`;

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
  async function cutOffLapsing({ reboot: rebooted, lapsesAfterMs = LASTS_MS }) {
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

  // Boot's deadline passed with no peer: boot removed every app, and the app is gone.
  async function removedAtDeadline(mark) {
    const settled = await subject().waitForEvent('boot:settled', () => true, BOOT_DEADLINE_MS + 90000, { afterId: mark });
    expect(settled.data.decision, 'what boot decided').to.equal('appsUndecided');
    await waitFor(async () => !(await installed()), { timeout: 120000, interval: 2000, label: 'the app is removed' });
  }

  // Back in the network and fit, with the app installed and announced.
  async function backWithTheApp() {
    await env.rejoin(SUBJECT);
    await untilPeered();
    // Back in service: a node whose network is lost refuses the login an install needs.
    await waitFor(async () => (await subject().getHealth())?.status === 'success', {
      timeout: 120000, interval: 2000, label: '/flux/health fit again',
    });
    if (!(await installed())) await installSeededOnNodes(env, app, [SUBJECT]);
    await heardAnnouncing(subject().getLastEventId());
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
        description: 'runs on a node restarted without the network',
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

  it('neither sends nor records its shutdown while it cannot be heard, its records keeping their expiry', async function () {
    this.timeout(ANNOUNCE_MS + 300000);
    const { mark, lapsesAt } = await cutOff();
    const shutDownAt = Date.now();

    await shutdownFluxosGracefully(subject().container, { hold: true });
    try {
      expect(await ownShutdowns(shutDownAt), 'its shutdown recorded').to.deep.equal([]);
      expect(expiryOf(await ownRow()), 'its own record shortened').to.equal(lapsesAt);
    } finally {
      await env.rejoin(SUBJECT);
      await releaseFluxos(subject().container, { readyTimeoutMs: 120000 });
    }
    const settled = await subject().waitForEvent('boot:settled', () => true, BOOT_DEADLINE_MS + 90000, { afterId: mark });
    expect(settled.data.decision, 'what boot decided, back in the network').to.equal('reconciled');
  });

  it('sends and records its shutdown when heard, its records and its peers\' shortened alike', async function () {
    this.timeout(ANNOUNCE_MS + 300000);
    await backWithTheApp();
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

  it('removes its running app at boot\'s deadline after a FluxOS restart, unheard', async function () {
    this.timeout(ANNOUNCE_MS + BOOT_DEADLINE_MS + 420000);
    await backWithTheApp();
    const { mark } = await cutOffLapsing({ reboot: false });
    expect(await running(), 'fixture: the app runs through the restart').to.equal(true);

    await removedAtDeadline(mark);

    expect(await peerRow(), 'a peer heard the removal').to.not.equal(undefined);
  });

  it('removes its app at boot\'s deadline after a reboot, never starting it, unheard', async function () {
    this.timeout(ANNOUNCE_MS + BOOT_DEADLINE_MS + 480000);
    await backWithTheApp();
    const { mark } = await cutOffLapsing({ reboot: true });
    expect(await running(), 'fixture: the app stopped by the reboot').to.equal(false);

    await removedAtDeadline(mark);

    expect(await peerRow(), 'a peer heard the removal').to.not.equal(undefined);
    const started = subject().getEventBuffer().filter((e) => e.id > mark && e.event === 'reconciler:actuated'
      && String(e.data?.identifier ?? '').includes(appName));
    expect(started, 'the reconciler acted on the app before its removal').to.deep.equal([]);
  });
});
