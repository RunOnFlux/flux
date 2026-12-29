// upgrades-from: release
/*
 * A holder whose volume lost the owner's empty files is stopped at its first start on this
 * build and deletes them from no other holder.
 *
 * An `r:`, a `g:` and an `s:` app with two empty files of the owner's in `appdata`, an `s:`
 * app with a save there, and an `r:` app with an empty file at the volume's top that no
 * specification names, each with a file mount nothing was ever written to, installed on the
 * release. The files go from the
 * holder that runs the apps as it takes this build, with the file mounts left, as a wipe
 * leaves them. Syncthing there still lists the files, and a folder that sends deletes on
 * every holder what its index lists and its disk does not have. FluxOS stops each
 * component over it, the holder still on the release has its files throughout, and the
 * files in `appdata` come back from it: to an `r:` or `s:` app's holder at once,
 * with its component running again, and to the `g:` app's once FDM has moved the app to the other
 * holder, since a former primary keeps what it changed while no holder runs the app.
 *
 * Real syncthing, because what the holder's index lists is the subject.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  bootReleaseHolders, releaseVolume, RING, OTHER, HOLDER, SYNC_MS,
} from '../framework/release-volumes.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

describe('a holder that lost its empty files, through an upgrade', function () {
  let env;
  let mark;
  dumpLogsOnFailure(() => env);

  const apps = [['r', 'emptyFiles'], ['g', 'emptyFiles'], ['s', 'emptyFiles'], ['s', 'data'], ['r', 'emptyFileNothingNames']]
    .map(([mode, contents]) => releaseVolume(() => env, mode, contents));

  before(async function () {
    this.timeout(1500000);
    env = await bootReleaseHolders(this, BASE_TAG);
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      // eslint-disable-next-line no-await-in-loop
      await app.place();
    }
    mark = env.clients[HOLDER].getLastEventId();
    await env.upgradeNode(HOLDER, {
      tag: env.nodeImageTag(RING),
      beforeStart: () => Promise.all(apps.map((app) => app.lose(HOLDER))),
    });
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  apps.forEach((app) => {
    it(`${app.mode}, ${app.contents}: its component is stopped, and the other holder has its files throughout`, async function () {
      this.timeout(3 * SYNC_MS + 120000);
      const keeps = async () => expect(await app.holds(OTHER), 'its files on the other holder').to.equal(true);
      await waitFor(async () => {
        await keeps();
        return app.stoppedOverPhantom(HOLDER, mark);
      }, { timeout: SYNC_MS, interval: 1000, label: `${app.name}: the holder that lost its files stops its component over a stale index` });

      const runner = app.mode === 'g' ? OTHER : HOLDER;
      if (app.mode === 'g') {
        await electMaster(app.name, env.clients[OTHER].ip);
        await waitForUp(env.clients[OTHER], app.name, `${app.name}: the other holder runs it`, { timeout: SYNC_MS, interval: 3000 });
        await keeps();
      }
      if (app.contents !== 'emptyFileNothingNames') {
        await waitFor(async () => {
          await keeps();
          return app.holds(HOLDER);
        }, { timeout: SYNC_MS, interval: 1000, label: `${app.name}: its files are back on the holder that lost them` });
      }
      await waitForUp(env.clients[runner], app.name, `${app.name}: its component runs`, { timeout: SYNC_MS, interval: 3000 });
      await keeps();
    });
  });
});
