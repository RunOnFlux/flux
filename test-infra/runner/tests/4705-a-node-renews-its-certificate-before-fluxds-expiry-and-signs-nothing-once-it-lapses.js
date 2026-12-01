/*
 * A node renews its certificate before the expiry fluxd gave it, however short,
 * and every peer takes what it signs across its renewals; once fluxd refuses to
 * certify, the certificate it holds lapses and the node signs nothing, in either
 * version.
 *
 * fluxd sets a certificate's expiry; here the stub gives the subject two-minute
 * certificates, which the node renews halfway through their life, so a node that
 * renewed only a day after taking one would lapse inside the first test. Each certificate's arrival is the runtimeKey:certified
 * event, which carries its expiry. The fleet certifies and its floor reads
 * version 2 (`runtimeKeySignsFrom` set to the harness's floor), as in 4701.
 *
 * Out of reach: fluxd's own seven-day expiry, and a lapse at that length.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { setCertificateLife, setCertifyRefused } from '../framework/daemon-control.js';
import { restartFluxos } from '../framework/container.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const NODES = 5;
const REAL = [0, 1, 2, 3, 4];
const SUBJECT = 2;
// minimumFluxOSAllowedVersion in ZelBack/config/networks/mainnet.js.
const FLOOR = '8.22.0';
// The life of the subject's certificates, and how many of them the first test lives through.
const LIFE_S = 120;
const LIFETIMES = 3;
// How long the peers are watched for an announcement, and the slack past a lapse.
const CHECK_MS = 60 * 1000;
// How long every other node has to take one of the subject's announcements.
const HEARD_MS = 180000;

describe('a node renews its certificate before fluxd\'s expiry, and signs nothing once it lapses', function () {
  let env;
  const subnet = getSubnetConfig();
  const subjectIp = subnet.nodeIp(SUBJECT + 1);
  const peers = REAL.filter((i) => i !== SUBJECT);
  let appCount = 0;

  dumpLogsOnFailure(() => env);

  const counter = async (i, name, ...path) => {
    let node = (await env.clients[i].getTestCounters())[name];
    for (const key of path) node = node?.[key];
    return node ?? 0;
  };
  const collateral = () => env.turnHolderOf(SUBJECT + 1).collateral;
  const takenFromSubject = () => Promise.all(peers.map((i) => counter(i, 'broadcast:certifiedBy', collateral(), 'inForce')));
  const refused = () => Promise.all(peers.map((i) => counter(i, 'broadcast:verified', 'v2', 'badSignature')));
  const apprunningOf = (app) => (d) => d.ip?.split(':')[0] === subjectIp && (d.apps ?? []).some((a) => a?.name === app.spec.name);
  const newApp = () => {
    appCount += 1;
    return buildSeedableApp({ env, name: `e2erenew${appCount}x${Date.now()}`, instances: 1 });
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      certifyingNodes: REAL,
      configOverrides: { runtimeKeySignsFrom: FLOOR },
    });
    await bootAndPeer(env);
    await waitFor(async () => (await Promise.all(REAL.map((i) => env.clients[i].getTestState('runtimeKey'))))
      .every((s) => s?.certified === true), { timeout: 120000, interval: 2000, label: 'every node certified' });
    // The subject takes its first short certificate when FluxOS starts again.
    await setCertificateLife(subjectIp, LIFE_S);
    const mark = env.clients[SUBJECT].getLastEventId();
    await restartFluxos(env.clients[SUBJECT].container);
    await env.clients[SUBJECT].waitForEvent(
      'runtimeKey:certified',
      (d) => d.notAfter * 1000 - Date.now() <= LIFE_S * 1000,
      120000,
      { afterId: mark },
    );
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('each certificate is renewed before it lapses, and every peer takes what the node signs across them', async function () {
    this.timeout(LIFETIMES * LIFE_S * 1000 + HEARD_MS + 120000);
    const mark = env.clients[SUBJECT].getLastEventId();
    const before = { taken: await takenFromSubject(), refused: await refused(), none: await counter(SUBJECT, 'signer:version', 'none') };
    const { notAfter: first } = await env.clients[SUBJECT].getTestState('runtimeKey');
    // A certificate that runs past LIFETIMES of them from the one held now.
    await env.clients[SUBJECT].waitForEvent(
      'runtimeKey:certified',
      (d) => d.notAfter >= first + (LIFETIMES - 1) * LIFE_S,
      LIFETIMES * LIFE_S * 1000,
      { afterId: mark },
    );

    const certified = env.clients[SUBJECT].getEventBuffer()
      .filter((e) => e.id > mark && e.event === 'runtimeKey:certified').map((e) => e.data);
    let held = first;
    certified.forEach(({ takenAt, notAfter }, n) => {
      expect(takenAt, `certificate ${n + 1} taken after the one before it lapsed`).to.be.at.most(held * 1000);
      held = notAfter;
    });

    const app = await newApp();
    const marks = REAL.map((i) => env.clients[i].getLastEventId());
    await installOnNodes(env, app, [SUBJECT]);
    await Promise.all(peers.map((i) => env.clients[i].waitForEvent('network:apprunning', apprunningOf(app), HEARD_MS, { afterId: marks[i] })));

    const takenNow = await takenFromSubject();
    peers.forEach((i, at) => expect(takenNow[at], `node ${i} took the subject's messages`).to.be.above(before.taken[at]));
    expect(await refused(), 'refused version 2 messages').to.deep.equal(before.refused);
    expect(await counter(SUBJECT, 'signer:version', 'none'), 'the subject had nothing to sign with').to.equal(before.none);
  });

  it('once fluxd refuses to certify, the certificate lapses and the node signs nothing, in either version', async function () {
    this.timeout(LIFE_S * 1000 + CHECK_MS * 2 + HEARD_MS + 60000);
    await setCertifyRefused(subjectIp, true);
    const { notAfter } = await env.clients[SUBJECT].getTestState('runtimeKey');
    await waitFor(() => Date.now() > notAfter * 1000, {
      timeout: LIFE_S * 1000 + CHECK_MS, interval: 2000, label: 'the subject\'s last certificate lapsed',
    });
    const before = {
      none: await counter(SUBJECT, 'signer:version', 'none'),
      v1: await counter(SUBJECT, 'signer:version', '1'),
      v2: await counter(SUBJECT, 'signer:version', '2'),
    };

    const app = await newApp();
    const marks = REAL.map((i) => env.clients[i].getLastEventId());
    await installOnNodes(env, app, [SUBJECT]);
    // Canary: the subject reached the point of signing its announcement, and had nothing to sign with.
    await waitFor(async () => (await counter(SUBJECT, 'signer:version', 'none')) > before.none, {
      timeout: HEARD_MS, interval: 2000, label: 'the subject found nothing to sign with',
    });
    await Promise.all(peers.map((i) => assertNoEvent(env.clients[i], 'network:apprunning', apprunningOf(app), CHECK_MS, { afterId: marks[i] })));
    expect(await counter(SUBJECT, 'signer:version', '1'), 'the subject signed in version 1').to.equal(before.v1);
    expect(await counter(SUBJECT, 'signer:version', '2'), 'the subject signed in version 2').to.equal(before.v2);
  });
});
