/*
 * An app a node announces while its move is being made follows it to its new address
 * on every peer: a move carries the node's rows reported at the old address up to the
 * moment its address switches, here and on every peer alike.
 *
 * The node decides its move, then switches to it once no announcement is in flight.
 * An announcement taken between the two is reported at the old address, after the
 * move was decided. The suite holds the node's next announcement before it takes its
 * time, makes the move (the front proxy moves its API port 16127 to 16197), holds the
 * switch, lets the announcement go out from 16127, then lets the switch run. fluxd's
 * confirmation of the move is held, so the chain lists the node at 16127 throughout:
 * nothing evicts a row at 16127 and the node announces nothing at 16197. The
 * announcement is reported after the move was decided and before the switch, so a
 * peer moves it only with a move that carries what was reported up to the switch.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { holdConfirmation } from '../framework/daemon-control.js';
import { moveProxiedApiPort } from '../framework/node-address.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';

const SUBJECT = 1;
const PEERS = [2, 3];
const HOME_PORT = 16127;
const AWAY_PORT = 16197;
const BEFORE_CYCLE = 'apps:beforeAnnouncementCycle';
const BEFORE_SWITCH = 'ownAddress:beforeSwitch';
// Longer than the case runs.
const HELD_BLOCKS = 1000;
// An announcement cycle, and the move noticed once the proxy has moved.
const HELD_WITHIN_MS = 120000;

describe('an app a node announces while its move is made', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2emidmove${Date.now()}`;
  const node = (i) => env.clients[i];
  const at = (port) => `${node(SUBJECT).ip}:${port}`;
  const peerMarks = {};
  const rowsOn = async (i) => (await dbClient(i + 1).getAppLocations(appName)).map((row) => row.ip);

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, proxiedNodes: [SUBJECT], confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      instances: 1,
      compose: [{
        name: 'alpha',
        description: 'announced while its node moves',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => (await Promise.all(PEERS.map(rowsOn))).every((ips) => ips.includes(at(HOME_PORT))), {
      timeout: 180000, interval: 3000, label: 'every peer holds the app at the node\'s first port',
    });
  });

  after(async function () {
    this.timeout(60000);
    await node(SUBJECT)?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('is announced from the old address after the move is decided and before the node switches', async function () {
    this.timeout(4 * HELD_WITHIN_MS + 60000);
    await holdConfirmation(node(SUBJECT).ip, HELD_BLOCKS);
    PEERS.forEach((i) => { peerMarks[i] = node(i).getLastEventId(); });
    const mark = node(SUBJECT).getLastEventId();
    await node(SUBJECT).holdCheckpoint(BEFORE_CYCLE);
    await node(SUBJECT).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_CYCLE, HELD_WITHIN_MS, { afterId: mark });
    await node(SUBJECT).holdCheckpoint(BEFORE_SWITCH, at(AWAY_PORT));

    await moveProxiedApiPort(env, SUBJECT, AWAY_PORT);
    await node(SUBJECT).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_SWITCH && d.key === at(AWAY_PORT), HELD_WITHIN_MS, { afterId: mark });

    const announced = node(SUBJECT).getLastEventId();
    await node(SUBJECT).releaseCheckpoint(BEFORE_CYCLE);
    const running = await node(SUBJECT).waitForEvent('app:running', (d) => d.apps.some((a) => a.name === appName), HELD_WITHIN_MS, { afterId: announced });
    expect(running.data.ip, 'the announcement taken before the switch').to.equal(at(HOME_PORT));
    await node(SUBJECT).releaseCheckpoint(BEFORE_SWITCH, at(AWAY_PORT));
  });

  it('follows the node to its new address on every peer, leaving nothing at the old one', async function () {
    this.timeout(HELD_WITHIN_MS + 60000);
    await Promise.all(PEERS.map((i) => node(i).waitForEvent('locations:moved', (d) => d.from === at(HOME_PORT), HELD_WITHIN_MS, { afterId: peerMarks[i] })));

    for (const i of PEERS) {
      // eslint-disable-next-line no-await-in-loop
      expect(await rowsOn(i), `node ${i}'s rows for the app`).to.deep.equal([at(AWAY_PORT)]);
    }
  });
});
