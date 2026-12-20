// weight: heavy
/*
 * An explorer far behind fluxd whose catch-up from the address index fails reads on block
 * by block at once, and tries the catch-up again while it is still far behind, waiting
 * twice as long after each failure. No payment is lost or recorded twice, whichever way
 * it was reached.
 *
 * Three nodes are held down while the chain moves GAP blocks on, with app payments near
 * the start of the gap and past the middle of it, and one of them paid in both places.
 * fluxd refuses all three the address index, and:
 *
 *   one is answered after its second failure: it catches up from where it had read to;
 *   one is never answered: it reads every block to the tip, its waits growing to their
 *     limit, and stops asking once it is there;
 *   one is killed while it reads, and is answered when it starts again: it catches up at
 *     once, from where it had read to.
 *
 * The observer reads every block, and its records are what the others are held to.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import {
  advanceBlock, clearJournal, clearRpcFailures, failRpc, getJournal, getState, queueAppTx, setHeight, startTicker, stopTicker,
} from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { sleepUnlessInfraDead } from '../framework/infra-death.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const OBSERVER = 0;
const ANSWERED = 1;
const REFUSED = 2;
const RESTARTED = 3;
const BEHIND = [ANSWERED, REFUSED, RESTARTED];
// Far more blocks than a node reads during the first two waits.
const TO_MIDDLE = 14000;
const FROM_MIDDLE = 6000;
const RETRY_MS = 2000;
const RETRY_MAX_MS = 8000;
// The explorer stores its scanned height every so many blocks while it is behind.
const STORED_EVERY = 500;
const INDEX = 'getaddressdeltas';
const READ_MS = 600000;

const hashOf = (label) => `${label}${Date.now()}`.padEnd(64, '0').slice(0, 64);
const recordOf = ({
  txid, height, txIndex, hash, value,
}) => ({
  txid, height, txIndex, hash, value,
});

describe('an explorer whose catch-up from the address index fails', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const early = [hashOf('a'), hashOf('b')];
  const late = [hashOf('c'), hashOf('d')];
  const paidTwice = hashOf('e');
  const payments = [...early, ...late, paidTwice];
  const scannedBefore = {};
  const mark = {};
  let middle;
  // Each node is taken through its failures as they come, all at once; its case awaits it.
  let killing;
  let answering;

  const node = (i) => env.clients[i];
  const tip = async () => (await getState()).currentHeight;
  const recordsOn = async (i, hashes = payments) => (await dbClient(i + 1).appHashRecords({ hash: { $in: hashes } }))
    .map(recordOf).sort((x, y) => x.hash.localeCompare(y.hash));
  const events = (i, name) => node(i).getEventBuffer().filter((e) => e.event === name && e.id > mark[i]).map((e) => e.data);
  const recoveries = async (i) => (await node(i).getTestCounters())['explorer:recovery'] ?? 0;
  const atTip = (i) => waitFor(async () => (await dbClient(i + 1).explorerHeight()) === await tip(), {
    timeout: READ_MS, interval: 2000, label: `node ${i}'s explorer at the tip`,
  });

  async function killWhileReading(i) {
    const failed = await node(i).waitForEvent('explorer:bootstrapFailed', () => true, 240000, { afterId: mark[i] });
    await node(i).waitForEvent('block:processed', (d) => d.height > scannedBefore[i], 120000, { afterId: failed.id });
    await crashFluxos(node(i).container, { hold: true });
    const killed = { failedAt: failed.data.scannedHeight, readTo: await dbClient(i + 1).explorerHeight() };
    await clearRpcFailures(node(i).ip);
    mark[i] = node(i).getLastEventId();
    await releaseFluxos(node(i).container, { readyTimeoutMs: 180000 });
    return killed;
  }

  async function answerAfterSecondFailure(i) {
    await node(i).waitForEvent('explorer:bootstrapFailed', (d) => d.retryMs === 2 * RETRY_MS, 240000, { afterId: mark[i] });
    await clearRpcFailures(node(i).ip);
  }

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      configOverrides: { fluxapps: { explorerBootstrapRetryMs: RETRY_MS, explorerBootstrapRetryMaxMs: RETRY_MAX_MS } },
    });
    await bootAndPeer(env);
    await stopTicker();
    await Promise.all(BEHIND.map((i) => crashFluxos(node(i).container, { hold: true })));
    for (const i of BEHIND) {
      // eslint-disable-next-line no-await-in-loop
      scannedBefore[i] = await dbClient(i + 1).explorerHeight();
    }

    await queueAppTx(early[0]);
    await queueAppTx(early[1]);
    await advanceBlock();
    await advanceBlock(paidTwice);
    await setHeight((await tip()) + TO_MIDDLE);
    await queueAppTx(late[0]);
    await queueAppTx(late[1]);
    middle = (await advanceBlock()).currentHeight;
    await advanceBlock(paidTwice);
    await setHeight((await tip()) + FROM_MIDDLE);

    await clearJournal();
    await Promise.all(BEHIND.map(async (i) => {
      await failRpc(node(i).ip, INDEX, { times: 1000000 });
      mark[i] = node(i).getLastEventId();
      await releaseFluxos(node(i).container, { readyTimeoutMs: 180000 });
    }));
    killing = killWhileReading(RESTARTED);
    answering = answerAfterSecondFailure(ANSWERED);
    // Awaited by their cases, which may start after one has failed.
    [killing, answering].forEach((driven) => driven.catch(() => {}));
  });

  after(async function () {
    this.timeout(60000);
    if (env) await Promise.all(BEHIND.map((i) => clearRpcFailures(node(i).ip).catch(() => {})));
    await startTicker().catch(() => {});
    await env?.teardown();
  });

  it('killed while it reads, catches up as it starts again, from where it had read to', async function () {
    this.timeout(900000);
    const i = RESTARTED;
    const killed = await killing;
    expect(killed.failedAt, 'it failed where its explorer stood').to.equal(scannedBefore[i]);
    expect(killed.readTo, 'fixture: it read past the middle of the gap before it was killed').to.be.below(middle);
    const { data } = await node(i).waitForEvent('explorer:bootstrapped', () => true, 120000, { afterId: mark[i] });
    expect(killed.readTo, 'blocks read before it was killed').to.be.above(scannedBefore[i]);
    expect(data.from).to.equal(killed.readTo + 1);
    expect(events(i, 'explorer:bootstrapFailed'), 'failures after the restart').to.have.length(0);
    await atTip(i);
  });

  it('answered after its second failure, catches up from where it has read to', async function () {
    this.timeout(900000);
    const i = ANSWERED;
    await answering;
    const { data } = await node(i).waitForEvent('explorer:bootstrapped', () => true, 120000, { afterId: mark[i] });

    const failures = events(i, 'explorer:bootstrapFailed');
    expect(failures.map((f) => f.retryMs)).to.deep.equal([RETRY_MS, 2 * RETRY_MS]);
    expect(failures[0].scannedHeight).to.equal(scannedBefore[i]);
    expect(failures[1].scannedHeight, 'blocks read between the failures').to.be.above(failures[0].scannedHeight);
    expect(data.from - 1, 'blocks read after the second failure').to.be.above(failures[1].scannedHeight);
    expect((data.from - 1) % STORED_EVERY, 'it goes on from a height it stored').to.equal(0);
    expect(data.from, 'fixture: it read past the middle of the gap before it was answered').to.be.below(middle);
    expect(data.recorded, 'the payments past the middle, the one paid before them standing').to.equal(late.length);
    await atTip(i);
    expect(await recoveries(i), 'restores of its records').to.equal(0);
  });

  it('never answered, reads every block to the tip, its waits growing to their limit', async function () {
    this.timeout(READ_MS + 60000);
    const i = REFUSED;
    await atTip(i);
    const failures = events(i, 'explorer:bootstrapFailed');
    const waits = failures.map((f) => f.retryMs);
    expect(waits.slice(0, 3)).to.deep.equal([RETRY_MS, 2 * RETRY_MS, RETRY_MAX_MS]);
    expect(new Set(waits.slice(2)), 'waits past the limit').to.deep.equal(new Set([RETRY_MAX_MS]));
    failures.slice(1).forEach((f, n) => expect(f.scannedHeight, `blocks read before failure ${n + 2}`).to.be.above(failures[n].scannedHeight));
    expect(events(i, 'explorer:bootstrapped')).to.have.length(0);
    expect(await recoveries(i), 'restores of its records').to.equal(0);
  });

  it('holds the records of a node that read every block, whichever way it reached them', async function () {
    this.timeout(READ_MS + 60000);
    await atTip(OBSERVER);
    const read = await recordsOn(OBSERVER);
    expect(read.map((r) => r.hash), 'fixture: the observer holds every payment').to.have.members(payments);
    expect(read.find((r) => r.hash === paidTwice).height, 'fixture: its first payment stands').to.be.below(middle);
    for (const i of BEHIND) {
      // eslint-disable-next-line no-await-in-loop
      expect(await recordsOn(i), `node ${i}`).to.deep.equal(read);
    }
  });

  it('asks for the address index no more once it is at the tip, and goes on recording payments', async function () {
    this.timeout(180000);
    await clearJournal();
    const marks = node(REFUSED).getLastEventId();
    const last = hashOf('f');
    await advanceBlock(last);
    await waitFor(async () => (await Promise.all([OBSERVER, ...BEHIND].map((i) => recordsOn(i, [last])))).every((r) => r.length === 1), {
      timeout: 120000, interval: 2000, label: 'every node records the payment',
    });
    // Past the longest wait, with a block to act on.
    await node(REFUSED).waitForEvent('daemon:polled', () => true, 60000, { afterId: marks });
    await sleepUnlessInfraDead(RETRY_MAX_MS);
    await advanceBlock();
    await atTip(REFUSED);
    expect((await getJournal({ method: INDEX, sourceIp: node(REFUSED).ip })).total, 'asks for the address index').to.equal(0);
    const read = await recordsOn(OBSERVER, [last]);
    for (const i of BEHIND) {
      // eslint-disable-next-line no-await-in-loop
      expect(await recordsOn(i, [last]), `node ${i}`).to.deep.equal(read);
    }
  });
});
