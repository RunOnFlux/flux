// weight: heavy
/*
 * A primary/standby (g:) app switches to an update on every holder at once, and keeps its primary
 * through it: only the primary serves, so its downtime is the same whatever the order, and the
 * standby takes over only after the network reports no primary and its own stagger.
 *
 * Two holders on real syncthing daemons, the update changing the g: component. Each holder
 * switches as soon as it is ready, in no half. The app's g: component runs on one holder
 * at most throughout, and on the primary once the update is in.
 *
 * A holder asks no other holder before it switches: with the primary's new connections to the
 * standby's API dropped, so that the standby could not answer it, the primary still switches as
 * soon as it is ready and asks nobody.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { waitFor, waitHolding } from '../framework/wait.js';
import { stopTicker } from '../framework/daemon-control.js';
import { driveFleetUntil } from '../framework/fleet-chain.js';
import { isDaemonUp, isFolderSynced } from '../framework/syncthing-real.js';
import { gComponent, watchGComponents } from '../framework/g-components.js';
import { hold, release, reaches } from '../framework/packet-hold.js';
import { markEvents, appEvents, installedHash } from '../framework/update-rollout.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const APP_UID = 1000;
const API_PORT = 16127;
const PRIMARY = 0;
const STANDBY = 1;
const HOLDERS = [PRIMARY, STANDBY];
// A timer due now runs within this.
const SWITCHED_WITHIN_MS = 2000;

describe('a primary/standby app switches on every holder at once and keeps its primary', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2egroll${Date.now()}`;
  const client = (i) => env.clients[i];
  const db = (content) => ({
    ...gComponent(appName, 'db'),
    environmentParameters: ['WRITE_FILE=/appdata/db.txt', `WRITE_CONTENT=${content}`],
  });
  const { folderOf, oneHolderAtMost } = watchGComponents(() => env, {
    appName, components: ['db'], holders: HOLDERS,
  });
  let app;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));

    await pushTestApp(appName, 'v1', 'groll', { user: APP_UID });
    app = await buildSeedableApp({
      env, name: appName, instances: HOLDERS.length, compose: [db('first')],
    });
    await installOnNodes(env, app, [PRIMARY]);
    await waitHolding(async () => (await oneHolderAtMost())[PRIMARY].includes('db'), {
      timeout: 300000, interval: 3000, label: 'the primary runs db',
    });
    await installOnNodes(env, app, [STANDBY]);
    await waitFor(() => isFolderSynced(client(STANDBY), folderOf('db')), {
      timeout: 300000, interval: 3000, label: 'the standby has the primary\'s db data',
    });
    await stopTicker();
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('switches every holder as soon as it is ready, and keeps db on the primary', async function () {
    this.timeout(1200000);
    // The registered component keeps the port it was given; only what db writes changes.
    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose[0] = { ...spec.compose[0], environmentParameters: db('second').environmentParameters };
    });
    const mark = markEvents(env, HOLDERS);
    await deliverApp(env, updated, HOLDERS);

    let breach = null;
    await driveFleetUntil(env, async () => {
      const holding = await oneHolderAtMost().catch((error) => { breach = error.message; return null; });
      if (holding && holding[STANDBY].includes('db')) breach = 'the standby ran db';
      return (await Promise.all(HOLDERS.map((i) => installedHash(i, appName)))).every((h) => h === updated.hash);
    }, { blocks: 6, label: 'both holders install the update' });
    await waitHolding(async () => (await oneHolderAtMost())[PRIMARY].includes('db'), {
      timeout: 300000, interval: 3000, label: 'the primary runs db at the update',
    });

    expect(breach, 'db ran on both holders, or on the standby').to.equal(null);
    HOLDERS.forEach((i) => {
      const ready = appEvents(env, i, 'update:ready', appName, mark).find((d) => d.hash === updated.hash);
      const switched = appEvents(env, i, 'update:switching', appName, mark).find((d) => d.hash === updated.hash);
      expect(ready, `holder ${i} prepared the update`).to.include({ gApp: true });
      expect(ready.switchAt, `holder ${i} booked a slot past the time it was ready`).to.equal(ready.readyAt);
      expect(switched.at - ready.switchAt, `holder ${i} switched late`).to.be.below(SWITCHED_WITHIN_MS);
    });
  });

  it('switches as soon as it is ready though another holder cannot answer, asking nobody', async function () {
    this.timeout(1200000);
    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose[0] = { ...spec.compose[0], environmentParameters: db('third').environmentParameters };
    });
    const silenced = await hold(client(STANDBY), { from: client(PRIMARY).ip, dport: API_PORT, syn: true });
    try {
      expect(await reaches(client(PRIMARY), client(STANDBY).ip, API_PORT), 'the primary reaches the standby\'s API').to.equal(false);
      const mark = markEvents(env, HOLDERS);
      await deliverApp(env, updated, HOLDERS);

      let breach = null;
      await driveFleetUntil(env, async () => {
        const holding = await oneHolderAtMost().catch((error) => { breach = error.message; return null; });
        if (holding && holding[STANDBY].includes('db')) breach = 'the standby ran db';
        return (await Promise.all(HOLDERS.map((i) => installedHash(i, appName)))).every((h) => h === updated.hash);
      }, { blocks: 12, label: 'both holders install the update' });

      expect(breach, 'db ran on both holders, or on the standby').to.equal(null);
      const ready = appEvents(env, PRIMARY, 'update:ready', appName, mark).find((d) => d.hash === updated.hash);
      const switched = appEvents(env, PRIMARY, 'update:switching', appName, mark).find((d) => d.hash === updated.hash);
      expect(ready, 'the primary prepared the update').to.include({ gApp: true });
      expect(switched.at - ready.switchAt, 'the primary switched late').to.be.below(SWITCHED_WITHIN_MS);
      expect(appEvents(env, PRIMARY, 'update:asked', appName, mark), 'the primary asked another holder').to.deep.equal([]);
    } finally {
      await release(silenced);
    }
    await waitHolding(async () => (await oneHolderAtMost())[PRIMARY].includes('db'), {
      timeout: 300000, interval: 3000, label: 'the primary runs db at the update',
    });
  });
});
