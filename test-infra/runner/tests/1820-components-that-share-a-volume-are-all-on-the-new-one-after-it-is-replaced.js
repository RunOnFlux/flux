/*
 * When a component is given a new volume, every container that mounts the volume
 * is on the new one, whatever cut the replacement short on the way.
 *
 * One holder has an app of four components: `data` has the volume; `web` mounts
 * its folder, a directory and a file of it (`0:`, `c:`, `cf:`); `reader` mounts its
 * folder; `side` mounts nothing of it. A forced redeploy of `data` replaces the
 * volume. Which filesystem each container is on is read by device number, in the
 * container and on the node.
 *
 * busybox's sleep ignores the stop signal, so every stop here ends in docker's kill.
 *
 * Not established here: a container docker cannot stop (unit tests: the harness
 * cannot fail a docker call), a volume that replicates (1821), containers made by an
 * earlier release (1822).
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, restartFluxos } from '../framework/container.js';
import { pushBusybox } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { sharedVolumeCompose, sharedVolumeOn } from '../framework/shared-volume.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';

const HOLDER = 1;
const AFTER_TEARDOWN = 'redeploy:afterTeardown';
const BEFORE_ANNOUNCEMENT = 'apps:beforeAnnouncementSent';
// While this file is there, making a filesystem on the node fails.
const NO_FILESYSTEMS = '/run/no-new-filesystems';
const ALL = ['data', 'web', 'reader', 'side'];

describe('components that share a volume are all on the new one after it is replaced', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2esharedvol${Date.now()}`;
  const holder = () => env.clients[HOLDER];
  const app = sharedVolumeOn(holder, appName);
  const owner = async () => (await authenticate(holder().url, appOwnerKey())).zelidauth;
  const redeploy = async (component, force) => {
    const body = await holder().redeployComponent(appName, component, await owner(), { force });
    const statuses = [...body.matchAll(/"status"\s*:\s*"([^"]*)"/g)].map((match) => match[1]);
    expect(statuses.at(-1), `the redeploy of ${component} did not finish: ${body.slice(-500)}`).to.equal('success');
    return body;
  };
  const readerDevice = () => app.inApp('reader', 'stat -c %d /shared');
  const HOLDS = (content) => ({ folder: content, conf: content, file: content });
  const mark = async (content) => {
    await app.put(content);
    expect(await app.held(), 'fixture: web reads what it wrote').to.deep.equal(HOLDS(content));
    expect(await app.inApp('data', 'cat /appdata/kept'), 'fixture: data reads what web wrote').to.equal(content);
  };
  const expectUnmarked = async () => {
    expect(await app.held(), 'web still reads the volume that was replaced').to.deep.equal(HOLDS(''));
    expect(await app.inApp('data', 'cat /appdata/kept'), 'data still reads the volume that was replaced').to.equal('');
    expect(await app.read('appdata/kept'), 'the node\'s volume is the one that was to be replaced').to.equal('');
  };
  // Starts a forced redeploy of data and holds it once data is down and its volume gone.
  async function heldAfterTeardown() {
    const from = holder().getLastEventId();
    await holder().holdCheckpoint(AFTER_TEARDOWN, appName);
    // answered when the redeploy ends, or not at all when FluxOS restarts under it
    const answer = holder().redeployComponent(appName, 'data', await owner(), { force: true }).catch((error) => error.message);
    await holder().waitForEvent('checkpoint:held', (d) => d.name === AFTER_TEARDOWN && d.key === appName, 180000, { afterId: from });
    expect(await app.id('data'), 'fixture: data is down').to.equal('');
    return { answer };
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    await pushBusybox(appName, 'v1');
    const compose = sharedVolumeCompose(appName);
    const reader = { ...compose[1], name: 'reader', containerData: '/tmp|0:/shared' };
    const from = holder().getLastEventId();
    await installOnNodes(env, await buildSeedableApp({
      env, name: appName, instances: 1, compose: [compose[0], compose[1], reader, compose[2]],
    }), [HOLDER]);
    await app.run(ALL, 'every component runs');
    // An app none of whose components has been proven here is removed when a recreate fails.
    await Promise.all(ALL.map((name) => holder().waitForEvent('reconciler:actuated',
      (d) => d.identifier === `${name}_${appName}` && d.action === 'firstRunProven', 240000, { afterId: from })));
    await app.expectOneFilesystem('fixture');
    const tool = await app.sh('readlink -f "$(command -v mke2fs)"');
    const put = await execInContainer(holder().container,
      `mv ${tool} ${tool}.real && printf '#!/bin/sh\n[ -e ${NO_FILESYSTEMS} ] && { echo "made to fail" >&2; exit 1; }\nexec ${tool}.real "$@"\n' > ${tool} && chmod 755 ${tool}`);
    expect(put.exitCode, `FIXTURE: ${put.output}`).to.equal(0);
  });

  afterEach(async function () {
    this.timeout(60000);
    await holder().releaseAllCheckpoints().catch(() => {});
    await app.sh(`rm -f ${NO_FILESYSTEMS}`).catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('a redeploy that keeps the volume restarts none of the others', async function () {
    this.timeout(300000);
    await mark('kept');
    const others = ['web', 'reader', 'side'];
    const before = await Promise.all(others.map(app.startedAt));
    const data = await app.id('data');

    await redeploy('data', false);
    await app.run(ALL, 'every component runs after the redeploy');

    expect(await app.id('data'), 'canary: data was made again').to.not.equal(data);
    expect(await Promise.all(others.map(app.startedAt)), 'a component was restarted for a volume that stayed').to.deep.equal(before);
    expect(await app.inApp('data', 'cat /appdata/kept'), 'the data was not kept').to.equal('kept');
    await app.expectOneFilesystem('after a redeploy that keeps the volume');
  });

  it('a forced redeploy puts every component that shares the volume on the new one, in the container it had', async function () {
    this.timeout(400000);
    await mark('replaced');
    const [web, reader, side, sideStarted, webStarted] = await Promise.all([
      app.id('web'), app.id('reader'), app.id('side'), app.startedAt('side'), app.startedAt('web'),
    ]);

    const body = await redeploy('data', true);
    await app.run(ALL, 'every component runs after the forced redeploy');

    const node = await app.expectOneFilesystem('after a forced redeploy');
    expect(await readerDevice(), 'reader is not on the node\'s volume').to.equal(node);
    await expectUnmarked();
    await app.expectWritesCross('forced');
    expect(await Promise.all(['web', 'reader', 'side'].map(app.id)), 'a component other than data was made again').to.deep.equal([web, reader, side]);
    expect(await app.startedAt('web'), 'canary: web was restarted').to.not.equal(webStarted);
    expect(await app.startedAt('side'), 'side, which mounts nothing of the volume, was restarted').to.equal(sideStarted);
    expect(body, 'the owner is not told what is stopped').to.include(`Stopping ${app.container('web')}`);
  });

  it('a component its owner stopped stays stopped through it, and starts on the new volume', async function () {
    this.timeout(500000);
    const zelidauth = await owner();
    const control = async (action) => {
      const answer = await holder().request('GET', `/apps/${action}/reader_${appName}`, { headers: { zelidauth } });
      expect(answer.data?.status, JSON.stringify(answer.data)).to.equal('success');
    };
    await control('appstop');
    await waitFor(async () => !(await app.isRunning('reader')), { timeout: 90000, interval: 1000, label: 'reader is stopped' });
    const stopped = await app.startedAt('reader');

    await redeploy('data', true);
    await app.run(['data', 'web', 'side'], 'the others run after the forced redeploy');
    const node = await app.expectOneFilesystem('with reader stopped');
    expect(await app.startedAt('reader'), 'reader was started against its owner\'s stop').to.equal(stopped);
    expect(await app.isRunning('reader')).to.equal(false);

    await control('appstart');
    await app.run(['reader'], 'reader runs once its owner starts it');
    expect(await readerDevice(), 'reader is not on the node\'s volume').to.equal(node);
  });

  it('a FluxOS restart between the old volume and the new one leaves nobody on the old one', async function () {
    this.timeout(700000);
    await mark('cut-short');
    const web = await app.id('web');
    await heldAfterTeardown();
    expect(await Promise.all(['web', 'reader', 'side'].map(app.isRunning)), 'who runs with the volume gone (web, reader, side)').to.deep.equal([false, false, true]);

    await restartFluxos(holder().container);
    await app.run(ALL, 'every component runs once the reconciler has made the volume', 500000);

    const node = await app.expectOneFilesystem('after a restart between the volumes');
    expect(await readerDevice(), 'reader is not on the node\'s volume').to.equal(node);
    await expectUnmarked();
    await app.expectWritesCross('restarted');
    expect(await app.id('web'), 'web was made again').to.equal(web);
  });

  it('a new volume that cannot be made keeps them down, and they start as soon as it is', async function () {
    this.timeout(900000);
    await mark('unmade');
    const from = holder().getLastEventId();
    const { answer } = await heldAfterTeardown();
    await app.sh(`touch ${NO_FILESYSTEMS}`);
    await holder().releaseCheckpoint(AFTER_TEARDOWN, appName);
    await answer;
    await holder().waitForEvent('reconciler:actuated',
      (d) => d.identifier === `data_${appName}` && d.action === 'recreateFailedKept', 300000, { afterId: from });
    expect(await Promise.all(['data', 'web', 'reader', 'side'].map(app.isRunning)), 'who runs without a volume (data, web, reader, side)').to.deep.equal([false, false, false, true]);
    expect(holder().getEventBuffer().filter((e) => e.id > from && e.event === 'app:removed' && e.data.name === appName), 'the app was removed').to.have.lengthOf(0);

    // Every announcement has the reconciler sweep its components. Held, nothing but the
    // volume's own making starts what waits for it.
    const held = holder().getLastEventId();
    await holder().holdCheckpoint(BEFORE_ANNOUNCEMENT);
    await holder().waitForEvent('checkpoint:held', (d) => d.name === BEFORE_ANNOUNCEMENT, 120000, { afterId: held });
    await app.sh(`rm ${NO_FILESYSTEMS}`);
    await app.run(ALL, 'every component runs once the volume can be made', 600000);

    const node = await app.expectOneFilesystem('once the volume is made');
    expect(await readerDevice(), 'reader is not on the node\'s volume').to.equal(node);
    await expectUnmarked();
    await app.expectWritesCross('made');
  });

  it('none of it reads as tampering', async function () {
    this.timeout(60000);
    const events = await dbClient(holder().num).tamperingEvents(appName);
    expect(events.map((event) => event.eventType).filter((type) => type !== 'recreation_failed')).to.deep.equal([]);
  });
});
