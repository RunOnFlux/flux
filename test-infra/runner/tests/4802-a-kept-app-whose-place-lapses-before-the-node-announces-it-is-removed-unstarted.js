/*
 * Boot keeps an app because this node's location record of it is unexpired, and the
 * network stops counting the app here when that record lapses. An app boot kept that
 * this node has not announced 15 s before then is held as departing at once - never
 * started - and removed, and its removal is announced, so no peer goes on counting it
 * here.
 *
 * The holder's FluxOS is killed and held, both apps' containers are stopped, and its
 * records are set, on every node, to lapse at chosen times: the lapsing app's just after boot's
 * deadline, so boot has decided it by then (or the node is out of service and this
 * case fails at its precondition), the lasting app's an hour on. FluxOS comes back
 * with its announcement and the reconciler's starts held at their checkpoints, as an
 * announcement and a start that cannot happen in time: the lapse falls inside both
 * holds. Once they are released the announcement whose list was taken before the
 * lapse goes out, then the removal.
 *
 * The lasting app is the canary: kept by the same boot, held by the same checkpoints,
 * it is announced and started once they are released.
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
import { dbClient, extendAppLocationEverywhere } from '../framework/db-client.js';
import { socketAddr } from '../framework/state-events.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const HOLDER = 1;
const PEERS = [0, 2];
// Boot decides its apps by its deadline from FluxOS's start, or the node is out of service.
const BOOT_DEADLINE_MS = 180000;
// From FluxOS's release: after boot has decided, inside both holds.
const LAPSE_AFTER_MS = BOOT_DEADLINE_MS + 30000;
const LASTS_MS = 60 * 60 * 1000;
// Longer than LAPSE_AFTER_MS, the longest the announcement is held.
const LOCATION_TTL_S = 300;
const ANNOUNCEMENT = 'apps:beforeAnnouncementSent';
const START = 'reconciler:beforeStart';

function plainComponent(appName) {
  return {
    name: appName,
    description: 'kept app lapse',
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
  };
}

describe('a kept app whose place lapses unannounced is removed unstarted', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const lapsingApp = `e2elapsing${stamp}`;
  const lastingApp = `e2elasting${stamp}`;
  const lapsing = `${lapsingApp}_${lapsingApp}`;
  let holder;
  let holderDb;
  let anchors;
  let settled;
  let lapsed;
  let startedWhileHeld;

  const isUp = async (appName) => (await listAppContainers(holder.container))
    .some((c) => c.name === `flux${appName}_${appName}` && c.status?.startsWith('Up'));
  const peerRecord = (i, appName) => dbClient(i + 1).appLocationAt(appName, socketAddr(HOLDER + 1));

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      tickerAutostart: false,
      // A record outlives the time the announcement is held, as it does in
      // production: an announcement sent past its records' life tells no peer anything.
      configOverrides: { system: { bootDeadlineMs: BOOT_DEADLINE_MS }, fluxapps: { locationTtlS: LOCATION_TTL_S } },
    });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];
    holderDb = dbClient(HOLDER + 1);

    await Promise.all([pushImage(lapsingApp, 'v1'), pushImage(lastingApp, 'v1')]);
    for (const appName of [lapsingApp, lastingApp]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await buildSeedableApp({ env, name: appName, instances: 1, compose: [plainComponent(appName)] });
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, app, [HOLDER]);
    }
    await waitFor(async () => (await Promise.all([lapsingApp, lastingApp].map(isUp))).every(Boolean), {
      timeout: 300000, interval: 3000, label: 'both apps run on the holder',
    });
    await waitFor(async () => (await Promise.all(PEERS.map((i) => peerRecord(i, lapsingApp)))).every(Boolean), {
      timeout: 120000, interval: 3000, label: 'every peer holds the holder\'s record of the lapsing app',
    });

    await crashFluxos(holder.container, { hold: true });
    for (const appName of [lapsingApp, lastingApp]) {
      // eslint-disable-next-line no-await-in-loop
      const stopped = await stopAppContainer(holder.container, appName, appName);
      if (stopped.exitCode !== 0) throw new Error(`could not stop ${appName}: ${stopped.output}`);
    }
    await patchConfigAtNextStart(holder.container, { testCheckpointsHeldAtStart: [ANNOUNCEMENT, START] });
    if ((await extendAppLocationEverywhere(NODES, lastingApp, holder.ip, LASTS_MS)).some((n) => n < 1)) throw new Error('a node has no record of the lasting app');
    if ((await extendAppLocationEverywhere(NODES, lapsingApp, holder.ip, LAPSE_AFTER_MS)).some((n) => n < 1)) throw new Error('a node has no record of the lapsing app');
    anchors = env.clients.map((client) => client.getLastEventId());
    await releaseFluxos(holder.container, { readyTimeoutMs: 180000 });

    settled = await holder.waitForEvent('boot:settled', () => true, BOOT_DEADLINE_MS + 30000, { afterId: anchors[HOLDER] });
    lapsed = await holder.waitForEvent('apps:ownLocationsLapsed', (d) => d.names.includes(lapsingApp), LAPSE_AFTER_MS + 60000, { afterId: anchors[HOLDER] })
      .catch(() => null);
    startedWhileHeld = await isUp(lapsingApp);

    await holder.releaseCheckpoint(ANNOUNCEMENT);
    await holder.releaseCheckpoint(START);
  });

  afterTeardown(async function () {
    if (holder) await restoreStartConfig(holder.container).catch(() => {});
    await env?.teardown();
  });

  it('kept both apps at boot', function () {
    expect(settled?.data?.decision, 'boot did not keep the apps, so no lapse was tested').to.equal('reconciled');
  });

  it('holds the app whose record lapsed as departing, unstarted, while the node has not announced it', function () {
    expect(lapsed, 'the lapse was not acted on').to.not.equal(null);
    expect(startedWhileHeld, 'the lapsed app is running').to.equal(false);
  });

  it('removes the lapsed app, never starting it', async function () {
    this.timeout(180000);
    await holder.waitForEvent('app:removed', (d) => d.name === lapsingApp, 150000, { afterId: anchors[HOLDER] });
    expect(await holderDb.localAppNames()).to.not.include(lapsingApp);
    const started = holder.getEventBuffer().some((e) => e.id > anchors[HOLDER] && e.event === 'reconciler:actuated'
      && e.data?.identifier === lapsing && e.data?.action === 'started');
    expect(started, 'the reconciler started the lapsed app').to.equal(false);
  });

  it('tells its peers, so none counts the lapsed app on the holder', async function () {
    this.timeout(120000);
    await Promise.all(PEERS.map((i) => env.clients[i].waitForEvent(
      'network:appremoved',
      (d) => d.name === lapsingApp && String(d.ip).startsWith(holder.ip),
      100000,
      { afterId: anchors[i] },
    )));
    expect((await Promise.all(PEERS.map((i) => peerRecord(i, lapsingApp)))).every((record) => !record), 'a peer still holds a record of the lapsed app on the holder').to.equal(true);
  });

  it('announces and starts the app whose record lasts', async function () {
    this.timeout(240000);
    await waitFor(() => isUp(lastingApp), { timeout: 200000, interval: 3000, label: 'the lasting app runs' });
    await waitFor(async () => (await Promise.all(PEERS.map((i) => peerRecord(i, lastingApp)))).every(Boolean), {
      timeout: 100000, interval: 2000, label: 'every peer holds the holder\'s record of the lasting app',
    });
    expect(await holderDb.localAppNames()).to.include(lastingApp);
  });
});
