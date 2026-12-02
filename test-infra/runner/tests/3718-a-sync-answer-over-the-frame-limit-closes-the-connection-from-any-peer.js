/*
 * A sync answer over the frame limit closes the connection unparsed, and nothing
 * of it is stored, whichever release sent it.
 *
 * JOINER boots cold with one answering stub peer and no other, so the stub is the
 * peer it asks. The answer is two pending messages, each under the per-message
 * limit and together over the frame limit, which only a sender batching by count
 * can produce. A stub peer that does not authenticate links stands for an older
 * release, and JOINER is legacy so that it would store an unpaid message from it.
 * An Arcane stub claims the capability that says it batches by bytes.
 *
 * The padding is a field storage drops, so each message is one the node would
 * store at any size.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { pendingMessage, pendingMessageOn } from '../framework/unpaid-messages.js';
import { advanceBlock } from '../framework/daemon-control.js';
import { waitForDaemonReady } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import limits from '../framework/message-limits.cjs';
import { afterTeardown } from '../framework/teardown-hook.js';

const { GOSSIP_MESSAGE_MAX_BYTES, PEER_FRAME_MAX_BYTES } = limits;

const ANSWERING = 0;
const JOINER = 1;
const PADDING = 'x'.repeat(GOSSIP_MESSAGE_MAX_BYTES - (64 * 1024));
const overTheLimit = (d, stub) => d.ip === stub.ip && d.reason === 'frameLimit';

describe('a sync answer over the frame limit closes the connection, from any peer', function () {
  const stamp = Date.now();

  // Boots JOINER into an answer of two padded messages, and returns what it needs.
  async function joinThroughAnAnswerOverTheLimit(hookCtx, label, fleet) {
    const env = await createTestEnv({
      hookCtx, nodes: 2, deferredNodes: 1, stubPeers: [ANSWERING], answeringSyncPeers: [ANSWERING], ...fleet,
    });
    const apps = await Promise.all(['a', 'b'].map((part) => buildSeedableApp({ env, name: `e2eframe${label}${part}${stamp}`, instances: 1 })));
    const stub = env.stubPeerClients.get(ANSWERING);
    await stub.answerSyncWith({
      fluxapptempsync: apps.map((app) => ({ ...pendingMessage(app), padding: PADDING })),
    });
    expect((PADDING.length * apps.length), 'the answer is over the frame limit').to.be.above(PEER_FRAME_MAX_BYTES);

    const joiner = await env.startNode(JOINER);
    const mark = joiner.getLastEventId();
    await waitForDaemonReady(joiner);
    await env.startDiscovery([JOINER]);
    // A held message is checked once the registry is built, which a processed block starts.
    await advanceBlock();
    return {
      env, apps, stub, joiner, mark,
    };
  }

  // eslint-disable-next-line no-restricted-syntax
  for (const [label, fleetOptions] of [
    ['count', { legacyNodes: [JOINER] }],
    ['bytes', { arcaneStubPeers: [ANSWERING] }],
  ]) {
    describe(`from a peer that batches by ${label}`, function () {
      let fleet;

      dumpLogsOnFailure(() => fleet?.env);

      before(async function () {
        this.timeout(600000);
        fleet = await joinThroughAnAnswerOverTheLimit(this, label, fleetOptions);
      });

      afterTeardown(async function () {
        await fleet?.env?.teardown();
      });

      it('closes on a sync answer it asked for, over the limit, and stores none of it', async function () {
        this.timeout(300000);
        const { apps, stub, joiner, mark } = fleet;

        await joiner.waitForEvent('peers:frameDropped', (d) => overTheLimit(d, stub), 240000, { afterId: mark });
        await joiner.waitForEvent('peers:removed', (d) => d.ip === stub.ip, 60000, { afterId: mark });

        const held = await Promise.all(apps.map((app) => pendingMessageOn(joiner, app.hash)));
        expect(held, 'nothing of the answer was taken').to.deep.equal([null, null]);
      });
    });
  }
});
