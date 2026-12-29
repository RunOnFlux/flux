// upgrades-from: release
/*
 * An app with an empty file mount goes on running on a holder that goes from the release
 * straight to keeping file mounts in the folder.
 *
 * An `r:` app and a `g:` app with a file mount nothing was ever written to and no other
 * file, and an `r:` app with two empty files of the owner's beside it, installed on the
 * release. The holder that runs them takes this build with every holder keeping file
 * mounts in the folder (fileMountsInFolderFrom at the fleet's floor). Its index lists the
 * file mount under its name at the top alone, which is not the name that replicates from
 * then on: no folder is held out as one whose data is gone, and every component runs.
 *
 * Real syncthing, because what the holder's index lists is the subject.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { restoreStartConfig } from '../framework/container.js';
import { resetFdm } from '../framework/fdm-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  bootReleaseHolders, releaseVolume, AT_THE_FLOOR, RING, HOLDER, SYNC_MS,
} from '../framework/release-volumes.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

describe('an app without data, from the release straight to file mounts in the folder', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const apps = [['r', 'nothing'], ['g', 'nothing'], ['r', 'emptyFiles']]
    .map(([mode, contents]) => releaseVolume(() => env, mode, contents));

  before(async function () {
    this.timeout(1500000);
    env = await bootReleaseHolders(this, BASE_TAG);
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      // eslint-disable-next-line no-await-in-loop
      await app.place();
    }
    await env.upgradeNode(HOLDER, { tag: env.nodeImageTag(RING), startPatch: AT_THE_FLOOR });
  });

  afterTeardown(async function () {
    if (env) await restoreStartConfig(env.clients[HOLDER].container).catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  apps.forEach((app) => {
    it(`${app.mode}, ${app.contents}: its folder goes on sending and its component runs`, async function () {
      this.timeout(SYNC_MS + 120000);
      await app.runsOn(HOLDER);
    });
  });
});
