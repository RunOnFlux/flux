/*
 * A running node whose owner sets new keys is heard through the change, without a
 * restart: fluxd certifies its runtime key under the pending node key beside the
 * one in force, the node signs under the pending key's certificate once that key
 * has been listed for KEY_CHANGE_SPREAD_BLOCKS, and keeps signing once the key
 * comes into force. No peer refuses anything it signs at any step.
 *
 * The fleet certifies and its floor reads version 2 (`runtimeKeySignsFrom` set to
 * the harness's floor), as in 4701. The subject's announcements are what is
 * heard: each step installs an app on it and waits for every other node to take
 * the announcement.
 *
 * Which of the subject's listed keys certified a message is read where it is
 * taken, on every other node (the `broadcast:certifiedBy` counter): peers take
 * either key while one is pending, so taking it alone says nothing of which.
 *
 * Last, the key is replaced with no pending phase, as a fluxd whose key change
 * wait is 0 does: the node takes the new key's certificate once its node list
 * shows the key, and is heard under it. What it signs before that is refused by
 * design.
 *
 * Out of reach: fluxd brings a pending key into force KEY_CHANGE_WAIT_BLOCKS
 * (3,000) after it was set; the stub does it on command, so this proves what the
 * node and its peers do at each step, not fluxd's wait. That a message signed
 * under the old node key outlives no peer's acceptance across the wait is the
 * product's unit test (keyChangeWait.test.js).
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { setPendingNodeKey, bringNodeKeyIntoForce, replaceNodeKey } from '../framework/daemon-control.js';
import { fluxosPid } from '../framework/container.js';
import { freshKey } from '../framework/runtime-key.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const NODES = 5;
const REAL = [0, 1, 2, 3, 4];
const SUBJECT = 2;
// minimumFluxOSAllowedVersion in ZelBack/config/networks/mainnet.js.
const FLOOR = '8.22.0';
// A key change reaches the node with the node list, read at a block no sooner than
// 25 s after the last read; and KEY_CHANGE_SPREAD_BLOCKS of the harness's 5 s blocks.
const CERTIFICATE_LOOK_MS = 60 * 1000;
const SPREAD_MS = 20 * 5 * 1000;
// How long every other node has to take one of the subject's announcements.
const HEARD_MS = 180000;

describe('a running node whose keys change is heard through the change, unrestarted', function () {
  let env;
  const subnet = getSubnetConfig();
  const subjectIp = subnet.nodeIp(SUBJECT + 1);
  const newKey = freshKey();
  const replacedKey = freshKey();
  let refusedAtStart;
  let pidAtStart;
  let appCount = 0;

  dumpLogsOnFailure(() => env);

  const counter = async (i, name, ...path) => {
    let node = (await env.clients[i].getTestCounters())[name];
    for (const key of path) node = node?.[key];
    return node ?? 0;
  };
  const refused = () => Promise.all(REAL.map((i) => counter(i, 'broadcast:verified', 'v2', 'badSignature')));
  const state = () => env.clients[SUBJECT].getTestState('runtimeKey');
  const subjectCollateral = () => env.turnHolderOf(SUBJECT + 1).collateral;
  const peers = REAL.filter((i) => i !== SUBJECT);
  // What each peer took from the subject, by which of its listed keys certified it.
  const certifiedBy = () => Promise.all(peers.map(async (i) => ({
    inForce: await counter(i, 'broadcast:certifiedBy', subjectCollateral(), 'inForce'),
    pending: await counter(i, 'broadcast:certifiedBy', subjectCollateral(), 'pending'),
  })));
  // Every peer's node list shows the subject under `key` alone. A peer counts a message
  // by its own list, fetched at its own blocks, so it can lag the subject's.
  const peersList = (key) => waitFor(async () => (await Promise.all(peers.map((i) => env.clients[i].getNodeList())))
    .every((list) => list.some((n) => n.ip?.split(':')[0] === subjectIp && n.pubkey === key && !n.identity_pending_node_pubkey)), {
    timeout: CERTIFICATE_LOOK_MS, interval: 1000, label: 'every peer lists the subject under its new key',
  });
  // Each peer's counts rose by `rose` and no other.
  const expectCertifiedBy = (before, after, rose) => peers.forEach((i, at) => {
    const other = rose === 'inForce' ? 'pending' : 'inForce';
    expect(after[at][rose], `node ${i} took the subject's message certified by the ${rose} key`).to.be.above(before[at][rose]);
    expect(after[at][other], `node ${i} took a message certified by the ${other} key`).to.equal(before[at][other]);
  });

  // The subject announces a new app; every other node takes the announcement.
  const heardFromSubject = async () => {
    appCount += 1;
    const marks = REAL.map((i) => env.clients[i].getLastEventId());
    const app = await buildSeedableApp({ env, name: `e2erk${appCount}x${Date.now()}`, instances: 1 });
    await installOnNodes(env, app, [SUBJECT]);
    await Promise.all(REAL.filter((i) => i !== SUBJECT).map((i) => env.clients[i].waitForEvent(
      'network:apprunning',
      (d) => d.ip?.split(':')[0] === subjectIp && (d.apps ?? []).some((a) => a?.name === app.spec.name),
      HEARD_MS,
      { afterId: marks[i] },
    )));
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      certifyingNodes: REAL,
      configOverrides: { runtimeKeySignsFrom: FLOOR },
    });
    await bootAndPeer(env);
    await waitFor(async () => (await Promise.all(REAL.map((i) => env.clients[i].getTestState('runtimeKey'))))
      .every((s) => s?.certified === true), { timeout: 120000, interval: 2000, label: 'every node certified' });
    expect((await state()).signsUnder, 'the subject signs under its listed key').to.equal(env.nodeKeyOf(SUBJECT + 1).pubkey);
    refusedAtStart = await refused();
    pidAtStart = await fluxosPid(env.clients[SUBJECT].container);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('a pending node key is certified beside the one in force, and the node still signs under the one in force', async function () {
    this.timeout(CERTIFICATE_LOOK_MS * 2 + HEARD_MS + 30000);
    await setPendingNodeKey(subjectIp, newKey.privkey);
    await waitFor(async () => (await state())?.pendingNodeKey === newKey.pubkey, {
      timeout: CERTIFICATE_LOOK_MS * 2, interval: 2000, label: 'the subject holds the pending key\'s certificate',
    });
    expect((await state()).signsUnder).to.equal(env.nodeKeyOf(SUBJECT + 1).pubkey);
    const before = await certifiedBy();
    await heardFromSubject();
    expectCertifiedBy(before, await certifiedBy(), 'inForce');
  });

  it('once the pending key has been listed for twenty blocks the node signs under it, and every peer takes it', async function () {
    this.timeout(SPREAD_MS + CERTIFICATE_LOOK_MS * 2 + HEARD_MS + 30000);
    await waitFor(async () => (await state())?.signsUnder === newKey.pubkey, {
      timeout: SPREAD_MS + CERTIFICATE_LOOK_MS * 2, interval: 2000, label: 'the subject signs under the pending key',
    });
    const before = await certifiedBy();
    await heardFromSubject();
    expectCertifiedBy(before, await certifiedBy(), 'pending');
  });

  it('once the key comes into force the node keeps signing under it, unrestarted, and every peer takes it', async function () {
    this.timeout(CERTIFICATE_LOOK_MS * 2 + HEARD_MS + 30000);
    await bringNodeKeyIntoForce(subjectIp);
    await waitFor(async () => {
      const s = await state();
      return s?.nodeKey === newKey.pubkey && s?.pendingNodeKey === null && s?.signsUnder === newKey.pubkey;
    }, { timeout: CERTIFICATE_LOOK_MS * 2, interval: 2000, label: 'the subject\'s certificate is the new key\'s' });
    await peersList(newKey.pubkey);
    const before = await certifiedBy();
    await heardFromSubject();
    expectCertifiedBy(before, await certifiedBy(), 'inForce');
    expect(await fluxosPid(env.clients[SUBJECT].container), 'FluxOS on the subject restarted').to.equal(pidAtStart);
  });

  it('no node refused a version 2 message at any step', async function () {
    this.timeout(30000);
    expect(await refused()).to.deep.equal(refusedAtStart);
  });

  it('a key replaced with no pending phase is certified once the node list shows it, and every peer takes it under that key', async function () {
    this.timeout(CERTIFICATE_LOOK_MS * 2 + HEARD_MS + 30000);
    await replaceNodeKey(subjectIp, replacedKey.privkey);
    await waitFor(async () => {
      const s = await state();
      return s?.nodeKey === replacedKey.pubkey && s?.pendingNodeKey === null && s?.signsUnder === replacedKey.pubkey;
    }, { timeout: CERTIFICATE_LOOK_MS * 2, interval: 2000, label: 'the subject\'s certificate is the replaced key\'s' });
    await peersList(replacedKey.pubkey);
    const before = await certifiedBy();
    await heardFromSubject();
    expectCertifiedBy(before, await certifiedBy(), 'inForce');
  });
});
