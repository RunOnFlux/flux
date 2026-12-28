// weight: heavy
/*
 * An update that shrinks a volume copies it while the app runs, in a container of the file
 * operation image. A node that does not hold the image fetches it, and the update waits for that,
 * however long it takes: the app runs on at its old size meanwhile, and is not taken down for a
 * shrink in place. When the image cannot be had, from a peer or the registry, the volume is shrunk
 * in place.
 *
 * One holder, the only node that fetches the image from the registry's second name, so its fetch
 * is held or refused while the app's own image still pulls. No other node holds the image. The
 * fetch is held for twice as long as a file operation waits for the image (10 s).
 */
import {
  describe, it, before, after, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import {
  closeRegistryApart, executorImageReferenceApart, forgetExecutorImage, openRegistryApart, pushImage,
} from '../framework/registry-helper.js';
import { stopTicker } from '../framework/daemon-control.js';
import { mineFleetBlock } from '../framework/fleet-chain.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import { folderVolumeImage, folderVolumeRoot } from '../framework/volume-fixture.js';
import { markEvents, rolloutComponent, untilUpdated } from '../framework/update-rollout.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDER = 1;
const GIB = 1024 ** 3;
const UPDATED_MS = 300000;
const HELD_MS = 20000;
// Each node's own fetch comes at a point in this window, days away. A timer holds 24 days at most.
const PREFETCH_WINDOW_MS = 20 * 24 * 60 * 60 * 1000;

describe('an update that shrinks a volume on a node without the file operation image', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2elateimage${Date.now()}`;
  const folder = `fluxweb_${appName}`;
  const client = () => env.clients[HOLDER];
  const node = () => client().container;
  const running = () => isAppContainerRunning(node(), appName);
  let app;

  async function filesystemGib() {
    const result = await execInContainer(node(), `stat -f -c '%b %S' ${folderVolumeRoot(folder)} | awk '{print $1 * $2}'`);
    expect(result.exitCode, result.output).to.equal(0);
    return Math.ceil(Number(result.stdout.trim()) / GIB);
  }

  async function updateTo(hdd) {
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0].hdd = hdd; });
    const mark = markEvents(env, [HOLDER])[HOLDER];
    await deliverApp(env, updated, [HOLDER]);
    app = updated;
    return { updated, mark };
  }

  // Mines blocks until the holder has published the event.
  async function untilEvent(name, predicate, mark) {
    const found = () => client().getEventBuffer().find((e) => e.id > mark && e.event === name && predicate(e.data));
    await waitFor(async () => {
      if (found()) return true;
      await mineFleetBlock(env, { label: `until ${name}` });
      return false;
    }, { timeout: UPDATED_MS, interval: 2000, label: `the holder publishes ${name}` });
    return found().data;
  }

  const copyOf = (state) => (d) => d.appId === folder && d.state === state;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { volumeOperations: { prefetchWindowMs: PREFETCH_WINDOW_MS } } },
      nodeConfigOverrides: { [HOLDER]: { fluxapps: { volumeOperations: { image: executorImageReferenceApart(), prefetchWindowMs: PREFETCH_WINDOW_MS } } } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [rolloutComponent(appName, 'v1', { hdd: 6 })],
    });
    await installOnNodes(env, app, [HOLDER]);
    await waitFor(running, { timeout: 300000, interval: 2000, label: 'the app runs' });
    await stopTicker();
    expect(await filesystemGib(), 'fixture: the volume is made at 6 GB').to.equal(6);
  });

  afterEach(async function () {
    this.timeout(60000);
    await openRegistryApart(node());
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('waits for an image that comes late, with the app running, and shrinks by the copy', async function () {
    this.timeout(3 * UPDATED_MS);
    await Promise.all(env.clients.map((c) => forgetExecutorImage(c.container)));
    await closeRegistryApart(node(), 'DROP');
    const { updated, mark } = await updateTo(5);
    await untilEvent('update:copying', (d) => d.name === appName, mark);

    await assertNoEvent(client(), 'volume:shrinkCopy', copyOf('inPlace'), HELD_MS, { afterId: mark });
    expect(client().getEventBuffer().filter((e) => e.id > mark && e.event === 'fileoperation:imageAcquired'), 'fixture: the image is still to come').to.deep.equal([]);
    expect(await running(), 'the app runs while the image is fetched').to.equal(true);
    expect((await execInContainer(node(), `test -e ${folderVolumeImage(folder)}.shrink`)).exitCode, 'disk taken for a copy that cannot be made yet').to.equal(1);

    await openRegistryApart(node());
    await untilEvent('fileoperation:imageAcquired', (d) => d.source === 'registry', mark);
    await untilEvent('volume:resized', (d) => d.identifier === folder && d.method === 'copy', mark);
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    expect(await filesystemGib()).to.equal(5);
  });

  it('shrinks in place when neither a peer nor the registry has the image', async function () {
    this.timeout(3 * UPDATED_MS);
    await forgetExecutorImage(node());
    await closeRegistryApart(node(), 'REJECT');
    const { updated, mark } = await updateTo(4);

    const gaveWay = await untilEvent('volume:shrinkCopy', copyOf('inPlace'), mark);
    expect(gaveWay.reason).to.match(/image could not be fetched/);
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    expect(await filesystemGib()).to.equal(4);
  });
});
