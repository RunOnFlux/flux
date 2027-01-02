/*
 * The primary of a g: app leaves, and the holder next in the order has no container: its
 * registry is closed to it, so its rebuild fails. The election passes it over, and the holder
 * after it runs the app. Its own container rebuilt, it is a standby again.
 *
 * Four nodes, the app on three of them (never node 0). The next holder's copy is synced like
 * the other's, so its container is all that tells them apart. The primary leaves by a local
 * removal and takes no app again.
 *
 * The syncthing stub moves no data: that the holder that runs has the primary's is 4304's.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { getAppContainerStatus, killAppContainer } from '../framework/container.js';
import { closeRegistryApart, openRegistryApart, pushImage } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import {
  bootAndPeer, electionOrder, installOnNodes, seedSyncScopedData,
} from '../framework/reconciler-suite.js';
import { followPrimary, getFdmState, resetFdm } from '../framework/fdm-control.js';
import { resetSyncState, setSynced } from '../framework/syncthing-control.js';
import { getSubnetConfig, REGISTRY_FAULTS_HOST } from '../framework/subnet-config.js';
import {
  waitFor, waitForAppRemoved, waitForFolderTakenOn, waitForReconcileActuated,
} from '../framework/wait.js';
import { appId } from '../framework/volume-fixture.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const HOLDERS = [1, 2, 3];
const SPAWNER_BEFORE_PASS = 'spawner:beforePass';

describe('a node with no container of a g: app is not its primary', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2enocont${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const folder = appId(appName);
  let primary;
  let next;
  let last;
  let mark;

  const isUp = async (i) => !!(await getAppContainerStatus(env.clients[i].container, appName))?.status?.startsWith('Up');
  const chosen = (i, afterId) => env.clients[i].getEventBuffer().filter((e) => e.event === 'reconciler:desiredChanged'
    && e.id > afterId && e.data.identifier === identifier && e.data.state === 'running');

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 4, tickerAutostart: false });
    await bootAndPeer(env);
    await resetFdm();
    await resetSyncState();
    await pushImage(appName, 'v1');
    const app = await buildSeedableSyncthingApp({
      name: appName, mode: 'g', instances: HOLDERS.length, repotag: `${REGISTRY_FAULTS_HOST}/${appName}:v1`,
    });
    await followPrimary(appName, { nodes: env.clients.map((c) => new URL(c.url).host), gNames: [folder] });
    const installAfters = HOLDERS.map((i) => env.clients[i].getLastEventId());
    await installOnNodes(env, app, HOLDERS);
    await Promise.all(HOLDERS.map(async (i, k) => {
      await waitForFolderTakenOn(env.clients[i], identifier, 60000, { afterId: installAfters[k] });
      await seedSyncScopedData(env, appName, i);
    }));
    await Promise.all(HOLDERS.map((i) => setSynced({ ip: subnet.nodeIp(i + 1), folder })));
    await waitFor(async () => (await Promise.all(HOLDERS.map(isUp))).filter(Boolean).length === 1, {
      timeout: 180000, interval: 2000, label: 'the election settles on one holder',
    });
    primary = HOLDERS[(await Promise.all(HOLDERS.map(isUp))).indexOf(true)];
    await waitFor(async () => (await getFdmState()).following?.[appName]?.served === subnet.nodeIp(primary + 1), {
      timeout: 180000, interval: 2000, label: 'FDM names the primary',
    });

    const others = HOLDERS.filter((i) => i !== primary).map((i) => subnet.nodeIp(i + 1));
    const orderOf = async (i) => electionOrder((await env.clients[i].getAppLocations(appName)).data)
      .map(({ ip }) => ip.split(':')[0]).filter((ip) => others.includes(ip));
    await waitFor(async () => (await Promise.all(HOLDERS.map(orderOf))).every((order) => order.length === 2), {
      timeout: 120000, interval: 2000, label: 'every holder lists the other two',
    });
    [next, last] = (await orderOf(primary)).map((ip) => HOLDERS.find((i) => subnet.nodeIp(i + 1) === ip));

    mark = env.clients[next].getLastEventId();
    await closeRegistryApart(env.clients[next].container, 'REJECT');
    const removed = await killAppContainer(env.clients[next].container, appName);
    expect(removed.exitCode, removed.output).to.equal(0);
    // The sweep each announcement brings finds it, and the app is kept.
    await waitForReconcileActuated(env.clients[next], identifier, 'recreateFailedKept', 120000, { afterId: mark });
  });

  afterTeardown(async function () {
    if (next !== undefined) await openRegistryApart(env.clients[next].container).catch(() => {});
    await resetFdm().catch(() => {});
    await resetSyncState().catch(() => {});
    await env?.teardown();
  });

  it('the holder after it runs the app once the primary has gone', async function () {
    this.timeout(600000);
    const passedOver = await env.clients[next].getDecisionCount('masterSlave:decision', identifier, 'noContainer');
    const beforeLeave = env.clients[primary].getLastEventId();
    await env.clients[primary].holdCheckpoint(SPAWNER_BEFORE_PASS);
    const auth = await authenticate(env.clients[primary].url, fluxTeamKey());
    await env.clients[primary].removeAppLocally(appName, auth.zelidauth);
    await waitForAppRemoved(env.clients[primary], appName, 120000, { afterId: beforeLeave });

    await waitFor(async () => chosen(next, mark).length > 0 || isUp(last), {
      timeout: 420000, interval: 2000, label: 'the election settles on a holder',
    });
    expect(chosen(next, mark), 'the holder with no container was chosen').to.deep.equal([]);
    expect(await isUp(last), 'the holder after it runs the app').to.equal(true);
    // It judged the election, and passed itself over.
    expect(await env.clients[next].getDecisionCount('masterSlave:decision', identifier, 'noContainer')).to.be.above(passedOver);
    expect((await env.clients[next].installedApps()).data.map((a) => a.name)).to.include(appName);
  });

  it('its container rebuilt, it is a standby', async function () {
    this.timeout(420000);
    const beforeOpen = env.clients[next].getLastEventId();
    await openRegistryApart(env.clients[next].container);
    // the ladder's third rung at most
    await waitForReconcileActuated(env.clients[next], identifier, 'recreated', 330000, { afterId: beforeOpen });
    expect(await isUp(next), 'the rebuilt container is not started').to.equal(false);
    expect(await isUp(last), 'the primary runs on').to.equal(true);
    expect(chosen(next, mark)).to.deep.equal([]);
  });
});
