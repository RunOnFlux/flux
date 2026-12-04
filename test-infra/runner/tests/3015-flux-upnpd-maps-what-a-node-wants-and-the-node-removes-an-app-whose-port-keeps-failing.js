// weight: heavy
/*
 * Where flux-upnpd maps a node's ports, FluxOS asks it for everything and the router for nothing:
 * an install maps its port through flux-upnpd and is aborted when flux-upnpd cannot map it; the
 * availability check maps its test port through it; flux-upnpd is given every port the node
 * wants, again whenever it restarts, and only once boot has declared the installed apps; and an
 * app whose port flux-upnpd has reported failing for upnp.failingAppRemovalMs is removed, also
 * when the port was already failing that long when FluxOS started; UPnP turned off while FluxOS
 * runs removes none. While UPnP is off the node
 * still keeps its installed apps' ports, through a boot, an install and a removal, and flux-upnpd
 * is given exactly them once UPnP comes on. A FluxOS that starts while flux-upnpd is not running
 * serves its API and is not held out of service for it; installs wait until flux-upnpd says
 * whether the node maps through UPnP, and a hard redeploy leaves the app running until then.
 *
 * Every node runs the real flux-upnpd (the pin's build, test-infra/flux-upnpd), eight behind one
 * router as production runs them: routersim playing a surveyed model. What FluxOS gave flux-upnpd
 * is read from FluxOS's own upnpd:desiredSent; what flux-upnpd made of it from its /status and the
 * router's table. A port another machine holds is one routersim gives that machine. The node under
 * test is in the middle of the ring.
 *
 * The subject's availability check is held before its first test map, from start: a release sends
 * a set only once boot has given flux-upnpd one, so the pass is let go after that, and nothing of
 * the check is in flight while it is held. A passed check tests again in 20 s here, so every test
 * port a pass maps is released while the suite runs.
 *
 * The removal window is compressed to 30 s; its timing is the unit suite's (portManager).
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { getSubnetConfig, REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, seedSpawnerApp } from '../framework/reconciler-suite.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { crashFluxos, releaseFluxos, restartFluxos } from '../framework/container.js';
import {
  holdOnRouter, restartUpnpd, routerTable, setUpnpdUpnp, startUpnpd, stopUpnpd, upnpdStatus,
} from '../framework/upnpd-control.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import {
  assertNoEvent, waitFor, waitForAppInstalled, waitForAppRemoved, waitForBootSettled,
} from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const NODES = 8;
const SUBJECT = 3;
const subjectIp = subnet.nodeIp(SUBJECT + 1);
// a machine on the router's LAN that is no Flux node
const otherHost = subnet.nodeIp(SUBJECT + 1).replace(/\.\d+$/, '.240');
const socketAddressOf = (index) => `${subnet.nodeIp(index + 1)}:16127`;
const FAILING_REMOVAL_MS = 30000;
const AVAILABILITY_LISTENING = 'availability:listening';

const appPinnedTo = (name, index) => buildSeedableApp({
  name,
  instances: 1,
  nodes: [socketAddressOf(index)],
  compose: [{
    name,
    description: 'one port, mapped through flux-upnpd',
    repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts: [80],
    containerData: '/tmp',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  }],
});

const holds = (ports, port) => ports.some((entry) => entry.port === port);
const appPortsOf = (ports) => ports.filter((entry) => entry.description.startsWith('Flux_App_')).map((entry) => entry.port).sort();
// the router's mappings of a port to the subject
const subjectMappings = async (port) => (await routerTable()).filter((e) => e.external === port && e.host === subjectIp);
const installedApps = async (client) => (await client.installedApps()).data ?? [];

describe('flux-upnpd maps what a node wants, and the node removes an app whose port keeps failing', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let client;
  const name = `e2eupnpd${Date.now()}`;
  let port;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      upnpdNodes: [...Array(NODES).keys()],
      configOverrides: {
        // a passed availability check tests again in 20 s, not production's hour, so passes follow
        // one another as they do on a node whose checks fail
        fluxapps: { portTestMaxAttempts: 3, appsPortCheck: { timeoutsMs: { default: 20000 } } },
        upnp: { failingAppRemovalMs: FAILING_REMOVAL_MS },
      },
      nodeConfigOverrides: { [SUBJECT]: { testCheckpointsHeldAtStart: [AVAILABILITY_LISTENING] } },
    });
    await bootAndPeer(env);
    client = env.clients[SUBJECT];
    await client.waitForEvent('upnpd:desiredSent', () => true, 120000);
    const status = await upnpdStatus(client.container);
    expect(status, 'flux-upnpd maps through UPnP, in charge').to.include({ upnp: true, mapping: true });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('maps the availability check\'s test port through flux-upnpd, and its release gives flux-upnpd the set without it', async function () {
    this.timeout(600000);
    let parked;
    await waitFor(async () => {
      const held = (await client.holdCheckpoint(AVAILABILITY_LISTENING)).parked;
      parked = held.find((entry) => entry.name === AVAILABILITY_LISTENING);
      expect(parked, 'the check\'s first pass held before its test map').to.not.equal(undefined);
      return true;
    }, { timeout: 300000, interval: 2000, label: 'the availability check held before its test map' });
    const testPort = parked.key;
    const mark = client.getLastEventId();

    await client.releaseCheckpoint(AVAILABILITY_LISTENING);
    const mapped = await client.waitForEvent('availability:testMapping', (d) => d.port === testPort, 300000, { afterId: mark });
    expect(mapped.data, 'the test port mapped through flux-upnpd').to.include({ mapped: true });
    // published once the release has returned: the set it sends has been answered
    const released = await client.waitForEvent('availability:testReleased', (d) => d.port === testPort, 300000, { afterId: mapped.id });

    const sent = await client.waitForEvent('upnpd:desiredSent', (d) => !holds(d.ports, testPort), 60000, { afterId: mapped.id });
    expect(sent.id, 'the set without the test port is sent by the release').to.be.below(released.id);
    // flux-upnpd deletes it from the router once it has been an orphan for its grace
    const wanted = (await upnpdStatus(client.container)).mappings.filter((m) => m.port === testPort);
    expect(wanted, 'flux-upnpd no longer wants the test port').to.deep.equal([]);
  });

  it('maps an installing app\'s port through flux-upnpd, in both protocols, under the app\'s name', async function () {
    this.timeout(720000);
    await pushImage(name, 'v1');
    const app = await appPinnedTo(name, SUBJECT);
    [port] = app.spec.compose[0].ports;
    const mark = client.getLastEventId();

    await seedSpawnerApp(env, app);
    await waitForAppInstalled(client, name, 600000, { afterId: mark });

    const mappings = await subjectMappings(port);
    expect(mappings.map((e) => e.protocol).sort(), JSON.stringify(mappings)).to.deep.equal(['tcp', 'udp']);
    mappings.forEach((e) => expect(e.description).to.equal(`Flux_App_${name}`));
  });

  it('gives flux-upnpd every port the node wants again when it restarts', async function () {
    this.timeout(180000);
    const mark = client.getLastEventId();

    await restartUpnpd(client.container);

    await client.waitForEvent('upnpd:desiredSent', (d) => holds(d.ports, port), 120000, { afterId: mark });
    await waitFor(async () => {
      const wanted = (await upnpdStatus(client.container)).mappings.filter((m) => m.port === port);
      expect(wanted.map((m) => `${m.protocol} ${m.state}`).sort(), 'the restarted flux-upnpd keeps the app\'s port').to.deep.equal(['tcp mapped', 'udp mapped']);
      return true;
    }, { timeout: 120000, interval: 1000, label: 'the restarted flux-upnpd keeping the app\'s port' });
  });

  it('gives flux-upnpd its set only once boot has declared the installed apps', async function () {
    this.timeout(300000);
    const mark = client.getLastEventId();

    await restartFluxos(client.container);
    const settled = await waitForBootSettled(client, 240000, { afterId: mark });

    const first = await client.waitForEvent('upnpd:desiredSent', () => true, 60000, { afterId: mark });
    expect(holds(first.data.ports, port), `the restarted FluxOS's first set holds the installed app's port: ${JSON.stringify(first.data)}`).to.equal(true);
    expect(first.id, 'the first set comes as boot settles, once the apps are declared').to.be.below(settled.id);
    expect(await subjectMappings(port), 'the app\'s port stayed on the router').to.have.length(2);
  });

  it('aborts an install whose port flux-upnpd cannot map, and lets the port go', async function () {
    this.timeout(720000);
    const failing = `e2eupnpdfail${Date.now()}`;
    await pushImage(failing, 'v1');
    const app = await appPinnedTo(failing, SUBJECT);
    const [failingPort] = app.spec.compose[0].ports;
    await holdOnRouter({ port: failingPort, protocol: 'udp', host: otherHost });
    const mark = client.getLastEventId();

    await seedSpawnerApp(env, app);
    // The port test before the install maps the port through flux-upnpd and is refused: another
    // machine holds it. It has released the port, and the set that sends has been answered,
    // before the spawner defers.
    await client.waitForEvent('spawner:deferred', (d) => d.appName === failing && d.reason === 'ports_not_available', 600000, { afterId: mark });

    const wanted = (await upnpdStatus(client.container)).mappings.filter((m) => m.port === failingPort);
    expect(wanted, 'flux-upnpd no longer wants the port').to.deep.equal([]);
    const table = await routerTable();
    expect(table.filter((e) => e.external === failingPort && e.protocol === 'udp').map((e) => e.host), 'the other machine keeps the port').to.deep.equal([otherHost]);
    expect((await installedApps(client)).map((entry) => entry.name)).to.not.include(failing);
  });

  it('removes an app once flux-upnpd has reported its port failing for the removal window', async function () {
    this.timeout(300000);
    const mark = client.getLastEventId();

    await holdOnRouter({ port, protocol: 'tcp', host: otherHost });

    const removed = await client.waitForEvent('upnp:failingAppRemoved', (d) => d.app === name, 240000, { afterId: mark });
    expect(removed.data).to.include({ port, protocol: 'tcp', failure: 'held' });
    await waitForAppRemoved(client, name, 240000, { afterId: mark });
  });

  it('removes an app whose port was already failing for the removal window when FluxOS started', async function () {
    this.timeout(900000);
    const already = `e2eupnpdpast${Date.now()}`;
    await pushImage(already, 'v1');
    const app = await appPinnedTo(already, SUBJECT);
    const [alreadyPort] = app.spec.compose[0].ports;
    const mark = client.getLastEventId();
    await seedSpawnerApp(env, app);
    await waitForAppInstalled(client, already, 600000, { afterId: mark });

    // Down without a SIGTERM, so its locations stay valid for locationTtlS (63 s here), past the
    // ~32 s the port takes to fail for the window: boot keeps the app for the timer to judge.
    await crashFluxos(client.container, { hold: true });
    await holdOnRouter({ port: alreadyPort, protocol: 'tcp', host: otherHost });
    // the port fails for the whole window while FluxOS is down
    await waitFor(async () => {
      const failing = (await upnpdStatus(client.container)).mappings.find((m) => m.port === alreadyPort && m.protocol === 'tcp');
      expect(failing, 'flux-upnpd reports the port failing').to.include({ state: 'failing', failure: 'held' });
      expect(failing.forSeconds, 'failing past the removal window').to.be.at.least(FAILING_REMOVAL_MS / 1000);
      return true;
    }, { timeout: 240000, interval: 2000, label: 'the port failing past the removal window while FluxOS is down' });
    const restarted = client.getLastEventId();
    await releaseFluxos(client.container);

    const removed = await client.waitForEvent('upnp:failingAppRemoved', (d) => d.app === already, 240000, { afterId: restarted });
    expect(removed.data).to.include({ port: alreadyPort, protocol: 'tcp', failure: 'held' });
    await waitForAppRemoved(client, already, 240000, { afterId: restarted });
  });

  it('removes no app when UPnP goes off while FluxOS runs, however long it stays off', async function () {
    this.timeout(900000);
    const stays = `e2eupnpdstays${Date.now()}`;
    await pushImage(stays, 'v1');
    const installing = client.getLastEventId();
    await seedSpawnerApp(env, await appPinnedTo(stays, SUBJECT));
    await waitForAppInstalled(client, stays, 600000, { afterId: installing });

    const off = client.getLastEventId();
    await setUpnpdUpnp(client.container, false);
    try {
      await client.waitForEvent('upnp:changed', (d) => d.upnp === false, 120000, { afterId: off });
      await assertNoEvent(client, 'upnp:failingAppRemoved', () => true, FAILING_REMOVAL_MS * 3, { afterId: off });
      expect((await installedApps(client)).map((entry) => entry.name), 'the installed apps').to.include(stays);
    } finally {
      await setUpnpdUpnp(client.container, true);
    }
  });

  it('gives flux-upnpd exactly the installed apps\' ports once UPnP comes on, after a boot, an install and a removal while it was off', async function () {
    this.timeout(1800000);
    const stamp = Date.now();
    const kept = `e2eupnpdkept${stamp}`;
    const gone = `e2eupnpdgone${stamp}`;
    const late = `e2eupnpdlate${stamp}`;
    const install = async (app) => {
      await pushImage(app, 'v1');
      const mark = client.getLastEventId();
      await seedSpawnerApp(env, await appPinnedTo(app, SUBJECT));
      await waitForAppInstalled(client, app, 600000, { afterId: mark });
    };
    await install(kept);
    await install(gone);

    await setUpnpdUpnp(client.container, false);
    const restarted = client.getLastEventId();
    await restartFluxos(client.container);
    await waitForBootSettled(client, 240000, { afterId: restarted });
    const teamAuth = (await authenticate(client.url, fluxTeamKey())).zelidauth;
    const removed = client.getLastEventId();
    await client.removeAppLocally(gone, teamAuth);
    await waitForAppRemoved(client, gone, 240000, { afterId: removed });
    await install(late);
    const on = client.getLastEventId();

    await setUpnpdUpnp(client.container, true);

    // The set sent once UPnP came on is the node's installed apps' ports, read after it.
    const sent = await client.waitForEvent('upnpd:desiredSent', () => true, 120000, { afterId: on });
    const installed = await installedApps(client);
    const installedPorts = installed.flatMap((app) => app.compose ?? [app]).flatMap((component) => component.ports ?? []).map(Number).sort();
    expect(installed.map((app) => app.name), 'the installed apps').to.include.members([kept, late]);
    expect(appPortsOf(sent.data.ports), `the app ports in the set: ${JSON.stringify(sent.data)}`).to.deep.equal(installedPorts);
    await waitFor(async () => {
      const onRouter = [...new Set((await routerTable()).filter((e) => e.host === subjectIp && e.description.startsWith('Flux_App_')).map((e) => e.external))].sort();
      expect(onRouter, 'the router maps the installed apps\' ports to the node').to.deep.equal(installedPorts);
      return true;
    }, { timeout: 120000, interval: 2000, label: 'the installed apps\' ports on the router' });
  });

  it('serves its API and stays in service while flux-upnpd is not running, and installs once flux-upnpd says whether it maps through UPnP', async function () {
    this.timeout(1200000);
    const waiting = `e2eupnpdwait${Date.now()}`;
    await pushImage(waiting, 'v1');
    const app = await appPinnedTo(waiting, SUBJECT);

    await stopUpnpd(client.container);
    const restarted = client.getLastEventId();
    await restartFluxos(client.container);
    await waitForBootSettled(client, 240000, { afterId: restarted });
    const teamAuth = (await authenticate(client.url, fluxTeamKey())).zelidauth;

    const refused = await client.installAppLocally(waiting, teamAuth);
    expect(refused, 'an install before flux-upnpd has spoken').to.include('does not yet know whether it maps its ports through UPnP');
    const dos = (await client.getDOSState()).data;
    expect(dos.dosMessage ?? '', `the node's DOS state: ${JSON.stringify(dos)}`).to.not.match(/upnp/i);

    // the spawner's first pass after the restart blocks on it
    await client.waitForEvent('spawner:blocked', (d) => d.reason === 'upnp_unknown', 300000, { afterId: restarted });
    const mark = client.getLastEventId();
    await seedSpawnerApp(env, app);
    await startUpnpd(client.container);
    await waitForAppInstalled(client, waiting, 600000, { afterId: mark });
  });

  it('leaves an app running when it is hard redeployed before flux-upnpd has said whether it maps through UPnP, and redeploys it once flux-upnpd has', async function () {
    this.timeout(1200000);
    const rebuilt = `e2eupnpdrebuild${Date.now()}`;
    await pushImage(rebuilt, 'v1');
    const installMark = client.getLastEventId();
    await seedSpawnerApp(env, await appPinnedTo(rebuilt, SUBJECT));
    await waitForAppInstalled(client, rebuilt, 600000, { afterId: installMark });

    await stopUpnpd(client.container);
    const restarted = client.getLastEventId();
    await restartFluxos(client.container);
    await waitForBootSettled(client, 240000, { afterId: restarted });
    const teamAuth = (await authenticate(client.url, fluxTeamKey())).zelidauth;

    const deferredMark = client.getLastEventId();
    const answer = await client.redeployApp(rebuilt, teamAuth, { force: true });
    expect(answer, 'the hard redeploy\'s answer').to.include('not ready to install yet, and the app is left as it is');
    await client.waitForEvent('app:rebuilt', (d) => d.name === rebuilt && d.outcome === 'deferred', 60000, { afterId: deferredMark });
    expect((await installedApps(client)).map((app) => app.name), 'the installed apps').to.include(rebuilt);

    const upnpdBack = client.getLastEventId();
    await startUpnpd(client.container);
    await client.waitForEvent('upnpd:desiredSent', () => true, 120000, { afterId: upnpdBack });
    const redeployMark = client.getLastEventId();
    await client.redeployApp(rebuilt, teamAuth, { force: true });
    await client.waitForEvent('app:rebuilt', (d) => d.name === rebuilt && d.outcome === 'installed', 600000, { afterId: redeployMark });
  });

  it('releases every availability test port to flux-upnpd once UPnP comes on, after a flux-upnpd restart and a boot while UPnP was off', async function () {
    this.timeout(900000);
    const upnpdRestarted = client.getLastEventId();
    await restartUpnpd(client.container);
    await client.waitForEvent('upnpd:desiredSent', () => true, 120000, { afterId: upnpdRestarted });
    await setUpnpdUpnp(client.container, false);
    // flux-upnpd answers PUT /upnp before it has left: its mappings go first
    await waitFor(async () => {
      expect((await upnpdStatus(client.container)).upnp, 'UPnP off').to.equal(false);
      return true;
    }, { timeout: 60000, interval: 1000, label: 'UPnP off' });
    const restarted = client.getLastEventId();
    await restartFluxos(client.container);
    await waitForBootSettled(client, 240000, { afterId: restarted });
    const on = client.getLastEventId();

    await setUpnpdUpnp(client.container, true);
    await client.waitForEvent('upnpd:desiredSent', () => true, 120000, { afterId: on });

    // the restarted FluxOS's first pass is held before its test map, as at every start here
    await waitFor(async () => {
      const held = (await client.holdCheckpoint(AVAILABILITY_LISTENING)).parked;
      expect(held.some((entry) => entry.name === AVAILABILITY_LISTENING), 'the first pass held').to.equal(true);
      return true;
    }, { timeout: 300000, interval: 2000, label: 'the restarted FluxOS\'s first availability pass held' });
    await client.releaseCheckpoint(AVAILABILITY_LISTENING);

    let after = on;
    for (let pass = 1; pass <= 2; pass += 1) {
      // eslint-disable-next-line no-await-in-loop
      const mapped = await client.waitForEvent('availability:testMapping', (d) => d.mapped === true, 180000, { afterId: after });
      const testPort = mapped.data.port;
      // eslint-disable-next-line no-await-in-loop
      const released = await client.waitForEvent('availability:testReleased', (d) => d.port === testPort, 120000, { afterId: mapped.id });
      // eslint-disable-next-line no-await-in-loop
      const sent = await client.waitForEvent('upnpd:desiredSent', (d) => !holds(d.ports, testPort), 60000, { afterId: mapped.id });
      expect(sent.id, `pass ${pass}: the set without test port ${testPort} is sent by its release`).to.be.below(released.id);
      // eslint-disable-next-line no-await-in-loop
      const wanted = (await upnpdStatus(client.container)).mappings.filter((m) => m.port === testPort);
      expect(wanted, `pass ${pass}: flux-upnpd no longer wants test port ${testPort}`).to.deep.equal([]);
      after = released.id;
    }
  });
});
