// upgrades-from: release
/*
 * Below the version floor that reads version 2, a node whose fluxd certifies its
 * runtime key holds the certificate and still signs as the release before does;
 * nodes of the release before and of this one take each other's messages both
 * ways and keep their links.
 *
 * This is the network every node is on until the floor is raised: the latest
 * release runs beside this one, and the floor is mainnet's
 * (minimumFluxOSAllowedVersion), below `runtimeKeySignsFrom`. Every node's fluxd certifies, so the new nodes hold
 * certificates they must not yet sign under; the release before never asks.
 *
 * Out of reach: the floor rising mid-run. A network's floor arrives with a release
 * (its profile); a fleet whose floor reads version 2 is 4701's.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const NODES = 5;
const REAL = [0, 1, 2, 3, 4];
// The release before, on either side of the middle; this release on the rest.
const OLD = [1, 3];
const NEW = REAL.filter((i) => !OLD.includes(i));
// CLOSE_CODES in ZelBack/src/services/utils/FluxPeerSocket.js.
const INVALID_MSG = [4016, 4017];

describe('below the floor a certified node signs as the release before, and both hear each other', function () {
  let env;
  const subnet = getSubnetConfig();
  let bootMark;
  let appCount = 0;

  dumpLogsOnFailure(() => env);

  const counter = async (i, name, ...path) => {
    let node = (await env.clients[i].getTestCounters())[name];
    for (const key of path) node = node?.[key];
    return node ?? 0;
  };

  // `announcer` announces a new app; every other node takes the announcement.
  const heardFrom = async (announcer) => {
    appCount += 1;
    const marks = REAL.map((i) => env.clients[i].getLastEventId());
    const app = await buildSeedableApp({ env, name: `e2emix${appCount}x${Date.now()}`, instances: 1 });
    await installOnNodes(env, app, [announcer]);
    await Promise.all(REAL.filter((i) => i !== announcer).map((i) => env.clients[i].waitForEvent(
      'network:apprunning',
      (d) => d.ip?.split(':')[0] === subnet.nodeIp(announcer + 1) && (d.apps ?? []).some((a) => a?.name === app.spec.name),
      180000,
      { afterId: marks[i] },
    )));
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      certifyingNodes: REAL,
      nodeImageTags: Object.fromEntries(OLD.map((i) => [i, BASE_TAG])),
    });
    bootMark = REAL.map((i) => env.clients[i].getLastEventId());
    await bootAndPeer(env);
    // Precondition: every node of this release holds a certificate it must not sign under.
    await waitFor(async () => (await Promise.all(NEW.map((i) => env.clients[i].getTestState('runtimeKey'))))
      .every((s) => s?.certified === true), { timeout: 120000, interval: 2000, label: 'every new node certified' });
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('a node of this release announces in version 1, and every node of the release before takes it', async function () {
    this.timeout(300000);
    const announcer = NEW[1];
    const before = await counter(announcer, 'signer:version', '2');
    await heardFrom(announcer);
    expect(await counter(announcer, 'signer:version', '1'), 'it signed in version 1').to.be.above(0);
    expect(await counter(announcer, 'signer:version', '2'), 'it signed in version 2').to.equal(before);
  });

  it('a node of the release before announces, and every node of this release takes it', async function () {
    this.timeout(300000);
    const before = await Promise.all(NEW.map((i) => counter(i, 'broadcast:verified', 'v1', 'ok')));
    await heardFrom(OLD[0]);
    const after = await Promise.all(NEW.map((i) => counter(i, 'broadcast:verified', 'v1', 'ok')));
    NEW.forEach((i, at) => expect(after[at], `node ${i} took the release before's broadcast`).to.be.above(before[at]));
  });

  it('no node signs in version 2 or refuses one, and none closes a connection for a message', async function () {
    this.timeout(30000);
    for (const i of NEW) {
      // eslint-disable-next-line no-await-in-loop
      expect(await counter(i, 'signer:version', '2'), `node ${i} signed in version 2`).to.equal(0);
    }
    REAL.forEach((i) => {
      const events = env.clients[i].getEventBuffer().filter((e) => e.id > bootMark[i]);
      expect(events.some((e) => e.event === 'peers:added'), `node ${i} held a peer`).to.equal(true);
      const closed = events.filter((e) => e.event === 'peers:removed' && INVALID_MSG.includes(e.data?.closeCode));
      expect(closed, `node ${i} closed a connection for a message`).to.deep.equal([]);
    });
  });
});
