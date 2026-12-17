import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// A node asks its peers whether they can reach it. With every other node down it has
// no peer, and a node with no peer asks nobody (fluxNetworkHelper
// availabilityCanBeAnswered): its silence says nothing of whether it can be reached,
// so it holds no reachability verdict against itself. Silent observers within one
// pass of a node that has peers are the unit suite's (ownStanding).
//
// Three nodes: the subject's only observers are the other two, and both are held
// down.

const SUBJECT = 1;
const OBSERVERS = [0, 2];
const REACHABILITY_MESSAGES = [
  'Flux communication is limited, other nodes on the network cannot reach yours through API calls',
  'Flux is not available for outside communication',
];
// shared.js availabilityRecheckMs: how soon a failed availability check is run again.
const AVAILABILITY_RECHECK_MS = 20000;

describe('a node whose observers do not answer holds itself in service', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const client = (i) => env.clients[i];
  let held = [];

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await client(SUBJECT).waitForEvent('availability:checked', (d) => d.available === true, 240000);
    await Promise.all(OBSERVERS.map((i) => crashFluxos(client(i).container, { hold: true })));
    held = OBSERVERS;
  });

  afterTeardown(async function () {
    if (env) await Promise.all(held.map((i) => releaseFluxos(client(i).container).catch(() => {})));
    await env?.teardown();
  });

  it('asks no observer once it has no peer, and holds no reachability verdict against itself', async function () {
    this.timeout(300000);
    const node = client(SUBJECT);
    const refusals = async () => (await node.getTestCounters())?.['availability:refused']?.noPeer ?? 0;
    const before = await refusals();
    // Canary: the check is asked, and refused for want of a peer. Once refused no
    // check is in flight, and none runs after.
    await waitFor(async () => (await refusals()) > before, {
      timeout: 180000, interval: 2000, label: 'the availability check refused with no peer',
    });
    await assertNoEvent(node, 'availability:checked', () => true, 3 * AVAILABILITY_RECHECK_MS);
    const dos = (await node.getDOSState()).data;
    expect(REACHABILITY_MESSAGES).to.not.include(dos.dosMessage);
    expect(dos.dosState).to.equal(0);
  });
});
