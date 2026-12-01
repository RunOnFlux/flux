/*
 * An app instruction posted to one node is recorded on every node: the others hear it by
 * gossip, and a node that was down takes it from its peers' instruction log before it
 * answers for the app's instructions again. A node accepts none before the session log
 * starts, holds one posted twice once, and refuses one the app's owner did not sign.
 *
 * Node C is down while the instruction is gossiped, and comes back cut off from every
 * peer, so for as long as the cut lasts it cannot hold the instruction log and answers
 * the read route as not ready; once the cut heals it syncs the log. The instruction
 * restates the app's run state as running, so no node holding the app changes anything.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  blockPeerAccess, crashFluxos, releaseFluxos, unblockPeerAccess,
} from '../framework/container.js';
import { appOwnerKey, otherOwnerKeys } from '../framework/keys.js';
import { sessionGrantsConfig, startSessionLog } from '../framework/session-grants.js';
import {
  instruct, postInstruction, readInstructions, signInstruction,
} from '../framework/app-instructions.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';
import { pushImage } from '../framework/registry-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';

// Never index 0 (every backward arc wraps onto it). C is the node that is down.
const A = 1;
const B = 2;
const C = 3;

const messageOf = (res) => res.data?.data?.message ?? res.data?.data;

describe('an app instruction reaches every node', function () {
  let env;
  let signed;
  let cut = [];
  const grants = sessionGrantsConfig();
  const appName = `e2einstr${Date.now()}`;
  dumpLogsOnFailure(() => env);

  const recorded = (line) => (data) => data?.line === line;
  const runStateHeld = async (index) => (await readInstructions(env.clients[index], appName)).data?.data?.app?.runState?.line;

  // Cut C from every other node both ways: neither side can open a connection to the other.
  async function cutOff(heal) {
    const others = env.clients.filter((_, index) => index !== C);
    const c = env.clients[C];
    const apply = heal ? unblockPeerAccess : blockPeerAccess;
    await apply(c.container, others.map((o) => o.ip), c.port);
    await Promise.all(others.map((o) => apply(o.container, [c.ip], o.port)));
    cut = heal ? [] : others;
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 4, configOverrides: grants });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      compose: [{
        name: appName,
        description: 'instruction delivery',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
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
      }],
    });
    await deliverToFleet(env, app);
  });

  after(async function () {
    this.timeout(60000);
    if (cut.length) await cutOff(true);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('accepts no instruction before the session log starts', async function () {
    this.timeout(60000);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed: early, res } = await instruct(env.clients[A], appOwnerKey(), appName, 'running');
    expect(res.status).to.equal(503);
    expect(messageOf(res)).to.equal('This network does not accept app instructions yet');
    await Promise.all([A, B].map((index) => assertNoEvent(env.clients[index], 'apps:instructionRecorded', recorded(early.line), 10000, { afterId: marks[index] })));
  });

  it('records an instruction posted to one node on every node up, by gossip', async function () {
    this.timeout(600000);
    await startSessionLog(env.clients, grants);
    await crashFluxos(env.clients[C].container, { hold: true });
    const marks = env.clients.map((c) => c.getLastEventId());
    let res;
    ({ signed, res } = await instruct(env.clients[A], appOwnerKey(), appName, 'running'));
    expect(res.status).to.equal(200);
    expect(messageOf(res)).to.equal('Instruction recorded and broadcast');
    await Promise.all([0, A, B].map((index) => env.clients[index].waitForEvent(
      'apps:instructionRecorded', recorded(signed.line), 30000, { afterId: marks[index] },
    )));
  });

  it('answers the instruction on the read route of a node that heard it, with the node\'s time', async function () {
    this.timeout(30000);
    const before_ = Date.now();
    const res = await readInstructions(env.clients[B], appName);
    expect(res.status).to.equal(200);
    const { data } = res.data;
    expect(data.name).to.equal(appName);
    expect(data.app.runState).to.include({ line: signed.line, sig: signed.sig });
    expect(data.nodeTime).to.be.within(before_ - 60000, Date.now() + 60000);
  });

  it('answers the same instruction posted again as already held', async function () {
    this.timeout(30000);
    const res = await postInstruction(env.clients[B], signed);
    expect(res.status).to.equal(200);
    expect(messageOf(res)).to.equal('Instruction already held');
  });

  it('refuses an instruction someone with no part in the app signed, and records nothing', async function () {
    this.timeout(60000);
    const { data } = (await readInstructions(env.clients[A], appName)).data;
    const forged = signInstruction(otherOwnerKeys()[0], {
      app: appName, registration: data.registration, change: 'stopped', date: data.nodeTime,
    });
    const mark = env.clients[B].getLastEventId();
    const res = await postInstruction(env.clients[A], forged);
    expect(res.status).to.equal(400);
    await assertNoEvent(env.clients[B], 'apps:instructionRecorded', recorded(forged.line), 10000, { afterId: mark });
    expect(await runStateHeld(A), 'the forged stop replaced the owner\'s instruction').to.equal(signed.line);
  });

  it('answers the read route as not ready on a node back from down until it holds the instruction log', async function () {
    this.timeout(180000);
    await cutOff(false);
    await releaseFluxos(env.clients[C].container);
    // A node that does not yet know its own address is not ready either; the canary
    // that this answer is about the log is C knowing it.
    await waitFor(async () => Boolean((await env.clients[C].getTestState('peers')).self), {
      timeout: 60000, interval: 1000, label: 'C knows its own address',
    });
    const res = await readInstructions(env.clients[C], appName);
    expect(res.status).to.equal(503);
    expect(messageOf(res)).to.equal('Node has not yet synchronised application instructions');
  });

  it('holds the instruction once it has synced the instruction log from its peers', async function () {
    this.timeout(300000);
    const mark = env.clients[C].getLastEventId();
    await cutOff(true);
    await env.clients[C].waitForEvent(
      'ephemeralSync:streamComplete', (data) => data?.syncType === 'appinstructions' && !data.held, 240000, { afterId: mark },
    );
    expect(await runStateHeld(C)).to.equal(signed.line);
  });
});
