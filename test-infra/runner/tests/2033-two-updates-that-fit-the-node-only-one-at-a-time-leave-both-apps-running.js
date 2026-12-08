// weight: heavy
/*
 * Two updates that fit the node one at a time and not together leave both apps
 * running: the one that does not fit beside the other is declined before it takes
 * anything down.
 *
 * Node 2 (client index 1) is a cumulus node with 25 GB left for apps (240 GB disk,
 * 228 usable, 203 reserved), and runs two apps, alpha and beta, each one component
 * of 5 GB (7 GB counted, with the 2 GB a volume carries). Updates give both 15 GB.
 * Either fits alone: 15 against 25 less the other app's 7. Together they do not:
 * once one is counted at 17, the other's 15 has 8. Both updates are held at
 * update:afterTeardown, so each that gets as far as taking its component down is
 * held there. One is held and the other declined, its component running in the
 * container it had; released, the held one is applied, and both apps run.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * so each drive is budgeted at three passes. The image update check never runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getAppContainerId } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;
const AFTER_TEARDOWN = 'update:afterTeardown';
// a cumulus node with 25 GB left for apps
const ROOM_FOR_25_GB = { lockedSystemResources: { hdd: 0, extrahdd: 203 } };

describe('2033: two updates that fit the node only one at a time leave both apps running', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const names = [`e2ealpha${stamp}`, `e2ebeta${stamp}`];
  const subject = () => env.clients[SUBJECT];
  const containerOf = (appName) => getAppContainerId(subject().container, appName, 'web');
  const rowHash = async (appName) => (await dbClient(SUBJECT + 1).localApp(appName))?.hash ?? null;
  const component = (appName, hdd) => ({
    name: 'web',
    description: 'web component',
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd,
    repoauth: '',
  });

  const apps = {};
  const updates = {};
  const containers = {};
  let mark;

  const eventsAfter = (name, predicate) => subject().getEventBuffer()
    .filter((e) => e.id > mark && e.event === name && predicate(e.data));
  const held = (appName) => eventsAfter('checkpoint:held', (d) => d.name === AFTER_TEARDOWN && d.key === appName).length > 0;
  const declined = (appName) => eventsAfter('app:updateDeclined', (d) => d.name === appName && d.hash === updates[appName].hash).length > 0;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      nodeConfigOverrides: { [SUBJECT]: ROOM_FOR_25_GB },
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    // eslint-disable-next-line no-restricted-syntax
    for (const appName of names) {
      // eslint-disable-next-line no-await-in-loop
      await pushImage(appName, 'v1');
      // eslint-disable-next-line no-await-in-loop
      apps[appName] = await buildSeedableApp({ env, name: appName, instances: 1, compose: [component(appName, 5)] });
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, apps[appName], [SUBJECT]);
    }
    await waitFor(async () => (await Promise.all(names.map(containerOf))).every(Boolean), {
      timeout: 240000, interval: 2000, label: 'alpha and beta run',
    });
    await Promise.all(names.map(async (appName) => { containers[appName] = await containerOf(appName); }));
    await stopTicker();

    mark = subject().getLastEventId();
    await Promise.all(names.map((appName) => subject().holdCheckpoint(AFTER_TEARDOWN, appName)));
    // eslint-disable-next-line no-restricted-syntax
    for (const appName of names) {
      // eslint-disable-next-line no-await-in-loop
      updates[appName] = await buildSeedableUpdate(apps[appName], (spec) => { spec.compose[0].hdd = 15; });
      // eslint-disable-next-line no-await-in-loop
      await deliverApp(env, updates[appName], [SUBJECT]);
    }
    await driveUntil(subject(), async () => names.every((appName) => held(appName) || declined(appName)), {
      blocks: UPDATE_PASS_BLOCKS, label: 'each update is held after its teardown or declined',
    });
  });

  afterTeardown(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('declines the update that does not fit beside the other before taking anything down', async function () {
    this.timeout(60000);
    const heldNames = names.filter(held);
    expect(heldNames, 'both updates took their component down though only one fits').to.have.lengthOf(1);
    const [declinedName] = names.filter((appName) => !held(appName));
    expect(declined(declinedName), `${declinedName}'s update was neither held nor declined`).to.equal(true);
    expect(await containerOf(declinedName), `${declinedName}'s component was replaced`).to.equal(containers[declinedName]);
    expect(await rowHash(declinedName), `${declinedName} took the update it declined`).to.equal(apps[declinedName].hash);
  });

  it('applies the other, and both apps run', async function () {
    this.timeout(900000);
    const [heldName] = names.filter(held);
    const [declinedName] = names.filter((appName) => appName !== heldName);
    await subject().releaseCheckpoint(AFTER_TEARDOWN, heldName);
    await driveUntil(subject(), async () => (await rowHash(heldName)) === updates[heldName].hash && Boolean(await containerOf(heldName)), {
      blocks: UPDATE_PASS_BLOCKS, label: `${heldName}'s update is applied and its component runs`,
    });
    expect(await containerOf(declinedName), `${declinedName}'s component does not run`).to.equal(containers[declinedName]);
  });
});
