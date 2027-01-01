// upgrades-from: release
/*
 * When a component is given a new volume by this build, the containers an earlier
 * release made that mount the volume are on the new one too.
 *
 * One holder has two apps, made on the release: in each, `web` binds paths of
 * `data`'s volume, where this build mounts them from the volume docker holds.
 *   - The first app's forced redeploy begins on the release, which leaves `web`
 *     running, and the node takes this build once the old volume is gone. This
 *     build makes the volume that is owed.
 *   - The second app's forced redeploy runs whole on this build.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { sharedVolumeCompose, sharedVolumeOn } from '../framework/shared-volume.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const HOLDER = 1;
const AFTER_TEARDOWN = 'redeploy:afterTeardown';
const ALL = ['data', 'web', 'side'];
const NOTHING = { folder: '', conf: '', file: '' };

describe('containers made by the release are on the new volume after it is replaced', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const holder = () => env.clients[HOLDER];
  const cutName = `e2esharedcut${stamp}`;
  const wholeName = `e2esharedwhole${stamp}`;
  const cut = sharedVolumeOn(holder, cutName);
  const whole = sharedVolumeOn(holder, wholeName);
  const owner = async () => (await authenticate(holder().url, appOwnerKey())).zelidauth;
  const mountTypes = (app) => app.sh(`docker inspect -f "{{range .HostConfig.Mounts}}{{.Type}} {{end}}" ${app.container('web')}`);

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, nodeImageTags: { [HOLDER]: BASE_TAG } });
    await bootAndPeer(env);
    // eslint-disable-next-line no-restricted-syntax
    for (const [name, app] of [[cutName, cut], [wholeName, whole]]) {
      const from = holder().getLastEventId();
      // eslint-disable-next-line no-await-in-loop
      await pushBusybox(name, 'v1');
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, await buildSeedableApp({
        env, name, instances: 1, compose: sharedVolumeCompose(name),
      }), [HOLDER]);
      // eslint-disable-next-line no-await-in-loop
      await app.run(ALL, `${name} runs on the release`);
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(ALL.map((component) => holder().waitForEvent('reconciler:actuated',
        (d) => d.identifier === `${component}_${name}` && d.action === 'firstRunProven', 240000, { afterId: from })));
      // eslint-disable-next-line no-await-in-loop
      await app.put('on-the-release');
      // eslint-disable-next-line no-await-in-loop
      expect(await mountTypes(app), 'fixture: web binds every path').to.match(/^(bind ?)+$/);
    }
  });

  afterTeardown(async function () {
    await holder()?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('a redeploy the release began and this build finishes', async function () {
    this.timeout(900000);
    const web = await cut.id('web');
    const from = holder().getLastEventId();
    await holder().holdCheckpoint(AFTER_TEARDOWN, cutName);
    // never answered: the node takes this build under it
    holder().redeployComponent(cutName, 'data', await owner(), { force: true }).catch(() => {});
    await holder().waitForEvent('checkpoint:held', (d) => d.name === AFTER_TEARDOWN && d.key === cutName, 180000, { afterId: from });
    expect(await cut.isRunning('web'), 'fixture: the release leaves web running').to.equal(true);
    expect(await cut.held(), 'fixture: web is on the volume that is gone').to.deep.equal({ folder: 'on-the-release', conf: 'on-the-release', file: 'on-the-release' });

    await env.upgradeNode(HOLDER, { tag: env.nodeImageTag(RING) });
    await cut.run(ALL, 'every component runs on this build', 600000);

    expect(await cut.id('web'), 'web was made again').to.equal(web);
    await cut.expectOneFilesystem('after the volume is made by this build');
    expect(await cut.held(), 'web still reads the volume that was replaced').to.deep.equal(NOTHING);
    await cut.expectWritesCross('cut');
  });

  it('a redeploy that runs whole on this build', async function () {
    this.timeout(600000);
    await whole.run(ALL, 'every component runs on this build');
    const web = await whole.id('web');
    expect(await mountTypes(whole), 'fixture: web is the container the release made').to.match(/^(bind ?)+$/);
    expect(await whole.held(), 'fixture: web holds what it wrote on the release').to.deep.equal({ folder: 'on-the-release', conf: 'on-the-release', file: 'on-the-release' });

    const body = await holder().redeployComponent(wholeName, 'data', await owner(), { force: true });
    expect(body, body.slice(-500)).to.match(/successfully installed and launched/);
    await whole.run(ALL, 'every component runs after the forced redeploy');

    expect(await whole.id('web'), 'web was made again').to.equal(web);
    await whole.expectOneFilesystem('after a forced redeploy on this build');
    expect(await whole.held(), 'web still reads the volume that was replaced').to.deep.equal(NOTHING);
    await whole.expectWritesCross('whole');
  });
});
