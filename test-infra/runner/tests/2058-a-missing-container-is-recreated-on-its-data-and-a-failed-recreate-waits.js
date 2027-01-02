// weight: medium
/*
 * A container that is gone is made again on the volume its component has. A recreate that
 * fails waits before the next, and one that finds the volume neither mounted nor owed
 * leaves the data and the app as they are.
 *
 * The reconciler mounts a component's volume before it looks at the container, and the
 * recreate asks for the volume again once it holds the app. `reconciler:beforeRecreate`
 * stands between the two: the volume is taken away there, unmounted with its image in
 * place, or with its image where the node cannot read it. Each volume holds a file
 * beside the app's own folder, which is lost with the volume alone.
 *
 * `kept` has run here. `fresh` has not: its container goes before its first run is
 * proven, and a failed recreate of such an app takes the app off the node.
 * The container the reconciler then starts for it is recorded as having run once that
 * run has lasted the proof window.
 *
 * A failed recreate says how long it waits (`recreateFailedKept`). A sweep of every
 * component would try sooner, so the fleet runs on production's location timings, which
 * put sweeps about an hour apart.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { listenerComponent, pushListener } from '../framework/app-networks.js';
import { refuseRegistry } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { getAppContainerId, killAppContainer } from '../framework/container.js';
import {
  contentOf, exists, folderVolumeImage, hideFolderVolume, seedFolderFile, showFolderVolume, unmountForTheNodeToMount,
} from '../framework/volume-fixture.js';
import { assertNoEvent, waitForReconcileActuated } from '../framework/wait.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a missing container is recreated on its data', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const SUBJECT = 1;
  const BEFORE_RECREATE = 'reconciler:beforeRecreate';
  const WAIT_MS = 20000;
  // a wait is counted from the attempt, which ends before it is announced
  const WAIT_MARGIN_MS = 3000;
  // production's: the fleet does not set it
  const FIRST_RUN_PROOF_MS = 60000;
  const DATA = 'what the app saved';
  const stamp = Date.now();
  const kept = `e2erecreate${stamp}`;
  const fresh = `e2efresh${stamp}`;
  let image;
  let letRegistryBack = null;

  const client = () => env.clients[SUBJECT];
  const node = () => client().container;
  const mark = () => client().getLastEventId();
  const folderOf = (app, component) => `flux${component}_${app}`;
  const actuated = (app, component, action, from, timeout = 120000) => waitForReconcileActuated(client(), `${component}_${app}`, action, timeout, { afterId: from });
  const install = async (name, components) => installOnNodes(env, await buildSeedableApp({
    env, name, instances: 1, compose: components.map((component) => listenerComponent(component, image)),
  }), [SUBJECT]);
  // Removes a container and holds its recreate before it takes the app, its volume mounted.
  const goneAndHeld = async (app, component) => {
    const from = mark();
    await client().holdCheckpoint(BEFORE_RECREATE, `${component}_${app}`);
    await killAppContainer(node(), app, component);
    await client().waitForEvent('checkpoint:held', (d) => d?.name === BEFORE_RECREATE && d?.key === `${component}_${app}`, 60000, { afterId: from });
    return from;
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { ...PRODUCTION_LOCATION_EXPIRIES, crashBackoffDelaysMs: [0, WAIT_MS] } },
    });
    await bootAndPeer(env);
    image = await pushListener('e2enetlistener');
    const from = mark();
    await install(kept, ['web', 'db']);
    await Promise.all(['web', 'db'].map((component) => actuated(kept, component, 'firstRunProven', from, 300000)));
  });

  afterEach(async function () {
    this.timeout(60000);
    await letRegistryBack?.().catch(() => {});
    letRegistryBack = null;
    await client()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  [['web'], ['web', 'db']].forEach((missing) => {
    it(`waits between recreates of ${missing.join(' and ')} that fail, and recreates once one can succeed`, async function () {
      this.timeout(400000);
      const files = await Promise.all(missing.map((component) => seedFolderFile(node(), folderOf(kept, component), 'backup/saved.txt', DATA)));
      letRegistryBack = await refuseRegistry(node());
      const from = mark();
      await Promise.all(missing.map((component) => killAppContainer(node(), kept, component)));

      await Promise.all(missing.map(async (component) => {
        const first = await actuated(kept, component, 'recreateFailedKept', from);
        expect(first.data.waitMs, 'the wait it announces').to.be.within(WAIT_MS - WAIT_MARGIN_MS, WAIT_MS);
        await assertNoEvent(client(), 'reconciler:actuated', (d) => d?.identifier === `${component}_${kept}` && d?.action === 'recreateFailed', first.data.waitMs - WAIT_MARGIN_MS, { afterId: first.id });
        await actuated(kept, component, 'recreateFailed', first.id, 60000);
      }));
      const release = letRegistryBack;
      letRegistryBack = null;
      const back = mark();
      await release();
      await Promise.all(missing.map((component) => actuated(kept, component, 'recreated', back)));
      await Promise.all(missing.map((component) => actuated(kept, component, 'started', back)));
      expect(await Promise.all(files.map((file) => contentOf(node(), file)))).to.deep.equal(files.map(() => DATA));
    });
  });

  it('mounts a volume that came unmounted, and recreates on it', async function () {
    this.timeout(300000);
    const file = await seedFolderFile(node(), folderOf(kept, 'web'), 'backup/saved.txt', DATA);
    const from = await goneAndHeld(kept, 'web');
    await unmountForTheNodeToMount(node(), folderOf(kept, 'web'));
    expect(await exists(node(), file), 'canary: the data is not reached unmounted').to.equal(false);
    await client().releaseCheckpoint(BEFORE_RECREATE, `web_${kept}`);

    await actuated(kept, 'web', 'recreated', from);
    expect(await exists(node(), file), 'the data is on the volume it was recreated on').to.equal(true);
    expect(await contentOf(node(), file)).to.equal(DATA);
    await actuated(kept, 'web', 'started', from);
  });

  it('makes no new volume and keeps an app that has not run here when the volume is away, recreates on it once it is back, and records the run it then starts', async function () {
    this.timeout(500000);
    const installed = mark();
    await install(fresh, ['web']);
    const folder = folderOf(fresh, 'web');
    const file = await seedFolderFile(node(), folder, 'backup/saved.txt', DATA);
    const from = await goneAndHeld(fresh, 'web');
    expect(client().getEventBuffer().filter((e) => e.id > installed && e.event === 'reconciler:actuated' && e.data.identifier === `web_${fresh}` && e.data.action === 'firstRunProven'), 'canary: it has not run here').to.deep.equal([]);
    await hideFolderVolume(node(), folder);
    await client().releaseCheckpoint(BEFORE_RECREATE, `web_${fresh}`);

    const away = await client().waitForEvent('reconciler:actuated', (d) => d?.identifier === `web_${fresh}` && ['volumeUnavailable', 'recreated', 'recreateFailed'].includes(d?.action), 120000, { afterId: from });
    expect(await exists(node(), folderVolumeImage(folder)), 'a new volume was made').to.equal(false);
    expect(await dbClient(SUBJECT + 1).localAppNames(), 'the app is still installed').to.include(fresh);
    expect(await getAppContainerId(node(), fresh, 'web'), 'no container without its volume').to.not.be.ok;
    await showFolderVolume(node(), folder);

    await actuated(fresh, 'web', 'recreated', away.id);
    expect(await contentOf(node(), file)).to.equal(DATA);
    const started = await actuated(fresh, 'web', 'started', away.id);
    // no sweep comes in this time: the pass is the one its start left owed
    await actuated(fresh, 'web', 'firstRunProven', started.id, FIRST_RUN_PROOF_MS + 30000);
  });
});
