/*
 * The nodes holding an app take turns at a redeploy or reinstall instruction, in the
 * order of their addresses: the first goes at once, and each other goes once the node
 * before it reports the instruction done, or once its deadline (its place times
 * fluxapps.instructionTurnDeadlineMs past the instruction's date) has passed.
 *
 * The app is pinned to A, B and C. The deadline is set well above a soft redeploy's run
 * here, so the first case is decided by the reports alone; in the second the first node's
 * reinstall is held before it creates its containers, so it stays listed and never
 * reports, and the next node is left with its deadline.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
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

// Never index 0 (every backward arc wraps onto it).
const HOLDERS = [1, 2, 3];
const DEADLINE_MS = 4 * 60 * 1000;
const BEFORE_CONTAINERS = 'install:beforeContainers';

const subnet = getSubnetConfig();
const dateOf = (signed) => Number(/ date=(\d+)/.exec(signed.line)[1]);

describe('the holders take turns at a redeploy or reinstall', function () {
  let env;
  let order;
  let held = null;
  let redeployed;
  const grants = sessionGrantsConfig();
  const appName = `e2eturn${Date.now()}`;
  dumpLogsOnFailure(() => env);

  const address = (index) => `${env.clients[index].ip}:${env.clients[index].port}`;
  const carriedOut = (kind, date) => (d) => d.app === appName && d.kind === kind && d.date === date && d.done === 'carried out';

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this, nodes: 5, configOverrides: { ...grants, fluxapps: { instructionTurnDeadlineMs: DEADLINE_MS } },
    });
    await bootAndPeer(env);
    await startSessionLog(env.clients, grants);
    // The chain goes on making blocks, as it does on the network.
    await startTicker();
    const app = await buildSeedableApp({
      name: appName, env, instances: 3, nodes: HOLDERS.map((index) => `${subnet.nodeIp(index + 1)}:16127`),
    });
    await deliverToFleet(env, app);
    await waitFor(async () => (await Promise.all(HOLDERS.map((index) => isAppContainerRunning(env.clients[index].container, appName)))).every(Boolean), {
      timeout: 300000, interval: 3000, label: 'every holder runs the app',
    });
    order = [...HOLDERS].sort((a, b) => (address(a) < address(b) ? -1 : 1));
  });

  after(async function () {
    this.timeout(30000);
    if (env && held !== null) await env.clients[held].releaseCheckpoint(BEFORE_CONTAINERS, appName).catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('redeploys on one node at a time, each after the node before it reports it done', async function () {
    this.timeout(900000);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed, res } = await instruct(env.clients[order[1]], appOwnerKey(), appName, 'redeploy');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    const date = dateOf(signed);
    redeployed = date;
    const finished = {};
    await Promise.all(order.map((index) => env.clients[index].waitForEvent('apps:instructionApplied', carriedOut('redeploy', date), 800000, { afterId: marks[index] })
      .then(() => { finished[index] = Date.now(); })));
    expect(finished[order[1]], 'the second node finished before the first').to.be.above(finished[order[0]]);
    expect(finished[order[2]], 'the third node finished before the second').to.be.above(finished[order[1]]);
    const after = order.map((index) => `${finished[index] - date} ms`).join(', ');
    order.slice(1).forEach((index, before) => {
      expect(finished[index], `a later node waited out its deadline rather than the report before it (finished ${after} after the instruction)`)
        .to.be.below(date + (before + 1) * DEADLINE_MS);
    });
    const waited = (index) => env.clients[index].getEventBuffer().some((e) => e.id > marks[index]
      && e.event === 'apps:instructionWaiting' && e.data.app === appName && e.data.date === date);
    expect(waited(order[0]), 'the first node waited for a turn').to.equal(false);
    expect(waited(order[1]) && waited(order[2]), 'a later node did not wait for its turn').to.equal(true);
  });

  it('goes ahead at its deadline when the node before it never reports', async function () {
    this.timeout(900000);
    [held] = order;
    await env.clients[held].holdCheckpoint(BEFORE_CONTAINERS, appName);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed, res } = await instruct(env.clients[order[1]], appOwnerKey(), appName, 'reinstall');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    const date = dateOf(signed);
    await env.clients[held].waitForEvent('checkpoint:held', (d) => d.name === BEFORE_CONTAINERS && d.key === appName, 240000, { afterId: marks[held] });
    const waiting = await env.clients[order[1]].waitForEvent('apps:instructionWaiting', (d) => d.app === appName && d.date === date, 120000, { afterId: marks[order[1]] });
    expect(waiting.data?.until ?? waiting.until, 'the second node\'s deadline').to.equal(date + DEADLINE_MS);
    const third = await env.clients[order[2]].waitForEvent('apps:instructionWaiting', (d) => d.app === appName && d.date === date, 120000, { afterId: marks[order[2]] });
    expect(third.data?.until ?? third.until, 'the third node\'s deadline').to.equal(date + 2 * DEADLINE_MS);
    await env.clients[order[1]].waitForEvent('apps:instructionApplied', carriedOut('reinstall', date), DEADLINE_MS + 300000, { afterId: marks[order[1]] });
    expect(Date.now(), 'the second node went before its deadline').to.be.at.least(date + DEADLINE_MS);
    await assertNoEvent(env.clients[held], 'apps:instructionApplied', carriedOut('reinstall', date), 1000, { afterId: marks[held] });
    // Every holder ran a pass over the app for the reinstall; none took up the redeploy
    // it had carried out already.
    const redeployAgain = (index) => env.clients[index].getEventBuffer().some((e) => e.id > marks[index]
      && (e.event === 'apps:instructionApplied' || e.event === 'apps:instructionWaiting')
      && e.data.app === appName && e.data.kind === 'redeploy' && e.data.date === redeployed);
    order.forEach((index) => expect(redeployAgain(index), `node ${index} took up the redeploy it had carried out`).to.equal(false));
  });
});
