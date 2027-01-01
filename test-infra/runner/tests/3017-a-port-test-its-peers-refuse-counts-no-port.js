/*
 * A node whose peers refuse its port tests stays in service: a refusal names no port,
 * so no port is counted, and the same port is put to another peer until one tests it.
 *
 * A peer that cannot verify the asker answers with an error and tests nothing, as it
 * answers with an error when it reaches no port. Three failed ports fill the node's
 * list here and two counts after that take it out of service, so five refusals read as
 * shut ports would; the node is refused twice as often. The same peers then find
 * something else on the port, and the same thresholds take the node out of service.
 *
 * Every peer is a stub, so every peer the node can draw refuses. The node asks no peer
 * again that it once failed to reach, and its first port test comes before the stubs
 * answer, so that test is held until they do.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const AVAILABILITY_LISTENING = 'availability:listening';
const PORTS_DOS_PREFIX = 'Ports tested from outside failed';
const THRESHOLDS = { dos: 8, portsHighEdge: 3, portsLowEdge: 1 };
// countPortFailure in ZelBack/src/services/appMonitoring/availabilityChecker.js.
const COUNTED_A_FAILURE = 4;
const FAILURES_TO_DOS = THRESHOLDS.portsHighEdge + THRESHOLDS.dos / COUNTED_A_FAILURE;

describe('a port test its peers refuse counts no port', function () {
  const NODE = 0;
  const PEERS = [1, 2, 3];
  let env;
  dumpLogsOnFailure(() => env);

  const passes = async (outcome) => {
    const tally = (await env.clients[NODE].getTestCounters())['availability:pass']?.[outcome] ?? {};
    return Object.values(tally).reduce((sum, count) => sum + count, 0);
  };
  const dos = async () => (await env.clients[NODE].getDOSState()).data;
  const eachPeer = (act) => Promise.all(PEERS.map((i) => act(env.stubPeerClients.get(i))));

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
            thresholds: THRESHOLDS,
          },
        },
      },
    });
    await eachPeer((peer) => peer.refusePortProbe());
    await bootAndPeer(env);
    await env.clients[NODE].releaseCheckpoint(AVAILABILITY_LISTENING);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('keeps the node in service through twice the refusals that shut ports would need', async function () {
    this.timeout(540000);
    await waitFor(async () => (await passes('refused')) + (await passes('unreachable')) >= 2 * FAILURES_TO_DOS, {
      timeout: 480000, interval: 1000, label: `${2 * FAILURES_TO_DOS} port tests a peer answered`,
    });

    expect(await passes('unreachable'), 'refusals read as shut ports').to.equal(0);
    const { dosState, dosMessage } = await dos();
    expect([dosState, dosMessage]).to.deep.equal([0, null]);
  });

  it('takes it out of service once the same peers find something else on the port', async function () {
    this.timeout(240000);
    await eachPeer(async (peer) => {
      await peer.answerPortProbeForeign();
      await peer.refusePortProbe(false);
    });

    await waitFor(async () => (await dos()).dosMessage?.startsWith(PORTS_DOS_PREFIX) === true, {
      timeout: 180000, interval: 1000, label: 'the node is out of service for its ports',
    });
  });

  it('returns it to service once they reach it', async function () {
    this.timeout(240000);
    const passed = await passes('passed');
    await eachPeer((peer) => peer.answerPortProbeForeign(false));

    await waitFor(async () => (await dos()).dosMessage === null, {
      timeout: 180000, interval: 1000, label: 'the node is back in service',
    });
    expect(await passes('passed'), 'canary: a port test passed').to.be.above(passed);
  });
});
