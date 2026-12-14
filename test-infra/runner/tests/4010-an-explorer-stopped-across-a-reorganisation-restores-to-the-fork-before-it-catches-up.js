/*
 * An explorer stopped while the chain reorganises, and started again far behind it,
 * restores its records to the fork before it catches up from the address index. The
 * catch-up reads no block that names the last one the explorer processed as its parent,
 * so without asking, a payment on the branch fluxd left would stand and one in the block
 * that took its place would never be read.
 *
 * Every node records a payment in block `forkAt`, and one more block. The explorer of two
 * nodes is stopped as the team stops it; blocks from `forkAt` are replaced by a branch
 * whose first block carries another payment, the chain moves GAP blocks on, and the
 * explorers are started. fluxd refuses one of them its first asks about the chain, so it
 * does not catch up on an unchecked block: it reads on, and finds the fork from the next
 * block. The observer's explorer runs throughout and finds it the same way; its records
 * are what the others are held to.
 *
 * The control: stopped again across as many blocks with no reorganisation, the explorer
 * catches up and restores nothing.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import {
  advanceBlock, clearRpcFailures, failRpc, forkChain, getState, setHeight, startTicker, stopTicker,
} from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const OBSERVER = 0;
const STOPPED = 1;
const REFUSED = 2;
const GAP = 5000;
// How many times the explorer asks fluxd before it takes a call as failed (explorerService).
const ASKS = 5;
const CATCH_UP_MS = 240000;

const hashOf = (label) => `${label}${Date.now()}`.padEnd(64, '0').slice(0, 64);
const recordOf = ({
  txid, height, txIndex, hash, value, notOnChain, replaced,
}) => ({
  txid, height, txIndex, hash, value, notOnChain, replaced,
});

describe('an explorer stopped across a reorganisation', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const kept = hashOf('a');
  const dropped = hashOf('b');
  const replacement = hashOf('c');
  const payments = [kept, dropped, replacement];
  const auths = {};
  const mark = {};
  let forkAt;

  const node = (i) => env.clients[i];
  const tip = async () => (await getState()).currentHeight;
  const recordsOn = async (i) => (await dbClient(i + 1).appHashRecords({ hash: { $in: payments } }))
    .map(recordOf).sort((x, y) => x.hash.localeCompare(y.hash));
  const events = (i, name) => node(i).getEventBuffer().filter((e) => e.event === name && e.id > mark[i]);
  const atTip = (i) => waitFor(async () => (await dbClient(i + 1).explorerHeight()) === await tip(), {
    timeout: CATCH_UP_MS, interval: 1000, label: `node ${i}'s explorer at the tip`,
  });

  // Moves the chain on while the explorers are stopped. FluxOS answers the chain's height
  // from its cache for some seconds, and an explorer started on the one before has no
  // blocks to catch up.
  async function moveOn(stopped) {
    const height = (await tip()) + GAP;
    await setHeight(height);
    await Promise.all(stopped.map((i) => waitFor(async () => (await node(i).get('/daemon/getblockcount'))?.data === height, {
      timeout: 120000, interval: 1000, label: `node ${i} reads the chain's new height`,
    })));
  }

  async function explorer(i, action) {
    auths[i] ??= (await authenticate(node(i).url, fluxTeamKey())).zelidauth;
    const answer = await node(i).request('GET', `/explorer/${action}`, { headers: { zelidauth: auths[i] } });
    expect(answer.data?.status, JSON.stringify(answer.data)).to.equal('success');
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: {
        // Production's: what an explorer restores when it cannot find the fork.
        fluxapps: { explorerBootstrapRetryMs: 2000, explorerBootstrapRetryMaxMs: 8000, explorerDeepRestoreBlocks: 100 },
      },
    });
    await bootAndPeer(env);
    await stopTicker();

    await advanceBlock(kept);
    forkAt = (await advanceBlock(dropped)).currentHeight;
    await advanceBlock();
    await Promise.all([OBSERVER, STOPPED, REFUSED].map(atTip));
    for (const i of [OBSERVER, STOPPED, REFUSED]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await recordsOn(i)).map((r) => r.hash), `fixture: node ${i} holds the payments of the branch`).to.have.members([kept, dropped]);
      mark[i] = node(i).getLastEventId();
    }

    await explorer(STOPPED, 'stop');
    await explorer(REFUSED, 'stop');
    await forkChain(forkAt, { appHashes: [replacement] });
    await moveOn([STOPPED, REFUSED]);
    await failRpc(node(REFUSED).ip, 'getblockhash', { times: ASKS });
    await explorer(STOPPED, 'start');
    await explorer(REFUSED, 'start');
  });

  after(async function () {
    this.timeout(60000);
    if (env) await clearRpcFailures(node(REFUSED).ip).catch(() => {});
    await startTicker().catch(() => {});
    await env?.teardown();
  });

  it('restores to the fork, then catches up from it', async function () {
    this.timeout(CATCH_UP_MS + 60000);
    const caughtUp = await node(STOPPED).waitForEvent('explorer:bootstrapped', () => true, CATCH_UP_MS, { afterId: mark[STOPPED] });
    const restored = events(STOPPED, 'explorer:reorganised');
    expect(restored.map((e) => e.data)).to.deep.equal([{ parentHeight: forkAt + 1, restoredTo: forkAt - 1, forkFound: true }]);
    expect(restored[0].id, 'restored before it caught up').to.be.below(caughtUp.id);
    expect(caughtUp.data.from, 'the first block of the branch fluxd chose').to.equal(forkAt);
    expect(caughtUp.data.recorded, 'the payment in that block').to.equal(1);
  });

  it('refused an answer about its last block, does not catch up on it, and finds the fork from the next one', async function () {
    this.timeout(CATCH_UP_MS + 60000);
    const restored = await node(REFUSED).waitForEvent('explorer:reorganised', () => true, CATCH_UP_MS, { afterId: mark[REFUSED] });
    expect(restored.data).to.deep.equal({ parentHeight: forkAt + 1, restoredTo: forkAt - 1, forkFound: true });
    const [failed] = events(REFUSED, 'explorer:bootstrapFailed');
    expect(failed?.data.scannedHeight, 'the catch-up it did not make').to.equal(forkAt + 1);
    expect(failed.id).to.be.below(restored.id);
    expect(events(REFUSED, 'explorer:bootstrapped').filter((e) => e.id < restored.id), 'caught up before it restored').to.have.length(0);
  });

  it('holds the records of a node whose explorer saw the reorganisation as it happened', async function () {
    this.timeout(CATCH_UP_MS + 60000);
    await Promise.all([OBSERVER, STOPPED, REFUSED].map(atTip));
    const read = await recordsOn(OBSERVER);
    const of = (hash) => read.find((r) => r.hash === hash);
    expect(of(dropped)?.notOnChain, 'fixture: the observer holds the replaced payment as not on the chain').to.equal(true);
    expect(of(replacement)?.height, 'fixture: the observer holds the payment that took its place').to.equal(forkAt);
    expect(await recordsOn(STOPPED), 'restored, then caught up').to.deep.equal(read);
    expect(await recordsOn(REFUSED), 'read on, then restored').to.deep.equal(read);
  });

  it('restores nothing when the chain has only grown', async function () {
    this.timeout(CATCH_UP_MS + 60000);
    const before = await tip();
    const read = await recordsOn(STOPPED);
    mark[STOPPED] = node(STOPPED).getLastEventId();
    await explorer(STOPPED, 'stop');
    await moveOn([STOPPED]);
    await explorer(STOPPED, 'start');

    const { data } = await node(STOPPED).waitForEvent('explorer:bootstrapped', () => true, CATCH_UP_MS, { afterId: mark[STOPPED] });
    expect(data.from).to.equal(before + 1);
    await atTip(STOPPED);
    expect(events(STOPPED, 'explorer:reorganised')).to.have.length(0);
    expect(await recordsOn(STOPPED)).to.deep.equal(read);
  });
});
