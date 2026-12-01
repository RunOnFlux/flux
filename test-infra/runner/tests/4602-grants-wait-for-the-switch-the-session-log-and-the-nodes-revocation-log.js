/*
 * A node accepts grants only once its switch admits them, the network's session log has
 * started and it holds every revocation in it; revocations are recorded and relayed from
 * the log's first block whatever the switch.
 *
 * The fleet stops at the block before the log's first, every node holding the empty log,
 * then the chain is driven into it, so each case runs on the side of that block it is
 * about. Node S runs with its switch above the version floor, as a release that does not
 * yet accept grants.
 *
 * A grant issued before the log's first block is refused once the log has started: the
 * session is made before that block exists.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { assertNoEvent } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { appOwnerKey, otherOwnerKeys } from '../framework/keys.js';
import {
  approachSessionLog, enterSessionLog, grantsSwitchedOff, postRevocation, sessionFor, sessionGrantsConfig,
} from '../framework/session-grants.js';

const ROUTE = '/apps/getpublickey';
const AUTHORISED = 'Input parameters missing.';
const NOT_READY = 'Node is not yet ready to accept session grants';

// Never index 0 (every backward arc wraps onto it).
const A = 1;
const B = 2;
const S = 3;

const messageOf = (res) => res.data?.data?.message;

describe('grants wait for the switch and the session log', function () {
  let env;
  let early;
  const grants = sessionGrantsConfig();
  const off = grantsSwitchedOff();
  const revoker = otherOwnerKeys()[1];
  dumpLogsOnFailure(() => env);

  const ask = (s, index) => s.request(env.clients[index], 'POST', ROUTE, { body: {} });
  const recorded = (line) => (data) => data?.line === line;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, configOverrides: grants, nodeConfigOverrides: { [S]: off },
    });
    await bootAndPeer(env);
    await approachSessionLog(env.clients, grants);
    early = sessionFor(appOwnerKey());
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('answers a grant before the log starts as not ready, to be asked again', async function () {
    this.timeout(30000);
    const res = await ask(early, A);
    expect(res.status).to.equal(503);
    expect(res.headers['retry-after']).to.equal('30');
    expect(messageOf(res)).to.equal(NOT_READY);
  });

  it('refuses a revocation before the log starts, and relays nothing', async function () {
    this.timeout(60000);
    const signed = sessionFor(revoker).revocation();
    const marks = env.clients.map((c) => c.getLastEventId());
    const res = await postRevocation(env.clients[A], signed);
    expect(res.status).to.equal(400);
    expect(messageOf(res)).to.equal('The session log has not started on this network');
    for (const index of [B, S]) {
      // eslint-disable-next-line no-await-in-loop
      await assertNoEvent(env.clients[index], 'session:revocationRecorded', recorded(signed.line), 10000, { afterId: marks[index] });
    }
  });

  it('refuses a grant on a node whose switch is above the version floor', async function () {
    this.timeout(30000);
    const res = await ask(early, S);
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal(`Session grants are accepted from FluxOS ${off.sessionGrantsFrom} as the network's minimum version`);
  });

  it('authorises a grant once the chain has entered the log', async function () {
    this.timeout(120000);
    await enterSessionLog(env.clients, grants);
    const res = await ask(sessionFor(appOwnerKey()), A);
    expect(res.status).to.equal(200);
    expect(messageOf(res)).to.equal(AUTHORISED);
  });

  it('refuses a grant issued before the log\'s first block', async function () {
    this.timeout(30000);
    const res = await ask(early, A);
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal('the grant is issued before this network\'s session log starts');
  });

  it('still refuses grants on the switched-off node once the log has started', async function () {
    this.timeout(30000);
    const res = await ask(sessionFor(appOwnerKey()), S);
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal(`Session grants are accepted from FluxOS ${off.sessionGrantsFrom} as the network's minimum version`);
  });

  it('records and relays a revocation from the switched-off node', async function () {
    this.timeout(60000);
    const signed = sessionFor(revoker).revocation();
    const marks = env.clients.map((c) => c.getLastEventId());
    const res = await postRevocation(env.clients[S], signed);
    expect(res.status).to.equal(200);
    expect(messageOf(res)).to.equal('Revocation recorded and broadcast');
    await Promise.all([A, B].map((index) => env.clients[index].waitForEvent(
      'session:revocationRecorded', recorded(signed.line), 30000, { afterId: marks[index] },
    )));
  });
});
