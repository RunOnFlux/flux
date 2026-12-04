/*
 * A fleet whose fluxd certifies each node's runtime key, on a network whose
 * version floor reads version 2, signs every message in version 2 and with nothing
 * else, takes each other's messages, and keeps its links; a version 2 message
 * certified by a key the list does not show for its collateral is refused, and
 * the peer that relays five of them is dropped.
 *
 * The floor: `runtimeKeySignsFrom` is set to the harness's own floor
 * (minimumFluxOSAllowedVersion in ZelBack/config/networks/mainnet.js), as a
 * network whose floor has reached the release does. Every node is Arcane, so its
 * links authenticate and every message after the handshake is sealed.
 *
 * An app is registered through the subject's own door, unpaid: its admitting frame
 * is signed in version 2, and every node stores the message under the subject's
 * collateral.
 *
 * The forgery is a real runtime key's signature under a well-formed certificate
 * for a listed node's collateral, made by a key that is not that node's: it fails
 * only at the certificate's signer, the check this property rests on. It arrives
 * from a stub peer the subject holds unsigned (no link), as a relay would send it.
 *
 * Out of reach: fluxd answers certifyruntimekey on fluxos.sock alone, and the stub
 * answers it on the RPC port a harness node reaches it on; the socket path is the
 * image's (flux_iso) to prove.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { buildAppSpec, registerApp } from '../framework/app-helper.js';
import { nodeKey } from '../framework/keys.js';
import { dbClient } from '../framework/db-client.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { freshKey, version2Broadcast } from '../framework/runtime-key.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const NODES = 5;
const REAL = [0, 1, 2, 3, 4];
const STUB = 5;
// The subject: the middle of the ring, and the node the stub relays to.
const SUBJECT = 2;
// Where an app runs, so its announcement is a version 2 broadcast the others hear.
const ANNOUNCER = 3;
// minimumFluxOSAllowedVersion in ZelBack/config/networks/mainnet.js.
const FLOOR = '8.22.0';
// noteBadMessage in ZelBack/src/services/fluxCommunication.js.
const BAD_MESSAGES_TO_DROP = 5;
// CLOSE_CODES in ZelBack/src/services/utils/FluxPeerSocket.js.
const INVALID_MSG = [4016, 4017];
const BAD_ORIGIN = [4004, 4007];

describe('a fleet whose fluxd certifies signs in version 2 and hears itself', function () {
  let env;
  let stub;
  const subnet = getSubnetConfig();
  const stubIp = subnet.nodeIp(STUB + 1);
  let bootMark;

  dumpLogsOnFailure(() => env);

  const counter = async (i, name, ...path) => {
    let node = (await env.clients[i].getTestCounters())[name];
    for (const key of path) node = node?.[key];
    return node ?? 0;
  };
  const collateralOf = (i) => env.turnHolderOf(i + 1).collateral;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES + 1,
      stubPeers: [STUB],
      stubPeeredWith: { [STUB]: [SUBJECT] },
      certifyingNodes: REAL,
      configOverrides: { runtimeKeySignsFrom: FLOOR },
    });
    bootMark = REAL.map((i) => env.clients[i].getLastEventId());
    await bootAndPeer(env);
    stub = env.stubPeerClients.get(STUB);
    // Precondition: every node holds a certificate before any test reads one.
    await waitFor(async () => {
      const states = await Promise.all(REAL.map((i) => env.clients[i].getTestState('runtimeKey')));
      return states.every((s) => s?.certified === true);
    }, { timeout: 120000, interval: 2000, label: 'every node certified' });
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('every node holds a certificate of the node key the list shows for it', async function () {
    this.timeout(30000);
    const states = await Promise.all(REAL.map((i) => env.clients[i].getTestState('runtimeKey')));
    states.forEach((state, i) => {
      expect(state, `node ${i}`).to.include({ certified: true, nodeKey: env.nodeKeyOf(i + 1).pubkey, signsUnder: env.nodeKeyOf(i + 1).pubkey });
    });
  });

  it('a node\'s app announcement is a version 2 broadcast every other node takes', async function () {
    this.timeout(300000);
    const before = await Promise.all(REAL.map(async (i) => ({
      v1: await counter(i, 'signer:version', '1'),
      v2: await counter(i, 'signer:version', '2'),
      ok: await counter(i, 'broadcast:verified', 'v2', 'ok'),
      bad: await counter(i, 'broadcast:verified', 'v2', 'badSignature'),
    })));
    const marks = REAL.map((i) => env.clients[i].getLastEventId());
    const app = await buildSeedableApp({ env, name: `e2erk${Date.now()}`, instances: 1 });
    await installOnNodes(env, app, [ANNOUNCER]);

    await Promise.all(REAL.filter((i) => i !== ANNOUNCER).map((i) => env.clients[i].waitForEvent(
      'network:apprunning',
      (d) => d.ip?.split(':')[0] === subnet.nodeIp(ANNOUNCER + 1),
      180000,
      { afterId: marks[i] },
    )));

    const after = await Promise.all(REAL.map(async (i) => ({
      v1: await counter(i, 'signer:version', '1'),
      v2: await counter(i, 'signer:version', '2'),
      ok: await counter(i, 'broadcast:verified', 'v2', 'ok'),
      bad: await counter(i, 'broadcast:verified', 'v2', 'badSignature'),
    })));
    expect(after[ANNOUNCER].v2, 'the announcer signed in version 2').to.be.above(before[ANNOUNCER].v2);
    REAL.forEach((i) => {
      expect(after[i].v1, `node ${i} signed in version 1`).to.equal(before[i].v1);
      expect(after[i].bad, `node ${i} refused a version 2 signature`).to.equal(before[i].bad);
    });
    REAL.filter((i) => i !== ANNOUNCER).forEach((i) => {
      expect(after[i].ok, `node ${i} took a version 2 broadcast`).to.be.above(before[i].ok);
    });
  });

  it('every node\'s links authenticate, and none is closed for what a peer sent', async function () {
    this.timeout(30000);
    REAL.forEach((i) => {
      const events = env.clients[i].getEventBuffer().filter((e) => e.id > bootMark[i]);
      expect(events.some((e) => e.event === 'peers:linkAuthenticated'), `node ${i} authenticated a link`).to.equal(true);
      const closedForWhatItGot = events.filter((e) => e.event === 'peers:removed' && INVALID_MSG.includes(e.data?.closeCode));
      expect(closedForWhatItGot, `node ${i} closed a connection for a message`).to.deep.equal([]);
    });
  });

  it('an app registered through a node is signed under its collateral, counted against its payment address, and held by every node', async function () {
    this.timeout(120000);
    const spec = buildAppSpec({ name: `e2erkreg${Date.now()}` });
    const result = await registerApp(env.clients[SUBJECT].url, nodeKey(1), spec);
    expect(result.status, JSON.stringify(result.data)).to.equal('success');
    let rows = [];
    await waitFor(async () => {
      rows = await Promise.all(REAL.map((i) => dbClient(i + 1).pendingMessage(result.data)));
      return rows.every(Boolean);
    }, { timeout: 60000, interval: 2000, label: 'every node holds the pending message' });
    // A version 2 admission counts against the payment address the list shows for the collateral.
    const listed = (await env.clients[SUBJECT].getNodeList())
      .find((node) => `${node.txhash}:${Number(node.outidx)}` === collateralOf(SUBJECT));
    expect(listed?.payment_address, 'the list shows the subject\'s payment address').to.be.a('string');
    rows.forEach((row, i) => {
      expect(row.originKey, `node ${i}`).to.equal(listed.payment_address);
      expect(row.origin, `node ${i}`).to.include({ version: 2, from: collateralOf(SUBJECT) });
    });
  });

  it('a version 2 message certified by a key the list does not show is refused, and its relay dropped after five', async function () {
    this.timeout(120000);
    const victim = 1;
    const forger = freshKey();
    const refusedBefore = await counter(SUBJECT, 'broadcast:verified', 'v2', 'badSignature');
    const mark = env.clients[SUBJECT].getLastEventId();
    const frames = await Promise.all(Array.from({ length: BAD_MESSAGES_TO_DROP }, (_, n) => version2Broadcast({
      collateral: collateralOf(victim),
      certifiedBy: forger.privkey,
      data: { type: 'fluxpolicyseq', version: 1, seq: 1000 + n },
    })));
    expect((await stub.sendRaw(frames)).sent, 'the stub holds the subject').to.be.at.least(1);

    await waitFor(async () => (await counter(SUBJECT, 'broadcast:verified', 'v2', 'badSignature')) - refusedBefore >= BAD_MESSAGES_TO_DROP, {
      timeout: 60000, interval: 1000, label: 'the subject refused every forgery',
    });
    await env.clients[SUBJECT].waitForEvent(
      'peers:removed',
      (d) => d.ip === stubIp && BAD_ORIGIN.includes(d.closeCode),
      60000,
      { afterId: mark },
    );
  });
});
