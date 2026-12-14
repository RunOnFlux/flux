/*
 * A recovery the explorer could not finish runs again when its wait is over, and not
 * before: the blocks fluxd announces meanwhile are read and leave the wait alone. Once
 * the recovery can finish, the explorer processes every block it was behind.
 *
 * fluxd refuses the node one block, which sends the explorer to its recovery, and the
 * node's mongod refuses the delete the recovery restores the payment records with. A
 * block is announced every second or so from then on, each read inside READ_MS, so a
 * wait a block could end would run the recovery at the first of them. The recoveries
 * are counted by the node (explorer:recovery).
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock, clearRpcFailures, failRpc } from '../framework/daemon-control.js';
import { failCommands } from '../framework/mongo-control.js';
import { waitFor } from '../framework/wait.js';
import { sleepUnlessInfraDead } from '../framework/infra-death.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const RETRY_MS = 45000;
const READ_MS = 3000;
const BLOCK_SPACING_MS = 1000;
// What the refused block's own retry and a recovery take.
const SLACK_MS = 10000;

describe('a recovery that failed waits its time out, whatever blocks fluxd announces', function () {
  let env;
  let client;
  let release;
  dumpLogsOnFailure(() => env);

  const recoveries = async () => (await client.getTestCounters())['explorer:recovery'] ?? 0;

  async function blockRead() {
    const mark = client.getLastEventId();
    const { currentHeight } = await advanceBlock();
    await client.waitForEvent('daemon:polled', (d) => d.height === currentHeight, READ_MS, { afterId: mark });
    return currentHeight;
  }

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 1,
      awaitPolicy: false,
      credentialNodes: [0],
      zmqTopics: { 0: ['hashblockheight'] },
      configOverrides: {
        // Only an announced block is read inside READ_MS.
        daemon: { subscriptions: { silenceThresholdMs: 600000 } },
        fluxapps: { daemonInfoIntervalMs: 600000, explorerRecoveryRetryMs: RETRY_MS },
      },
    });
    [client] = env.clients;
    await client.waitForEvent('explorer:ready', () => true, 300000);
    await waitFor(async () => {
      const height = await blockRead();
      await client.waitForEvent('block:processed', (d) => d.height === height, READ_MS);
      return true;
    }, { timeout: 60000, interval: 0, label: 'the node processes a block as it is announced' });
  });

  after(async function () {
    this.timeout(60000);
    await release?.().catch(() => {});
    await env?.teardown();
  });

  it('runs the recovery once while its wait lasts, then again, and catches up', async function () {
    this.timeout(240000);
    const before = await recoveries();
    release = await failCommands(1, 'zelcashdata', 'zelappshashes', { commands: ['delete'] });
    await failRpc(client.ip, 'getblock', { times: 1000000 });
    await blockRead();
    await waitFor(async () => await recoveries() === before + 1, { timeout: SLACK_MS, interval: 200, label: 'the first recovery runs' });
    const failedAt = Date.now();
    await clearRpcFailures(client.ip);

    // Blocks go on being announced until the wait is nearly over.
    let blocks = 0;
    const counts = new Set();
    while (Date.now() - failedAt < RETRY_MS - SLACK_MS) {
      // eslint-disable-next-line no-await-in-loop
      await blockRead();
      blocks += 1;
      // eslint-disable-next-line no-await-in-loop
      counts.add(await recoveries());
      // eslint-disable-next-line no-await-in-loop
      await sleepUnlessInfraDead(BLOCK_SPACING_MS);
    }
    expect(blocks, 'blocks read during the wait').to.be.at.least(10);
    expect([...counts], 'recoveries seen after each block').to.deep.equal([before + 1]);

    const failed = await release();
    release = null;
    expect(failed, 'deletes mongod refused the recovery').to.be.at.least(1);
    const mark = client.getLastEventId();
    await waitFor(async () => await recoveries() === before + 2, { timeout: 2 * SLACK_MS, interval: 200, label: 'the recovery runs again when its wait is over' });
    const height = await blockRead();
    await client.waitForEvent('block:processed', (d) => d.height === height, SLACK_MS, { afterId: mark });
  });
});
