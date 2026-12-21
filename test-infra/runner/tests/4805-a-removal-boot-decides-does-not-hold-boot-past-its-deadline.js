/*
 * Boot's deadline is met once boot decides its apps, before the decision is carried
 * out. An app with no valid location record for this node is decided for removal
 * and removed in the background once boot has decided them all, held as departing
 * until its removal ends. So a removal that outlasts boot's deadline and its own
 * neither holds boot's decision, nor the start of the app boot kept beside it, nor
 * takes the node out of service, and no announcement names the app while it is
 * being removed.
 *
 * The holder's FluxOS is killed and held, both apps' containers are stopped, and its
 * records are set on every node: the leaving app's lapsed, the kept app's an hour on. FluxOS
 * comes back with every removal held before its teardown, a removal that does not
 * return; the hold is released only once boot's deadline and the removal deadline
 * have passed and the node has announced since.
 *
 * The held removal is the canary: the node reaches it, and it is still held while
 * both deadlines pass.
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
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dbClient, extendAppLocationEverywhere } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const HOLDER = 1;
const BOOT_DEADLINE_MS = 180000;
// Past the deadline by more than a deadline check takes.
const PAST_DEADLINE_MS = BOOT_DEADLINE_MS + 30000;
// Each boot removal is waited on for this long before boot moves on.
const REMOVAL_DEADLINE_MS = 30000;
const LASTS_MS = 60 * 60 * 1000;
const LAPSED_MS = -60 * 1000;
const TEARDOWN = 'removal:beforeTeardown';

function plainComponent(appName) {
  return {
    name: appName,
    description: 'boot removal past the deadline',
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

describe('a removal boot decides does not hold boot past its deadline', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const leavingApp = `e2eleaving${stamp}`;
  const keptApp = `e2ekept${stamp}`;
  let holder;
  let holderDb;
  let anchor;
  let releasedAt;
  let removalHeld;

  const isUp = async (appName) => (await listAppContainers(holder.container))
    .some((c) => c.name === `flux${appName}_${appName}` && c.status?.startsWith('Up'));

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      tickerAutostart: false,
      configOverrides: { system: { bootDeadlineMs: BOOT_DEADLINE_MS }, fluxapps: { appRemovalDeadlineMs: REMOVAL_DEADLINE_MS } },
    });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];
    holderDb = dbClient(HOLDER + 1);

    await Promise.all([pushImage(leavingApp, 'v1'), pushImage(keptApp, 'v1')]);
    for (const appName of [leavingApp, keptApp]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await buildSeedableApp({ env, name: appName, instances: 1, compose: [plainComponent(appName)] });
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, app, [HOLDER]);
    }
    await waitFor(async () => (await Promise.all([leavingApp, keptApp].map(isUp))).every(Boolean), {
      timeout: 300000, interval: 3000, label: 'both apps run on the holder',
    });

    await crashFluxos(holder.container, { hold: true });
    for (const appName of [leavingApp, keptApp]) {
      // eslint-disable-next-line no-await-in-loop
      const stopped = await stopAppContainer(holder.container, appName, appName);
      if (stopped.exitCode !== 0) throw new Error(`could not stop ${appName}: ${stopped.output}`);
    }
    await patchConfigAtNextStart(holder.container, { testCheckpointsHeldAtStart: [TEARDOWN] });
    if ((await extendAppLocationEverywhere(NODES, keptApp, holder.ip, LASTS_MS)).some((n) => n < 1)) throw new Error('a node has no record of the kept app');
    if ((await extendAppLocationEverywhere(NODES, leavingApp, holder.ip, LAPSED_MS)).some((n) => n < 1)) throw new Error('a node has no record of the leaving app');
    anchor = holder.getLastEventId();
    releasedAt = Date.now();
    await releaseFluxos(holder.container, { readyTimeoutMs: 180000 });

    removalHeld = await holder.waitForEvent('checkpoint:held', (d) => d.name === TEARDOWN && d.key === leavingApp, BOOT_DEADLINE_MS, { afterId: anchor })
      .catch(() => null);
  });

  afterTeardown(async function () {
    if (holder) {
      await holder.releaseCheckpoint(TEARDOWN).catch(() => {});
      await restoreStartConfig(holder.container).catch(() => {});
    }
    await env?.teardown();
  });

  it('reaches the removal of the app with no valid location record, and holds it there', function () {
    expect(removalHeld, 'boot did not reach the leaving app\'s removal').to.not.equal(null);
  });

  it('decides its apps while that removal is held, announcing the kept app and not the leaving one', async function () {
    this.timeout(PAST_DEADLINE_MS + 60000);
    const announced = await holder.waitForEvent(
      'app:running',
      (d) => (d.apps ?? []).some((app) => app.name === keptApp),
      Math.max(1000, releasedAt + PAST_DEADLINE_MS - Date.now()),
      { afterId: anchor },
    ).catch(() => null);
    expect(announced, 'boot did not decide its apps while the removal was held').to.not.equal(null);
    expect(announced.data.apps.map((app) => app.name), 'announced the app boot removes').to.not.include(leavingApp);
  });

  it('starts the app it kept before it moves past the held removal', async function () {
    this.timeout(REMOVAL_DEADLINE_MS + 180000);
    const pastDeadline = await holder.waitForEvent('boot:removalPastDeadline', (d) => d.name === leavingApp, REMOVAL_DEADLINE_MS + 120000, { afterId: anchor });
    await waitFor(() => isUp(keptApp), { timeout: 120000, interval: 3000, label: 'the kept app runs while the removal is held' });
    const started = holder.getEventBuffer().find((e) => e.id > anchor && e.event === 'reconciler:actuated'
      && e.data?.identifier === `${keptApp}_${keptApp}` && e.data?.action === 'started');
    expect(started, 'the reconciler did not start the kept app').to.not.equal(undefined);
    expect(started.id, 'the kept app waited on the removal').to.be.below(pastDeadline.id);
  });

  it('names the leaving app in no announcement while its removal runs past the removal deadline', async function () {
    this.timeout(180000);
    const pastDeadline = holder.getEventBuffer().find((e) => e.id > anchor && e.event === 'boot:removalPastDeadline' && e.data?.name === leavingApp);
    await holder.waitForEvent('app:running', (d) => (d.apps ?? []).some((app) => app.name === keptApp), 120000, { afterId: pastDeadline.id });
    const named = holder.getEventBuffer().filter((e) => e.id > anchor && e.event === 'app:running'
      && (e.data?.apps ?? []).some((app) => app.name === leavingApp));
    expect(named.length, 'an announcement named the app being removed').to.equal(0);
  });

  it('is not held out of service once its deadline passes with the removal still held', async function () {
    this.timeout(PAST_DEADLINE_MS + 60000);
    await assertNoEvent(holder, 'dos:changed', (d) => /^boot did not meet/.test(d?.dosMessage ?? ''), Math.max(1000, releasedAt + PAST_DEADLINE_MS - Date.now()), { afterId: anchor });
    const stillHeld = holder.getEventBuffer().some((e) => e.id > anchor && e.event === 'app:removed' && e.data?.name === leavingApp);
    expect(stillHeld, 'fixture: the removal finished before the deadline passed').to.equal(false);
    const { data: dos } = await holder.getDOSState();
    expect(dos.dosMessage ?? '', 'held out of service by boot').to.not.match(/^boot did not meet/);
  });

  it('removes the leaving app and starts the kept one once the removal is let go', async function () {
    this.timeout(420000);
    await holder.releaseCheckpoint(TEARDOWN);
    await holder.waitForEvent('app:removed', (d) => d.name === leavingApp, 120000, { afterId: anchor });
    await waitFor(() => isUp(keptApp), { timeout: 360000, interval: 3000, label: 'the kept app runs' });
    expect(await holderDb.localAppNames()).to.include(keptApp);
    expect(await holderDb.localAppNames()).to.not.include(leavingApp);
  });
});
