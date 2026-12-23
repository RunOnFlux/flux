// weight: heavy
/*
 * On an app with several holders, what takes a holder down for as long as a container takes to
 * replace waits for its group's turn, and all of it goes in one turn: an app's redeploy and one
 * component's reinstall are one time down. A bounce given meanwhile acts at once on every holder
 * whose turn has not come. A holder that was away when the instructions were given carries out all
 * it missed the same way.
 *
 * Three holders of an app of two components, web and db, make three groups of one by the product's
 * rule, which the suite reads from the same rule. A turn is 30 s a component and a 15 s quiet part,
 * 75 s; three groups take 225 s a cycle. The instructions reach every holder while its passes over
 * the app are held (giveTogether on one, gossip to the rest), and the passes go on together at the
 * start of a turn: its group's holder goes then, and the other two are waiting.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  crashFluxos, execInContainer, getAppContainerId, releaseFluxos,
} from '../framework/container.js';
import { appOwnerKey } from '../framework/keys.js';
import { sessionGrantsConfig, startSessionLog } from '../framework/session-grants.js';
import { startTicker } from '../framework/daemon-control.js';
import { hasSettled, instruct, operationsOn } from '../framework/app-instructions.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import {
  APP_NEIGHBOURS_RELEASE, appTurnsConfig, turnTimingOf, groupsOf, groupSchedule,
} from '../framework/group-turns.js';

const HOLDERS = [1, 2, 3];
const COMPONENTS = ['web', 'db'];
const BEFORE_PASS = 'instructions:beforePass';
const TURNS = appTurnsConfig({ quietMs: 15000 });
const TIMING = turnTimingOf(COMPONENTS.length, TURNS.fluxapps.appTurns);

const subnet = getSubnetConfig();
const dateOf = (signed) => Number(/ date=(\d+)/.exec(signed.line)[1]);

describe('several instructions for an app of two components on three holders', function () {
  let env;
  let groups;
  const { sessionRevocationsFromHeight } = sessionGrantsConfig();
  const appName = `e2eoneturn${Date.now()}`;
  dumpLogsOnFailure(() => env);

  const component = (name) => ({
    name,
    description: `${name} component`,
    repotag: `${REGISTRY_REPO_HOST}/e2e-pause:v1`,
    ports: [],
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts: [80],
    containerData: '/tmp',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });
  const running = async (index, name) => {
    const r = await execInContainer(env.clients[index].container, `docker inspect -f '{{.State.Running}}' flux${name}_${appName}`);
    return r.exitCode === 0 && r.output.trim() === 'true';
  };
  const allRunning = () => waitFor(async () => (await Promise.all(HOLDERS.flatMap((index) => COMPONENTS.map((name) => running(index, name))))).every(Boolean), {
    timeout: 300000, interval: 3000, label: 'every component runs on every holder',
  });
  const holds = (index, date, mark) => env.clients[index].getEventBuffer().some((e) => e.id > mark && e.event === 'apps:instructionRecorded'
    && e.data.app === appName && e.data.line.includes(` date=${date}`));
  const turnsOf = (index, mark) => env.clients[index].getEventBuffer()
    .filter((e) => e.id > mark && e.event === 'apps:instructionTurn' && e.data.app === appName && e.data.go).map((e) => e.data);

  // Gives instructions through one node and waits until each of `to` holds them all.
  async function giveTo(to, through, given, marks) {
    const instructions = [];
    for (const [change, options = {}] of given) {
      // eslint-disable-next-line no-await-in-loop
      const { signed, res } = await instruct(env.clients[through], appOwnerKey(), appName, change, options);
      expect(res.status, JSON.stringify(res.data)).to.equal(200);
      instructions.push({ change, component: options.component ?? null, date: dateOf(signed) });
    }
    await waitFor(() => to.every((index) => instructions.every(({ date }) => holds(index, date, marks[index]))), {
      timeout: 60000, interval: 250, label: `the instructions held by nodes ${to}`,
    });
    return instructions;
  }
  const settledOn = (index, instructions, mark) => instructions.every((each) => hasSettled(env.clients[index], appName, each, COMPONENTS, mark));

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      release: APP_NEIGHBOURS_RELEASE,
      configOverrides: { fluxapps: { ...TURNS.fluxapps, ...PRODUCTION_LOCATION_EXPIRIES }, sessionRevocationsFromHeight },
    });
    await bootAndPeer(env);
    await startSessionLog(env.clients, { sessionRevocationsFromHeight });
    await startTicker();
    const app = await buildSeedableApp({
      name: appName, env, instances: HOLDERS.length, compose: COMPONENTS.map(component), nodes: HOLDERS.map((index) => `${subnet.nodeIp(index + 1)}:16127`),
    });
    await deliverToFleet(env, app);
    await allRunning();
    groups = groupsOf(env, appName, HOLDERS, { instances: HOLDERS.length, sharePercent: TURNS.fluxapps.appTurns.sharePercent });
    expect(groups.count, 'fixture: a group of its own for each holder').to.equal(HOLDERS.length);
  });

  afterEach(async function () {
    await Promise.all((env?.clients ?? []).map((client) => client.releaseAllCheckpoints().catch(() => {})));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('bounces at once on the holders that wait, and replaces both components in one turn on each', async function () {
    this.timeout(1200000);
    const ids = Object.fromEntries(await Promise.all(HOLDERS.flatMap((index) => COMPONENTS
      .map(async (name) => [`${index}:${name}`, await getAppContainerId(env.clients[index].container, appName, name)]))));
    const marks = env.clients.map((client) => client.getLastEventId());
    await Promise.all(HOLDERS.map((index) => env.clients[index].holdCheckpoint(BEFORE_PASS, appName)));
    const instructions = await giveTo(HOLDERS, HOLDERS[0], [['redeploy'], ['reinstall', { component: 'web' }], ['bounce', { component: 'db' }]], marks);

    // The passes go on as a turn opens, so exactly one holder's turn is open.
    let first;
    await waitFor(() => {
      const turn = groupSchedule.turnAt(Date.now(), groups.count, TIMING);
      first = HOLDERS.find((index) => groups.groupOf[index] === turn.group);
      return Date.now() - turn.startsAt < 3000;
    }, { timeout: 2 * TIMING.turnMs, interval: 200, label: 'a turn opening' });
    await Promise.all(HOLDERS.map((index) => env.clients[index].releaseCheckpoint(BEFORE_PASS, appName)));

    const waiting = HOLDERS.filter((index) => index !== first);
    await waitFor(() => waiting.every((index) => operationsOn(env.clients[index], appName, marks[index]).includes('restart db')), {
      timeout: 30000, interval: 250, label: 'the bounce on the holders whose turn has not come',
    });
    waiting.forEach((index) => expect(turnsOf(index, marks[index]), `holder ${index} had gone down before its bounce`).to.deep.equal([]));

    await waitFor(() => HOLDERS.every((index) => settledOn(index, instructions, marks[index])), {
      timeout: 3 * groups.count * TIMING.turnMs, interval: 1000, label: 'everything settled on every holder',
    });
    await allRunning();
    expect(operationsOn(env.clients[first], appName, marks[first]), 'the holder whose turn was open').to.deep.equal(['reinstall web', 'redeploy db']);
    waiting.forEach((index) => expect(operationsOn(env.clients[index], appName, marks[index]), `holder ${index}`)
      .to.deep.equal(['restart db', 'reinstall web', 'redeploy db']));
    HOLDERS.forEach((index) => {
      const turns = turnsOf(index, marks[index]);
      expect(turns, `holder ${index} went down in more than one turn`).to.have.length(1);
      expect(groupSchedule.turnAt(turns[0].at, groups.count, TIMING).group, `holder ${index}'s turn`).to.equal(groups.groupOf[index]);
    });
    for (const index of HOLDERS) {
      for (const name of COMPONENTS) {
        // eslint-disable-next-line no-await-in-loop
        expect(await getAppContainerId(env.clients[index].container, appName, name), `${name} on holder ${index}`).to.not.equal(ids[`${index}:${name}`]);
      }
    }
  });

  it('a holder away when they were given ends with all of it settled, its components replaced once', async function () {
    this.timeout(1500000);
    const [through, , away] = HOLDERS;
    const present = HOLDERS.filter((index) => index !== away);
    const marks = env.clients.map((client) => client.getLastEventId());
    await crashFluxos(env.clients[away].container, { hold: true });
    const instructions = await giveTo(present, through, [['redeploy'], ['bounce'], ['reinstall', { component: 'db' }]], marks);
    await releaseFluxos(env.clients[away].container);
    await waitFor(() => settledOn(away, instructions, marks[away]), {
      timeout: 600000 + 3 * groups.count * TIMING.turnMs, interval: 1000, label: 'everything settled on the holder that was away',
    });
    await allRunning();
    const replaced = operationsOn(env.clients[away], appName, marks[away]).filter((what) => !what.startsWith('restart'));
    expect(replaced, 'what the returning holder replaced').to.deep.equal(['redeploy web', 'reinstall db']);
    expect(turnsOf(away, marks[away]), 'the returning holder went down in more than one turn').to.have.length(1);
  });
});
