/*
 * The one-off instructions a node owes say how new its copy of an app must be: the process
 * (restart, bounce), the container (redeploy), the container and its data (reinstall), the copy
 * itself (remove). The node brings each component once to the strongest thing asked of it, which
 * settles every instruction it holds that asks as much or less, whichever was signed first.
 *
 * The app has three components, web, db and cache, each with a volume and an image of its own, and
 * one holder, so nothing waits for a turn (4615 has the turns). The node's passes over the app are
 * held while several instructions reach it (giveTogether), so it owes them all when it acts. What it
 * did is read from its own events in order; what became of each component from docker: a file in its
 * volume, its container's id, and when it last started. Each case starts from the copy the one before
 * it left; the last removes it.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  appMountSource, containerStartedAt, crashFluxos, execInContainer, getAppContainerId, releaseFluxos,
} from '../framework/container.js';
import { dbClient } from '../framework/db-client.js';
import { appOwnerKey } from '../framework/keys.js';
import { sessionGrantsConfig, startSessionLog } from '../framework/session-grants.js';
import { startTicker } from '../framework/daemon-control.js';
import { giveTogether, hasSettled, instruct, operationsOn } from '../framework/app-instructions.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';
import { pushImage, pushTestApp } from '../framework/registry-helper.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { APP_NEIGHBOURS_RELEASE } from '../framework/group-turns.js';

// Never index 0 (every backward arc wraps onto it).
const HOLDER = 1;
const COMPONENTS = ['web', 'db', 'cache'];
const AFTER_TEARDOWN = 'redeploy:afterTeardown';

// What became of a component.
const SAME = 'untouched';
const PROCESS = 'started again';
const CONTAINER = 'a new container on its data';
const DATA = 'a new container on new data';

const subnet = getSubnetConfig();

describe('a node owing several instructions for an app of three components', function () {
  let env;
  const { sessionRevocationsFromHeight } = sessionGrantsConfig();
  const appName = `e2eowed${Date.now()}`;
  const node = () => env.clients[HOLDER];
  dumpLogsOnFailure(() => env);

  const imageOf = (name) => `${appName}${name}`;
  const component = (name) => ({
    name,
    description: `${name} component`,
    repotag: `${REGISTRY_REPO_HOST}/${imageOf(name)}:v1`,
    ports: [],
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });
  const running = async (name) => {
    const r = await execInContainer(node().container, `docker inspect -f '{{.State.Running}}' flux${name}_${appName}`);
    return r.exitCode === 0 && r.output.trim() === 'true';
  };
  const allRunning = (names = COMPONENTS) => waitFor(async () => (await Promise.all(names.map(running))).every(Boolean), {
    timeout: 240000, interval: 2000, label: `${names.join(', ')} running`,
  });

  // Marks each component's data, and notes its container.
  async function note() {
    return Object.fromEntries(await Promise.all(COMPONENTS.map(async (name) => {
      const source = await appMountSource(node().container, appName, name, '/data');
      const marked = await execInContainer(node().container, `test -n "${source}" && touch ${source}/marked && test -e ${source}/marked`);
      if (marked.exitCode !== 0) throw new Error(`${name}'s data could not be marked at '${source}': ${marked.output}`);
      const id = await getAppContainerId(node().container, appName, name);
      return [name, { id, startedAt: await containerStartedAt(node().container, id) }];
    })));
  }
  async function becameOf(before_) {
    return Object.fromEntries(await Promise.all(COMPONENTS.map(async (name) => {
      const id = await getAppContainerId(node().container, appName, name);
      if (id === before_[name].id) return [name, await containerStartedAt(node().container, id) === before_[name].startedAt ? SAME : PROCESS];
      const source = await appMountSource(node().container, appName, name, '/data');
      const kept = await execInContainer(node().container, `test -e ${source}/marked`);
      return [name, kept.exitCode === 0 ? CONTAINER : DATA];
    })));
  }
  const passes = async () => (await node().getTestCounters())['apps:instructionPass']?.[appName.toLowerCase()] ?? 0;
  // An operation is told of as it ends, after what it replaced is settled and running.
  const did = (operations, mark) => waitFor(() => operationsOn(node(), appName, mark).length >= operations.length, {
    timeout: 60000, interval: 250, label: `${operations.join(', ')} told of`,
  });
  const settled = (instructions, mark, timeout = 240000) => waitFor(
    () => instructions.every((instruction) => hasSettled(node(), appName, instruction, COMPONENTS, mark)),
    { timeout, interval: 500, label: `${instructions.map(({ change, component: of }) => `${change} of ${of ?? 'the app'}`).join(', ')} settled` },
  );
  // Passes the node makes over the app once everything is settled find nothing left to do.
  async function nothingMore() {
    const made = await passes();
    const mark = node().getLastEventId();
    const { res } = await instruct(node(), appOwnerKey(), appName, 'running');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await waitFor(async () => await passes() > made, { timeout: 60000, interval: 500, label: 'another pass over the app' });
    expect(operationsOn(node(), appName, mark), 'done again once everything was settled').to.deep.equal([]);
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, release: APP_NEIGHBOURS_RELEASE, configOverrides: { sessionRevocationsFromHeight },
    });
    await bootAndPeer(env);
    await startSessionLog(env.clients, { sessionRevocationsFromHeight });
    // The chain goes on making blocks, as it does on the network.
    await startTicker();
    await Promise.all(COMPONENTS.map((name) => pushTestApp(imageOf(name), 'v1', imageOf(name))));
    const app = await buildSeedableApp({
      name: appName, env, instances: 1, compose: COMPONENTS.map(component), nodes: [`${subnet.nodeIp(HOLDER + 1)}:16127`],
    });
    await deliverToFleet(env, app);
    await allRunning();
  });

  afterEach(async function () {
    await env?.clients[HOLDER].releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  const web = { component: 'web' };
  const db = { component: 'db' };
  const cache = { component: 'cache' };
  const all = (what) => ({ web: what, db: what, cache: what });

  [
    {
      title: 'a reinstall settles the redeploy, restart and bounce signed after it',
      given: [['reinstall'], ['redeploy'], ['restart'], ['bounce']],
      does: ['reinstall app'],
      leaves: all(DATA),
    },
    {
      title: 'a reinstall settles the redeploy and the bounce signed before it, the app\'s and a component\'s',
      given: [['redeploy'], ['bounce', web], ['redeploy', db], ['reinstall']],
      does: ['reinstall app'],
      leaves: all(DATA),
    },
    {
      title: 'a redeploy settles a restart and a bounce, and keeps every component\'s data',
      given: [['bounce'], ['redeploy'], ['restart']],
      does: ['redeploy app'],
      leaves: all(CONTAINER),
    },
    {
      title: 'a component reinstalled is not redeployed with the rest, though the app\'s redeploy was signed last',
      given: [['reinstall', web], ['redeploy']],
      does: ['reinstall web', 'redeploy db', 'redeploy cache'],
      leaves: { web: DATA, db: CONTAINER, cache: CONTAINER },
    },
    {
      title: 'a component redeployed is not bounced with the rest',
      given: [['bounce'], ['redeploy', db]],
      does: ['redeploy db', 'restart web', 'restart cache'],
      leaves: { web: PROCESS, db: CONTAINER, cache: PROCESS },
    },
    {
      title: 'each component is brought to its own, and one asked nothing is left alone',
      given: [['bounce', web], ['reinstall', db], ['redeploy', db]],
      does: ['reinstall db', 'restart web'],
      leaves: { web: PROCESS, db: DATA, cache: SAME },
    },
    {
      title: 'a reinstall of every component is one reinstall of the app',
      given: [['reinstall', cache], ['reinstall', web], ['reinstall', db], ['redeploy']],
      does: ['reinstall app'],
      leaves: all(DATA),
    },
  ].forEach(({
    title, given, does, leaves,
  }) => {
    it(title, async function () {
      this.timeout(600000);
      await allRunning();
      const before_ = await note();
      const mark = node().getLastEventId();
      const instructions = await giveTogether(node(), appOwnerKey(), appName, given);
      await settled(instructions, mark);
      await allRunning();
      await did(does, mark);
      expect(operationsOn(node(), appName, mark), 'what the node did').to.deep.equal(does);
      expect(await becameOf(before_)).to.deep.equal(leaves);
      await nothingMore();
      expect(await becameOf(before_), 'something was done again').to.deep.equal(leaves);
    });
  });

  it('a component stopped by a newer instruction is replaced with the rest and stays stopped, until a restart runs it, once', async function () {
    this.timeout(600000);
    await allRunning();
    const before_ = await note();
    const mark = node().getLastEventId();
    const instructions = await giveTogether(node(), appOwnerKey(), appName, [['redeploy'], ['stopped', web]]);
    await settled(instructions.filter(({ change }) => change === 'redeploy'), mark);
    await allRunning(['db', 'cache']);
    await did(['redeploy app'], mark);
    expect(operationsOn(node(), appName, mark)).to.deep.equal(['redeploy app']);
    expect(await running('web'), 'the stopped component runs').to.equal(false);
    expect((await dbClient(HOLDER + 1).operatorLock(`web_${appName}`)).stopped).to.equal(true);
    expect(await getAppContainerId(node().container, appName, 'web'), 'the stopped component was not replaced').to.not.equal(before_.web.id);

    const again = node().getLastEventId();
    const restarted = await giveTogether(node(), appOwnerKey(), appName, [['restart']]);
    await settled(restarted, again);
    await allRunning();
    const starts = node().getEventBuffer().filter((e) => e.id > again && e.event === 'reconciler:actuated'
      && e.data.identifier === `web_${appName}` && (e.data.action === 'started' || e.data.action === 'restarted'));
    expect(starts.map((e) => e.data.action), 'the stopped component was started and then restarted').to.deep.equal(['started']);
  });

  it('goes on owing what it could not replace, and does not replace the others again', async function () {
    this.timeout(600000);
    await allRunning();
    const before_ = await note();
    // db's tag names an image this node cannot run.
    await pushImage(imageOf('db'), 'v1', 'another architecture', { architecture: 'arm64' });
    let mark = node().getLastEventId();
    const instructions = await giveTogether(node(), appOwnerKey(), appName, [['redeploy'], ['reinstall', web]]);
    await waitFor(() => operationsOn(node(), appName, mark).length >= 2, { timeout: 240000, interval: 500, label: 'the other two replaced' });
    await allRunning();
    expect(operationsOn(node(), appName, mark)).to.deep.equal(['reinstall web', 'redeploy cache']);
    expect(hasSettled(node(), appName, instructions[0], COMPONENTS, mark), 'the redeploy counted as done with db left').to.equal(false);
    expect(await becameOf(before_)).to.deep.equal({ web: DATA, db: SAME, cache: CONTAINER });

    const between = await note();
    await pushTestApp(imageOf('db'), 'v1', imageOf('db'));
    mark = node().getLastEventId();
    await waitFor(() => operationsOn(node(), appName, mark).length > 0, { timeout: 300000, interval: 500, label: 'db replaced once its image could be had' });
    await allRunning();
    await did(['redeploy db'], mark);
    expect(await becameOf(between)).to.deep.equal({ web: SAME, db: CONTAINER, cache: SAME });
    expect(operationsOn(node(), appName, mark)).to.deep.equal(['redeploy db']);
    await nothingMore();
  });

  it('does not repeat a redeploy FluxOS died in the middle of', async function () {
    this.timeout(900000);
    await allRunning();
    const before_ = await note();
    let mark = node().getLastEventId();
    await node().holdCheckpoint(AFTER_TEARDOWN, appName);
    const { res } = await instruct(node(), appOwnerKey(), appName, 'redeploy');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await node().waitForEvent('checkpoint:held', (d) => d.name === AFTER_TEARDOWN && d.key === appName, 240000, { afterId: mark });
    await crashFluxos(node().container, { hold: true });
    mark = node().getLastEventId();
    await releaseFluxos(node().container);
    await allRunning();
    expect(await becameOf(before_)).to.deep.equal(all(CONTAINER));
    await waitFor(async () => (await node().getTestState('orchestrator')).completeStreams.includes('appinstructions'), {
      timeout: 240000, interval: 2000, label: 'the node holding every instruction again',
    });
    await nothingMore();
    expect(operationsOn(node(), appName, mark), 'the redeploy was carried out again').to.deep.equal([]);
  });

  it('a remove, whatever was signed after it, is all the node does', async function () {
    this.timeout(600000);
    await allRunning();
    const mark = node().getLastEventId();
    const instructions = await giveTogether(node(), appOwnerKey(), appName, [['remove'], ['redeploy'], ['reinstall', web], ['bounce', db]]);
    await settled(instructions, mark);
    await node().waitForEvent('app:removed', (d) => d.name === appName, 240000, { afterId: mark });
    expect(new Set(operationsOn(node(), appName, mark))).to.deep.equal(new Set(['remove app']));
  });
});
