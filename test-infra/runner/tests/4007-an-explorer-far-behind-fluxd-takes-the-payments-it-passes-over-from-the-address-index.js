/*
 * An explorer further behind fluxd than the blocks the fluxnode address record
 * needs takes the app payments below those blocks from fluxd's address index,
 * and processes only the record's blocks one by one. It reaches the tip without
 * reading the blocks it passes over, and holds the same payment records as a node
 * that read every block.
 *
 * The subject's FluxOS is held down while the others read blocks carrying app
 * payments: two in one block, and a hash paid again in a later block, whose first
 * payment stands. The chain then moves GAP blocks on, past the record's blocks
 * (640 confirmation blocks and the locations' life in blocks, under a thousand),
 * and the subject starts again.
 *
 * Soft forks in the blocks passed over are taken from the foundation's addresses
 * the same way. The harness mines none; the unit suite covers them.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import {
  advanceBlock, getState, queueAppTx, setHeight, startTicker, stopTicker,
} from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const GAP = 5000;
// fluxd's confirmation expiry: the fluxnode address record's blocks cover at least these.
const CONFIRMATION_EXPIRY_BLOCKS = 640;
const SUBJECT = 1;
const OBSERVER = 2;

// A 64-character app message hash the payment carries.
const hashOf = (label) => `${label}${Date.now()}`.padEnd(64, '0').slice(0, 64);
const recordOf = ({
  txid, height, txIndex, hash, value,
}) => ({
  txid, height, txIndex, hash, value,
});

describe('an explorer far behind fluxd', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let subject;
  let observer;
  const pairHashes = [hashOf('a'), hashOf('b')];
  const repaid = hashOf('c');
  const passedOver = [...pairHashes, repaid];
  let scannedBefore;
  let mark;

  const recordsOn = async (nodeIndex, hashes) => {
    const records = await dbClient(nodeIndex + 1).appHashRecords({ hash: { $in: hashes } });
    return records.map(recordOf).sort((x, y) => x.hash.localeCompare(y.hash));
  };
  const tip = async () => (await getState()).currentHeight;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    subject = env.clients[SUBJECT];
    observer = env.clients[OBSERVER];
    await stopTicker();

    await crashFluxos(subject.container, { hold: true });
    scannedBefore = await dbClient(SUBJECT + 1).explorerHeight();

    await queueAppTx(pairHashes[0]);
    await queueAppTx(pairHashes[1]);
    await advanceBlock();
    await advanceBlock(repaid);
    await advanceBlock(repaid);
    await waitFor(async () => (await recordsOn(OBSERVER, passedOver)).length === passedOver.length, {
      timeout: 120000, interval: 2000, label: 'the observer records every payment from the blocks it reads',
    });

    await setHeight((await tip()) + GAP);
    mark = subject.getLastEventId();
    await releaseFluxos(subject.container, { readyTimeoutMs: 180000 });
  });

  after(async function () {
    this.timeout(60000);
    await startTicker().catch(() => {});
    await env?.teardown();
  });

  it('takes the payments below the record\'s blocks from the address index', async function () {
    this.timeout(300000);
    const { data } = await subject.waitForEvent('explorer:bootstrapped', () => true, 240000, { afterId: mark });
    const highestPayment = Math.max(...(await recordsOn(OBSERVER, passedOver)).map((r) => r.height));
    expect(data.from, 'the bootstrap starts after the block the explorer last scanned').to.equal(scannedBefore + 1);
    expect(data.to, 'the bootstrap passes over the blocks that carry the payments').to.be.at.least(highestPayment);
    expect(data.to, 'the bootstrap leaves the record\'s blocks to be read').to.be.at.most((await tip()) - CONFIRMATION_EXPIRY_BLOCKS);
  });

  it('reaches the tip', async function () {
    this.timeout(300000);
    const height = await tip();
    await waitFor(async () => (await dbClient(SUBJECT + 1).explorerHeight()) === height, {
      timeout: 240000, interval: 2000, label: 'the subject\'s explorer at the tip',
    });
  });

  it('holds the same payment records as a node that read every block', async function () {
    this.timeout(60000);
    const read = await recordsOn(OBSERVER, passedOver);
    const taken = await recordsOn(SUBJECT, passedOver);
    expect(read.map((r) => r.hash), 'fixture: the observer holds every payment').to.have.members(passedOver);
    expect(taken).to.deep.equal(read);
    const pair = read.filter((r) => pairHashes.includes(r.hash));
    expect(new Set(pair.map((r) => r.height)).size, 'fixture: the pair shares a block').to.equal(1);
    expect(pair.map((r) => r.txIndex).sort(), 'fixture: the pair holds two positions').to.deep.equal([0, 1]);
  });

  it('records a payment in a block it reads after catching up', async function () {
    this.timeout(180000);
    const later = hashOf('d');
    await advanceBlock(later);
    await waitFor(async () => (await recordsOn(SUBJECT, [later])).length === 1
      && (await recordsOn(OBSERVER, [later])).length === 1, {
      timeout: 120000, interval: 2000, label: 'both nodes record the payment',
    });
    expect(await recordsOn(SUBJECT, [later])).to.deep.equal(await recordsOn(OBSERVER, [later]));
  });
});
