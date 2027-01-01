/*
 * A peer that does not answer a node's port test is left out of the draw for a while
 * and then asked again, so a node whose every peer was away for a moment finds one
 * that tests its port.
 *
 * Every peer is a stub, and none answers at first. The node asks each of the three
 * once, a second apart, and is then left with nobody to ask for the rest of the time
 * the first is left out. All three answer before that time is over.
 *
 * What this does not show: the call that keeps UPnP ports open, which leaves out the
 * same peers. It goes out every eight minutes, and the unit suite covers it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const AVAILABILITY_LISTENING = 'availability:listening';
const FAILED_PEER_MS = 45000;
// Passes come one or two seconds apart: many, were a peer not left out.
const QUIET_MS = 15000;

describe('a peer that answered no port test', function () {
  const NODE = 0;
  const PEERS = [1, 2, 3];
  let env;
  dumpLogsOnFailure(() => env);

  const stub = (i) => env.stubPeerClients.get(i);
  const asked = () => Promise.all(PEERS.map((i) => stub(i).portProbesAsked()));
  const passed = async () => {
    const tally = (await env.clients[NODE].getTestCounters())['availability:pass']?.passed ?? {};
    return Object.values(tally).reduce((sum, count) => sum + count, 0);
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 1 + PEERS.length,
      stubPeers: PEERS,
      configOverrides: {
        testCheckpointsHeldAtStart: [AVAILABILITY_LISTENING],
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          appsPortCheck: {
            timeoutsMs: {
              default: 3000, error: 2000, failure: 1000, dos: 3000, appError: 2000,
            },
            failedPeerMs: FAILED_PEER_MS,
          },
        },
      },
    });
    await Promise.all(PEERS.map((i) => stub(i).dropPortProbes()));
    await bootAndPeer(env);
    await env.clients[NODE].releaseCheckpoint(AVAILABILITY_LISTENING);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is not asked again while it is left out, with no other peer to ask', async function () {
    this.timeout(120000);
    await waitFor(async () => (await asked()).every((count) => count >= 1), {
      timeout: 60000, interval: 250, label: 'every peer asked for a port test',
    });
    const last = Date.now();

    await waitFor(() => Date.now() > last + QUIET_MS, { timeout: 2 * QUIET_MS, interval: 500, label: 'many passes have gone by' });

    expect(await asked(), 'port tests asked of each peer').to.deep.equal([1, 1, 1]);
    expect(await passed(), 'fixture: no port test passed').to.equal(0);
  });

  it('is asked again once its time is over, and tests the port', async function () {
    this.timeout(180000);
    await Promise.all(PEERS.map((i) => stub(i).dropPortProbes(false)));

    await waitFor(async () => (await passed()) > 0, {
      timeout: 2 * FAILED_PEER_MS, interval: 1000, label: 'a port test passed',
    });
  });
});
