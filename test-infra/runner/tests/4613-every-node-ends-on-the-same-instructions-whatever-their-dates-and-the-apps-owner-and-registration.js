/*
 * Every node ends on the same instructions for an app. A node refuses an instruction
 * dated more than five minutes ahead of its clock, and takes one dated within that. Two
 * instructions dated the same millisecond resolve the same way on every node, to the one
 * with the greater signature. A transfer of the app to another owner clears the old
 * owner's instructions and keeps the flux team's; the old owner is refused from then on and
 * the new one accepted. An instruction holds only for the registration it names: once the
 * app's term ends and its name is registered again, nothing recorded under the first
 * registration applies to the second, and an instruction naming the first is refused.
 *
 * The second app has a 24-block term so that it expires within the suite; the spawner
 * leaves an app that short alone, and it runs nowhere.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import {
  bootAndPeer, installedInstanceIndices, waitForInstanceCount,
} from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { isAppContainerRunning } from '../framework/container.js';
import { dbClient } from '../framework/db-client.js';
import { appOwnerKey, fluxTeamKey, otherOwnerKeys } from '../framework/keys.js';
import { sessionGrantsConfig, startSessionLog } from '../framework/session-grants.js';
import { startTicker } from '../framework/daemon-control.js';
import {
  instruct, newestHeld, postInstruction, readInstructions, signedInstruction,
} from '../framework/app-instructions.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';

// Never post to index 0 (every backward arc wraps onto it).
const A = 1;
const B = 2;
const INSTANCES = 2;
const MINUTE_MS = 60 * 1000;
// Past a 24-block term, and two expiry passes, at the ticker's block every 5 s.
const EXPIRY_WAIT_MS = (24 + 16) * 5000 * 2;

describe('every node ends on the same instructions', function () {
  let env;
  let app;
  let holders;
  const grants = sessionGrantsConfig();
  const appName = `e2eorder${Date.now()}`;
  const shortName = `e2eterm${Date.now()}`;
  const newOwner = otherOwnerKeys()[0];
  dumpLogsOnFailure(() => env);

  const recorded = (line) => (d) => d?.line === line;
  const answerOf = async (index, name = appName) => (await readInstructions(env.clients[index], name)).data?.data;
  const running = (index) => isAppContainerRunning(env.clients[index].container, appName);

  const sign = (key, change, { name = appName, ...options } = {}) => signedInstruction(env.clients[A], key, name, change, options);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 4, configOverrides: grants });
    await bootAndPeer(env);
    await startSessionLog(env.clients, grants);
    // The chain goes on making blocks, as it does on the network.
    await startTicker();
    app = await buildSeedableApp({ name: appName, env, instances: INSTANCES });
    await deliverToFleet(env, app);
    await waitForInstanceCount(env, appName, INSTANCES, { timeout: 300000 });
    holders = await installedInstanceIndices(env, appName);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('refuses an instruction dated more than five minutes ahead of the node, and takes one within', async function () {
    this.timeout(120000);
    const { nodeTime } = await answerOf(A);
    const marks = env.clients.map((c) => c.getLastEventId());
    const tooLate = await sign(appOwnerKey(), 'stopped', { date: nodeTime + 6 * MINUTE_MS });
    const refused = await postInstruction(env.clients[A], tooLate);
    expect(refused.status, JSON.stringify(refused.data)).to.equal(400);
    await assertNoEvent(env.clients[B], 'apps:instructionRecorded', recorded(tooLate.line), 5000, { afterId: marks[B] });
    // The canary: the same change dated within the bound is taken, by every node.
    const within = await sign(appOwnerKey(), 'running', { date: nodeTime + 4 * MINUTE_MS });
    const taken = await postInstruction(env.clients[A], within);
    expect(taken.status, JSON.stringify(taken.data)).to.equal(200);
    await Promise.all(env.clients.map((c, index) => c.waitForEvent('apps:instructionRecorded', recorded(within.line), 60000, { afterId: marks[index] })));
  });

  it('resolves two instructions dated the same millisecond the same way on every node', async function () {
    this.timeout(120000);
    const answer = await answerOf(A);
    const date = Math.max(answer.nodeTime, (newestHeld(answer) ?? 0) + 1);
    const stop = await sign(appOwnerKey(), 'stopped', { date });
    const start = await sign(fluxTeamKey(), 'running', { date });
    const winner = stop.sig > start.sig ? stop : start;
    const marks = env.clients.map((c) => c.getLastEventId());
    // Posted at once to two nodes, so each reaches the others in a different order.
    const [toA, toB] = await Promise.all([postInstruction(env.clients[A], stop), postInstruction(env.clients[B], start)]);
    expect([toA.status, toB.status]).to.deep.equal([200, 200]);
    await Promise.all(env.clients.map((c, index) => c.waitForEvent('apps:instructionRecorded', recorded(winner.line), 60000, { afterId: marks[index] })));
    await waitFor(async () => {
      const lines = await Promise.all(env.clients.map(async (_, index) => (await answerOf(index)).app.runState?.line));
      return lines.every((line) => line === winner.line);
    }, { timeout: 60000, interval: 2000, label: 'every node holds the instruction with the greater signature' });
  });

  it('clears the old owner\'s instructions on a transfer and keeps the flux team\'s', async function () {
    this.timeout(300000);
    const marks = env.clients.map((c) => c.getLastEventId());
    const ownerStop = await sign(appOwnerKey(), 'stopped');
    expect((await postInstruction(env.clients[A], ownerStop)).status).to.equal(200);
    const teamBounce = await sign(fluxTeamKey(), 'bounce');
    expect((await postInstruction(env.clients[A], teamBounce)).status).to.equal(200);
    await Promise.all(env.clients.map((c, index) => c.waitForEvent('apps:instructionRecorded', recorded(teamBounce.line), 60000, { afterId: marks[index] })));

    const transferred = await buildSeedableUpdate(app, (spec) => { spec.owner = newOwner.zelid; });
    await deliverToFleet(env, transferred);
    await waitFor(async () => (await Promise.all(env.clients.map((_, index) => answerOf(index))))
      .every((answer) => answer.app.runState === undefined && answer.app.bounce?.line === teamBounce.line), {
      timeout: 120000, interval: 2000, label: 'every node cleared the old owner\'s stop and kept the team\'s bounce',
    });
  });

  it('refuses the old owner after a transfer and takes the new owner', async function () {
    this.timeout(120000);
    const { res: old } = await instruct(env.clients[A], appOwnerKey(), appName, 'stopped');
    expect(old.status, JSON.stringify(old.data)).to.equal(400);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed, res } = await instruct(env.clients[A], newOwner, appName, 'stopped');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await Promise.all(env.clients.map((c, index) => c.waitForEvent('apps:instructionRecorded', recorded(signed.line), 60000, { afterId: marks[index] })));
    await waitFor(async () => (await Promise.all(holders.map(running))).every((r) => !r), {
      timeout: 120000, interval: 2000, label: 'every holder stopped the app on the new owner\'s stop',
    });
  });

  it('applies nothing recorded under an app\'s first registration to its name registered again', async function () {
    this.timeout(EXPIRY_WAIT_MS + 600000);
    const first = await buildSeedableApp({ name: shortName, env, instances: 1, expire: 24 });
    await deliverToFleet(env, first);
    const firstAnswer = await answerOf(A, shortName);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed: firstStop, res } = await instruct(env.clients[A], appOwnerKey(), shortName, 'stopped');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await Promise.all(env.clients.map((c, index) => c.waitForEvent('apps:instructionRecorded', recorded(firstStop.line), 60000, { afterId: marks[index] })));

    await waitFor(async () => (await Promise.all(env.clients.map((_, index) => dbClient(index + 1).globalAppSpec(shortName))))
      .every((row) => !row), { timeout: EXPIRY_WAIT_MS, interval: 5000, label: `${shortName} expired on every node` });

    const second = await buildSeedableApp({ name: shortName, env, instances: 1 });
    await deliverToFleet(env, second);
    await waitForInstanceCount(env, shortName, 1, { timeout: 300000 });
    const [holder] = await installedInstanceIndices(env, shortName);
    const secondAnswer = await answerOf(A, shortName);
    expect(secondAnswer.registration, 'the name was registered again under the same registration').to.not.equal(firstAnswer.registration);
    await waitFor(async () => (await Promise.all(env.clients.map((_, index) => answerOf(index, shortName))))
      .every((answer) => answer.app.runState === undefined), { timeout: 60000, interval: 2000, label: 'no node holds the first registration\'s stop' });
    await waitFor(() => isAppContainerRunning(env.clients[holder].container, shortName), {
      timeout: 120000, interval: 2000, label: 'the second registration\'s copy runs, the first registration\'s stop not held against it',
    });

    const stale = await sign(appOwnerKey(), 'stopped', { name: shortName, registration: firstAnswer.registration });
    const refused = await postInstruction(env.clients[A], stale);
    expect(refused.status, JSON.stringify(refused.data)).to.equal(400);
  });
});
