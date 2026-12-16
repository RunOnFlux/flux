// weight: heavy
/*
 * Once the network's floor is the release that brings app neighbours, an update takes an
 * app's holders down one group at a time, each in its own group's turn, and every holder's
 * table ends holding every other holder up.
 *
 * The fleet is that network: every node reports appNeighboursFrom and the floor is raised to
 * it (`release`). Four holders of a one-component app make four groups of one by the product's
 * rule (10% of the instances, at least one), unless two holders' collaterals hash to the same
 * group, which the suite reads from the same rule: what may be down at once is the largest
 * group (the budget is 1). A turn is a 30 s slot and a 15 s quiet part, 45 s; four groups take
 * 3 min a cycle, so every holder has had its turn within two cycles of being ready. A holder is
 * down for an update only inside its switch, so how many are down at once is read from each
 * holder's switch windows (downWindows).
 *
 * Out of reach: a holder stuck down, a liar, and a holder whose sends fail are other suites'.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { waitFor } from '../framework/wait.js';
import {
  installForRollout, rolloutComponent, markEvents, appEvents, untilUpdated, downWindows, mostAtOnce,
} from '../framework/update-rollout.js';
import {
  APP_NEIGHBOURS_RELEASE, appTurnsConfig, turnTimingOf, groupsOf, groupSchedule,
} from '../framework/group-turns.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDERS = [1, 2, 3, 4];
const QUIET_MS = 15000;
const TURNS = appTurnsConfig({ quietMs: QUIET_MS });
const TIMING = turnTimingOf(1, TURNS.fluxapps.appTurns);

describe('an update takes one group of holders down at a time', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eturns${Date.now()}`;
  let app;
  let groups;
  let mark;
  let updated;
  let markedAt;
  let turnOf;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this, nodes: 5, release: APP_NEIGHBOURS_RELEASE, configOverrides: TURNS,
    });
    await bootAndPeer(env);
    app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2'],
    });
    groups = groupsOf(env, appName, HOLDERS, { instances: HOLDERS.length, sharePercent: TURNS.fluxapps.appTurns.sharePercent });
    // Precondition: every node runs as the release, and every holder has linked to its neighbours.
    const versions = await Promise.all(HOLDERS.map(async (i) => (await env.clients[i].get('/flux/version')).data));
    expect(versions, 'every holder reports the release').to.deep.equal(HOLDERS.map(() => APP_NEIGHBOURS_RELEASE.version));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('switches every holder to the update within two cycles of turns', async function () {
    this.timeout(900000);
    updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    mark = markEvents(env, HOLDERS);
    markedAt = Date.now();
    await deliverApp(env, updated, HOLDERS);
    await untilUpdated(env, {
      appName,
      holders: HOLDERS,
      hash: updated.hash,
      withinMs: 2 * groups.count * TIMING.turnMs + 180000,
    });
    turnOf = Object.fromEntries(HOLDERS.map((i) => [i, appEvents(env, i, 'update:turn', appName, mark).find((e) => e.hash === updated.hash && e.go)]));
    expect(HOLDERS.filter((i) => !turnOf[i]), 'holders that went without a turn decision').to.deep.equal([]);
  });

  it('never has more holders down at once than one group', function () {
    expect(groups.largest, 'the fixture has a group smaller than the fleet').to.be.below(HOLDERS.length);
    const windows = downWindows(env, HOLDERS, appName, { from: markedAt });
    expect([...new Set(windows.map((w) => w.holder))].sort(), 'canary: every holder switched').to.deep.equal(HOLDERS);
    expect(mostAtOnce(windows).most, `most holders down at once, groups ${JSON.stringify(groups.groupOf)}`).to.be.at.most(groups.largest);
  });

  it('takes each holder down in its own group\'s turn, in the turn\'s open part', function () {
    HOLDERS.forEach((i) => {
      const turn = groupSchedule.turnAt(turnOf[i].at, groups.count, TIMING);
      expect(turn.group, `holder ${i} went in group ${turn.group}'s turn`).to.equal(groups.groupOf[i]);
      expect(turn.part, `holder ${i} went in the turn's ${turn.part} part`).to.equal('open');
      const switched = appEvents(env, i, 'update:switching', appName, mark).find((e) => e.hash === updated.hash);
      expect(switched.at, `holder ${i} switched after its turn let it`).to.be.at.least(turnOf[i].at);
    });
  });

  it('leaves every holder\'s table holding every other holder up', async function () {
    this.timeout(120000);
    const collaterals = HOLDERS.map((i) => env.turnHolderOf(i + 1).collateral);
    await waitFor(async () => {
      const tables = await Promise.all(HOLDERS.map(async (i) => (await env.clients[i].getTestState('appNeighbours'))?.[appName] ?? []));
      return tables.every((entries) => collaterals.every((c) => entries.some((e) => e.holder === c && e.state === 'up')));
    }, { timeout: 60000, interval: 2000, label: 'every holder holds every holder up' });
  });
});
