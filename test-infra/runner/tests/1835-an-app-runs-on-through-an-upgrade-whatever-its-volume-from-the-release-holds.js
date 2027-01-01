// upgrades-from: release
/*
 * An app with an empty file mount goes on running on a holder that takes this build, and
 * keeps its files, whatever its volume holds beside the file mount.
 *
 * Three `r:` apps and three `g:` apps installed on the release, whose volumes hold, beside
 * the file mount nothing was written to: two empty files of the owner's in `appdata`; an
 * empty file at the volume's top that no specification names, which the release lets an
 * owner put there; a save with bytes. In the first two the index lists files and no bytes,
 * and only the specification says which of them is the node's own. The holder that runs
 * them takes this build: no folder is held out as one whose data is gone, and the holder
 * still on the release keeps every file.
 *
 * 1834 is the app whose volume holds nothing else, 1836 the one whose files are gone.
 *
 * Real syncthing, because what the holder's index lists is the subject.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { resetFdm } from '../framework/fdm-control.js';
import { isAppContainerRunning } from '../framework/container.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  bootReleaseHolders, releaseVolume, RING, OTHER, HOLDER, SYNC_MS,
} from '../framework/release-volumes.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

describe('an app with an empty file mount, through an upgrade', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const apps = ['r', 'g'].flatMap((mode) => ['emptyFiles', 'emptyFileNothingNames', 'data']
    .map((contents) => releaseVolume(() => env, mode, contents)));

  before(async function () {
    this.timeout(1500000);
    env = await bootReleaseHolders(this, BASE_TAG);
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      // eslint-disable-next-line no-await-in-loop
      await app.place();
    }
    await env.upgradeNode(HOLDER, { tag: env.nodeImageTag(RING) });
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  apps.forEach((app) => {
    it(`${app.mode}, ${app.contents}: its folder goes on sending, its component runs, and both holders have its files`, async function () {
      this.timeout(SYNC_MS + 120000);
      expect(await app.judged(HOLDER), 'passes that held the folder out as one whose data is gone').to.equal(0);
      expect(await app.folderType(HOLDER), 'the folder').to.equal('sendreceive');
      expect(await isAppContainerRunning(env.clients[HOLDER].container, app.name), 'the component runs').to.equal(true);
      // An entry no specification names is the owner's, and kept in the holder's backup folder.
      const kept = app.contents === 'emptyFileNothingNames'
        ? (await app.inode(HOLDER, 'notes.txt')) || (await app.inode(HOLDER, 'backup/unclaimed/notes.txt'))
        : await app.holds(HOLDER);
      expect(Boolean(kept), 'its files on the holder').to.equal(true);
      expect(await app.holds(OTHER), 'its files on the holder on the release').to.equal(true);
    });
  });
});
