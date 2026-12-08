// weight: heavy
/*
 * A component an update adds, whose install fails after the update has checked
 * it can run the new specification, is installed by the reconciler once it can
 * be, and its failure is not scored as tampering.
 *
 * Node 0 maps its ports through UPnP, behind a router that renews leases, and runs
 * an app whose one component, web, publishes no port. The router's table is then
 * held at what it maps, refusing a new mapping with 501, and an update adds extra,
 * which publishes a port. The update checks and pulls extra's image, writes the
 * row naming extra, and extra's install fails mapping its port before its volume
 * is made. The row is the registered specification, so no update pass comes back
 * to extra: the reconciler finds its volume owed and installs it, failing while
 * the table is full - a failure counted, not scored - and installing it once the
 * table has room. web runs in the same container throughout.
 *
 * DRIVEN BY BLOCKS: the update pass fires every 16 to 36 blocks here (suite 85),
 * so the drive to the row is budgeted at three passes. The image update check
 * never runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getAppContainerId, restartFluxos, setNodeApiPort } from '../framework/container.js';
import { setUpnpCapacity, upnpGatewayState } from '../framework/external-http-control.js';
import { putBehindRouter } from '../framework/upnp-routers.js';
import { waitFor, waitForBootSettled } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();

const SUBJECT = 0;
const API_PORT = 16127;
const EXTRA_PORT = 31823;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;
// a restart and the UPnP verify
const VERIFIED_MS = 180000;
// the reconciler's retries of a component kept down climb its restart ladder
// (0, 30 s, 5 min): two rungs past the one the table is freed at
const INSTALLED_MS = 420000;
const FULL_TABLE_FAULT = 501;

describe('2023: a component an update adds and cannot install is installed later and is not tampering', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eaddfail${Date.now()}`;
  const nodeIp = subnet.nodeIp(SUBJECT + 1);
  const subject = () => env.clients[SUBJECT];
  const containerOf = (component) => getAppContainerId(subject().container, appName, component);
  const rowHash = async () => (await dbClient(SUBJECT + 1).localApp(appName))?.hash ?? null;
  const component = (name, ports = []) => ({
    name,
    description: `${name} component`,
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
    ports,
    domains: ports.map(() => ''),
    environmentParameters: [],
    commands: [],
    containerPorts: ports.map(() => 80),
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });

  let updated;
  let web;
  let mapped;
  let since;
  let mark;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 2,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1, minIncoming: 1, imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1,
        },
      },
    });
    // the first boot writes userconfig.js; a node with an api port in it maps its
    // ports through UPnP once it has verified its router
    await waitForBootSettled(subject());
    await setNodeApiPort(subject().container, API_PORT);
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    const afterId = subject().getLastEventId();
    await putBehindRouter(nodeIp, 'miniupnpd-2');
    await restartFluxos(subject().container);
    const verified = await subject().waitForEvent('upnp:verified', () => true, VERIFIED_MS, { afterId });
    expect(verified.data.verified, 'fixture: UPnP verified').to.equal(true);

    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('web')],
    });
    const installed = subject().getLastEventId();
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf('web')), {
      timeout: 180000, interval: 2000, label: 'web runs before the update',
    });
    web = await containerOf('web');
    // web has run here only once its first run is proven: an app none of whose
    // components has run here is a failed install, which a failed recreate removes
    await subject().waitForEvent('reconciler:actuated', (d) => d.identifier === `web_${appName}` && d.action === 'firstRunProven',
      180000, { afterId: installed });
    await stopTicker();

    // The table takes nothing more: what it maps now stays, and a new mapping is refused.
    mapped = (await upnpGatewayState(nodeIp)).mappings.length;
    await setUpnpCapacity(nodeIp, mapped, { fault: FULL_TABLE_FAULT });

    updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose = [...spec.compose, component('extra', [EXTRA_PORT])];
    });
    since = Date.now();
    mark = subject().getLastEventId();
    await deliverApp(env, updated, [SUBJECT]);
    await driveUntil(subject(), async () => (await rowHash()) === updated.hash, {
      blocks: UPDATE_PASS_BLOCKS, label: 'the update writes the row naming extra',
    });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('records no tampering for the component whose install failed', async function () {
    this.timeout(300000);
    // The row names extra: the reconciler has looked at its volume.
    await subject().waitForEvent('reconciler:actuated', (d) => d.identifier === `extra_${appName}`
      && ['volumeUnavailable', 'volumeOwed'].includes(d.action), 180000, { afterId: mark });
    const refused = (await upnpGatewayState(nodeIp)).requests
      .some((r) => r.action === 'AddPortMapping' && r.port === EXTRA_PORT && r.refused && Date.parse(r.at) >= since);
    expect(refused, 'fixture: extra\'s port was refused by the full table').to.equal(true);
    expect(await containerOf('extra'), 'fixture: extra was installed with its port refused').to.equal(null);

    // A failed install is counted (severity 0), never scored.
    const scored = (await dbClient(SUBJECT + 1).tamperingEvents(appName))
      .filter((e) => Date.parse(e.lastSeen) >= since && e.severity > 0);
    expect(scored, `FluxOS scored its own failed install as tampering: ${JSON.stringify(scored)}`).to.have.lengthOf(0);
  });

  it('installs extra once the table has room, web in its container throughout', async function () {
    this.timeout(INSTALLED_MS + 60000);
    await setUpnpCapacity(nodeIp, mapped + 16, { fault: null });
    await waitFor(async () => Boolean(await containerOf('extra')), {
      timeout: INSTALLED_MS, interval: 5000, label: 'the reconciler installs extra',
    });
    const held = (await upnpGatewayState(nodeIp)).mappings.some((m) => m.externalPort === EXTRA_PORT);
    expect(held, 'extra\'s port mapped').to.equal(true);
    expect(await rowHash(), 'the app was removed and installed again').to.equal(updated.hash);
    expect(await containerOf('web'), 'web was not kept: the app was removed and installed again').to.equal(web);
  });
});
