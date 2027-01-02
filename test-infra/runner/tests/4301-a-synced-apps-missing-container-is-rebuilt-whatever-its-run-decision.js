/*
 * A synced app's container that is gone from Docker is rebuilt, whether or not the
 * node is to run it: a standby's is rebuilt and kept stopped, and an r: copy's is
 * rebuilt and then started once its folder is synced.
 *
 * The standby holds a 'stopped' verdict from the election. The r: copy's container is
 * removed while FluxOS is down, so the process that comes back holds no verdict for it,
 * and its sync pass cannot form one about a container Docker does not have.
 *
 * Docker is the harness's own per-node dockerd. The standby's container is removed
 * while Docker restarts and FluxOS is held before it watches Docker's events again,
 * the state a node is in after its Docker storage was switched: nothing reconciles
 * until it watches again, and the reconnect sweep is what rebuilds the container.
 *
 * A rebuild that fails removes no app that is not a failed install. One node restarts with
 * three containers gone, none of whose apps has run there, and its registry refusing it: a
 * standby, an r: copy still receiving, and an unsynced app its owner stopped at once. All
 * three are kept with what they hold, and rebuilt once the registry answers. What becomes of
 * a container that is never rebuilt is 4308's.
 *
 * Nothing is rebuilt before the node has confirmed the network policy, which names the
 * images it may not run: the node restarts needing more agreeing peers than it has, and the
 * published source answers only once the case says so.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage, closeRegistryApart, openRegistryApart } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import {
  getAppContainerStatus, killAppContainer, crashFluxos, releaseFluxos, restartDockerd, containerStartedAt,
  execInContainer, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { resetFdm } from '../framework/fdm-control.js';
import { setSynced, setSyncing, resetSyncState } from '../framework/syncthing-control.js';
import { getSubnetConfig, REGISTRY_FAULTS_HOST } from '../framework/subnet-config.js';
import {
  waitFor, waitForUp, waitForDown, waitForReconcileActuated, waitForReconcileSwept, waitForFolderTakenOn, waitForOperatorIntent,
  waitForBootSettled, assertNoEvent,
} from '../framework/wait.js';
import {
  bootAndPeer, installOnNodes, seedSyncScopedData, seedSyncthingApp,
} from '../framework/reconciler-suite.js';
import { appId } from '../framework/volume-fixture.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';

const subnet = getSubnetConfig();
const RESUBSCRIBE = 'dockerEvents:beforeResubscribe';
// A node that its peers cannot confirm the policy to, and that asks the published source every
// ten seconds.
const CONFIRMED_BY_THE_SOURCE = { policy: { minConfirmingPeers: 99, refreshIntervalMs: 10000 } };
// Docker's start time of a container that has never run.
const NEVER_STARTED = '0001-01-01T00:00:00Z';

async function isUp(client, appName) {
  const status = await getAppContainerStatus(client.container, appName);
  return !!status?.status?.startsWith('Up');
}

describe("a synced app's missing container is rebuilt whatever its run decision", function () {
  let env;
  let heldOn = null;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();

  before(async function () {
    this.timeout(300000);
    // The r: copy's node restarts, and its app must survive the restart, which the
    // harness does not compress.
    env = await createTestEnv({
      hookCtx: this, nodes: 5, tickerAutostart: false, configOverrides: { fluxapps: PRODUCTION_LOCATION_EXPIRIES },
    });
    await bootAndPeer(env);
    await resetFdm();
    await resetSyncState();
  });

  after(async function () {
    this.timeout(60000);
    await heldOn?.releaseCheckpoint(RESUBSCRIBE, 'docker').catch(() => {});
    await resetFdm().catch(() => {});
    await resetSyncState().catch(() => {});
    await env?.teardown();
  });

  it("rebuilds a standby's container and keeps it stopped", async function () {
    this.timeout(360000);
    const appName = `e2estandby${stamp}`;
    const identifier = `${appName}_${appName}`;
    const folder = appId(appName);
    const holders = [2, 3];

    await pushImage(appName, 'v1');
    const app = await buildSeedableSyncthingApp({ name: appName, mode: 'g' });
    const installAfters = holders.map((i) => env.clients[i].getLastEventId());
    await installOnNodes(env, app, holders);
    await Promise.all(holders.map(async (i, k) => {
      await waitForFolderTakenOn(env.clients[i], identifier, 60000, { afterId: installAfters[k] });
      await seedSyncScopedData(env, appName, i);
    }));
    await Promise.all(holders.map((i) => setSynced({ ip: subnet.nodeIp(i + 1), folder })));
    await waitFor(async () => (await Promise.all(holders.map((i) => isUp(env.clients[i], appName)))).filter(Boolean).length === 1, {
      timeout: 120000, interval: 2000, label: 'the election settles on one holder',
    });
    const running = await Promise.all(holders.map((i) => isUp(env.clients[i], appName)));
    const primary = env.clients[holders[running.indexOf(true)]];
    const standby = env.clients[holders[running.indexOf(false)]];
    expect(await getAppContainerStatus(standby.container, appName, { all: true }), 'the standby holds a stopped container').to.not.equal(null);

    const beforeRemoval = standby.getLastEventId();
    await standby.holdCheckpoint(RESUBSCRIBE, 'docker');
    heldOn = standby;
    await restartDockerd(standby.container);
    await standby.waitForEvent('checkpoint:held', (d) => d.name === RESUBSCRIBE && d.key === 'docker', 60000, { afterId: beforeRemoval });
    const removed = await killAppContainer(standby.container, appName);
    expect(removed.exitCode, removed.output).to.equal(0);
    await assertNoEvent(standby, 'reconciler:actuated', (d) => d.identifier === identifier && d.action === 'recreated', 10000, { afterId: beforeRemoval });

    await standby.releaseCheckpoint(RESUBSCRIBE, 'docker');
    heldOn = null;
    await waitForReconcileSwept(standby, 'reconnect', 120000, { afterId: beforeRemoval });
    await waitForReconcileActuated(standby, identifier, 'recreated', 120000, { afterId: beforeRemoval });
    const rebuilt = await getAppContainerStatus(standby.container, appName, { all: true });
    expect(rebuilt, 'the rebuilt container is in Docker').to.not.equal(null);
    // The rebuild is the canary: the pass reached the component, and did not start it.
    await assertNoEvent(standby, 'reconciler:actuated', (d) => d.identifier === identifier && d.action === 'started', 20000, { afterId: beforeRemoval });
    expect(await isUp(standby, appName), 'the standby stays stopped').to.equal(false);
    expect(await isUp(primary, appName), 'the primary runs throughout').to.equal(true);
  });

  describe('never run here', function () {
    const standbyApp = `e2ekeptg${stamp}`;
    const receivingApp = `e2ekeptr${stamp}`;
    const stoppedApp = `e2ekeptstop${stamp}`;
    const apps = [standbyApp, receivingApp, stoppedApp];
    const idOf = (name) => `${name}_${name}`;
    const dataOf = async (name) => (await execInContainer(node.container, `cat /mnt/appdata/flux-apps/${appId(name)}/appdata/seed-data`)).stdout.trim();
    const installed = async () => (await node.installedApps()).data.map((app) => app.name);
    const publishPolicy = async (available) => {
      const response = await fetch(`${env.stubControl}/policy`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ available }),
      });
      expect(response.ok, 'the stub took the change').to.equal(true);
    };
    const gone = (name) => (d) => d.name === name || d.appName === name;
    let node;

    // A g: app's standby, and on the node that holds it an r: copy that receives and an
    // unsynced app its owner stops, all under the registry's second name.
    before(async function () {
      this.timeout(900000);
      const repotag = (name) => `${REGISTRY_FAULTS_HOST}/${name}:v1`;
      const holders = [2, 3];
      await Promise.all([standbyApp, stoppedApp].map((name) => pushImage(name, 'v1')));
      const app = await buildSeedableSyncthingApp({ name: standbyApp, mode: 'g', repotag: repotag(standbyApp) });
      const installAfters = holders.map((i) => env.clients[i].getLastEventId());
      await installOnNodes(env, app, holders);
      await Promise.all(holders.map(async (i, k) => {
        await waitForFolderTakenOn(env.clients[i], idOf(standbyApp), 60000, { afterId: installAfters[k] });
        await seedSyncScopedData(env, standbyApp, i);
      }));
      await Promise.all(holders.map((i) => setSynced({ ip: subnet.nodeIp(i + 1), folder: appId(standbyApp) })));
      await waitFor(async () => (await Promise.all(holders.map((i) => isUp(env.clients[i], standbyApp)))).filter(Boolean).length === 1, {
        timeout: 120000, interval: 2000, label: 'the election settles on one holder',
      });
      const index = holders[(await Promise.all(holders.map((i) => isUp(env.clients[i], standbyApp)))).indexOf(false)];
      node = env.clients[index];

      await seedSyncthingApp(env, {
        name: receivingApp, mode: 'r', forceNonLeader: true, index, repotag: repotag(receivingApp),
      });
      await setSyncing({ ip: subnet.nodeIp(index + 1), folder: appId(receivingApp) });

      const beforeInstall = node.getLastEventId();
      await installOnNodes(env, await buildSeedableApp({
        env,
        name: stoppedApp,
        compose: [{
          name: stoppedApp,
          description: 'a component whose data does not sync',
          repotag: repotag(stoppedApp),
          ports: [],
          domains: [''],
          environmentParameters: [],
          commands: [],
          containerPorts: [80],
          containerData: '/appdata',
          cpu: 0.1,
          ram: 100,
          hdd: 1,
          repoauth: '',
        }],
      }), [index]);
      const auth = await authenticate(node.url, appOwnerKey());
      expect((await node.appControl('appstop', stoppedApp, auth.zelidauth)).data.status).to.equal('success');
      await waitForOperatorIntent(node, idOf(stoppedApp), true, 60000, { afterId: beforeInstall });
      await waitForDown(node, stoppedApp, 'the owner stopped it');
      const wrote = await execInContainer(node.container, `echo seeded > /mnt/appdata/flux-apps/${appId(stoppedApp)}/appdata/seed-data`);
      expect(wrote.exitCode, wrote.output).to.equal(0);

      // Nothing here says any of the three has run on this node.
      expect(await containerStartedAt(node.container, appId(standbyApp)), 'the standby has never started').to.equal(NEVER_STARTED);
      expect(await containerStartedAt(node.container, appId(receivingApp)), 'the r: copy has never started').to.equal(NEVER_STARTED);
      expect(node.getEventBuffer().some((e) => e.event === 'reconciler:actuated' && e.data.action === 'firstRunProven'
        && apps.map(idOf).includes(e.data.identifier)), 'a first run was proven').to.equal(false);
    });

    after(async function () {
      this.timeout(60000);
      if (!node) return;
      await openRegistryApart(node.container);
      await publishPolicy(true);
      await restoreStartConfig(node.container);
    });

    it('keeps each app, and what it holds, when its rebuild fails, and rebuilds it once the registry answers', async function () {
      this.timeout(600000);
      const beforeCrash = node.getLastEventId();
      await crashFluxos(node.container, { hold: true });
      await Promise.all(apps.map(async (name) => {
        const removed = await killAppContainer(node.container, name);
        expect(removed.exitCode, removed.output).to.equal(0);
      }));
      await closeRegistryApart(node.container, 'REJECT');
      await releaseFluxos(node.container);

      await Promise.all(apps.map((name) => waitForReconcileActuated(node, idOf(name), 'recreateFailed', 240000, { afterId: beforeCrash })));
      await Promise.all(apps.map((name) => assertNoEvent(node, 'app:removed', gone(name), 15000, { afterId: beforeCrash })));
      await Promise.all(apps.map((name) => waitForReconcileActuated(node, idOf(name), 'recreateFailedKept', 30000, { afterId: beforeCrash })));
      expect(await installed()).to.include.members(apps);
      expect(await Promise.all(apps.map(dataOf))).to.deep.equal(apps.map(() => 'seeded'));

      const beforeOpen = node.getLastEventId();
      await openRegistryApart(node.container);
      await Promise.all(apps.map((name) => waitForReconcileActuated(node, idOf(name), 'recreated', 360000, { afterId: beforeOpen })));
      expect(await isUp(node, standbyApp), 'the standby stays stopped').to.equal(false);
      expect(await isUp(node, receivingApp), 'the r: copy waits for its data').to.equal(false);
      expect(await isUp(node, stoppedApp), 'the app its owner stopped stays stopped').to.equal(false);
    });

    it('rebuilds nothing before the network policy is confirmed, and then does', async function () {
      this.timeout(600000);
      const identifier = idOf(standbyApp);
      const beforeCrash = node.getLastEventId();
      await crashFluxos(node.container, { hold: true });
      const removed = await killAppContainer(node.container, standbyApp);
      expect(removed.exitCode, removed.output).to.equal(0);
      await publishPolicy(false);
      await patchConfigAtNextStart(node.container, CONFIRMED_BY_THE_SOURCE);
      await releaseFluxos(node.container);

      await waitForBootSettled(node, 240000, { afterId: beforeCrash });
      await assertNoEvent(node, 'reconciler:actuated', (d) => d.identifier === identifier && d.action.startsWith('recreate'), 15000, { afterId: beforeCrash });
      expect(await node.getDecisionCount('reconciler:deferred', identifier, 'policyUnconfirmed'), 'passes that wait for the policy').to.be.above(0);
      expect(await installed()).to.include(standbyApp);

      const beforeConfirmed = node.getLastEventId();
      await publishPolicy(true);
      await waitForReconcileActuated(node, identifier, 'recreated', 60000, { afterId: beforeConfirmed });
      expect(await isUp(node, standbyApp), 'the standby stays stopped').to.equal(false);
    });
  });

  it("rebuilds and starts an r: copy's container removed while FluxOS was down", async function () {
    this.timeout(420000);
    const appName = `e2ercopy${stamp}`;
    const { index, folder, identifier } = await seedSyncthingApp(env, {
      name: appName, mode: 'r', forceNonLeader: true, index: 2,
    });
    const client = env.clients[index];
    await setSynced({ folder });
    await waitForUp(client, appName, 'the r: copy runs before its container is removed', { timeout: 120000 });

    const beforeCrash = client.getLastEventId();
    await crashFluxos(client.container, { hold: true });
    const removed = await killAppContainer(client.container, appName);
    expect(removed.exitCode, removed.output).to.equal(0);
    await releaseFluxos(client.container);

    await waitForReconcileActuated(client, identifier, 'recreated', 240000, { afterId: beforeCrash });
    await waitForReconcileActuated(client, identifier, 'started', 120000, { afterId: beforeCrash });
    await waitForUp(client, appName, 'the rebuilt r: copy runs', { timeout: 60000 });
  });
});
