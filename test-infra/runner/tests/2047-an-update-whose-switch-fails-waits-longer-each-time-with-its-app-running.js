// weight: heavy
/*
 * An update whose switch fails is tried again after 1, 2, 4, 8 ... blocks, and its app runs
 * between the tries: each switch takes the app's components down, so one that is not going
 * to work is not tried back to back. It is applied once it can be, and a newer update does
 * not wait for it.
 *
 * One holder. Its mongod refuses the write that makes the app's row the new specification,
 * which the switch does with the components down. The reconciler brings the app back from
 * the row as it was.
 */
import {
  describe, it, before, after,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { failCommands } from '../framework/mongo-control.js';
import { mineAsAsked } from '../framework/fleet-chain.js';
import {
  rolloutComponent, installForRollout, markEvents, appEvents, installedHash, untilUpdated, updateWaitsFor,
} from '../framework/update-rollout.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDER = 1;
const SWITCHED_MS = 240000;
const BACK_MS = 120000;

describe('an update whose switch fails', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eswitchfails${Date.now()}`;
  let app;
  let release;

  const refuseRowWrites = async () => {
    release = await failCommands(HOLDER + 1, 'localzelapps', 'zelappsinformation', { commands: ['update'] });
  };
  const acceptRowWrites = async () => {
    const refused = await release();
    release = null;
    return refused;
  };
  const updateTo = (from, tag) => buildSeedableUpdate(from, (spec) => { spec.compose[0] = rolloutComponent(appName, tag); });

  // Delivers an update and takes it through `failures` failed switches, the app back up after
  // each before another block is mined.
  async function failSwitches(updated, failures) {
    const client = env.clients[HOLDER];
    const mark = markEvents(env, [HOLDER]);
    const ofUpdate = (name) => (e) => e.id > mark[HOLDER] && e.event === name
      && e.data?.name === appName && e.data?.hash === updated.hash;
    const failed = () => client.getEventBuffer().filter((e) => ofUpdate('update:retry')(e) && e.data.kind === 'failed');
    const switches = () => client.getEventBuffer().filter(ofUpdate('update:switching'));
    await deliverApp(env, updated, [HOLDER]);
    for (let n = 1; n <= failures; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      await mineAsAsked(env, () => failed().length >= n, {
        waitingFor: () => updateWaitsFor(env, HOLDER, appName, mark), label: `switch ${n} fails`,
      });
      // The reconciler puts the app back once the switch lets it go, which can be before the
      // switch publishes its failure, and never before the switch begins.
      // eslint-disable-next-line no-await-in-loop
      await client.waitForEvent('reconciler:actuated', (d) => d.identifier === `web_${appName}` && d.action === 'started', BACK_MS,
        { afterId: switches()[n - 1].id });
    }
    // Each failure ends a switch of its own that took the component down: switchNow publishes
    // update:switching, then update:switched with its outcome, then the failure. A block may
    // arrive while a switch runs, so they are paired by order, not by height.
    const steps = client.getEventBuffer()
      .filter((e) => ofUpdate('update:switching')(e) || ofUpdate('update:switched')(e) || (ofUpdate('update:retry')(e) && e.data.kind === 'failed'))
      .map((e) => (e.event === 'update:switched' ? `switched:${e.data.outcome}` : e.event.split(':')[1]));
    expect(steps, 'fixture: each failure ends a switch that took the component down')
      .to.deep.equal(Array(failures).fill(['switching', 'switched:switched', 'retry']).flat());
    return failed().map((e) => e.data);
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    app = await installForRollout(env, {
      appName, holders: [HOLDER], compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2', 'v3', 'v4'],
    });
  });

  after(async function () {
    this.timeout(60000);
    await release?.().catch(() => {});
    await env?.teardown();
  });

  it('waits longer before each next one, the app running meanwhile, and is applied once it can be', async function () {
    this.timeout(1800000);
    const updated = await updateTo(app, 'v2');
    await refuseRowWrites();

    const failed = await failSwitches(updated, 4);
    expect(failed.map(({ height, retryAt }) => retryAt - height), 'blocks waited after each').to.deep.equal([1, 2, 4, 8]);
    expect(await installedHash(HOLDER, appName), 'the installed version').to.equal(app.hash);

    expect(await acceptRowWrites(), 'fixture: the writes mongod refused').to.be.at.least(4);
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: SWITCHED_MS,
    });
    app = updated;
  });

  it('holds up no newer update', async function () {
    this.timeout(1800000);
    const bad = await updateTo(app, 'v3');
    await refuseRowWrites();
    const failed = await failSwitches(bad, 5);
    const { retryAt } = failed[failed.length - 1];
    await acceptRowWrites();

    const mark = markEvents(env, [HOLDER]);
    const newer = await updateTo(bad, 'v4');
    await deliverApp(env, newer, [HOLDER]);
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: newer.hash, withinMs: SWITCHED_MS,
    });

    const switches = appEvents(env, HOLDER, 'update:switching', appName, mark);
    expect(switches.map(({ hash }) => hash), 'what it switched to').to.deep.equal([newer.hash]);
    expect(switches[0].height, 'switched before the failed update\'s next try was due').to.be.below(retryAt);
  });
});
