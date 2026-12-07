// weight: heavy
/*
 * An update rebuilds a component whose mount names a component the update changes.
 *
 * App on node 1 runs db and web, and web mounts the data of the component at
 * position 0 (0:/db). A mount by position is bound to the component there when
 * the container is created. An update renames db to pg: db is removed with its
 * volume, pg is installed with its own, and web, whose own specification is
 * unchanged, is created again and mounts pg's data. An update then gives pg a
 * larger disk: pg is installed on a new volume, and web is created again on it.
 * Left as it was, web would mount the volume of a component that is gone, or one
 * that was replaced, and could not start again.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * so each drive is budgeted at three passes. The image update check never runs
 * (its first check is a day away).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { execInContainer, getAppContainerId } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const PASS_BLOCKS = 108;

describe('an update rebuilds a component whose mount names a component it changes', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2emountidx${stamp}`;
  const repotag = `${REGISTRY_REPO_HOST}/${appName}:v1`;
  const subject = () => env.clients[SUBJECT];
  const node = () => subject().container;
  const containerOf = (component) => getAppContainerId(node(), appName, component);
  // where a container's mount at `destination` comes from on the node
  const mountSource = async (component, destination) => (await execInContainer(node(),
    `docker inspect --format '{{range .Mounts}}{{if eq .Destination "${destination}"}}{{.Source}}{{end}}{{end}}' flux${component}_${appName}`)).stdout.trim();
  // web's 0:/db mount, and the data of the component it should be: that component's own /data
  const webMountsFrom = () => mountSource('web', '/db');
  const dataOf = (component) => mountSource(component, '/data');
  const webRunning = async () => (await execInContainer(node(),
    `docker inspect --format '{{.State.Running}}' fluxweb_${appName}`)).stdout.trim() === 'true';
  const updatedAfter = (mark) => subject().getEventBuffer()
    .some((e) => e.id > mark && e.event === 'app:updated' && e.data.name === appName);

  let app;

  const component = (name, containerData, hdd = 1) => ({
    name,
    description: `${name} component`,
    repotag,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData,
    cpu: 0.1,
    ram: 100,
    hdd,
    repoauth: '',
  });

  // Delivers the update to the subject and drives blocks until it has been applied.
  async function update(mutate, label) {
    const updated = await buildSeedableUpdate(app, mutate);
    const mark = subject().getLastEventId();
    await deliverApp(env, updated, [SUBJECT]);
    await driveUntil(subject(), async () => updatedAfter(mark), { blocks: PASS_BLOCKS, label });
    app = updated;
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('db', '/data'), component('web', '/data|0:/db')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await stopTicker();
    await waitFor(async () => Boolean(await containerOf('web')), { timeout: 120000, interval: 2000, label: 'web runs' });
    const dbData = await dataOf('db');
    expect(dbData, 'fixture: db has no data mount').to.not.equal('');
    expect(await webMountsFrom(), 'fixture: web does not mount db\'s data').to.equal(dbData);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('mounts the data of the component an update renames into the position', async function () {
    this.timeout(1500000);
    const webBefore = await containerOf('web');

    await update((spec) => { spec.compose[0].name = 'pg'; }, 'the update pass renames db to pg');

    expect(await containerOf('pg'), 'canary: pg was not installed').to.be.a('string');
    expect(await webMountsFrom(), 'web still mounts the data of the component the update removed').to.equal(await dataOf('pg'));
    expect(await containerOf('web'), 'canary: web was not created again').to.not.equal(webBefore);
    await waitFor(webRunning, { timeout: 120000, interval: 2000, label: 'web runs after the update' });
  });

  it('is created again on the new volume of the component it mounts', async function () {
    this.timeout(1500000);
    const webBefore = await containerOf('web');

    await update((spec) => { spec.compose[0].hdd = 2; }, 'the update pass gives pg a new volume');

    expect(await containerOf('web'), 'web was left on the volume the update replaced').to.not.equal(webBefore);
    expect(await webMountsFrom(), 'web does not mount pg\'s data').to.equal(await dataOf('pg'));
    await waitFor(webRunning, { timeout: 120000, interval: 2000, label: 'web runs after the update' });
  });
});
