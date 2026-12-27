/*
 * A holder of a single-writer (g:) app whose volume image is gone holds nothing of the
 * app's data, and gives the app up: a standby leaves the primary running with every
 * file, and a primary leaves the app to the standby, which takes it over with every
 * file it held.
 *
 * Real syncthing: the files the other holder keeps while this one goes are syncthing's
 * own. The image is removed and its mount dropped under a running FluxOS, which learns
 * of the unmount as it happens, and while FluxOS is down, which finds it gone when it
 * starts: a node that lost the disk holding it, rebooted.
 *
 * Each test places an app of its own on the same holders, so no test starts from what
 * another left.
 *
 * A = the standby, B = the primary, C holds nothing.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import {
  bootSilentPrimaryFleet, placeSilentPrimaryAppWithFiles, A, B,
} from '../framework/silent-primary.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { clearMaster } from '../framework/fdm-control.js';
import { destroyFolderVolume } from '../framework/volume-fixture.js';
import { waitFor, waitForAppRemoved } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const ABSENCE_GRACE_S = 120;
const FILES = ['one', 'two', 'three'];

describe('a g: app holder whose volume is gone gives the app up', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const placed = [];
  const client = (i) => env.clients[i];

  async function placeApp(appName) {
    const app = await placeSilentPrimaryAppWithFiles(env, appName, FILES);
    placed.push(app);
    return app;
  }

  async function gaveUp(i, app, afterId, timeout) {
    const given = await client(i).waitForEvent('app:volumeUnusable', (d) => d.identifier === app.identifier, timeout, { afterId });
    expect(given.data.reason).to.equal('volume_file_missing');
    await waitForAppRemoved(client(i), given.data.appName, 180000, { afterId });
  }

  before(async function () {
    this.timeout(600000);
    env = await bootSilentPrimaryFleet({ hookCtx: this, absenceGraceS: ABSENCE_GRACE_S });
  });

  after(async function () {
    this.timeout(60000);
    placed.forEach((app) => app.stop());
    await env?.teardown();
  });

  it('a standby whose volume is unmounted under a running FluxOS gives the app up as it goes', async function () {
    this.timeout(900000);
    const app = await placeApp(`e2elostrun${stamp}`);
    const primaryFiles = app.watchFiles(B);
    const beforeLoss = client(A).getLastEventId();
    await destroyFolderVolume(client(A).container, app.folder);

    // Within a minute: the hourly sweep is not what finds it.
    await gaveUp(A, app, beforeLoss, 60000);
    expect(primaryFiles.stop(), 'the primary lost a file while the standby gave the app up').to.equal(false);
    expect(await app.isUp(B), 'the primary runs throughout').to.equal(true);
    expect(app.twoRan, 'two holders ran the app').to.deep.equal([]);
  });

  it('a standby whose volume is lost across a restart gives the app up', async function () {
    this.timeout(900000);
    const app = await placeApp(`e2elostrestart${stamp}`);
    const primaryFiles = app.watchFiles(B);
    const beforeLoss = client(A).getLastEventId();
    await crashFluxos(client(A).container, { hold: true });
    await destroyFolderVolume(client(A).container, app.folder);
    await releaseFluxos(client(A).container);

    await gaveUp(A, app, beforeLoss, 180000);
    expect(primaryFiles.stop(), 'the primary lost a file while the standby gave the app up').to.equal(false);
    expect(await app.isUp(B), 'the primary runs throughout').to.equal(true);
    expect(app.twoRan, 'two holders ran the app').to.deep.equal([]);
  });

  it('a primary whose volume is gone gives the app up, and the standby takes it over with every file', async function () {
    this.timeout(1500000);
    const app = await placeApp(`e2elostprimary${stamp}`);
    const standbyFiles = app.watchFiles(A);
    const beforeLoss = client(B).getLastEventId();
    const standbyMark = client(A).getLastEventId();
    await crashFluxos(client(B).container, { hold: true });
    await destroyFolderVolume(client(B).container, app.folder);
    await releaseFluxos(client(B).container);

    await gaveUp(B, app, beforeLoss, 180000);

    await clearMaster(app.app.spec.name);
    await waitFor(() => app.isUp(A), { timeout: 900000, interval: 5000, label: 'the standby runs the app' });
    expect(app.becamePrimary(A, standbyMark), 'the standby took the app over').to.not.be.empty;
    expect(await app.holdsEveryFile(A), 'the standby runs the app with every file').to.equal(true);
    expect(standbyFiles.stop(), 'the standby lost a file while the primary gave the app up').to.equal(false);
    expect(app.twoRan, 'two holders ran the app').to.deep.equal([]);
  });
});
