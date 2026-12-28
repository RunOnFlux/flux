// weight: heavy
/*
 * What a restart of FluxOS changes for a g: app whose primary lost its container and cannot
 * rebuild it.
 *
 *   the primary's FluxOS restarts    its container went while FluxOS was down. It comes back
 *                                    without one, and the standby runs the app with every file
 *   the primary shuts down as a      its folders come back paused, and it takes its role up
 *   machine does, syncthing after    again before it finds that it cannot rebuild: the same
 *   the standby's FluxOS is down     its syncthing is up and has the data in full, but nothing
 *                                    says it can start the app: the primary stays, and stands
 *                                    down once that FluxOS answers
 */
import { describe, it, before, beforeEach } from 'mocha';
import { expect } from 'chai';
import {
  crashFluxos, execInContainer, releaseFluxos, shutdownFluxosGracefully,
} from '../framework/container.js';
import { closeRegistryApart, openRegistryApart } from '../framework/registry-helper.js';
import { isDaemonUp, startDaemon } from '../framework/syncthing-real.js';
import { waitFor } from '../framework/wait.js';
import { resetFdm } from '../framework/fdm-control.js';
import {
  bootUnbuiltPrimaryFleet, createUnbuiltPrimaryFleet, placeUnbuiltPrimaryApp, FIRST, SECOND, HOLDERS,
} from '../framework/unbuilt-primary.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const LOCATION_TTL_S = 30 * 60;

describe('a g: primary with no container, across a restart of FluxOS', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const apps = {};
  const client = (i) => env.clients[i];

  // Its container goes while its FluxOS is down, so nothing rebuilds it before the restart.
  const removeWhileDown = async (app) => {
    await closeRegistryApart(client(FIRST).container, 'REJECT');
    const removed = await execInContainer(client(FIRST).container, `docker rm -f ${app.folderOf('game')}`);
    expect(removed.exitCode, removed.output).to.equal(0);
  };
  const secondRunsWith = async (app, file) => {
    await app.waitForRunsAll(SECOND, 420000);
    await waitFor(async () => (await app.read(SECOND, 'game', file)) === file, {
      timeout: 60000, interval: 2000, label: 'the last write is on the new primary',
    });
    expect(await app.installedOn(FIRST), 'the old primary keeps the app').to.equal(true);
    expect(await app.folderType(FIRST, 'game')).to.equal('receiveonly');
  };

  before(async function () {
    this.timeout(1500000);
    // Locations outlive every wait here, so none ends a role in place of what is tested.
    env = await createUnbuiltPrimaryFleet({ hookCtx: this, fluxapps: { locationTtlS: LOCATION_TTL_S } });
    await bootUnbuiltPrimaryFleet(env);
    await Promise.all(['away', 'crash', 'shut'].map(async (key) => {
      apps[key] = await placeUnbuiltPrimaryApp(env, `e2e${key}${stamp}`, ['game']);
    }));
  });

  beforeEach(async function () {
    this.timeout(60000);
    await Promise.all(HOLDERS.map((i) => openRegistryApart(client(i).container)));
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('it stays the primary while the standby\'s FluxOS is down, and stands down once it answers', async function () {
    this.timeout(1200000);
    const app = apps.away;
    const mark = client(FIRST).getLastEventId();
    await crashFluxos(client(SECOND).container, { hold: true });
    try {
      expect(await isDaemonUp(client(SECOND)), 'the standby\'s syncthing is up').to.equal(true);
      await closeRegistryApart(client(FIRST).container, 'REJECT');
      await app.loseContainer(FIRST, 'game');
      await app.waitForStayed(FIRST, mark);
    } finally {
      await releaseFluxos(client(SECOND).container);
    }
    await app.waitForRunsAll(SECOND, 420000);
    expect(app.stoodDown(FIRST, mark)).to.have.lengthOf(1);
  });

  it('the standby runs the app when the primary\'s FluxOS comes back without its container', async function () {
    this.timeout(1200000);
    const app = apps.crash;
    await app.write(FIRST, 'game', 'crash.txt', 'crash.txt');
    await crashFluxos(client(FIRST).container, { hold: true });
    await removeWhileDown(app);
    await releaseFluxos(client(FIRST).container);

    await secondRunsWith(app, 'crash.txt');
  });

  it('the standby runs the app when the primary comes back from a shutdown with its folders paused and no container', async function () {
    this.timeout(1200000);
    const app = apps.shut;
    await app.write(FIRST, 'game', 'shut.txt', 'shut.txt');
    await shutdownFluxosGracefully(client(FIRST).container, { hold: true, stopSyncthingAfter: true });
    await removeWhileDown(app);
    await startDaemon(client(FIRST), { paused: true });
    await releaseFluxos(client(FIRST).container);

    await secondRunsWith(app, 'shut.txt');
  });
});
