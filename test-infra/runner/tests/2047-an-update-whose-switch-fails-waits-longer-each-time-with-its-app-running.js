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
import { getAppContainerId, isAppContainerRunning } from '../framework/container.js';
import { mineAsAsked } from '../framework/fleet-chain.js';
import {
  rolloutComponent, installForRollout, markEvents, appEvents, installedHash, untilUpdated, updateWaitsFor,
} from '../framework/update-rollout.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDER = 1;
const SWITCHED_MS = 240000;
const BACK_MS = 120000;

describe('an update whose switch fails', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eswitchfails${Date.now()}`;
  const node = () => env.clients[HOLDER].container;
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
    const mark = markEvents(env, [HOLDER]);
    const failed = () => appEvents(env, HOLDER, 'update:retry', appName, mark).filter((d) => d.kind === 'failed' && d.hash === updated.hash);
    const started = await getAppContainerId(node(), appName, 'web');
    await deliverApp(env, updated, [HOLDER]);
    const containers = new Set([started]);
    for (let n = 1; n <= failures; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      await mineAsAsked(env, () => failed().length >= n, {
        waitingFor: () => updateWaitsFor(env, HOLDER, appName, mark), label: `switch ${n} fails`,
      });
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => isAppContainerRunning(node(), appName), { timeout: BACK_MS, interval: 1000, label: `the app runs again after switch ${n} failed` });
      // eslint-disable-next-line no-await-in-loop
      containers.add(await getAppContainerId(node(), appName, 'web'));
    }
    expect(containers.size, 'fixture: each failed switch took the component down').to.equal(failures + 1);
    expect(appEvents(env, HOLDER, 'update:switching', appName, mark), 'switches tried').to.have.length(failures);
    return failed();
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
