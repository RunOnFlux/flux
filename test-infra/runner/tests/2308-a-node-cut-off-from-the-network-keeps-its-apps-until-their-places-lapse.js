// weight: heavy
/*
 * A node cut off from the network keeps its apps for as long as the network lists
 * them there. Once it has held fewer than appSyncDegradedThreshold peers (the network
 * gate) for the absence grace (absenceGraceS) the network is lost and the node is out
 * of service
 * (/flux/health and /id/loginphrase refuse it, so FluxBench signs nothing for it); its apps run on, and no
 * availability check runs. Without the network it cannot be heard, so it announces
 * nothing and renews no record of its apps. Each app goes once the node's own location
 * record of it lapses - its last announcement the network heard, plus locationTtlS -
 * which is when every other node drops it, and not before. Heard again, it announces at once, which renews the records: the node
 * is back in service and its apps never stopped. A node fluxd stops confirming forgets
 * its loss (and, unconfirmed, loses its apps as any unconfirmed node does, so that case
 * runs last).
 *
 * The network is cut at the node (env.isolate): every other node of the fleet is
 * dropped both ways, while its fluxd, mongo and the runner stay reachable. Peers ping
 * every 2 s, so a cut node loses its peers in seconds, and absenceGraceS is 30 s.
 * locationTtlS is 300 s here, so a record outlasts
 * the loss window: announcements go out every 144 s, and a record lapses 141 to 285 s
 * after the cut, less nothing the suite controls. The lapse runs on the node's own
 * timers, which the harness clock does not move, so the lapse cases wait it out.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { pushImage } from '../framework/registry-helper.js';
import { containerStartedAt, getAppContainerStatus } from '../framework/container.js';
import { setNodeStatus, clearNodeStatus } from '../framework/daemon-control.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { dbClient } from '../framework/db-client.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { announceIntervalMs } from '../framework/coupled-knobs.js';

const subnet = getSubnetConfig();
const SUBJECT = 1;
// test-infra/config/shared.js fluxapps.absenceGraceS.
const CONFIRM_MS = 30000;
// Where a gate's grace has run out and it has not yet confirmed its loss (fluxEventBus).
const GRACE_RAN_OUT = 'gate:beforeLossConfirmed';
// A cut node's peers are gone within this.
const PEERS_GONE_MS = 30000;
const LOCATION_TTL_S = 300;
// shared.js fluxapps.lapseMarginS: the lapse acts this long before the record does.
const LAPSE_MARGIN_S = 2;
const LAPSE_MARGIN_MS = LAPSE_MARGIN_S * 1000;
const ANNOUNCE_MS = announceIntervalMs(LOCATION_TTL_S, LAPSE_MARGIN_S);
// shared.js availabilityRecheckMs: how soon a failed availability check is run again.
const AVAILABILITY_RECHECK_MS = 20000;
const OUT_OF_SERVICE = 'is out of service once it has held no peer for the absence grace, its app running';

describe('a node cut off from the network', function () {
  let env;
  // Where the cut the out-of-service case makes, which the next case continues from, began.
  let cutMark;
  dumpLogsOnFailure(() => env);
  const subject = () => env.clients[SUBJECT];
  const nodeIp = subnet.nodeIp(SUBJECT + 1);
  const appName = `e2ecutoff${Date.now()}`;
  const containerName = `fluxweb_${appName}`;

  const peersOf = async () => {
    const [outbound, inbound] = await Promise.all([subject().getPeers(), subject().getIncomingPeers()]);
    return [...new Set([...(outbound.data || []), ...(inbound.data || [])])];
  };
  const untilPeered = () => waitFor(async () => (await peersOf()).length > 0, {
    timeout: 120000, interval: 1000, label: 'the node has a peer',
  });
  const untilAlone = () => waitFor(async () => (await peersOf()).length === 0, {
    timeout: PEERS_GONE_MS, interval: 500, label: 'the node has no peer',
  });
  const running = async () => (await getAppContainerStatus(subject().container, appName))?.status?.startsWith('Up') ?? false;
  const installed = async () => (await dbClient(SUBJECT + 1).localAppNames()).includes(appName);
  const health = async () => (await subject().getHealth()) ?? {};
  // This node's own record of the app here, and a peer's.
  const rowOn = async (dbIndex) => (await dbClient(dbIndex).getAppLocations(appName)).find((row) => row.ip.split(':')[0] === nodeIp);
  const ownRow = () => rowOn(SUBJECT + 1);
  const peerRow = () => rowOn(1);
  const expiryOf = (row) => new Date(row?.expireAt ?? 0).getTime();
  const eventsSince = (name, mark) => subject().getEventBuffer().filter((e) => e.id > mark && e.event === name);
  const namesApp = (d) => (d.apps ?? []).some((a) => a.name === appName);
  const heardAnnouncing = (mark) => subject().waitForEvent('app:running', namesApp, ANNOUNCE_MS + 30000, { afterId: mark });
  const noPeerRefusals = async () => (await subject().getTestCounters())?.['availability:refused']?.noPeer ?? 0;
  const lapsedApp = (mark, timeout) => subject().waitForEvent('apps:ownLocationsLapsed', (d) => d.names.includes(appName), timeout, { afterId: mark });

  before(async function () {
    this.timeout(720000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, configOverrides: { fluxapps: { locationTtlS: LOCATION_TTL_S } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: 'web',
        description: 'runs on a node that is cut off',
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
    await waitFor(async () => Boolean(await peerRow()), { timeout: ANNOUNCE_MS + 60000, interval: 2000, label: 'a peer lists the app on the node' });
  });

  // Every case but the one the next case continues from ends with the node rejoined,
  // so one that fails leaves the next its network.
  afterEach(async function () {
    if (this.currentTest.title === OUT_OF_SERVICE && this.currentTest.state === 'passed') return;
    await env?.rejoin(SUBJECT).catch(() => {});
  });

  afterTeardown(async function () {
    await clearNodeStatus(nodeIp).catch(() => {});
    await env?.rejoin(SUBJECT).catch(() => {});
    await env?.teardown();
  });

  // The grace's confirmation is held from before the cut until a peer is back, so a
  // rejoin that takes longer than the grace still lands inside it.
  it('keeps serving through a loss shorter than the absence grace', async function () {
    this.timeout(PEERS_GONE_MS + CONFIRM_MS + 180000);
    await untilPeered();
    const mark = subject().getLastEventId();

    await subject().holdCheckpoint(GRACE_RAN_OUT, 'network');
    try {
      await env.isolate(SUBJECT);
      await subject().waitForEvent('network:lost', () => true, PEERS_GONE_MS, { afterId: mark });
      await env.rejoin(SUBJECT);
      await subject().waitForEvent('network:back', () => true, 120000, { afterId: mark });
    } finally {
      await subject().releaseCheckpoint(GRACE_RAN_OUT, 'network');
    }

    await assertNoEvent(subject(), 'network:lossConfirmed', () => true, 5000, { afterId: mark });
    expect(await running(), 'the app runs').to.equal(true);
    await untilPeered();
  });

  it(OUT_OF_SERVICE, async function () {
    this.timeout(PEERS_GONE_MS + CONFIRM_MS + 3 * AVAILABILITY_RECHECK_MS + 180000);
    await untilPeered();
    const mark = subject().getLastEventId();
    cutMark = mark;

    await env.isolate(SUBJECT);
    await untilAlone();
    const aloneAt = Date.now();
    await subject().waitForEvent('network:lossConfirmed', () => true, CONFIRM_MS + 30000, { afterId: mark });

    expect(Date.now() - aloneAt, 'out of service before the absence grace had passed').to.be.at.least(CONFIRM_MS - 2000);
    const refused = await health();
    expect(refused.status, 'what /flux/health answers').to.equal('error');
    expect(refused.data?.failed, 'the check that refused it').to.equal('network');
    // FluxBench 6.3.1 and 6.4.0 ask /id/loginphrase; 7.0.0 asks /flux/health.
    const login = await subject().getLoginPhrase();
    expect([login.status, login.data?.name], 'what /id/loginphrase answers').to.deep.equal(['error', 'NETWORK']);
    expect(await running(), 'the app runs').to.equal(true);
    const dos = (await subject().getDOSState()).data ?? {};
    expect(dos.dosState ?? 0, 'DOS raised for a lost network').to.be.at.most(10);
    // Canary: the availability check is asked, and refused for want of a peer. Once it
    // has been refused no check is in flight, and none runs after.
    const refusals = await noPeerRefusals();
    await waitFor(async () => (await noPeerRefusals()) > refusals, {
      timeout: 60000, interval: 2000, label: 'the availability check refused with no peer',
    });
    await assertNoEvent(subject(), 'availability:checked', () => true, 3 * AVAILABILITY_RECHECK_MS);
  });

  it('is back in service as soon as a peer connects, announcing at once, its app never stopped', async function () {
    this.timeout(ANNOUNCE_MS + 180000);
    const mark = cutMark;
    const startedAt = await containerStartedAt(subject().container, containerName);
    const lapsesAt = expiryOf(await peerRow());
    // An announcement cycle no peer heard since the cut, so the one heard next renews the records.
    await subject().waitForEvent('app:announcementUnheard', () => true, ANNOUNCE_MS + 30000, { afterId: mark });
    expect(eventsSince('app:running', mark), 'announced with no peer to hear it').to.deep.equal([]);
    expect(Date.now(), 'fixture: back before the record lapses').to.be.below(lapsesAt - LAPSE_MARGIN_MS - 20000);
    const backMark = subject().getLastEventId();

    await env.rejoin(SUBJECT);

    await subject().waitForEvent('network:back', () => true, 120000, { afterId: backMark });
    const rejoinedAt = Date.now();
    await heardAnnouncing(backMark);
    expect(Date.now() - rejoinedAt, 'announced once heard, not on the next interval').to.be.below(ANNOUNCE_MS / 2);
    await waitFor(async () => expiryOf(await peerRow()) > lapsesAt, {
      timeout: 60000, interval: 2000, label: 'a peer renews its record of the app on the node',
    });
    await waitFor(async () => (await health()).status === 'success', { timeout: 60000, interval: 2000, label: '/flux/health fit again' });
    expect(await containerStartedAt(subject().container, containerName), 'the app restarted').to.equal(startedAt);
    expect(eventsSince('apps:ownLocationsLapsed', mark), 'the app lapsed').to.deep.equal([]);
  });

  it('removes its app once its own record of it lapses, and not before', async function () {
    // An announcement before the cut, the record's life, and a cycle once heard again.
    this.timeout(2 * ANNOUNCE_MS + PEERS_GONE_MS + LOCATION_TTL_S * 1000 + 240000);
    await untilPeered();
    await heardAnnouncing(subject().getLastEventId());
    const mark = subject().getLastEventId();

    await env.isolate(SUBJECT);
    await untilAlone();
    const lapsesAt = expiryOf(await ownRow());
    await lapsedApp(mark, lapsesAt - Date.now() + 60000);

    expect(Date.now(), 'removed before its record lapsed').to.be.at.least(lapsesAt - LAPSE_MARGIN_MS - 3000);
    await waitFor(async () => !(await installed()), { timeout: 120000, interval: 2000, label: 'the app is removed' });
    const backMark = subject().getLastEventId();
    await env.rejoin(SUBJECT);
    await untilPeered();
    // Heard again, its next announcement cycle names the app only for a new install of
    // it (the spawner may place it here again), never the removed one. The cycle's
    // snapshot is published whether or not it names anything.
    const snapshot = await subject().waitForEvent('app:snapshot', () => true, ANNOUNCE_MS + 30000, { afterId: backMark });
    const installedAgain = subject().getEventBuffer()
      .some((e) => e.event === 'app:installed' && e.data?.name === appName && e.id > backMark && e.id < snapshot.id);
    expect(snapshot.data.named.includes(appName) && !installedAgain, 'named the app it removed').to.equal(false);
  });

  it('forgets its loss when fluxd stops confirming it', async function () {
    this.timeout(PEERS_GONE_MS + 2 * CONFIRM_MS + 300000);
    await untilPeered();
    const mark = subject().getLastEventId();
    await env.isolate(SUBJECT);
    await untilAlone();
    await subject().waitForEvent('network:lost', () => true, 30000, { afterId: mark });

    await setNodeStatus(nodeIp, 'expired');

    await subject().waitForEvent('network:lossForgotten', () => true, 60000, { afterId: mark });
    await assertNoEvent(subject(), 'network:lossConfirmed', () => true, CONFIRM_MS + 15000, { afterId: mark });
    await clearNodeStatus(nodeIp);
  });
});
