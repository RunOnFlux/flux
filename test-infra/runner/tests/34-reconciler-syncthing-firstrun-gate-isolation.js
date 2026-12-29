import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  execInContainer, getAppContainerStatus, restartFluxos, blockPeerAccess, unblockPeerAccess,
} from '../framework/container.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { setSynced, resetSyncState } from '../framework/syncthing-control.js';
import { dbClient } from '../framework/db-client.js';
import { getSubnetConfig, REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import {
  waitFor, waitForReconcileActuated, waitForFolderTakenOn, waitForReconcilerDesiredChanged,
} from '../framework/wait.js';
import {
  bootAndPeer, installOnNodes, seedSyncScopedData, stopOverHiddenVolume,
} from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// One app whose volume does not mount must not stop the rest of the node
// working. The syncthing monitor's first-run mount-safety pass sets
// `syncthingAppsFirstRun`, and masterSlaveApps elects no g: primary on the node
// until that flag clears, so an app whose volume never mounts must not hold it.
//
// checkAppFolderMounts walks every component of every installed app with no
// containerData filter, so the app that could hold the flag here is a PLAIN one.
//
// Its image cannot be read, as on a disk that answers with errors: the node
// cannot tell that the volume is lost, so it keeps the app and tries again
// every 30 s. FluxOS is restarted over it, which runs the first-run pass.

const subnet = getSubnetConfig();

const appId = (name) => `flux${name}_${name}`;
const appDir = (name) => `/mnt/appdata/flux-apps/${appId(name)}`;

async function isUp(client, appName) {
  const status = await getAppContainerStatus(client.container, appName);
  return !!(status && status.status.startsWith('Up'));
}

describe('one unmountable app does not block g: election node-wide', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const ts = Date.now();
  const jamName = `e2ejam${ts}`; // plain app on node 0, its volume unreadable
  const gName = `e2egate${ts}`; // g: app held by nodes 0 and 1
  const jamIdentifier = `${jamName}_${jamName}`;
  const gIdentifier = `${gName}_${gName}`;
  const gFolder = appId(gName);

  before(async function () {
    this.timeout(480000);
    // The node's app must survive its restart, which the harness does not compress.
    env = await createTestEnv({
      hookCtx: this, nodes: 10, tickerAutostart: false, configOverrides: { fluxapps: PRODUCTION_LOCATION_EXPIRIES },
    });
    await bootAndPeer(env);
    await resetFdm();
    await resetSyncState();

    // Node 0 is the elected primary from the start: FDM names it before the app
    // is installed, so the other holder never starts it first.
    await electMaster(gName, env.clients[0].ip);

    // the g: app, on the same node as the jammer plus one peer to fail over to
    await pushImage(gName, 'v1');
    const gApp = await buildSeedableSyncthingApp({ name: gName, mode: 'g' });
    const installAfters = [0, 1].map((i) => env.clients[i].getLastEventId());
    await installOnNodes(env, gApp, [0, 1]);
    // real data on disk before the index claims bytes, once the sync layer has
    // taken the folder on - without it the phantom-index guard holds the app down
    await Promise.all([0, 1].map(async (i, k) => {
      await waitForFolderTakenOn(env.clients[i], gIdentifier, 60000, { afterId: installAfters[k] });
      await seedSyncScopedData(env, gName, i);
    }));
    await Promise.all([0, 1].map((i) => setSynced({ ip: subnet.nodeIp(i + 1), folder: gFolder })));

    // the jammer: a plain app sharing node 0
    await pushImage(jamName, 'v1');
    const jamApp = await buildSeedableApp({
      name: jamName,
      compose: [{
        name: jamName,
        description: 'test container',
        repotag: `${REGISTRY_REPO_HOST}/${jamName}:v1`,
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
    });
    await installOnNodes(env, jamApp, [0]);

    // node 0 runs as the elected primary
    await waitForReconcilerDesiredChanged(env.clients[0], gIdentifier, 'running', 90000);
    await waitFor(() => isUp(env.clients[0], gName), { timeout: 90000, interval: 2000, label: 'g: app running on node 0' });
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await resetSyncState().catch(() => {});
    await env?.teardown();
  });

  it('jams node 0 with an app whose volume does not mount, then restarts FluxOS', async function () {
    this.timeout(240000);
    const client = env.clients[0];
    await stopOverHiddenVolume(client, jamName);

    // re-enter the first-run mount-safety path with the jam in place
    const beforeRestart = client.getLastEventId();
    await restartFluxos(client.container);
    await waitForReconcileActuated(client, jamIdentifier, 'volumeUnavailable', 120000, { afterId: beforeRestart });
  });

  it('still elects: the g: app follows the FDM primary away from the jammed node', async function () {
    this.timeout(180000);
    const a = env.clients[0];
    const b = env.clients[1];

    // Node 0 losing the role is the discriminating assertion. A g: container
    // already running is deliberately left alone while no decider has spoken
    // (an unset opinion must not bounce apps on every FluxOS restart), so only
    // an election that actually RUNS can stop it - if the first-run gate is
    // still latched, node 0 keeps running as a stale primary forever.
    //
    // Split: node 1 cannot reach node 0, so it cannot rule node 0 out, and FDM
    // names it. It starts, and node 0, which can reach it, finds it has decided it
    // holds the component and stands down.
    const cut = await blockPeerAccess(a.container, [b.ip], 16127);
    try {
      await electMaster(gName, b.ip);
      await waitForReconcilerDesiredChanged(a, gIdentifier, 'stopped', 120000);
      await waitFor(async () => !(await isUp(a, gName)), { timeout: 90000, interval: 2000, label: 'stale primary stopped on the jammed node' });
    } finally {
      await unblockPeerAccess(a.container, cut, 16127);
    }

    await waitForReconcileActuated(b, gIdentifier, 'started', 120000);
    await waitFor(() => isUp(b, gName), { timeout: 90000, interval: 2000, label: 'new primary running after failover' });
  });

  it('keeps the jammed app inert and writes nothing to its bare mount point', async function () {
    this.timeout(90000);
    const client = env.clients[0];

    expect(await dbClient(1).localAppNames(), 'the jammed app left the node, so nothing jams it').to.include(jamName);
    expect(await isUp(client, jamName)).to.equal(false);
    const probe = await execInContainer(client.container, `find ${appDir(jamName)} -mindepth 1 2>/dev/null | head -5 | wc -l`);
    expect(probe.stdout.trim()).to.equal('0');
  });

  it('stops reporting the first-run mount-safety gate once syncthing is initialised', async function () {
    this.timeout(60000);
    // the gate line is what masterSlaveApps prints on every skipped cycle; on a
    // latched node it repeats every 30s forever. Only lines from a quiet window
    // after the failover count.
    const linesFor = (index) => env.nodeDiagnostics().find((n) => n.index === index)?.lines ?? [];
    const startAt = linesFor(0).length;
    await new Promise((resolve) => { setTimeout(resolve, 40000); });
    const fresh = linesFor(0).slice(startAt);
    const gateSkips = fresh.filter((l) => l.includes('syncthing first-run mount-safety not complete')).length;
    expect(gateSkips, 'masterSlaveApps first-run gate skips after syncthing came up').to.equal(0);
  });
});
