/*
 * A folder the cluster's index holds nothing of has no sync to wait for: every copy of an
 * r: app that never wrote a file starts, and a surplus copy of one can leave.
 *
 * Real syncthing, because the property is what a daemon reports for an empty folder, and
 * that differs by release: before v2.1.2 a directory counts as 128 bytes. The fleet's
 * release is whichever the images were built with; run it on both of
 * test-infra/syncthing-versions.
 *
 * The app that writes a file is the control: the same fleet, the same path to starting,
 * through a sync.
 *
 * Not here: a copy holding data the index does not show, which needs a node stopped
 * between its volume and its first monitor pass. Those are unit-tested.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { listAppContainers } from '../framework/container.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { loadSharedConfig, PON_SPEED_MULTIPLIER } from '../framework/coupled-knobs.js';
import { isDaemonUp, getFolderConfig, getFolderStatus } from '../framework/syncthing-real.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a folder the cluster holds nothing of has no sync to wait for', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const emptyApp = `e2eemptyr${stamp}`;
  const dataApp = `e2edatar${stamp}`;
  const spareApp = `e2esparer${stamp}`;
  const HOLDERS = [0, 1, 2];

  const folderOf = (name) => `flux${name}_${name}`;
  const running = async (i, name) => (await listAppContainers(env.clients[i].container))
    .some((c) => c.name.includes(name) && c.status?.startsWith('Up'));
  const allRunning = async (name) => (await Promise.all(HOLDERS.map((i) => running(i, name)))).every(Boolean);
  const compose = (name, environmentParameters = []) => [{
    name,
    description: 'r: component',
    repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
    ports: [],
    domains: [''],
    environmentParameters,
    commands: [],
    containerPorts: [80],
    containerData: 'r:/appdata',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  }];

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await Promise.all([emptyApp, dataApp, spareApp].map((name) => pushTestApp(name, 'v1', name, { user: 1000 })));
    await installOnNodes(env, await buildSeedableApp({
      env, name: dataApp, instances: 3, compose: compose(dataApp, ['WRITE_FILE=/appdata/placed.txt', 'WRITE_CONTENT=placed']),
    }), HOLDERS);
    await installOnNodes(env, await buildSeedableApp({
      env, name: emptyApp, instances: 3, compose: compose(emptyApp),
    }), HOLDERS);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('every copy of an app with a file starts, through a sync', async function () {
    this.timeout(300000);
    await waitFor(() => allRunning(dataApp), { timeout: 240000, interval: 5000, label: 'three copies of the control up' });
  });

  it('every copy of an app that wrote nothing starts', async function () {
    this.timeout(300000);
    await waitFor(() => allRunning(emptyApp), { timeout: 240000, interval: 5000, label: 'three copies of the empty app up' });
    const folders = await Promise.all(HOLDERS.map((i) => getFolderConfig(env.clients[i], folderOf(emptyApp))));
    expect(folders.map((folder) => folder.type)).to.deep.equal(['sendreceive', 'sendreceive', 'sendreceive']);
    const statuses = await Promise.all(HOLDERS.map((i) => getFolderStatus(env.clients[i], folderOf(emptyApp))));
    expect(statuses.map((status) => status.globalFiles), 'the app wrote a file').to.deep.equal([0, 0, 0]);
  });

  it('a surplus copy of an app that wrote nothing leaves', async function () {
    this.timeout(420000);
    const marks = HOLDERS.map((i) => env.clients[i].getLastEventId());
    await installOnNodes(env, await buildSeedableApp({
      env, name: spareApp, instances: 2, compose: compose(spareApp),
    }), HOLDERS);
    // A copy still on its way up when another leaves says nothing of what the leaving did to it.
    await waitFor(() => allRunning(spareApp), { timeout: 240000, interval: 2000, label: 'three copies of the spare app up' });
    await stopTicker();
    const eventsOf = (i, name, predicate) => env.clients[i].getEventBuffer()
      .filter((e) => e.event === name && e.id > marks[i] && predicate(e.data));
    // Three give-up passes: the first after the install can come before every
    // holder has announced its copy.
    const { removeFluxAppsPeriod } = loadSharedConfig().fluxapps;
    let leaver;
    await driveUntil(HOLDERS.map((i) => env.clients[i]), async () => {
      leaver = HOLDERS.find((i) => eventsOf(i, 'app:removed', (d) => d.name === spareApp).length > 0);
      return leaver !== undefined;
    }, { blocks: 3 * removeFluxAppsPeriod * PON_SPEED_MULTIPLIER, label: 'a holder hands its surplus copy back' });

    const gaveUp = eventsOf(leaver, 'giveUp:considered', (d) => d.appName === spareApp && d.giveUp && d.reason === 'SURPLUS');
    expect(gaveUp, `node ${leaver} removed the app without giving it up as surplus`).to.have.lengthOf.at.least(1);
    const stayed = HOLDERS.filter((i) => i !== leaver);
    expect(await Promise.all(stayed.map((i) => running(i, spareApp))), 'the other copies keep running').to.deep.equal([true, true]);
    const gone = getSubnetConfig().nodeIp(leaver + 1);
    await waitFor(async () => {
      const rows = await dbClient(4).getAppLocations(spareApp);
      return rows.length === 2 && !rows.some((row) => row.ip.split(':')[0] === gone);
    }, { timeout: 60000, interval: 1000, label: 'the other node holds the two copies left' });
  });
});
