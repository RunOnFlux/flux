/*
 * Boot keeps an app only when this node's location record of it outlasts the margin
 * an announcement needs to reach every node. An app whose record lapses sooner is
 * decided for removal by boot itself, as one whose record has lapsed: never kept,
 * never started.
 *
 * Boot decides an app on its first read of the record, or, when that read fails,
 * holds the app and decides it on a read again. Each case holds the holder's boot
 * at the read that decides (boot:beforeLocationRead, keyed by app), sets the record
 * to lapse 10 s on, and lets the read go: the read lands inside the margin whatever
 * boot's pace.
 *
 * Case one, the first read: the canary, a second app found stopped by the same
 * boot with a record an hour long, is kept and started. Case two, a read again: the
 * holder's first reads of its location records are refused, so boot holds the app,
 * and the read that answers is the one held.
 *
 * What a removal decided by boot looks like: no apps:ownLocationsLapsed (the lapse of
 * a kept app), no start, the app removed.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  crashFluxos, listAppContainers, patchConfigAtNextStart, releaseFluxos, restoreStartConfig, stopAppContainer,
} from '../framework/container.js';
import { failCommands } from '../framework/mongo-control.js';
import { waitFor } from '../framework/wait.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { PRODUCTION } from '../framework/coupled-knobs.js';

const NODES = 3;
const HOLDER = 1;
const BOOT_DEADLINE_MS = 180000;
const READ = 'boot:beforeLocationRead';
// Production's margin, set for the fleet: a record lapsing inside it, with this much of
// the margin left for the read.
const READ_ROOM_MS = 5000;
const LAPSES_IN_MS = PRODUCTION.lapseMarginS * 1000 - READ_ROOM_MS;
const LASTS_MS = 60 * 60 * 1000;

function plainComponent(appName) {
  return {
    name: appName,
    description: 'boot margin',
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

describe('an app whose place lapses too soon to announce is removed at boot', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const firstReadApp = `e2emarginfirst${stamp}`;
  const canaryApp = `e2emargincanary${stamp}`;
  const heldApp = `e2emarginheld${stamp}`;
  let holder;
  let holderDb;

  const isUp = async (appName) => (await listAppContainers(holder.container))
    .some((c) => c.name === `flux${appName}_${appName}` && c.status?.startsWith('Up'));
  const did = (name, afterId, predicate) => holder.getEventBuffer()
    .some((e) => e.id > afterId && e.event === name && predicate(e.data ?? {}));
  const started = (appName, afterId) => did('reconciler:actuated', afterId, (d) => d.identifier === `${appName}_${appName}` && d.action === 'started');

  // FluxOS killed and held, the apps' containers stopped, their records set, and
  // FluxOS brought back, its record reads held for every app when `holdReads`.
  async function rebootHolder(stopped, records, { holdReads }) {
    await crashFluxos(holder.container, { hold: true });
    for (const appName of stopped) {
      // eslint-disable-next-line no-await-in-loop
      const result = await stopAppContainer(holder.container, appName, appName);
      if (result.exitCode !== 0) throw new Error(`could not stop ${appName}: ${result.output}`);
    }
    for (const [appName, ms] of records) {
      // eslint-disable-next-line no-await-in-loop
      if (await holderDb.extendAppLocation(appName, holder.ip, ms) < 1) throw new Error(`the holder has no record of ${appName}`);
    }
    await patchConfigAtNextStart(holder.container, { testCheckpointsHeldAtStart: holdReads ? [READ] : [] });
    const anchor = holder.getLastEventId();
    await releaseFluxos(holder.container, { readyTimeoutMs: 180000 });
    return anchor;
  }

  // Holds the record read of `appName` alone, letting every other app's go, and
  // waits for that read to be held.
  async function holdReadOf(appName, anchor) {
    await holder.waitForEvent('checkpoint:held', (d) => d.name === READ, BOOT_DEADLINE_MS, { afterId: anchor });
    await holder.holdCheckpoint(READ, appName);
    await holder.releaseCheckpoint(READ);
    await holder.waitForEvent('checkpoint:held', (d) => d.name === READ && d.key === appName, BOOT_DEADLINE_MS, { afterId: anchor });
  }

  // The record set to lapse inside the margin, and the held read let go.
  async function readInsideTheMargin(appName) {
    if (await holderDb.extendAppLocation(appName, holder.ip, LAPSES_IN_MS) < 1) throw new Error(`the holder has no record of ${appName}`);
    await holder.releaseCheckpoint(READ, appName);
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      tickerAutostart: false,
      configOverrides: { system: { bootDeadlineMs: BOOT_DEADLINE_MS }, fluxapps: { lapseMarginS: PRODUCTION.lapseMarginS } },
    });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];
    holderDb = dbClient(HOLDER + 1);

    const apps = [firstReadApp, canaryApp, heldApp];
    await Promise.all(apps.map((appName) => pushImage(appName, 'v1')));
    for (const appName of apps) {
      // eslint-disable-next-line no-await-in-loop
      const app = await buildSeedableApp({ env, name: appName, instances: 1, compose: [plainComponent(appName)] });
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, app, [HOLDER]);
    }
    await waitFor(async () => (await Promise.all(apps.map(isUp))).every(Boolean), {
      timeout: 300000, interval: 3000, label: 'every app runs on the holder',
    });
  });

  afterEach(async function () {
    await holder?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    if (holder) await restoreStartConfig(holder.container).catch(() => {});
    await env?.teardown();
  });

  it('decides for removal at its first read an app whose record lapses within the margin, never keeping or starting it, and keeps the canary', async function () {
    this.timeout(BOOT_DEADLINE_MS + 300000);
    const anchor = await rebootHolder([firstReadApp, canaryApp], [[firstReadApp, LASTS_MS], [canaryApp, LASTS_MS]], { holdReads: true });
    await holdReadOf(firstReadApp, anchor);
    await readInsideTheMargin(firstReadApp);

    const settled = await holder.waitForEvent('boot:settled', () => true, BOOT_DEADLINE_MS, { afterId: anchor });
    expect(settled.data?.decision, 'boot did not decide its apps one by one').to.equal('reconciled');
    await holder.waitForEvent('app:removed', (d) => d.name === firstReadApp, 120000, { afterId: anchor });
    await waitFor(() => isUp(canaryApp), { timeout: 200000, interval: 3000, label: 'the canary is started' });

    expect(did('apps:ownLocationsLapsed', anchor, (d) => d.names.includes(firstReadApp)), 'boot kept the app and its lapse removed it').to.equal(false);
    expect(started(firstReadApp, anchor), 'the app was started').to.equal(false);
    expect(await holderDb.localAppNames()).to.not.include(firstReadApp);
    expect(await holderDb.localAppNames(), 'the canary was removed').to.include(canaryApp);
  });

  it('decides for removal at a read again an app it held, whose record lapses within the margin, never starting it', async function () {
    this.timeout(BOOT_DEADLINE_MS + 300000);
    const refuse = await failCommands(HOLDER + 1, 'globalzelapps', 'zelappslocation', { commands: ['find'] });
    let refusing = true;
    try {
      const anchor = await rebootHolder([heldApp], [[heldApp, LASTS_MS]], { holdReads: false });
      // The first read meets the refusal, so boot holds the app. Its reads again
      // meet it too until the next one is held, which is then the one that answers.
      await holder.waitForEvent('boot:appUnconfirmed', (d) => d.name === heldApp, BOOT_DEADLINE_MS, { afterId: anchor });
      await holder.holdCheckpoint(READ, heldApp);
      const holding = holder.getLastEventId();
      await refuse();
      refusing = false;
      await holder.waitForEvent('checkpoint:held', (d) => d.name === READ && d.key === heldApp, 60000, { afterId: holding });
      await readInsideTheMargin(heldApp);

      const confirmed = await holder.waitForEvent('boot:appConfirmed', (d) => d.name === heldApp, 60000, { afterId: anchor });
      expect(confirmed.data?.valid, 'boot read a record lapsing within the margin as one to keep').to.equal(false);
      await holder.waitForEvent('app:removed', (d) => d.name === heldApp, 120000, { afterId: anchor });
      expect(did('apps:ownLocationsLapsed', anchor, (d) => d.names.includes(heldApp)), 'boot kept the app and its lapse removed it').to.equal(false);
      expect(started(heldApp, anchor), 'the app was started').to.equal(false);
    } finally {
      if (refusing) await refuse();
    }
  });
});
