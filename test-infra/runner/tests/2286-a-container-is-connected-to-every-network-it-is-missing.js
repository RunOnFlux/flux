// weight: heavy
// docker: each
/*
 * An app's container belongs on its app's network and on the network of every app its
 * own is linked to. One it is missing is connected: before it starts, and as soon as
 * the node learns of it while it runs. The container keeps its id, and one that runs is
 * not stopped; its names, address and published port come back with the connection.
 *
 * A start that fails on a host port another process holds is the field's way into the
 * state: docker 29.0 to 29.9 takes the container off its own network, and a later start
 * of it succeeds with none. Any other docker leaves it on. An app that needs a network
 * at startup then exits at once, so `gate` does: it can only stay up if it is on its
 * network before it runs. The suite runs on every docker in test-infra/docker-versions.
 *
 * Containers are seen by who answers them: every component replies with its own name.
 * `pair` has two components and a link to `linked`, of the same owner.
 *
 * What a running container is missing is connected on docker's disconnect event. The
 * sweep of every component (`reconciler:swept`), the other pass that would find it,
 * comes with the announcement after next: each case starts as one is sent, and its
 * connection must come before any sweep. Each app's first run is proven before the first case
 * acts, as an unproven component has a pass booked for when it will be.
 *
 * A link's owner is suite 2508's subject.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  answerByName, answerOnPort, appContainer, appNetwork, containerState, disconnectFrom, listenerComponent,
  networkExists, pushListener, removeNetwork,
} from '../framework/app-networks.js';
import { buildSeedableApp, buildSeedableLegacyApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  crashAppContainer, execInContainer, holdHostPort, restartDockerd,
} from '../framework/container.js';
import {
  assertNoEvent, waitFor, waitForNetworkConnected, waitForReconcileActuated,
} from '../framework/wait.js';
import { dbClient } from '../framework/db-client.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a container missing a network', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const SUBJECT = 1;
  const BEFORE_START = 'reconciler:beforeStart';
  const BEFORE_CONNECT = 'container:beforeNetworkConnect';
  const stamp = Date.now();
  const gate = `e2enetgate${stamp}`;
  const pair = `e2enetpair${stamp}`;
  const linked = `e2enetlink${stamp}`;
  const legacy = `e2enetold${stamp}`;
  const pruned = `e2enetprune${stamp}`;
  const GATE = appContainer(gate, 'gate');
  const WEB = appContainer(pair, 'web');
  const DB = appContainer(pair, 'db');
  const API = appContainer(linked, 'api');
  const LEGACY = appContainer(legacy);
  const PRUNED = appContainer(pruned, 'web');
  const OWN = appNetwork(pair);
  const LINKED = appNetwork(linked);
  const ports = {};
  // Hosts another process is holding, freed after each case whatever became of it.
  const held = [];

  const client = () => env.clients[SUBJECT];
  const node = () => client().container;
  const identifierOf = (container) => container.replace(/^flux/, '');
  const mark = () => client().getLastEventId();
  const ownerAuth = async () => (await authenticate(client().url, appOwnerKey())).zelidauth;
  const actuated = (container, action, from, timeout = 60000) => waitForReconcileActuated(client(), identifierOf(container), action, timeout, { afterId: from });
  const connected = (container, network, from, timeout = 60000) => waitForNetworkConnected(client(), container, network, timeout, { afterId: from });
  const isHeld = (name, key, from) => client().waitForEvent('checkpoint:held', (d) => d?.name === name && d?.key === key, 60000, { afterId: from });
  const events = (name, from, matches) => client().getEventBuffer().filter((e) => e.id > from && e.event === name && matches(e.data));
  const tampering = async (appName) => (await dbClient(SUBJECT + 1).tamperingEvents(appName)).map((e) => e.eventType);
  const eventually = (condition, label, timeout = 60000) => waitFor(condition, { timeout, interval: 1000, label });
  const holdPort = async (port) => {
    const free = await holdHostPort(node(), port);
    held.push(free);
    return async () => {
      held.splice(held.indexOf(free), 1);
      await free();
    };
  };
  // The next announcement, which the next sweep follows by an announcement interval.
  const announcement = async () => (await client().waitForEvent('app:running', () => true, 120000, { afterId: mark() })).id;
  const beforeAnySweep = (from, event) => {
    expect(events('reconciler:swept', from, (d) => d !== undefined).filter((e) => e.id < event.id), 'a sweep found it first').to.deep.equal([]);
  };
  // docker 29.0 to 29.9 takes a container off its own network when a start of it fails there
  const dockerStripsOnFailedStart = async () => {
    const { stdout } = await execInContainer(node(), "docker version --format '{{.Server.Version}}'");
    const [major, minor] = stdout.trim().split('.').map(Number);
    return major === 29 && minor < 10;
  };

  // Every way `pair` and `linked` reach each other, and web's published port.
  const pairAnswers = async () => ({
    'web to db': await answerByName(node(), WEB, 'db'),
    'web to db, by its container': await answerByName(node(), WEB, DB),
    'db to web': await answerByName(node(), DB, 'web'),
    'web to linked': await answerByName(node(), WEB, API),
    'linked to web': await answerByName(node(), API, WEB),
    'web\'s port': await answerOnPort(node(), ports[pair]),
  });
  const WHOLE = {
    'web to db': `db_${pair}`,
    'web to db, by its container': `db_${pair}`,
    'db to web': `web_${pair}`,
    'web to linked': `api_${linked}`,
    'linked to web': `web_${pair}`,
    'web\'s port': `web_${pair}`,
  };
  const pairIsWhole = async (label) => {
    let last;
    await eventually(async () => {
      last = await pairAnswers();
      return Object.entries(WHOLE).every(([way, who]) => last[way] === who);
    }, label).catch(() => {});
    expect(last, label).to.deep.equal(WHOLE);
  };
  // Holds the start the reconciler makes of a container that was just killed.
  const crashedAndHeld = async (appName, component, container) => {
    const from = mark();
    await client().holdCheckpoint(BEFORE_START, identifierOf(container));
    const killed = component ? await crashAppContainer(node(), appName, component) : await execInContainer(node(), `docker kill ${container}`);
    expect(killed.exitCode, `fixture: ${container} was killed (${killed.output})`).to.equal(0);
    await isHeld(BEFORE_START, identifierOf(container), from);
    return from;
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    const image = await pushListener('e2enetlistener');
    await pushListener(legacy);
    const from = mark();
    const install = async (app) => {
      ports[app.spec.name] = Number((app.spec.compose?.[0] ?? app.spec).ports[0]);
      await installOnNodes(env, app, [SUBJECT]);
    };
    const build = (name, components, description) => buildSeedableApp({
      env, name, instances: 1, compose: components, ...(description && { description }),
    });
    await install(await build(gate, [listenerComponent('gate', image, { needsNetwork: true })]));
    await install(await build(linked, [listenerComponent('api', image)]));
    await install(await build(pair, [listenerComponent('web', image), listenerComponent('db', image)], `networkWith:[${linked}]`));
    await install(await build(pruned, [listenerComponent('web', image)]));
    await install(await buildSeedableLegacyApp({ env, name: legacy }));

    await Promise.all([GATE, WEB, DB, API, PRUNED, LEGACY].map((container) => actuated(container, 'firstRunProven', from, 300000)));
    await pairIsWhole('fixture: every container answers by name and on its port');
    expect(await answerOnPort(node(), ports[gate]), 'fixture: gate answers').to.equal(`gate_${gate}`);
    expect(await answerOnPort(node(), ports[legacy]), 'fixture: the version 3 app answers').to.equal(legacy);
  });

  afterEach(async function () {
    this.timeout(60000);
    await Promise.all(held.splice(0).map((free) => free().catch(() => {})));
    await client()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  [
    { what: 'an app that exits without a network', app: gate, component: 'gate', container: GATE, name: `gate_${gate}` },
    { what: 'an app of specification version 3', app: legacy, component: null, container: LEGACY, name: legacy },
  ].forEach(({ what, app, component, container, name }) => {
    it(`starts ${what} on its network once the host port its starts failed on is free`, async function () {
      this.timeout(400000);
      const strips = await dockerStripsOnFailedStart();
      const { id } = await containerState(node(), container);
      const from = await crashedAndHeld(app, component, container);
      const free = await holdPort(ports[app]);
      await client().releaseCheckpoint(BEFORE_START, identifierOf(container));

      // The second failure is of a start that connected it first, where docker strips.
      const first = await actuated(container, 'startFailed', from);
      expect(first.data.reason, 'canary: the start failed setting up its networking').to.match(/networking/);
      const second = await actuated(container, 'startFailed', first.id, 120000);
      expect(events('container:networkConnected', first.id, (d) => d.container === container && d.network === appNetwork(app)).length > 0, 'connected before the second start').to.equal(strips);
      await free();

      const started = await actuated(container, 'started', second.id, 240000);
      await eventually(async () => await answerOnPort(node(), ports[app]) === name, `${container} answers on its port`);
      await assertNoEvent(client(), 'reconciler:actuated', (d) => d?.identifier === identifierOf(container) && ['started', 'backoff'].includes(d?.action), 10000, { afterId: started.id });
      const after = await containerState(node(), container);
      expect(after.id, 'the same container').to.equal(id);
      expect(Object.keys(after.networks)).to.deep.equal([appNetwork(app)]);
      expect(await tampering(app), 'a failed start is not tampering').to.not.include('network_detached');
    });
  });

  it('starts a container that is on none of its networks on all of them', async function () {
    this.timeout(300000);
    const { id } = await containerState(node(), WEB);
    const from = await crashedAndHeld(pair, 'web', WEB);
    await disconnectFrom(node(), OWN, WEB);
    await disconnectFrom(node(), LINKED, WEB);
    expect((await containerState(node(), WEB)).networks, 'canary: it is on no network').to.deep.equal({});
    await client().releaseCheckpoint(BEFORE_START, identifierOf(WEB));

    const started = await actuated(WEB, 'started', from);
    for (const network of [OWN, LINKED]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await connected(WEB, network, from)).id, `${network} before the start`).to.be.below(started.id);
    }
    await pairIsWhole('everything answers after the start');
    expect((await containerState(node(), WEB)).id, 'the same container').to.equal(id);
  });

  [
    { what: 'its own network', networks: [OWN], lost: ['web to db', 'web to db, by its container', 'db to web'] },
    { what: 'a linked app\'s network', networks: [LINKED], lost: ['web to linked', 'linked to web'] },
    { what: 'every network', networks: [OWN, LINKED], lost: Object.keys(WHOLE) },
  ].forEach(({ what, networks, lost }) => {
    it(`connects a running container taken off ${what}, without stopping it`, async function () {
      this.timeout(300000);
      const was = await containerState(node(), WEB);
      const from = await announcement();
      await client().holdCheckpoint(BEFORE_CONNECT, WEB);
      for (const network of networks) {
        // eslint-disable-next-line no-await-in-loop
        await disconnectFrom(node(), network, WEB);
      }
      await isHeld(BEFORE_CONNECT, WEB, from);
      const cut = await pairAnswers();
      expect(lost.map((way) => cut[way]), 'canary: what goes over it is cut').to.deep.equal(lost.map(() => ''));
      await client().releaseCheckpoint(BEFORE_CONNECT, WEB);

      for (const network of networks) {
        // eslint-disable-next-line no-await-in-loop
        beforeAnySweep(from, await connected(WEB, network, from));
      }
      await pairIsWhole('everything answers again');
      const now = await containerState(node(), WEB);
      expect({ id: now.id, startedAt: now.startedAt }, 'the same run of the same container').to.deep.equal({ id: was.id, startedAt: was.startedAt });
    });
  });

  it('records a running container taken off its own network as tampering', async function () {
    expect(await tampering(pair)).to.include('network_detached');
  });

  it('gives two components taken off their network together an address each', async function () {
    this.timeout(300000);
    const from = await announcement();
    await Promise.all([WEB, DB].map((container) => client().holdCheckpoint(BEFORE_CONNECT, container)));
    await disconnectFrom(node(), OWN, WEB);
    await disconnectFrom(node(), OWN, DB);
    await Promise.all([WEB, DB].map((container) => isHeld(BEFORE_CONNECT, container, from)));
    await Promise.all([WEB, DB].map((container) => client().releaseCheckpoint(BEFORE_CONNECT, container)));

    await Promise.all([WEB, DB].map((container) => connected(container, OWN, from)));
    expect(events('container:networkConnectFailed', from, () => true).map((e) => e.data), 'neither was refused').to.deep.equal([]);
    const addresses = await Promise.all([WEB, DB].map(async (container) => (await containerState(node(), container)).networks[OWN]));
    expect(new Set(addresses).size, `addresses ${addresses}`).to.equal(2);
    await pairIsWhole('both answer');
  });

  it('connects a running container once a host port that kept it off is free', async function () {
    this.timeout(300000);
    const was = await containerState(node(), WEB);
    const from = mark();
    await client().holdCheckpoint(BEFORE_CONNECT, WEB);
    await disconnectFrom(node(), OWN, WEB);
    await isHeld(BEFORE_CONNECT, WEB, from);
    const free = await holdPort(ports[pair]);
    await client().releaseCheckpoint(BEFORE_CONNECT, WEB);

    const refused = await client().waitForEvent('container:networkConnectFailed', (d) => d?.container === WEB, 60000, { afterId: from });
    expect(refused.data.reason).to.match(/address already in use/);
    expect((await containerState(node(), WEB)).running, 'left running').to.equal(true);
    await free();

    await connected(WEB, OWN, refused.id, 120000);
    await pairIsWhole('everything answers again');
    const now = await containerState(node(), WEB);
    expect({ id: now.id, startedAt: now.startedAt }).to.deep.equal({ id: was.id, startedAt: was.startedAt });
  });

  it('leaves a component its owner stopped off its networks, and connects it when its owner starts it', async function () {
    this.timeout(400000);
    const auth = await ownerAuth();
    const stopping = mark();
    expect((await client().appControl('appstop', pair, auth)).status).to.equal(200);
    await actuated(WEB, 'stopped', stopping);
    await disconnectFrom(node(), OWN, WEB);
    const from = mark();
    // a sweep passes every component
    await client().waitForEvent('reconciler:swept', () => true, 180000, { afterId: from });
    await assertNoEvent(client(), 'container:networkConnected', (d) => d?.container === WEB, 5000, { afterId: from });
    expect((await containerState(node(), WEB)).running).to.equal(false);

    const starting = mark();
    expect((await client().appControl('appstart', pair, auth)).status).to.equal(200);
    const started = await actuated(WEB, 'started', starting);
    expect((await connected(WEB, OWN, starting)).id).to.be.below(started.id);
    await pairIsWhole('everything answers once it is started');
  });

  it('leaves a container running whose network docker no longer has, and connects it once it does', async function () {
    this.timeout(400000);
    const was = await containerState(node(), PRUNED);
    const from = mark();
    await client().holdCheckpoint(BEFORE_CONNECT, PRUNED);
    await disconnectFrom(node(), appNetwork(pruned), PRUNED);
    await isHeld(BEFORE_CONNECT, PRUNED, from);
    const restore = await removeNetwork(node(), appNetwork(pruned));
    await client().releaseCheckpoint(BEFORE_CONNECT, PRUNED);

    const found = await actuated(PRUNED, 'networkPruned', from);
    expect(await tampering(pruned)).to.include('network_pruned');
    expect((await containerState(node(), PRUNED)).running, 'left running').to.equal(true);
    await restore();

    await connected(PRUNED, appNetwork(pruned), found.id, 180000);
    await eventually(async () => await answerOnPort(node(), ports[pruned]) === `web_${pruned}`, 'it answers on its port');
    const now = await containerState(node(), PRUNED);
    expect({ id: now.id, startedAt: now.startedAt }).to.deep.equal({ id: was.id, startedAt: was.startedAt });
  });

  it('connects nothing when dockerd restarts', async function () {
    this.timeout(400000);
    const from = mark();
    await restartDockerd(node());
    await Promise.all([GATE, WEB, DB, API].map((container) => actuated(container, 'started', from, 240000)));
    await pairIsWhole('canary: everything answers after the restart');
    await assertNoEvent(client(), 'container:networkConnected', () => true, 20000, { afterId: from });
  });

  it('stays off a linked app\'s network while that app is redeployed, and is joined to it by the redeploy', async function () {
    this.timeout(400000);
    const was = await containerState(node(), WEB);
    const from = mark();
    await client().redeployApp(linked, await ownerAuth());
    const redeployed = await client().waitForEvent('app:softRedeployed', (d) => d?.name === linked, 120000, { afterId: from });
    expect(redeployed.data.outcome).to.equal('installed');
    await pairIsWhole('everything answers after the redeploy');
    const now = await containerState(node(), WEB);
    expect({ id: now.id, startedAt: now.startedAt }).to.deep.equal({ id: was.id, startedAt: was.startedAt });
  });

  it('does not hold up the removal of an app it is linked to', async function () {
    this.timeout(400000);
    const was = await containerState(node(), WEB);
    const from = mark();
    await client().removeAppLocally(linked, client().zelidauth);
    expect(await networkExists(node(), LINKED), 'the linked app\'s network').to.equal(false);

    const joins = (name) => events(name, from, (d) => d.container === WEB && d.network === LINKED).map((e) => e.data);
    expect([...joins('container:networkConnected'), ...joins('container:networkConnectFailed')], 'attempts to join it under the removal').to.deep.equal([]);
    const now = await containerState(node(), WEB);
    expect({ id: now.id, startedAt: now.startedAt, networks: Object.keys(now.networks) }).to.deep.equal({ id: was.id, startedAt: was.startedAt, networks: [OWN] });
    expect(await answerByName(node(), WEB, 'db'), 'its own network still works').to.equal(`db_${pair}`);
  });
});
