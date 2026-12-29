// upgrades-from: release
/*
 * An app that holds nothing but an empty file mount goes on running when its holders come
 * to keep file mounts in the folder, and a holder that lost the owner's one empty file
 * there is still stopped.
 *
 * An `r:` app and a `g:` app with a file mount nothing was ever written to, and an `r:` app
 * with an empty file of the owner's beside it, installed on the release. Both holders take
 * this build, which gives each file mount its second name, in the file-mounts folder, and
 * replicates both. Each then starts with every holder keeping file mounts in the folder
 * (fileMountsInFolderFrom at the fleet's floor):
 *   - at that start its index still lists both names, until its ignore lines leave the one
 *     at the top out: both apps without data still send and run;
 *   - once the lines have, syncthing keeps a record of the name at the top that it counts
 *     nowhere. The owner's empty file then goes from one holder: FluxOS stops the component
 *     there, the other holder has the file throughout, and it comes back.
 *
 * Real syncthing, because what the holder's index lists is the subject.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { crashFluxos, releaseFluxos, restoreStartConfig } from '../framework/container.js';
import { resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { getFolderStatus } from '../framework/syncthing-real.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  bootReleaseHolders, raiseFloor, releaseVolume, FILE, RING, OTHER, HOLDER, SYNC_MS,
} from '../framework/release-volumes.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

describe('an app without data, when its holders come to keep file mounts in the folder', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const r = releaseVolume(() => env, 'r', 'nothing');
  const g = releaseVolume(() => env, 'g', 'nothing');
  const marked = releaseVolume(() => env, 'r', 'oneEmptyFile');
  const apps = [r, g, marked];
  const client = (node) => env.clients[node];
  const listed = async (app, node) => (await getFolderStatus(client(node), app.folderId)).localFiles;

  before(async function () {
    this.timeout(1500000);
    env = await bootReleaseHolders(this, BASE_TAG);
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      // eslint-disable-next-line no-await-in-loop
      await app.place();
    }
    await env.upgradeNode(HOLDER, { tag: env.nodeImageTag(RING) });
    await env.upgradeNode(OTHER, { tag: env.nodeImageTag(RING) });
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      // eslint-disable-next-line no-await-in-loop
      await app.oneFile(HOLDER);
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => (await listed(app, HOLDER)) === app.files.length + 2, {
        timeout: SYNC_MS, interval: 2000, label: `fixture: ${app.name}: the index lists the file mount under both names`,
      });
    }
    await waitFor(async () => (await marked.folderType(OTHER)) === 'sendreceive', {
      timeout: SYNC_MS, interval: 2000, label: 'fixture: the other holder of the app with an empty file sends too',
    });
    await raiseFloor(client(HOLDER));
  });

  afterTeardown(async function () {
    if (env) {
      await Promise.all([OTHER, HOLDER].map(async (node) => {
        await restoreStartConfig(client(node).container).catch(() => {});
        await releaseFluxos(client(node).container).catch(() => {});
      }));
    }
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  apps.forEach((app) => {
    it(`${app.mode}, ${app.contents}: its folder goes on sending and its component runs`, async function () {
      this.timeout(2 * SYNC_MS + 120000);
      await app.runsOn(HOLDER);
      await waitFor(async () => !(await app.ignores(HOLDER)).includes(`!/${FILE}`) && (await listed(app, HOLDER)) === app.files.length + 1, {
        timeout: SYNC_MS, interval: 2000, label: `${app.name}: the name at the top no longer replicates`,
      });
    });
  });

  it('stops a holder whose one empty file went, and the other holder has it throughout', async function () {
    this.timeout(4 * SYNC_MS + 300000);
    await raiseFloor(client(OTHER));
    await waitFor(async () => (await listed(marked, OTHER)) === 2, {
      timeout: SYNC_MS, interval: 2000, label: 'the other holder keeps the file mount in the folder too',
    });
    const keeps = async () => expect(await marked.holds(OTHER), 'the empty file on the other holder').to.equal(true);
    await crashFluxos(client(HOLDER).container, { hold: true });
    await marked.lose(HOLDER);
    const mark = client(HOLDER).getLastEventId();
    await releaseFluxos(client(HOLDER).container);

    await waitFor(async () => {
      await keeps();
      return marked.stoppedOverPhantom(HOLDER, mark);
    }, { timeout: SYNC_MS, interval: 1000, label: 'the holder that lost the file stops its component over a stale index' });
    await waitFor(async () => {
      await keeps();
      return marked.holds(HOLDER);
    }, { timeout: SYNC_MS, interval: 1000, label: 'the empty file is back on the holder that lost it' });
    await waitForUp(client(HOLDER), marked.name, 'the component runs again', { timeout: SYNC_MS, interval: 3000 });
    await keeps();
  });
});
