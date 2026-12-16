// weight: heavy
/*
 * Once the network's floor is the release that brings app neighbours, the holders of an app carry
 * out an owner's redeploy in the same group turns an update takes: each in its own group's turn,
 * never more holders down at once than one group.
 *
 * The fleet is that network (`release`), with the session log started so owners' instructions are
 * taken. Three holders of a one-component app make three groups of one by the product's rule, unless
 * two collaterals hash to one group, which the suite reads from the same rule. A turn is 45 s;
 * three groups take 135 s a cycle. Whether each holder runs the app is sampled every 500 ms from the
 * instruction to the last holder carrying it out.
 */
import { describe, it, before } from 'mocha';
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
import { instruct } from '../framework/app-instructions.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import {
  APP_NEIGHBOURS_RELEASE, appTurnsConfig, turnTimingOf, groupsOf, groupSchedule,
} from '../framework/group-turns.js';

const HOLDERS = [1, 2, 3];
const TURNS = appTurnsConfig({ quietMs: 15000 });
const TIMING = turnTimingOf(1, TURNS.fluxapps.appTurns);

const subnet = getSubnetConfig();
const dateOf = (signed) => Number(/ date=(\d+)/.exec(signed.line)[1]);

describe('a redeploy takes the same group turns as an update', function () {
  let env;
  let groups;
  const { sessionRevocationsFromHeight } = sessionGrantsConfig();
  const appName = `e2eredeployturns${Date.now()}`;
  dumpLogsOnFailure(() => env);

  let turnOf;
  let mostDown = 0;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      release: APP_NEIGHBOURS_RELEASE,
      configOverrides: { ...TURNS, sessionRevocationsFromHeight },
    });
    await bootAndPeer(env);
    await startSessionLog(env.clients, { sessionRevocationsFromHeight });
    await startTicker();
    const app = await buildSeedableApp({
      name: appName, env, instances: HOLDERS.length, nodes: HOLDERS.map((index) => `${subnet.nodeIp(index + 1)}:16127`),
    });
    await deliverToFleet(env, app);
    await waitFor(async () => (await Promise.all(HOLDERS.map((index) => isAppContainerRunning(env.clients[index].container, appName)))).every(Boolean), {
      timeout: 300000, interval: 3000, label: 'every holder runs the app',
    });
    groups = groupsOf(env, appName, HOLDERS, { instances: HOLDERS.length, sharePercent: TURNS.fluxapps.appTurns.sharePercent });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('carries the redeploy out on every holder within two cycles of turns', async function () {
    this.timeout(900000);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed, res } = await instruct(env.clients[HOLDERS[1]], appOwnerKey(), appName, 'redeploy');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    const date = dateOf(signed);
    const carriedOut = (index) => env.clients[index].getEventBuffer().some((e) => e.id > marks[index] && e.event === 'apps:instructionApplied'
      && e.data.app === appName && e.data.kind === 'redeploy' && e.data.date === date && e.data.done === 'carried out');
    await waitFor(async () => {
      const running = await Promise.all(HOLDERS.map((index) => isAppContainerRunning(env.clients[index].container, appName)));
      mostDown = Math.max(mostDown, running.filter((r) => !r).length);
      return HOLDERS.every(carriedOut);
    }, { timeout: 2 * groups.count * TIMING.turnMs + 240000, interval: 500, label: 'every holder carries the redeploy out' });
    turnOf = Object.fromEntries(HOLDERS.map((index) => [index, env.clients[index].getEventBuffer()
      .find((e) => e.id > marks[index] && e.event === 'apps:instructionTurn' && e.data.app === appName && e.data.date === date && e.data.go)?.data]));
    expect(HOLDERS.filter((index) => !turnOf[index]), 'holders that carried it out without a turn decision').to.deep.equal([]);
  });

  it('takes each holder down in its own group\'s turn', function () {
    HOLDERS.forEach((index) => {
      const turn = groupSchedule.turnAt(turnOf[index].at, groups.count, TIMING);
      expect(turn.group, `holder ${index} went in group ${turn.group}'s turn`).to.equal(groups.groupOf[index]);
      expect(turn.part, `holder ${index} went in the turn's ${turn.part} part`).to.equal('open');
    });
  });

  it('never has more holders down at once than one group', function () {
    expect(groups.largest, 'the fixture has a group smaller than the fleet').to.be.below(HOLDERS.length);
    expect(mostDown, `most holders down at once, groups ${JSON.stringify(groups.groupOf)}`).to.be.at.most(groups.largest);
  });
});
