/*
 * A payment in a block the explorer processes behind the tip has its message stored by the next
 * block the explorer processes at the tip, whatever the height of the block it was paid in.
 *
 * Two registrations are paid in a block whose height is a multiple of 500, and the subject's
 * explorer is held before that block until the next one is mined, so it reads the block with two
 * confirmations: behind the tip. The subject holds one of them unpaid, as relayed; the other never
 * reached it (withheld from it until both blocks are mined), so the request asks its peers. A third is
 * paid in the next block, which the subject processes at the tip: the canary that the request a
 * block at the tip makes runs, and stores, on this fleet. Hash sync is held shut on the subject
 * throughout, so that request is the only thing that can store any of them.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import chainStart from '../framework/chain-start.cjs';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { appOwnerKey, nodeKey } from '../framework/keys.js';
import {
  buildAppSpec, registerApp, signAppSpec, hashOfSigned,
} from '../framework/app-helper.js';
import {
  advanceBlock, getState, queueAppTx, stopTicker,
} from '../framework/daemon-control.js';
import { driveFleetUntil, relayedToFleet, liveIndices } from '../framework/fleet-chain.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// Five nodes: 5 dialers, 2 peers each way, the floor a submission needs. Nothing is submitted
// through index 0 or asserted on it.
const SUBJECT = 1;
const SUBMITTER = 2;
// The heights at which a block processed behind the tip is flushed (explorerService).
const FLUSH_INTERVAL = 500;
const BLOCK_CHECKPOINT = 'explorer:beforeBlock';
const HASH_SYNC_CHECKPOINT = 'hashSync:beforeSelect';
// The request runs on a timer once the block at the tip is processed. A held message is stored at
// once; one asked of peers is stored at the request's check 30 s after it asks.
const STORED_WITHIN_MS = 90000;

describe('a payment in a block processed behind the tip is requested by the next block at the tip', function () {
  let env;
  let subject;
  let subjectDb;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const owner = appOwnerKey();
  const spec = (name) => buildAppSpec({
    name,
    ownerKey: owner,
    instances: 1,
    compose: [{
      name,
      description: 'payment request test container',
      repotag: `${REGISTRY_REPO_HOST}/e2e-pause:v1`,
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
  const submit = async (name, { withheldFrom = null } = {}) => {
    const signed = await signAppSpec(spec(name), 'fluxappregister', owner);
    const hash = hashOfSigned(signed);
    if (withheldFrom) await withheldFrom.withholdMessage(hash);
    const result = await registerApp(env.clients[SUBMITTER].url, nodeKey(1), spec(name), 'fluxappregister', { ownerKey: owner, signed });
    expect(result.status, `registration of ${name}: ${JSON.stringify(result.data)}`).to.equal('success');
    expect(result.data, 'the hash the node gives the message').to.equal(hash);
    const indices = liveIndices(env).filter((i) => !withheldFrom || env.clients[i] !== withheldFrom);
    await waitFor(() => relayedToFleet(env, hash, { indices }), { timeout: 30000, interval: 2000, label: `${name} relayed to nodes ${indices}` });
    return hash;
  };
  const height = async () => (await getState()).currentHeight;

  let paidBehind;
  let neverHeld;
  let paidAtTip;
  let flushHeight;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this, nodes: 5, tickerAutostart: false, initialHeight: chainStart.DEFAULT_INITIAL_HEIGHT + FLUSH_INTERVAL - 100,
    });
    await bootAndPeer(env);
    await stopTicker();
    subject = env.clients[SUBJECT];
    subjectDb = dbClient(SUBJECT + 1);

    const booted = await height();
    flushHeight = Math.ceil((booted + 3) / FLUSH_INTERVAL) * FLUSH_INTERVAL;
    await driveFleetUntil(env, async () => (await height()) === flushHeight - 1, {
      blocks: flushHeight - booted, label: `the block before ${flushHeight}`,
    });

    paidBehind = await submit(`e2eBehind${stamp}`);
    neverHeld = await submit(`e2eNeverHeld${stamp}`, { withheldFrom: subject });
    paidAtTip = await submit(`e2eAtTip${stamp}`);

    await subject.holdCheckpoint(HASH_SYNC_CHECKPOINT);
    await subject.holdCheckpoint(BLOCK_CHECKPOINT, flushHeight);
    const beforeFlush = subject.getLastEventId();
    await queueAppTx(paidBehind);
    await queueAppTx(neverHeld);
    await advanceBlock();
    await subject.waitForEvent('checkpoint:held', (d) => d.name === BLOCK_CHECKPOINT && d.key === flushHeight, 60000, { afterId: beforeFlush });
    await queueAppTx(paidAtTip);
    await advanceBlock();
    expect(await height(), 'the block after the flush block is mined before the subject reads it').to.equal(flushHeight + 1);
    expect((await subject.getTempMessages(neverHeld)).data ?? [], 'the subject holds the message withheld from it').to.deep.equal([]);
    await subject.releaseMessage(neverHeld);

    const released = subject.getLastEventId();
    await subject.releaseCheckpoint(BLOCK_CHECKPOINT, flushHeight);
    await subject.waitForEvent('block:processed', (d) => d.height === flushHeight + 1, 120000, { afterId: released });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('stores the message paid in the block it processed at the tip', async function () {
    this.timeout(STORED_WITHIN_MS + 10000);
    await waitFor(() => subjectDb.holdsPermanentMessage(paidAtTip), {
      timeout: STORED_WITHIN_MS, interval: 1000, label: `the message paid at ${flushHeight + 1} stored`,
    });
  });

  it('stores the message paid in the block at a multiple of 500 it processed behind the tip', async function () {
    this.timeout(STORED_WITHIN_MS + 10000);
    await waitFor(() => subjectDb.holdsPermanentMessage(paidBehind), {
      timeout: STORED_WITHIN_MS, interval: 1000, label: `the message paid at ${flushHeight} stored`,
    });
  });

  it('stores the message paid there that never reached it, asked of its peers', async function () {
    this.timeout(STORED_WITHIN_MS + 10000);
    await waitFor(() => subjectDb.holdsPermanentMessage(neverHeld), {
      timeout: STORED_WITHIN_MS, interval: 1000, label: `the message paid at ${flushHeight}, withheld from the subject, stored`,
    });
  });
});
