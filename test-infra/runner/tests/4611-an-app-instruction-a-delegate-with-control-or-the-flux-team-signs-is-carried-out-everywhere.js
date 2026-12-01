/*
 * An app instruction may be signed by the app's owner, by a delegate whose delegation
 * from the owner includes `control`, or by the flux team. Every node verifies the signer
 * and carries the instruction out. A delegate is refused, and nothing is recorded, when
 * its delegation lacks `control`, names another app, has expired, was issued before the
 * session log started, or has been revoked. A revocation does not undo what was already
 * carried out, and a node that was away takes from its peers' instruction log only what
 * still verifies there: a delegate's instruction whose delegation is revoked by then is
 * not taken. A node that does not yet hold every session revocation answers a delegate's
 * instruction as not ready.
 *
 * The app is pinned to nodes 2 and 3. Node C (4) holds no copy of it and is down while the
 * delegate's stop goes out; it comes back after the revocation, first cut off from every
 * peer. C is one of the fleet's established nodes, which rebuild their registry with no
 * peer: cut off, it must, to judge an instruction for the app at all. A delegate's
 * bounce under a fresh delegation, posted while C is cut off, is what C must take from
 * the log.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { bootAndPeer, waitForRegistriesBuilt } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  crashFluxos, isAppContainerRunning, isolateNode, releaseFluxos,
} from '../framework/container.js';
import { appOwnerKey, fluxTeamKey, otherOwnerKeys } from '../framework/keys.js';
import {
  postRevocation, sessionFor, sessionGrantsConfig, startSessionLog,
} from '../framework/session-grants.js';
import { startTicker } from '../framework/daemon-control.js';
import {
  instruct, postInstruction, readInstructions, signedInstruction,
} from '../framework/app-instructions.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';
import { getSubnetConfig } from '../framework/subnet-config.js';

// Never post to index 0 (every backward arc wraps onto it).
const POSTED_TO = 1;
const HOLDERS = [2, 3];
const C = 4;
const HOUR_MS = 60 * 60 * 1000;
// Before the session log starts in this suite, whose blocks are dated by the clock.
const SUITE_START = Date.now();

const messageOf = (res) => res.data?.data?.message ?? res.data?.data;

describe('an instruction signed by a delegate or the flux team', function () {
  let env;
  const holders = HOLDERS;
  let isolated = false;
  let control;
  let delegateStop;
  let freshBounce;
  const grants = sessionGrantsConfig();
  const appName = `e2edeleg${Date.now()}`;
  const owner = sessionFor(appOwnerKey());
  const delegateKey = otherOwnerKeys()[1];
  dumpLogsOnFailure(() => env);

  const recorded = (line) => (d) => d?.line === line;
  const held = async (index) => (await readInstructions(env.clients[index], appName)).data?.data?.app ?? {};
  const runStateLine = async (index) => (await held(index)).runState?.line;
  const running = (index) => isAppContainerRunning(env.clients[index].container, appName);
  const up = () => env.clients.map((_, index) => index).filter((index) => index !== C);

  // A delegate's instruction refused at the node it is posted to, and recorded nowhere.
  async function refusedEverywhere(credential, change) {
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed, res } = await instruct(env.clients[POSTED_TO], delegateKey, appName, change, { delegation: credential });
    expect(res.status, JSON.stringify(res.data)).to.equal(400);
    await Promise.all(up().map((index) => assertNoEvent(env.clients[index], 'apps:instructionRecorded', recorded(signed.line), 5000, { afterId: marks[index] })));
    expect(await runStateLine(POSTED_TO), 'a refused instruction replaced the delegate\'s stop').to.equal(delegateStop.line);
    return res;
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this, nodes: 5, syncedNodes: [C], configOverrides: grants,
    });
    await bootAndPeer(env);
    await startSessionLog(env.clients, grants);
    // The chain goes on making blocks, as it does on the network.
    await startTicker();
    const app = await buildSeedableApp({
      name: appName, env, instances: HOLDERS.length, nodes: HOLDERS.map((index) => `${getSubnetConfig().nodeIp(index + 1)}:16127`),
    });
    await deliverToFleet(env, app);
    await waitFor(async () => (await Promise.all(holders.map(running))).every(Boolean), {
      timeout: 240000, interval: 3000, label: 'every holder runs the app',
    });
    control = owner.delegation({ to: delegateKey.zelid, app: appName, scopes: ['control'] });
  });

  after(async function () {
    this.timeout(60000);
    if (isolated) await isolateNode(env, C, { heal: true });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('carries out on every node up a stop a delegate with control signs, its delegation attached', async function () {
    this.timeout(240000);
    await crashFluxos(env.clients[C].container, { hold: true });
    const marks = env.clients.map((c) => c.getLastEventId());
    let res;
    ({ signed: delegateStop, res } = await instruct(env.clients[POSTED_TO], delegateKey, appName, 'stopped', { delegation: control.credential }));
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await Promise.all(up().map((index) => env.clients[index].waitForEvent(
      'apps:instructionRecorded', recorded(delegateStop.line), 60000, { afterId: marks[index] },
    )));
    await waitFor(async () => (await Promise.all(holders.map(running))).every((r) => !r), {
      timeout: 120000, interval: 2000, label: 'every holder stopped the app',
    });
  });

  it('refuses a delegate whose delegation does not include control', async function () {
    this.timeout(60000);
    await refusedEverywhere(owner.delegation({ to: delegateKey.zelid, app: appName, scopes: ['view'] }).credential, 'running');
  });

  it('refuses a delegate whose delegation names another app', async function () {
    this.timeout(60000);
    await refusedEverywhere(owner.delegation({ to: delegateKey.zelid, app: `${appName}other`, scopes: ['control'] }).credential, 'running');
  });

  it('refuses a delegate whose delegation has expired', async function () {
    this.timeout(60000);
    const expired = owner.delegation({
      to: delegateKey.zelid, app: appName, scopes: ['control'], issued: Date.now() - 2 * HOUR_MS, lifetimeMs: HOUR_MS,
    });
    await refusedEverywhere(expired.credential, 'running');
  });

  it('refuses a delegate whose delegation was issued before the session log started', async function () {
    this.timeout(60000);
    const early = owner.delegation({
      to: delegateKey.zelid, app: appName, scopes: ['control'], issued: SUITE_START - 10 * 60 * 1000, lifetimeMs: 24 * HOUR_MS,
    });
    await refusedEverywhere(early.credential, 'running');
  });

  it('refuses a delegate on every node once its delegation is revoked, and leaves what it did done', async function () {
    this.timeout(120000);
    const marks = env.clients.map((c) => c.getLastEventId());
    const posted = await postRevocation(env.clients[POSTED_TO], control.revocation);
    expect(posted.status, JSON.stringify(posted.data)).to.equal(200);
    await Promise.all(up().map((index) => env.clients[index].waitForEvent(
      'session:revocationRecorded', recorded(control.revocation.line), 60000, { afterId: marks[index] },
    )));
    for (const index of holders) {
      // eslint-disable-next-line no-await-in-loop
      const { res } = await instruct(env.clients[index], delegateKey, appName, 'running', { delegation: control.credential });
      expect(res.status, `node ${index}: ${JSON.stringify(res.data)}`).to.equal(400);
      // eslint-disable-next-line no-await-in-loop
      expect(await runStateLine(index), `node ${index}`).to.equal(delegateStop.line);
      // eslint-disable-next-line no-await-in-loop
      expect(await running(index), `node ${index} undid the delegate's stop`).to.equal(false);
    }
  });

  it('answers a delegate\'s instruction as not ready on a node that does not yet hold every revocation', async function () {
    this.timeout(180000);
    await isolateNode(env, C);
    isolated = true;
    await releaseFluxos(env.clients[C].container);
    // The canary that the answer is about the revocations: C's registry is built, so the
    // app the instruction names is one C holds.
    await waitForRegistriesBuilt([env.clients[C]]);
    const fresh = owner.delegation({ to: delegateKey.zelid, app: appName, scopes: ['control'] });
    freshBounce = await signedInstruction(env.clients[POSTED_TO], delegateKey, appName, 'bounce', { delegation: fresh.credential });
    const res = await postInstruction(env.clients[C], freshBounce);
    expect(res.status, JSON.stringify(res.data)).to.equal(503);
    expect(messageOf(res)).to.equal('This node does not yet hold every session revocation');

    // The same instruction, posted to a node that holds every revocation, is recorded on
    // every node up: what C is to take from its peers' log.
    const marks = env.clients.map((c) => c.getLastEventId());
    const accepted = await postInstruction(env.clients[POSTED_TO], freshBounce);
    expect(accepted.status, JSON.stringify(accepted.data)).to.equal(200);
    await Promise.all(up().map((index) => env.clients[index].waitForEvent(
      'apps:instructionRecorded', recorded(freshBounce.line), 60000, { afterId: marks[index] },
    )));
  });

  it('takes from its peers\' log, back from down, no instruction whose delegation is revoked', async function () {
    this.timeout(300000);
    const mark = env.clients[C].getLastEventId();
    await isolateNode(env, C, { heal: true });
    isolated = false;
    await env.clients[C].waitForEvent(
      'ephemeralSync:streamComplete', (d) => d?.syncType === 'appinstructions' && !d.held, 240000, { afterId: mark },
    );
    // The canary that C took the log: the bounce a valid delegation signed after the
    // revocation. The revoked delegation's stop is the only run state there is to take.
    const record = await held(C);
    expect(record.bounce?.line, 'C did not take the log').to.equal(freshBounce.line);
    expect(record.runState, 'C took the stop of a revoked delegation').to.equal(undefined);
  });

  it('carries out on every node a start the flux team signs, with no delegation', async function () {
    this.timeout(240000);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed, res } = await instruct(env.clients[POSTED_TO], fluxTeamKey(), appName, 'running');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await Promise.all(env.clients.map((c, index) => c.waitForEvent(
      'apps:instructionRecorded', recorded(signed.line), 60000, { afterId: marks[index] },
    )));
    await waitFor(async () => (await Promise.all(holders.map(running))).every(Boolean), {
      timeout: 120000, interval: 2000, label: 'every holder runs the app again on the team\'s start',
    });
  });
});
