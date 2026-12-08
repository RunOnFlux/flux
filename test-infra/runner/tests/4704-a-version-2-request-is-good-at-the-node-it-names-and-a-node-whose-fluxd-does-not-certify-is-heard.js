/*
 * On a network whose floor reads version 2, a version 2 request is good at the
 * node it names alone: the node it names takes it, another node refuses it, and
 * an addressed route refuses one that names nobody, or names null. A node whose
 * fluxd refuses to certify (its key store will not sign) holds no certificate,
 * signs in version 1 as the release before does, and every node takes what it
 * announces; once its fluxd certifies, it takes a certificate at fluxd's next
 * report, unrestarted. A node fluxd no longer confirms is still the node it was, and takes
 * a request for it; a node whose fluxd has not yet named its collateral answers a
 * signed route 503 until boot's deadline, and 403 after it, out of service with a
 * DOS naming the condition, until fluxd names it.
 *
 * The requests are made here, as a node makes them: a fresh runtime key under a
 * certificate the listed node key signed for the sender's collateral, so each is
 * refused at the recipient check alone. The route is /flux/keepupnpportsopen,
 * which answers 401 for a body it cannot verify and goes on to the caller's
 * ports for one it can. The caller here serves no API port, so a request taken
 * ends in the route's own 503, which carries no body; a node that does not know
 * its collateral yet answers 503 with a Retry-After and says so.
 *
 * Out of reach: a node whose fluxd stops certifying while it runs; a certificate
 * past its expiry (unit tests, runtimeKey.test.js).
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { version2Request } from '../framework/runtime-key.js';
import {
  setNodeStatus, clearNodeStatus, enableRpcFailure, disableRpcFailure, setCertifyRefused,
} from '../framework/daemon-control.js';
import { restartFluxos } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const NODES = 5;
const REAL = [0, 1, 2, 3, 4];
// fluxd refuses to certify on this node, and certifies on every other.
const UNCERTIFIED = 4;
const CERTIFYING = REAL.filter((i) => i !== UNCERTIFIED);
// The request's sender, the node it names, and a node it does not name.
const SENDER = 1;
const NAMED = 3;
const OTHER = 2;
// minimumFluxOSAllowedVersion in ZelBack/config/networks/mainnet.js.
const FLOOR = '8.22.0';
// How long every other node has to take one of a node's announcements.
const HEARD_MS = 180000;
// How long a node takes to read a change of its confirmation: fluxd's status is
// read every 30 s.
const CONFIRMATION_MS = 90000;
const REFUSED = 'refused';
const IDENTITY_UNKNOWN = 'identity unknown';
const OUT_OF_SERVICE = 'out of service';
// The boot condition a node out of service names in its DOS (utils/bootDeadline).
const UNNAMED = 'fluxd naming this node\'s collateral';
const TAKEN = 'taken';

describe('a version 2 request is good at the node it names, and an uncertified node is heard', function () {
  let env;
  const subnet = getSubnetConfig();

  dumpLogsOnFailure(() => env);

  const counter = async (i, name, ...path) => {
    let node = (await env.clients[i].getTestCounters())[name];
    for (const key of path) node = node?.[key];
    return node ?? 0;
  };
  const collateralOf = (i) => env.turnHolderOf(i + 1).collateral;

  // A keep-alive request from SENDER, for `to`, posted to node `at`: whether the
  // node refused it, did not know its collateral yet, was out of service, or took it.
  const keepAliveAt = async (at, to) => {
    const body = await version2Request({
      collateral: collateralOf(SENDER),
      nodePrivkey: env.nodeKeyOf(SENDER + 1).privkey,
      to,
      fields: { apiPort: 16127, ports: [16127], timestamp: Math.floor(Date.now() / 1000) },
    });
    const res = await env.clients[at].request('POST', '/flux/keepupnpportsopen', { body });
    if (res.status === 401) return REFUSED;
    if (res.status === 403) return OUT_OF_SERVICE;
    if (res.status === 503 && res.headers['retry-after']) return IDENTITY_UNKNOWN;
    return TAKEN;
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      certifyingNodes: REAL,
      certifyRefusedNodes: [UNCERTIFIED],
      configOverrides: { runtimeKeySignsFrom: FLOOR },
    });
    await bootAndPeer(env);
    await waitFor(async () => (await Promise.all(CERTIFYING.map((i) => env.clients[i].getTestState('runtimeKey'))))
      .every((s) => s?.certified === true), { timeout: 120000, interval: 2000, label: 'every certifying node certified' });
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('a request is taken by the node it names', async function () {
    this.timeout(30000);
    expect(await keepAliveAt(NAMED, collateralOf(NAMED))).to.equal(TAKEN);
  });

  it('a request for one node is refused by another', async function () {
    this.timeout(30000);
    expect(await keepAliveAt(OTHER, collateralOf(NAMED))).to.equal(REFUSED);
  });

  it('a request that names no node is refused by an addressed route', async function () {
    this.timeout(30000);
    expect(await keepAliveAt(NAMED, undefined)).to.equal(REFUSED);
  });

  it('a request whose recipient is null is refused, by an addressed route or not', async function () {
    this.timeout(30000);
    expect(await keepAliveAt(NAMED, null)).to.equal(REFUSED);
  });

  it('a node whose fluxd does not certify signs in version 1, and every node takes its announcement', async function () {
    this.timeout(HEARD_MS + 60000);
    expect(await env.clients[UNCERTIFIED].getTestState('runtimeKey')).to.include({ certified: false });
    const peers = REAL.filter((i) => i !== UNCERTIFIED);
    const before = {
      v1: await counter(UNCERTIFIED, 'signer:version', '1'),
      v2: await counter(UNCERTIFIED, 'signer:version', '2'),
    };
    const marks = REAL.map((i) => env.clients[i].getLastEventId());
    const app = await buildSeedableApp({ env, name: `e2euncert${Date.now()}`, instances: 1 });
    await installOnNodes(env, app, [UNCERTIFIED]);
    await Promise.all(peers.map((i) => env.clients[i].waitForEvent(
      'network:apprunning',
      (d) => d.ip?.split(':')[0] === subnet.nodeIp(UNCERTIFIED + 1) && (d.apps ?? []).some((a) => a?.name === app.spec.name),
      HEARD_MS,
      { afterId: marks[i] },
    )));
    expect(await counter(UNCERTIFIED, 'signer:version', '1'), 'it signed in version 1').to.be.above(before.v1);
    expect(await counter(UNCERTIFIED, 'signer:version', '2'), 'it signed in version 2').to.equal(before.v2);
  });

  it('a node whose fluxd starts certifying takes a certificate at fluxd\'s next report, unrestarted', async function () {
    this.timeout(120000);
    const mark = env.clients[UNCERTIFIED].getLastEventId();
    expect(await env.clients[UNCERTIFIED].getTestState('runtimeKey'), 'fixture: the node holds no certificate').to.include({ certified: false });
    await setCertifyRefused(subnet.nodeIp(UNCERTIFIED + 1), false);
    await env.clients[UNCERTIFIED].waitForEvent('runtimeKey:certified', () => true, 60000, { afterId: mark });
    expect(await env.clients[UNCERTIFIED].getTestState('runtimeKey')).to.include({ certified: true });
    const restarted = env.clients[UNCERTIFIED].getEventBuffer().some((e) => e.id > mark && e.event === 'boot:settled');
    expect(restarted, 'FluxOS restarted').to.equal(false);
  });

  it('a node fluxd no longer confirms still takes a request for it', async function () {
    this.timeout(CONFIRMATION_MS + 60000);
    const namedIp = subnet.nodeIp(NAMED + 1);
    const mark = env.clients[NAMED].getLastEventId();
    await setNodeStatus(namedIp, 'EXPIRED');
    try {
      await env.clients[NAMED].waitForEvent('confirmation:changed', (d) => d.confirmed === false, CONFIRMATION_MS, { afterId: mark });
      expect(await keepAliveAt(NAMED, collateralOf(NAMED))).to.equal(TAKEN);
    } finally {
      await clearNodeStatus(namedIp);
    }
  });

  it('a node whose fluxd has not yet named its collateral answers a signed route 503, and takes it once fluxd does', async function () {
    this.timeout(CONFIRMATION_MS * 2 + 150000);
    const namedIp = subnet.nodeIp(NAMED + 1);
    await enableRpcFailure(namedIp);
    try {
      await restartFluxos(env.clients[NAMED].container);
      await waitFor(async () => (await keepAliveAt(NAMED, collateralOf(NAMED))) === IDENTITY_UNKNOWN, {
        timeout: CONFIRMATION_MS, interval: 2000, label: 'the named node answers 503',
      });
    } finally {
      await disableRpcFailure(namedIp);
    }
    await waitFor(async () => (await keepAliveAt(NAMED, collateralOf(NAMED))) === TAKEN, {
      timeout: CONFIRMATION_MS, interval: 2000, label: 'the named node takes the request again',
    });
  });

  it('a node whose fluxd has not named its collateral when boot stops waiting is out of service until fluxd does', async function () {
    this.timeout(CONFIRMATION_MS * 3 + 150000);
    const named = env.clients[NAMED];
    const namedIp = subnet.nodeIp(NAMED + 1);
    const dosMessage = async () => (await named.getDOSState())?.data?.dosMessage ?? '';
    await enableRpcFailure(namedIp);
    try {
      await restartFluxos(named.container);
      await waitFor(async () => (await keepAliveAt(NAMED, collateralOf(NAMED))) === OUT_OF_SERVICE, {
        timeout: CONFIRMATION_MS, interval: 2000, label: 'the named node answers 403',
      });
      expect(await dosMessage(), 'what its API says').to.include(UNNAMED);
    } finally {
      await disableRpcFailure(namedIp);
    }
    await waitFor(async () => (await keepAliveAt(NAMED, collateralOf(NAMED))) === TAKEN, {
      timeout: CONFIRMATION_MS, interval: 2000, label: 'the named node takes the request again',
    });
    expect(await dosMessage(), 'the DOS once fluxd named the node').to.not.include(UNNAMED);
  });
});
