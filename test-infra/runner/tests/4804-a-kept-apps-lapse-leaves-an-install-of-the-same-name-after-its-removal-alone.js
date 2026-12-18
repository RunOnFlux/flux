/*
 * Boot keeps an app until 15 s before this node's location record of it lapses, and
 * removes it then if the node has not announced it. The app's uninstall ends that hold: an
 * install of the same name afterwards is another app, and the earlier record's
 * lapse leaves it alone.
 *
 * The holder's FluxOS is killed and held, both apps' containers are stopped, and its
 * own records are set to lapse at chosen times, after boot's deadline with room for
 * a removal and an install. FluxOS comes back with its announcement cycle held
 * before it takes the lock a removal waits on: an announcement that waits past the
 * lapse, as one waiting on the node's placements or its address does. Boot keeps
 * both apps; the reinstalled app is uninstalled and installed again on the holder,
 * unannounced, before its earlier hold ends.
 *
 * The other app is the canary: kept by the same boot and left alone, its record
 * lapses a few seconds after the reinstalled app's, and it is removed.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes, installSeededOnNodes } from '../framework/reconciler-suite.js';
import {
  crashFluxos, patchConfigAtNextStart, releaseFluxos, restoreStartConfig, stopAppContainer,
} from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';

const NODES = 3;
const HOLDER = 1;
// Boot decides its apps by its deadline from FluxOS's start, or the node is out of service.
const BOOT_DEADLINE_MS = 180000;
// From FluxOS's release: after boot has decided, with room for a removal and an install.
const REINSTALLED_LAPSES_AFTER_MS = BOOT_DEADLINE_MS + 150000;
// A kept app's lapse acts this long before its record lapses (ownLocationLapse.LAPSE_MARGIN_MS).
const HOLD_MARGIN_MS = 15000;
const CANARY_LAPSES_AFTER_MS = REINSTALLED_LAPSES_AFTER_MS + 5000;
const CYCLE = 'apps:beforeAnnouncementCycle';

function plainComponent(appName) {
  return {
    name: appName,
    description: 'kept app reinstalled',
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

describe('a kept app\'s lapse leaves a reinstall alone', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const reinstalledApp = `e2ereinstalled${stamp}`;
  const canaryApp = `e2ecanary${stamp}`;
  const apps = {};
  let holder;
  let holderDb;
  let anchor;
  let settled;
  let reinstalledHoldEndsAt;
  let reinstalledAt;
  let reinstallMark;

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      tickerAutostart: false,
      configOverrides: { system: { bootDeadlineMs: BOOT_DEADLINE_MS } },
    });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];
    holderDb = dbClient(HOLDER + 1);

    await Promise.all([pushImage(reinstalledApp, 'v1'), pushImage(canaryApp, 'v1')]);
    for (const appName of [reinstalledApp, canaryApp]) {
      // eslint-disable-next-line no-await-in-loop
      apps[appName] = await buildSeedableApp({ env, name: appName, instances: 1, compose: [plainComponent(appName)] });
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, apps[appName], [HOLDER]);
    }

    await crashFluxos(holder.container, { hold: true });
    for (const appName of [reinstalledApp, canaryApp]) {
      // eslint-disable-next-line no-await-in-loop
      const stopped = await stopAppContainer(holder.container, appName, appName);
      if (stopped.exitCode !== 0) throw new Error(`could not stop ${appName}: ${stopped.output}`);
    }
    await patchConfigAtNextStart(holder.container, { testCheckpointsHeldAtStart: [CYCLE] });
    reinstalledHoldEndsAt = Date.now() + REINSTALLED_LAPSES_AFTER_MS - HOLD_MARGIN_MS;
    if (await holderDb.extendAppLocation(reinstalledApp, holder.ip, REINSTALLED_LAPSES_AFTER_MS) < 1) throw new Error('the holder has no record of the reinstalled app');
    if (await holderDb.extendAppLocation(canaryApp, holder.ip, CANARY_LAPSES_AFTER_MS) < 1) throw new Error('the holder has no record of the canary app');
    anchor = holder.getLastEventId();
    await releaseFluxos(holder.container, { readyTimeoutMs: 180000 });

    settled = await holder.waitForEvent('boot:settled', () => true, BOOT_DEADLINE_MS + 30000, { afterId: anchor });
    if (settled?.data?.decision !== 'reconciled') throw new Error(`boot did not keep the apps: ${settled?.data?.decision}`);

    const removalMark = holder.getLastEventId();
    const auth = await authenticate(holder.url, fluxTeamKey());
    await holder.removeAppLocally(reinstalledApp, auth.zelidauth);
    await holder.waitForEvent('app:removed', (d) => d.name === reinstalledApp, 120000, { afterId: removalMark });
    reinstallMark = holder.getLastEventId();
    await installSeededOnNodes(env, apps[reinstalledApp], [HOLDER], { timeout: 120000 });
    reinstalledAt = Date.now();
    if (reinstalledAt >= reinstalledHoldEndsAt) {
      throw new Error(`the reinstall finished ${reinstalledAt - reinstalledHoldEndsAt} ms after the earlier hold ended`);
    }
  });

  afterTeardown(async function () {
    if (holder) {
      await holder.releaseCheckpoint(CYCLE).catch(() => {});
      await restoreStartConfig(holder.container).catch(() => {});
    }
    await env?.teardown();
  });

  it('removes the canary, kept by the same boot, once its record lapses unannounced', async function () {
    this.timeout(REINSTALLED_LAPSES_AFTER_MS + 180000);
    await holder.waitForEvent('apps:ownLocationsLapsed', (d) => d.names.includes(canaryApp), CANARY_LAPSES_AFTER_MS + 60000, { afterId: anchor });
    await holder.waitForEvent('app:removed', (d) => d.name === canaryApp, 120000, { afterId: anchor });
    expect(await holderDb.localAppNames()).to.not.include(canaryApp);
  });

  it('leaves the app installed again after its removal alone when its earlier record lapses', async function () {
    const lapsed = holder.getEventBuffer().some((e) => e.id > anchor && e.event === 'apps:ownLocationsLapsed' && e.data?.names?.includes(reinstalledApp));
    expect(lapsed, 'the earlier record\'s lapse acted on the app installed after its removal').to.equal(false);
    const removed = holder.getEventBuffer().some((e) => e.id > reinstallMark && e.event === 'app:removed' && e.data?.name === reinstalledApp);
    expect(removed, 'the app installed after the removal was removed').to.equal(false);
    expect(await holderDb.localAppNames()).to.include(reinstalledApp);
  });
});
