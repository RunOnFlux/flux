/*
 * A node that nobody can answer completes each app-state stream once it has heard
 * that stream, with its peer set up, for the stream's own listening time; only the
 * routes of the streams it holds answer; and losing its peers makes every stream
 * incomplete again.
 *
 * Every node listens far longer than the suite to every stream and none is synced,
 * so every request is declined and nothing completes by sync. The harness network
 * has no session log, so that stream is held from the moment the peer set is up. The node under test
 * listens 1, 2, 3 and 4 minutes to appinstalling, apptemp, apprunning and apperrors:
 * 2, 4, 6 and 8 blocks at two blocks a minute. Blocks are driven one at a time
 * after its peer set is up, and each step is read once the node has counted the
 * block (`heardBlocks` in its orchestrator snapshot), so a read cannot land
 * between a block arriving and the node counting it. Each stream's gate reports one edge
 * when it opens and one when it closes, with why (`<stream>Stream:back`, `:lost`).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock } from '../framework/daemon-control.js';
import {
  waitForDaemonReady, waitForConfirmed, waitForBlockProcessed, waitForPeerThreshold,
  waitForPeersBelowThreshold, waitForOrchestratorState, waitFor,
} from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { listenEvery, peerDeathMs, PARTITION_PEERS } from '../framework/coupled-knobs.js';

const UNDER_TEST = 1;
const OTHERS = [0, 2];
const NEVER = listenEvery(600);
// Why a stream's gate closes when the peer set goes (appSyncOrchestrator).
const PEERS_LOST = 'The peer set was lost: degraded, spawner paused';
const STAGED = {
  appinstalling: 1, apptemp: 2, apprunning: 3, apperrors: 4,
};
const ROUTES = {
  apprunning: '/apps/locations',
  appinstalling: '/apps/installinglocations',
  apperrors: '/apps/installingerrorslocations',
};
// The streams complete at each block count, in the snapshot's order. The session and
// instruction logs, which the harness network does not have, are held from the moment
// the peer set is up.
const SCHEDULE = [
  [1, ['sessionrevocations', 'appinstructions']],
  [2, ['appinstalling', 'sessionrevocations', 'appinstructions']],
  [3, ['appinstalling', 'sessionrevocations', 'appinstructions']],
  [4, ['apptemp', 'appinstalling', 'sessionrevocations', 'appinstructions']],
  [5, ['apptemp', 'appinstalling', 'sessionrevocations', 'appinstructions']],
  [6, ['apptemp', 'apprunning', 'appinstalling', 'sessionrevocations', 'appinstructions']],
  [7, ['apptemp', 'apprunning', 'appinstalling', 'sessionrevocations', 'appinstructions']],
  [8, ['apptemp', 'apprunning', 'appinstalling', 'apperrors', 'sessionrevocations', 'appinstructions']],
];

describe('each stream completes by listening at its own time', function () {
  let env;
  let node;
  dumpLogsOnFailure(() => env);

  const snapshot = () => node.getTestState('orchestrator');
  // The edges of each stream's gate since `after`, by stream: [edge, reason] in order.
  const edgesSince = (after) => Object.fromEntries(Object.keys(STAGED).map((stream) => [stream, node.getEventBuffer()
    .filter((e) => e.id > after && (e.event === `${stream}Stream:back` || e.event === `${stream}Stream:lost`))
    .map((e) => [e.event.split(':')[1], e.data.reason])]));
  // A route's readiness is decided before its cache, so a stream no longer held answers 503 at once.
  const routeStatus = async (path) => (await node.request('GET', path)).status;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncedNodes: [],
      tickerAutostart: false,
      configOverrides: {
        // Peer liveness at the partition setting, so losing the peer set is seen
        // within a bounded time.
        peers: PARTITION_PEERS,
        fluxapps: { appSyncListenMinutes: NEVER },
      },
      nodeConfigOverrides: { [UNDER_TEST]: { fluxapps: { appSyncListenMinutes: STAGED } } },
    });
    node = env.clients[UNDER_TEST];

    for (const client of env.clients) await waitForDaemonReady(client);
    await Promise.all(env.clients.map((c) => waitForConfirmed(c, true, 30000)));
    await advanceBlock();
    for (const client of env.clients) {
      await waitForBlockProcessed(client, (d) => d.height > env.initialHeight, 50000);
    }
    await env.startDiscovery();
    await waitForPeerThreshold(node, 120000);

    const { heardBlocks, completeStreams } = await snapshot();
    expect(heardBlocks, 'fixture: the node counted a block before its peer set was up').to.equal(0);
    expect(completeStreams, 'fixture: a stream was complete before any block was heard')
      .to.deep.equal(['sessionrevocations', 'appinstructions']);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('completes each stream at its own block, and only its route answers', async function () {
    this.timeout(300000);
    let height = env.initialHeight + 1;
    for (const [heard, expected] of SCHEDULE) {
      height += 1;
      await advanceBlock();
      await waitForBlockProcessed(node, (d) => d.height >= height, 30000);
      await waitFor(async () => (await snapshot()).heardBlocks >= heard, {
        timeout: 30000, interval: 250, label: `the node counted block ${heard}`,
      });
      const { heardBlocks, completeStreams } = await snapshot();
      expect(heardBlocks, 'the node counted more blocks than were driven').to.equal(heard);
      expect(completeStreams, `after ${heard} blocks`).to.deep.equal(expected);
      for (const [stream, path] of Object.entries(ROUTES)) {
        expect(await routeStatus(path), `${path} after ${heard} blocks`)
          .to.equal(expected.includes(stream) ? 200 : 503);
      }
    }
    const synced = node.getEventBuffer().filter((e) => e.event === 'ephemeralSync:streamComplete' && !e.data.held);
    expect(synced, 'fixture: a stream completed by sync, not by listening').to.deep.equal([]);
  });

  it('opens each stream\'s gate once, saying how long it was heard', function () {
    expect(edgesSince(0)).to.deep.equal(Object.fromEntries(Object.entries(STAGED)
      .map(([stream, minutes]) => [stream, [['back', `heard for ${minutes} minutes`]]])));
  });

  it('makes every stream incomplete when its peer set goes, and refuses every route', async function () {
    this.timeout(180000);
    const mark = node.getLastEventId();
    const below = waitForPeersBelowThreshold(node, 3 * peerDeathMs(PARTITION_PEERS), { afterId: mark });
    for (const index of OTHERS) await env.disconnectNode(index);
    await below;
    await waitForOrchestratorState(node, 'DEGRADED', 30000, { afterId: mark });

    const { completeStreams } = await snapshot();
    expect(completeStreams, 'a stream stayed complete after the peer set went').to.deep.equal([]);
    expect(edgesSince(mark), 'each gate closes once, saying the peers went')
      .to.deep.equal(Object.fromEntries(Object.keys(STAGED).map((stream) => [stream, [['lost', PEERS_LOST]]])));
    for (const path of Object.values(ROUTES)) {
      expect(await routeStatus(path), path).to.equal(503);
    }
  });
});
