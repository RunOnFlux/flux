// weight: heavy
/*
 * The nodes holding an app carry out a reinstall instruction in their groups' turns, and a holder
 * stuck down in the middle of its own holds the others back for no longer than its turn: they go in
 * theirs while it is still down, and it finishes once it can, reinstalled once.
 *
 * Three holders of a one-component app make three groups of one by the product's rule, which the
 * suite reads from the same rule; a turn is 45 s and three groups take 135 s a cycle. One holder's
 * install is held before it creates its container, so it stays down, listed and unfinished until it
 * is released. It has settled the instruction by then: the copy it was for is gone.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { isAppContainerRunning } from '../framework/container.js';
import { appOwnerKey } from '../framework/keys.js';
import { sessionGrantsConfig, startSessionLog } from '../framework/session-grants.js';
import { startTicker } from '../framework/daemon-control.js';
import { hasSettled, instruct, operationsOn } from '../framework/app-instructions.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import {
  appTurnsConfig, turnTimingOf, groupsOf, groupSchedule,
} from '../framework/group-turns.js';

// Never index 0 (every backward arc wraps onto it).
const HOLDERS = [1, 2, 3];
const [STUCK, ...OTHERS] = HOLDERS;
const BEFORE_CONTAINERS = 'install:beforeContainers';
const TURNS = appTurnsConfig({ quietMs: 15000 });
const TIMING = turnTimingOf(1, TURNS.fluxapps.appTurns);

const subnet = getSubnetConfig();
const dateOf = (signed) => Number(/ date=(\d+)/.exec(signed.line)[1]);

describe('the holders take turns at a redeploy or reinstall', function () {
  let env;
  let groups;
  let marks;
  let instruction;
  const grants = sessionGrantsConfig();
  const appName = `e2eturn${Date.now()}`;
  dumpLogsOnFailure(() => env);

  const running = (index) => isAppContainerRunning(env.clients[index].container, appName);
  const settled = (index) => hasSettled(env.clients[index], appName, instruction, [], marks[index]);
  const turnsOf = (index) => env.clients[index].getEventBuffer()
    .filter((e) => e.id > marks[index] && e.event === 'apps:instructionTurn' && e.data.app === appName && e.data.go).map((e) => e.data);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this, nodes: 5, configOverrides: { ...grants, fluxapps: { ...TURNS.fluxapps, ...PRODUCTION_LOCATION_EXPIRIES } },
    });
    await bootAndPeer(env);
    await startSessionLog(env.clients, grants);
    // The chain goes on making blocks, as it does on the network.
    await startTicker();
    const app = await buildSeedableApp({
      name: appName, env, instances: HOLDERS.length, nodes: HOLDERS.map((index) => `${subnet.nodeIp(index + 1)}:16127`),
    });
    await deliverToFleet(env, app);
    await waitFor(async () => (await Promise.all(HOLDERS.map(running))).every(Boolean), {
      timeout: 300000, interval: 3000, label: 'every holder runs the app',
    });
    groups = groupsOf(env, appName, HOLDERS, { instances: HOLDERS.length, sharePercent: TURNS.fluxapps.appTurns.sharePercent });
    expect(groups.count, 'fixture: a group of its own for each holder').to.equal(HOLDERS.length);
  });

  afterEach(async function () {
    if (this.currentTest.state === 'failed') await env?.clients[STUCK].releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('reinstalls on every other holder in its own turn while one is stuck down in the middle of its', async function () {
    this.timeout(1200000);
    await env.clients[STUCK].holdCheckpoint(BEFORE_CONTAINERS, appName);
    marks = env.clients.map((client) => client.getLastEventId());
    const { signed, res } = await instruct(env.clients[OTHERS[0]], appOwnerKey(), appName, 'reinstall');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    instruction = { change: 'reinstall', component: null, date: dateOf(signed) };
    const cycles = (n) => n * groups.count * TIMING.turnMs + 240000;
    await env.clients[STUCK].waitForEvent('checkpoint:held', (d) => d.name === BEFORE_CONTAINERS && d.key === appName, cycles(1), { afterId: marks[STUCK] });
    await waitFor(() => OTHERS.every(settled), { timeout: cycles(2), interval: 500, label: 'the other holders reinstalled' });
    expect(await running(STUCK), 'fixture: the stuck holder came up before the others went').to.equal(false);
    HOLDERS.forEach((index) => {
      const turns = turnsOf(index);
      expect(turns, `holder ${index} went down in more than one turn`).to.have.length(1);
      const turn = groupSchedule.turnAt(turns[0].at, groups.count, TIMING);
      expect([turn.group, turn.part], `holder ${index}'s turn`).to.deep.equal([groups.groupOf[index], 'open']);
    });
  });

  it('finishes the stuck holder\'s reinstall once it can, and reinstalls nothing again', async function () {
    this.timeout(600000);
    await env.clients[STUCK].releaseCheckpoint(BEFORE_CONTAINERS, appName);
    await waitFor(async () => (await Promise.all(HOLDERS.map(running))).every(Boolean), {
      timeout: 240000, interval: 2000, label: 'every holder runs the app',
    });
    // The canary that every holder looked at the app's instructions again: it took the newer run state.
    const before_ = env.clients.map((client) => client.getLastEventId());
    const { signed, res } = await instruct(env.clients[OTHERS[0]], appOwnerKey(), appName, 'running');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await Promise.all(HOLDERS.map((index) => env.clients[index].waitForEvent(
      'apps:instructionApplied', (d) => d.app === appName && d.kind === 'runState' && d.date === dateOf(signed), 120000, { afterId: before_[index] },
    )));
    await waitFor(() => HOLDERS.every((index) => operationsOn(env.clients[index], appName, marks[index]).length > 0), {
      timeout: 60000, interval: 500, label: 'each reinstall told of',
    });
    HOLDERS.forEach((index) => expect(operationsOn(env.clients[index], appName, marks[index]), `holder ${index}`).to.deep.equal(['reinstall app']));
  });
});
