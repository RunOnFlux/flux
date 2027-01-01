// upgrades-from: release
/*
 * An app that holds nothing but an empty file mount goes on running through an upgrade
 * of its holders, one at a time.
 *
 * An `r:` app and a `g:` app, each with a file mount nothing was ever written to and no
 * other file, installed on the release. The release makes the file mount as an empty
 * file at the volume's top and no file-mounts folder, so what each holder's index lists
 * is one empty file that is the node's own, under that name alone. Then, in order:
 *   - the holder that runs both takes this build: neither folder is held out as one whose
 *     data is gone, both go on sending, and both components run;
 *   - the other holder takes this build: the `r:` app comes to send and run there, the
 *     `g:` app's folder receives, and neither is refused as one whose data is gone;
 *   - the first holder goes: the other takes the `g:` app over.
 *
 * Real syncthing, because what a holder's index lists is the subject.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  bootReleaseHolders, releaseVolume, RING, OTHER, HOLDER, SYNC_MS,
} from '../framework/release-volumes.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

describe('an app that holds only an empty file mount, through an upgrade', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const apps = ['r', 'g'].map((mode) => releaseVolume(() => env, mode, 'nothing'));
  const [r, g] = apps;

  before(async function () {
    this.timeout(1200000);
    env = await bootReleaseHolders(this, BASE_TAG);
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      // eslint-disable-next-line no-await-in-loop
      await app.place();
    }
    await env.upgradeNode(HOLDER, { tag: env.nodeImageTag(RING) });
  });

  afterTeardown(async function () {
    if (env) await releaseFluxos(env.clients[HOLDER].container).catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  apps.forEach((app) => {
    it(`${app.mode}: its folder goes on sending and its component runs`, async function () {
      this.timeout(SYNC_MS + 120000);
      await app.runsOn(HOLDER);
    });
  });

  it('is refused nothing on the other holder once that takes this build, where the r: app runs and the g: app receives', async function () {
    this.timeout(3 * SYNC_MS + 300000);
    await env.upgradeNode(OTHER, { tag: env.nodeImageTag(RING) });
    await waitFor(async () => (await r.refusals(OTHER)) > 0 || (await r.folderType(OTHER)) === 'sendreceive', {
      timeout: SYNC_MS, interval: 2000, label: 'r: the other holder has decided whether its folder may send',
    });
    await waitForUp(env.clients[OTHER], r.name, 'r: the component runs on the other holder', { timeout: SYNC_MS, interval: 3000 });
    expect(await g.judged(OTHER), 'g: passes that held the folder out as one whose data is gone').to.equal(0);
    expect(await g.folderType(OTHER), 'g: the folder on the standby').to.equal('receiveonly');
    expect([await r.refusals(OTHER), await g.refusals(OTHER)], 'times a folder was refused as one whose data is gone').to.deep.equal([0, 0]);
    await Promise.all(apps.map((app) => app.runsOn(HOLDER)));
  });

  it('is taken over by the standby once its primary goes', async function () {
    this.timeout(3 * SYNC_MS + 300000);
    // The primary's FluxOS and its container go, with no announcement.
    await crashFluxos(env.clients[HOLDER].container, { hold: true });
    await g.sh(HOLDER, `docker kill ${g.container}`);
    await electMaster(g.name, env.clients[OTHER].ip);
    await waitForUp(env.clients[OTHER], g.name, 'the standby runs the app', { timeout: 2 * SYNC_MS, interval: 3000 });
    expect(await g.folderType(OTHER), 'its folder').to.equal('sendreceive');
    expect(await g.refusals(OTHER), 'times its folder was refused as one whose data is gone').to.equal(0);
  });
});
