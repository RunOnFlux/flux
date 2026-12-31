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
 * `plain` has two components, whose own network is all they reach each other over. `pair`
 * has two and a link to `linked`, of the same owner: every component of an app is on a
 * linked app's network, so `pair`'s still reach each other over that one, and keep their
 * published ports, when only their own is lost.
 *
 * Docker holds no address for a stopped container, and gives one with no fixed address
 * whichever is free when it starts. So a container has a fixed address on a linked app's
 * network as on its own, or the one of the two apps that starts first after a reboot can
 * take the other's.
 *
 * Docker removes a network only stopped containers are on, and then starts none of them
 * while their connection to it stands. `lone` is linked to `guest` and `visitor`, and its
 * one container is stopped while its own network or one of theirs goes: it starts all the
 * same, by a start or by a restart that finds it stopped.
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
  answerByName, answerOnPort, appContainer, appNetwork, connectAnywhere, containerState, disconnectFrom, listenerComponent,
  networkExists, networkId, pushListener, removeNetwork,
} from '../framework/app-networks.js';
import { buildSeedableApp, buildSeedableLegacyApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer, holdHostPort, restartDockerd } from '../framework/container.js';
import {
  assertNoEvent, waitFor, waitForNetworkConnected, waitForReconcileActuated,
} from '../framework/wait.js';
import { dbClient } from '../framework/db-client.js';
import { failCommands } from '../framework/mongo-control.js';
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
  const BEFORE_RESTART = 'reconciler:beforeRestart';
  const stamp = Date.now();
  const gate = `e2enetgate${stamp}`;
  const pair = `e2enetpair${stamp}`;
  const linked = `e2enetlink${stamp}`;
  const plain = `e2enetplain${stamp}`;
  const legacy = `e2enetold${stamp}`;
  const pruned = `e2enetprune${stamp}`;
  const lone = `e2enetlone${stamp}`;
  const guest = `e2enetguest${stamp}`;
  const visitor = `e2enetvisit${stamp}`;
  const GATE = appContainer(gate, 'gate');
  const WEB = appContainer(pair, 'web');
  const DB = appContainer(pair, 'db');
  const API = appContainer(linked, 'api');
  const PLAIN_WEB = appContainer(plain, 'web');
  const PLAIN_DB = appContainer(plain, 'db');
  const LEGACY = appContainer(legacy);
  const PRUNED = appContainer(pruned, 'web');
  const LONE = appContainer(lone, 'web');
  const GUEST = appContainer(guest, 'api');
  const VISITOR = appContainer(visitor, 'api');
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

  // Every way an app's containers are reached, and who answers there when all is well.
  const WAYS = {
    [plain]: {
      'web to db': [() => answerByName(node(), PLAIN_WEB, 'db'), `db_${plain}`],
      'db to web': [() => answerByName(node(), PLAIN_DB, 'web'), `web_${plain}`],
      'web\'s port': [() => answerOnPort(node(), ports[plain]), `web_${plain}`],
    },
    [pair]: {
      'web to db': [() => answerByName(node(), WEB, 'db'), `db_${pair}`],
      'web to db, by its container': [() => answerByName(node(), WEB, DB), `db_${pair}`],
      'db to web': [() => answerByName(node(), DB, 'web'), `web_${pair}`],
      'web to linked': [() => answerByName(node(), WEB, API), `api_${linked}`],
      'linked to web': [() => answerByName(node(), API, WEB), `web_${pair}`],
      'web\'s port': [() => answerOnPort(node(), ports[pair]), `web_${pair}`],
    },
  };
  const answers = async (appName) => Object.fromEntries(await Promise.all(Object.entries(WAYS[appName])
    .map(async ([way, [ask]]) => [way, await ask()])));
  const isWhole = async (appName, label) => {
    const whole = Object.fromEntries(Object.entries(WAYS[appName]).map(([way, [, who]]) => [way, who]));
    let last;
    await eventually(async () => {
      last = await answers(appName);
      return Object.entries(whole).every(([way, who]) => last[way] === who);
    }, label).catch(() => {});
    expect(last, label).to.deep.equal(whole);
  };
  const pairIsWhole = (label) => isWhole(pair, label);
  // Holds the start the reconciler makes of a container docker was asked to stop, which
  // owes no crash wait.
  const stoppedAndHeld = async (container) => {
    const from = mark();
    await client().holdCheckpoint(BEFORE_START, identifierOf(container));
    const stopped = await execInContainer(node(), `docker stop -t 1 ${container}`);
    expect(stopped.exitCode, `fixture: ${container} was stopped (${stopped.output})`).to.equal(0);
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
    await install(await build(plain, [listenerComponent('web', image), listenerComponent('db', image)]));
    await install(await build(pruned, [listenerComponent('web', image)]));
    await install(await build(guest, [listenerComponent('api', image)]));
    await install(await build(visitor, [listenerComponent('api', image)]));
    await install(await build(lone, [listenerComponent('web', image)], `networkWith:[${guest},${visitor}]`));
    await install(await buildSeedableLegacyApp({ env, name: legacy }));

    await Promise.all([GATE, WEB, DB, API, PLAIN_WEB, PLAIN_DB, PRUNED, LEGACY, LONE, GUEST, VISITOR].map((container) => actuated(container, 'firstRunProven', from, 300000)));
    await isWhole(plain, 'fixture: every container of plain answers by name and on its port');
    await pairIsWhole('fixture: every container of pair answers by name and on its port');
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
    { what: 'an app that exits without a network', app: gate, container: GATE, name: `gate_${gate}` },
    { what: 'an app of specification version 3', app: legacy, container: LEGACY, name: legacy },
  ].forEach(({ what, app, container, name }) => {
    it(`starts ${what} on its network once the host port its starts failed on is free`, async function () {
      this.timeout(400000);
      const strips = await dockerStripsOnFailedStart();
      const { id } = await containerState(node(), container);
      const from = await stoppedAndHeld(container);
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
    const from = await stoppedAndHeld(WEB);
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
    { what: 'its own network, the only one it is on', app: plain, container: PLAIN_WEB, networks: [appNetwork(plain)], cut: Object.keys(WAYS[plain]) },
    { what: 'its own network and still on a linked app\'s', app: pair, container: WEB, networks: [OWN], cut: [] },
    { what: 'a linked app\'s network', app: pair, container: WEB, networks: [LINKED], cut: ['web to linked', 'linked to web'] },
    { what: 'every network', app: pair, container: WEB, networks: [OWN, LINKED], cut: Object.keys(WAYS[pair]) },
  ].forEach(({ what, app, container, networks, cut }) => {
    it(`connects a running container taken off ${what}, without stopping it`, async function () {
      this.timeout(300000);
      const was = await containerState(node(), container);
      const from = await announcement();
      await client().holdCheckpoint(BEFORE_CONNECT, container);
      for (const network of networks) {
        // eslint-disable-next-line no-await-in-loop
        await disconnectFrom(node(), network, container);
      }
      await isHeld(BEFORE_CONNECT, container, from);
      expect(Object.keys((await containerState(node(), container)).networks), 'canary: it is off them')
        .to.have.members(Object.keys(was.networks).filter((network) => !networks.includes(network)));
      const left = await answers(app);
      expect(cut.map((way) => left[way]), 'canary: what goes over them alone is cut').to.deep.equal(cut.map(() => ''));
      await client().releaseCheckpoint(BEFORE_CONNECT, container);

      for (const network of networks) {
        // eslint-disable-next-line no-await-in-loop
        beforeAnySweep(from, await connected(container, network, from));
      }
      await isWhole(app, 'everything answers again');
      const now = await containerState(node(), container);
      expect({ id: now.id, startedAt: now.startedAt, networks: Object.keys(now.networks).sort() }, 'the same run of the same container, on every network')
        .to.deep.equal({ id: was.id, startedAt: was.startedAt, networks: Object.keys(was.networks).sort() });
    });
  });

  it('records a running container taken off its own network as tampering', async function () {
    expect(await tampering(plain)).to.include('network_detached');
  });

  it('records it later when the database refuses the record', async function () {
    this.timeout(300000);
    const seen = async () => (await dbClient(SUBJECT + 1).tamperingEvents(plain))
      .filter((e) => e.eventType === 'network_detached').reduce((sum, e) => sum + e.count, 0);
    const before = await seen();
    const release = await failCommands(SUBJECT + 1, 'zelfluxlocal', 'apptamperingevents', { commands: ['findAndModify'], times: 1 });
    let refused;
    try {
      const from = mark();
      await disconnectFrom(node(), appNetwork(plain), PLAIN_WEB);
      await connected(PLAIN_WEB, appNetwork(plain), from);
      expect(await seen(), 'canary: it was not recorded at once').to.equal(before);
    } finally {
      refused = await release();
    }
    expect(refused, 'canary: a record was refused').to.equal(1);
    await eventually(async () => await seen() === before + 1, 'the refused record is written', 120000);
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
    const was = await containerState(node(), PLAIN_WEB);
    const from = mark();
    await client().holdCheckpoint(BEFORE_CONNECT, PLAIN_WEB);
    await disconnectFrom(node(), appNetwork(plain), PLAIN_WEB);
    await isHeld(BEFORE_CONNECT, PLAIN_WEB, from);
    const free = await holdPort(ports[plain]);
    await client().releaseCheckpoint(BEFORE_CONNECT, PLAIN_WEB);

    const refused = await client().waitForEvent('container:networkConnectFailed', (d) => d?.container === PLAIN_WEB, 60000, { afterId: from });
    expect(refused.data.reason).to.match(/address already in use/);
    expect((await containerState(node(), PLAIN_WEB)).running, 'left running').to.equal(true);
    await free();

    await connected(PLAIN_WEB, appNetwork(plain), refused.id, 120000);
    await isWhole(plain, 'everything answers again');
    const now = await containerState(node(), PLAIN_WEB);
    expect({ id: now.id, startedAt: now.startedAt }).to.deep.equal({ id: was.id, startedAt: was.startedAt });
  });

  [
    { what: 'connected to its network by FluxOS', connect: async () => {} },
    {
      what: 'connected to its network at no fixed address, as the release does it',
      connect: async () => {
        await disconnectFrom(node(), LINKED, WEB);
        await connectAnywhere(node(), LINKED, WEB);
      },
    },
  ].forEach(({ what, connect }) => {
    it(`starts a linked app's container after one ${what} that started first`, async function () {
      this.timeout(300000);
      const address = (await containerState(node(), API)).fixed[LINKED];
      expect(address, 'canary: the linked app\'s container has a fixed address').to.match(/^172\.23\./);
      // The container that asked first is given the lowest free address: the linked
      // app's own, once nothing on its network runs.
      const from = await stoppedAndHeld(WEB);
      await stoppedAndHeld(DB);
      await stoppedAndHeld(API);
      await connect();
      await client().releaseCheckpoint(BEFORE_START, identifierOf(WEB));
      await actuated(WEB, 'started', from);
      expect((await containerState(node(), WEB)).networks[LINKED], 'the address web is given').to.not.equal(address);

      await client().releaseCheckpoint(BEFORE_START, identifierOf(API));
      await client().releaseCheckpoint(BEFORE_START, identifierOf(DB));
      await actuated(API, 'started', from);
      await pairIsWhole('everything answers');
      expect((await containerState(node(), API)).networks[LINKED]).to.equal(address);
    });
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

  // Nothing else on a node makes the network of an app that is installed.
  it('makes the network docker no longer has again under a running container, and connects it without stopping it', async function () {
    this.timeout(400000);
    const was = await containerState(node(), PRUNED);
    const from = mark();
    await client().holdCheckpoint(BEFORE_CONNECT, PRUNED);
    await disconnectFrom(node(), appNetwork(pruned), PRUNED);
    await isHeld(BEFORE_CONNECT, PRUNED, from);
    await removeNetwork(node(), appNetwork(pruned));
    expect(await networkExists(node(), appNetwork(pruned)), 'canary: docker has no network of that name').to.equal(false);
    await client().releaseCheckpoint(BEFORE_CONNECT, PRUNED);

    const found = await actuated(PRUNED, 'networkPruned', from);
    expect(await tampering(pruned)).to.include('network_pruned');
    await connected(PRUNED, appNetwork(pruned), found.id, 180000);
    await eventually(async () => await answerOnPort(node(), ports[pruned]) === `web_${pruned}`, 'it answers on its port');
    const now = await containerState(node(), PRUNED);
    expect({ id: now.id, startedAt: now.startedAt }, 'left running').to.deep.equal({ id: was.id, startedAt: was.startedAt });
  });

  it('makes the network docker no longer has again under a stopped container, and starts it when its owner does', async function () {
    this.timeout(400000);
    const auth = await ownerAuth();
    const stopping = mark();
    expect((await client().appControl('appstop', pruned, auth)).status).to.equal(200);
    await actuated(PRUNED, 'stopped', stopping);
    const was = await containerState(node(), PRUNED);
    await removeNetwork(node(), appNetwork(pruned));
    expect(await networkExists(node(), appNetwork(pruned)), 'canary: docker has no network of that name').to.equal(false);

    const starting = mark();
    expect((await client().appControl('appstart', pruned, auth)).status).to.equal(200);
    await actuated(PRUNED, 'started', starting);
    expect(events('reconciler:actuated', starting, (d) => d.identifier === identifierOf(PRUNED) && d.action === 'startFailed').map((e) => e.data.reason), 'no start of it failed').to.deep.equal([]);
    expect(await networkExists(node(), appNetwork(pruned)), 'the network is made again').to.equal(true);
    expect(events('reconciler:actuated', starting, (d) => d.identifier === identifierOf(PRUNED) && d.action === 'networkPruned'), 'found gone once').to.have.lengthOf(1);
    expect(await tampering(pruned)).to.include('network_pruned');
    expect((await containerState(node(), PRUNED)).id, 'the same container').to.equal(was.id);
    await eventually(async () => await answerOnPort(node(), ports[pruned]) === `web_${pruned}`, 'it answers on its port');
  });

  // The start an owner asks for after a stop is not paced. The ones that follow a start
  // that failed are, once they come too fast to be healthy.
  it('paces the starts of a container that keeps failing to start after its owner stopped and started it', async function () {
    this.timeout(900000);
    const auth = await ownerAuth();
    const stopping = mark();
    expect((await client().appControl('appstop', pruned, auth)).status).to.equal(200);
    await actuated(PRUNED, 'stopped', stopping);
    const free = await holdPort(ports[pruned]);

    const starting = mark();
    // answers only once the start is made
    client().appControl('appstart', pruned, auth).catch(() => {});
    const failed = await actuated(PRUNED, 'startFailed', starting, 120000);
    const paced = await actuated(PRUNED, 'backoff', failed.id, 300000);
    expect(events('reconciler:actuated', starting, (d) => d.identifier === identifierOf(PRUNED) && d.action === 'backoff').filter((e) => e.id < failed.id), 'canary: its first start was not paced').to.deep.equal([]);
    await free();

    await actuated(PRUNED, 'started', paced.id, 600000);
    await eventually(async () => await answerOnPort(node(), ports[pruned]) === `web_${pruned}`, 'it answers on its port');
  });

  it('connects nothing when dockerd restarts', async function () {
    this.timeout(400000);
    const from = mark();
    await restartDockerd(node());
    await Promise.all([GATE, PLAIN_WEB, PLAIN_DB, WEB, DB, API].map((container) => actuated(container, 'started', from, 240000)));
    await pairIsWhole('canary: everything answers after the restart');
    await assertNoEvent(client(), 'container:networkConnected', () => true, 20000, { afterId: from });
  });

  // Attempts the rule made to join `pair`'s web to the linked app's network. What an
  // install or a redeploy of the linked app joins itself is not one.
  const joinsSince = (from) => ['container:networkConnected', 'container:networkConnectFailed']
    .flatMap((name) => events(name, from, (d) => d.container === WEB && d.network === LINKED)).map((e) => e.data);

  [{ what: 'redeploy', force: false }, { what: 'hard redeploy', force: true }].forEach(({ what, force }) => {
    it(`is still on a linked app's network after a ${what} of that app`, async function () {
      this.timeout(400000);
      const was = await containerState(node(), WEB);
      const { id } = await containerState(node(), API);
      const from = mark();
      await client().redeployApp(linked, await ownerAuth(), { force });
      await pairIsWhole('everything answers after the redeploy');
      expect((await containerState(node(), API)).id, 'canary: the linked app\'s container was replaced').to.not.equal(id);
      expect(joinsSince(from), 'attempts to join it under the redeploy').to.deep.equal([]);
      const now = await containerState(node(), WEB);
      expect({ id: now.id, startedAt: now.startedAt }).to.deep.equal({ id: was.id, startedAt: was.startedAt });
    });
  });

  it('starts a container a restart finds stopped, off a linked app\'s network that was made again meanwhile', async function () {
    this.timeout(400000);
    const auth = await ownerAuth();
    const was = await containerState(node(), LONE);
    const from = mark();
    // an owner's restart answers once it is made, which the hold keeps from happening
    await client().holdCheckpoint(BEFORE_RESTART, identifierOf(LONE));
    const asked = { answer: client().appControl('apprestart', lone, auth) };
    asked.answer.catch(() => {});
    await isHeld(BEFORE_RESTART, identifierOf(LONE), from);
    const stopped = await execInContainer(node(), `docker stop -t 1 ${LONE}`);
    expect(stopped.exitCode, `fixture: it was stopped (${stopped.output})`).to.equal(0);
    const id = await networkId(node(), appNetwork(guest));
    await client().redeployApp(guest, auth, { force: true });
    const now = await networkId(node(), appNetwork(guest));
    expect(now !== null && now !== id, 'canary: the linked app has another network of that name').to.equal(true);
    expect((await containerState(node(), LONE)).networkIds[appNetwork(guest)], 'canary: it is still connected to the one that is gone').to.equal(id);

    await client().releaseCheckpoint(BEFORE_RESTART, identifierOf(LONE));
    await actuated(LONE, 'restarted', from);
    expect((await asked.answer).status, 'fixture: the owner\'s restart was taken').to.equal(200);
    expect(events('reconciler:actuated', from, (d) => d.identifier === identifierOf(LONE) && d.action === 'restartRequestFailed').map((e) => e.data.reason), 'no restart of it failed').to.deep.equal([]);
    const state = await containerState(node(), LONE);
    expect({ id: state.id, running: state.running, networks: Object.keys(state.networks).sort() }).to.deep.equal({ id: was.id, running: true, networks: [lone, guest, visitor].map(appNetwork).sort() });
    await eventually(async () => await answerOnPort(node(), ports[lone]) === `web_${lone}`, 'it answers on its port');
  });

  [
    {
      what: 'its own network was pruned and made again',
      network: appNetwork(lone),
      act: async () => (await removeNetwork(node(), appNetwork(lone)))(),
      left: [lone, guest, visitor],
    },
    {
      what: 'a linked app\'s network was made again by a hard redeploy',
      network: appNetwork(guest),
      act: async () => client().redeployApp(guest, await ownerAuth(), { force: true }),
      left: [lone, guest, visitor],
    },
    {
      what: 'a linked app was removed',
      network: appNetwork(guest),
      act: async () => client().removeAppLocally(guest, client().zelidauth),
      left: [lone, visitor],
    },
    {
      what: 'a linked app was removed that it joined at no fixed address, as the release does it',
      network: appNetwork(visitor),
      join: async () => {
        await disconnectFrom(node(), appNetwork(visitor), LONE);
        await connectAnywhere(node(), appNetwork(visitor), LONE);
      },
      act: async () => client().removeAppLocally(visitor, client().zelidauth),
      left: [lone],
    },
  ].forEach(({
    what, network, join = async () => {}, act, left,
  }) => {
    it(`starts a container that was stopped while ${what}`, async function () {
      this.timeout(400000);
      const auth = await ownerAuth();
      const stopping = mark();
      expect((await client().appControl('appstop', lone, auth)).status).to.equal(200);
      await actuated(LONE, 'stopped', stopping);
      const was = await containerState(node(), LONE);
      await join();
      const id = await networkId(node(), network);
      await act();
      const now = await networkId(node(), network);
      expect(now, 'canary: the network is gone, or another has its name').to.not.equal(id);
      expect(now !== null, 'canary: docker has a network of that name').to.equal(left.map(appNetwork).includes(network));
      expect(Object.keys((await containerState(node(), LONE)).networks), 'canary: it is still connected to the one that is gone').to.include(network);

      const starting = mark();
      expect((await client().appControl('appstart', lone, auth)).status).to.equal(200);
      await actuated(LONE, 'started', starting);
      expect(events('reconciler:actuated', starting, (d) => d.identifier === identifierOf(LONE) && d.action === 'startFailed').map((e) => e.data.reason), 'no start of it failed').to.deep.equal([]);
      const state = await containerState(node(), LONE);
      expect({ id: state.id, networks: Object.keys(state.networks).sort() }).to.deep.equal({ id: was.id, networks: left.map(appNetwork).sort() });
      await eventually(async () => await answerOnPort(node(), ports[lone]) === `web_${lone}`, 'it answers on its port');
      const reached = {};
      for (const [app, container] of [[guest, GUEST], [visitor, VISITOR]]) {
        // eslint-disable-next-line no-await-in-loop
        reached[app] = [await answerByName(node(), LONE, container), await answerByName(node(), container, LONE)];
      }
      const whom = (app) => (left.includes(app) ? [`api_${app}`, `web_${lone}`] : ['', '']);
      expect(reached, 'who each reaches').to.deep.equal({ [guest]: whom(guest), [visitor]: whom(visitor) });
    });
  });

  it('does not hold up the removal of an app it is linked to', async function () {
    this.timeout(400000);
    const was = await containerState(node(), WEB);
    const from = mark();
    await client().removeAppLocally(linked, client().zelidauth);
    expect(await networkExists(node(), LINKED), 'the linked app\'s network').to.equal(false);

    expect(joinsSince(from), 'attempts to join it under the removal').to.deep.equal([]);
    const now = await containerState(node(), WEB);
    expect({ id: now.id, startedAt: now.startedAt, networks: Object.keys(now.networks) }).to.deep.equal({ id: was.id, startedAt: was.startedAt, networks: [OWN] });
    expect(await answerByName(node(), WEB, 'db'), 'its own network still works').to.equal(`db_${pair}`);
  });
});
