/*
 * A node's first announcement after boot goes out once boot has decided its apps,
 * not once the apps it kept have started: it renews their location records inside
 * the window those records have left. An app boot decides to remove is held as
 * departing before the decision is made known, so no announcement names it.
 *
 * Kept: the holder's FluxOS is killed and held, the app's container stopped, its own
 * record of the app made to outlive the restart, and FluxOS comes back with the
 * reconciler's starts held at their checkpoint. The peers hear the holder name the
 * app while its container is still stopped, sooner than a start held this long would
 * allow; the start, released, runs it.
 *
 * Removed: the holder is held down longer than its records live, so boot removes
 * every app, and FluxOS comes back with the removal held before it tears anything
 * down. The announcement cycle runs while the app is still installed: its snapshot
 * (app:snapshot) leaves the app out as departing. This case runs last.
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
import { dbClient } from '../framework/db-client.js';
import { loadSharedConfig, BOOT_DRIFT_MS } from '../framework/coupled-knobs.js';
import { sleepUnlessInfraDead } from '../framework/infra-death.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const HOLDER = 1;
const PEERS = [0, 2];
const RECORD_OUTLIVES_MS = 60 * 60 * 1000;
// Down this long, every location record of the holder has expired.
const RECORDS_EXPIRE_MS = loadSharedConfig().fluxapps.locationTtlS * 1000 + BOOT_DRIFT_MS;
// From boot settling: shorter than a start held at its checkpoint would let an
// announcement that waits for the starts go out.
const ANNOUNCED_WITHIN_MS = 90000;
const START = 'reconciler:beforeStart';
const TEARDOWN = 'removal:beforeTeardown';

describe('the first announcement after boot goes out once boot decides', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2efirstannounce${Date.now()}`;
  let holder;
  let holderDb;

  const isUp = async () => (await listAppContainers(holder.container))
    .some((c) => c.name === `flux${appName}_${appName}` && c.status?.startsWith('Up'));

  async function restartStopped(patch, { downMs = 0, keep = false } = {}) {
    await crashFluxos(holder.container, { hold: true });
    const stopped = await stopAppContainer(holder.container, appName, appName);
    if (stopped.exitCode !== 0) throw new Error(`could not stop ${appName}: ${stopped.output}`);
    await patchConfigAtNextStart(holder.container, patch);
    if (downMs) await sleepUnlessInfraDead(downMs);
    if (keep && await holderDb.extendAppLocation(appName, holder.ip, RECORD_OUTLIVES_MS) < 1) {
      throw new Error('the holder has no location record of the app to keep');
    }
    const anchors = env.clients.map((client) => client.getLastEventId());
    await releaseFluxos(holder.container, { readyTimeoutMs: 180000 });
    return anchors;
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: NODES, tickerAutostart: false });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];
    holderDb = dbClient(HOLDER + 1);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'first announcement after boot',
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
      }],
    });
    await installOnNodes(env, app, [HOLDER]);
    await waitFor(isUp, { timeout: 300000, interval: 3000, label: 'the app runs on the holder' });
  });

  afterTeardown(async function () {
    if (holder) await restoreStartConfig(holder.container).catch(() => {});
    await env?.teardown();
  });

  describe('an app boot keeps', function () {
    let anchors;
    let settled;
    let heard;
    let upWhenHeard;

    before(async function () {
      this.timeout(600000);
      anchors = await restartStopped({ testCheckpointsHeldAtStart: [START] }, { keep: true });
      settled = await holder.waitForEvent('boot:settled', () => true, 300000, { afterId: anchors[HOLDER] });
      heard = await Promise.all(PEERS.map((i) => env.clients[i].waitForEvent(
        'network:apprunning',
        (d) => String(d.ip).startsWith(holder.ip) && (d.apps ?? []).some((a) => a.name === appName),
        ANNOUNCED_WITHIN_MS,
        { afterId: anchors[i] },
      ).catch(() => null)));
      upWhenHeard = await isUp();
      await holder.releaseCheckpoint(START);
      await restoreStartConfig(holder.container);
    });

    it('is kept at boot', function () {
      expect(settled?.data?.decision).to.equal('reconciled');
    });

    it('is announced to every peer before its container starts', function () {
      expect(heard.every(Boolean), 'a peer did not hear the holder name the app while its start was held').to.equal(true);
      expect(upWhenHeard, 'the app was running when it was announced, so the announcement was not shown to precede the start').to.equal(false);
    });

    it('starts once its start is released', async function () {
      this.timeout(240000);
      await waitFor(isUp, { timeout: 200000, interval: 3000, label: 'the kept app runs' });
    });
  });

  // Runs last: it removes the app.
  describe('an app boot removes with every other', function () {
    let anchors;
    let removedEarly;
    let snapshot;

    before(async function () {
      this.timeout(600000);
      anchors = await restartStopped({ testCheckpointsHeldAtStart: [TEARDOWN] }, { downMs: RECORDS_EXPIRE_MS });
      await holder.waitForEvent('checkpoint:held', (d) => d.name === TEARDOWN, 300000, { afterId: anchors[HOLDER] });
      snapshot = (await holder.waitForEvent('app:snapshot', () => true, 120000, { afterId: anchors[HOLDER] }).catch(() => null))?.data ?? null;
      removedEarly = holder.getEventBuffer().some((e) => e.id > anchors[HOLDER] && e.event === 'app:removed' && e.data?.name === appName);
      await holder.releaseCheckpoint(TEARDOWN);
    });

    it('takes the announcement\'s snapshot while the removal is still held', function () {
      expect(snapshot, 'no announcement cycle reached its snapshot while the removal was held').to.not.equal(null);
      expect(removedEarly, 'the app was removed before the snapshot was taken').to.equal(false);
    });

    it('leaves the app out of it, held as departing', function () {
      expect(snapshot.departing).to.include(appName);
      expect(snapshot.named).to.not.include(appName);
    });

    it('removes the app, and boot settles on that decision', async function () {
      this.timeout(180000);
      const { data } = await holder.waitForEvent('boot:settled', () => true, 150000, { afterId: anchors[HOLDER] });
      expect(data.decision).to.equal('locationsExpired');
      await holder.waitForEvent('app:removed', (d) => d.name === appName, 150000, { afterId: anchors[HOLDER] });
      expect(await holderDb.localAppNames()).to.not.include(appName);
    });
  });
});
