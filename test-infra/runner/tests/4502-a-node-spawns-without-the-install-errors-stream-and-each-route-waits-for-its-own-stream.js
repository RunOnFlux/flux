/*
 * A node reaches spawning readiness once it holds the streams the spawner reads
 * (apprunning, appinstalling, apptemp), with apperrors still incomplete; each
 * location route waits for its own stream; and the node answers a peer for a
 * stream it holds while declining one it does not.
 *
 * Every peer of the node under test holds apprunning, appinstalling and apptemp
 * from the moment it starts (it listens 0 minutes to them) and never holds
 * apperrors: it listens far longer than the suite to that stream, and every
 * other peer declines it, so nobody syncs it either. The node under test listens
 * far longer than the suite to every stream, so whatever it holds it synced.
 *
 * The late node asks every peer it has (its completions are set above the
 * fleet's size), so the node under test is asked for every stream.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { waitForDaemonReady, waitForNodeStatus, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { askToBeDialed } from '../framework/peer-topology.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { listenEvery } from '../framework/coupled-knobs.js';

const subnet = getSubnetConfig();
const keyOf = (index) => `${subnet.nodeIp(index + 1)}:16127`;

const NEVER = listenEvery(600);
const ALL_BUT_ERRORS = { ...listenEvery(0), apperrors: 600 };

const UNDER_TEST = 2;
// deferredNodes holds back the last index.
const LATE = 4;

const fresh = (path) => `${path}?_=${Date.now()}`;

describe('a node spawns without the install errors stream', function () {
  let env;
  let node;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      deferredNodes: 1,
      syncedNodes: [],
      configOverrides: { fluxapps: { appSyncListenMinutes: ALL_BUT_ERRORS } },
      nodeConfigOverrides: {
        [UNDER_TEST]: { fluxapps: { appSyncListenMinutes: NEVER } },
        [LATE]: { fluxapps: { appSyncListenMinutes: NEVER, appSyncMinCompletions: 10 } },
      },
    });
    node = env.clients[UNDER_TEST];
    await bootAndPeer(env);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('reaches READY with apperrors still incomplete', async function () {
    this.timeout(240000);
    await waitFor(async () => (await node.getTestState('orchestrator')).state === 'READY', {
      timeout: 200000, interval: 2000, label: 'the node under test reached READY',
    });
    const { completeStreams } = await node.getTestState('orchestrator');
    // The session and instruction logs are held by every node of a fleet with no session log.
    expect([...completeStreams].sort(), 'READY without the streams the spawner reads, or with apperrors')
      .to.deep.equal(['appinstalling', 'appinstructions', 'apprunning', 'apptemp', 'sessionrevocations']);
    // The canary: it holds them because it synced them, not by listening.
    const credited = new Set(node.getEventBuffer()
      .filter((e) => e.event === 'ephemeralSync:streamComplete' && !e.data.held)
      .map((e) => e.data.syncType));
    expect([...credited].sort()).to.deep.equal(['appinstalling', 'apprunning', 'apptemp']);
  });

  it('answers the routes of the streams it holds and refuses install errors with 503', async function () {
    this.timeout(60000);
    const locations = await node.request('GET', fresh('/apps/locations'));
    const installing = await node.request('GET', fresh('/apps/installinglocations'));
    const errors = await node.request('GET', fresh('/apps/installingerrorslocations'));
    expect(locations.status, JSON.stringify(locations.data)).to.equal(200);
    expect(installing.status, JSON.stringify(installing.data)).to.equal(200);
    expect(errors.status, 'a route answered from a stream the node does not hold').to.equal(503);
    expect(errors.headers['retry-after']).to.be.a('string');
  });

  it('answers a peer for apprunning and declines its apperrors request', async function () {
    this.timeout(300000);
    const mark = node.getLastEventId();
    const late = await env.startNode(LATE);
    await waitForDaemonReady(late);
    await waitForNodeStatus(late, (d) => d.confirmed === true, 60000);
    await env.startDiscovery([LATE]);
    await askToBeDialed(late, node);

    await node.waitForEvent(
      'sync:refused',
      (d) => d.syncType === 'fluxappinstallingerrorssync' && d.peer === keyOf(LATE),
      180000,
      { afterId: mark },
    );
    const answered = await late.waitForEvent(
      'ephemeralSync:peerComplete',
      (d) => d.syncType === 'apprunning' && d.peer === keyOf(UNDER_TEST),
      120000,
    );
    expect(answered.data.peer).to.equal(keyOf(UNDER_TEST));
    const declinedRunning = node.getEventBuffer().filter((e) => e.id > mark && e.event === 'sync:refused'
      && e.data.syncType === 'fluxapprunningsync' && e.data.peer === keyOf(LATE));
    expect(declinedRunning, 'the node declined a stream it holds').to.deep.equal([]);
  });
});
