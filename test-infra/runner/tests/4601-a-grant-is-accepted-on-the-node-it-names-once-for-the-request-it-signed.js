/*
 * A grant-authenticated request is accepted by the node it names, once, for the body it
 * signed, while its grant is genuine, current and for this network; anything else is
 * refused before its route runs. A browser on another origin may send a grant's headers:
 * the node's CORS preflight answer allows them.
 *
 * The route is POST /apps/getpublickey, which any signed-in user may call: past its
 * privilege check an empty body answers "Input parameters missing.", before it
 * "Unauthorized. Access denied.", and the guard's own refusals are HTTP statuses. So
 * each answer says which of the three decided it, and nothing past the check runs.
 *
 * The replay table is in MongoDB: a request accepted before a restart is refused after
 * it. The restarted node syncs the session log from its peers before it accepts
 * grants again, and a fresh request after the restart is the canary that it does.
 *
 * flux-spec's own vectors cover every way the verifier refuses; each refusal here is one
 * the node must reach with its own state: its own address, its clock, the body its
 * server read, the replay table, the network it runs on.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { SESSION_LIMITS } from '@runonflux/flux-spec';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { controlFetch } from '../framework/control-fetch.js';
import { appOwnerKey, otherOwnerKeys } from '../framework/keys.js';
import {
  holdsRevocationLog, resend, sessionFor, sessionGrantsConfig, startSessionLog, strayKey,
} from '../framework/session-grants.js';

const ROUTE = '/apps/getpublickey';
const AUTHORISED = 'Input parameters missing.';
const UNAUTHORISED = 'Unauthorized. Access denied.';
const HOUR_MS = 60 * 60 * 1000;

// Never index 0 (every backward arc wraps onto it).
const A = 1;
const B = 2;

const messageOf = (res) => res.data?.data?.message;

describe('a grant is accepted on the node it names, once', function () {
  let env;
  let session;
  const grants = sessionGrantsConfig();
  dumpLogsOnFailure(() => env);

  const ask = (s, index, opts = {}) => s.request(env.clients[index], 'POST', ROUTE, { body: {}, ...opts });

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, configOverrides: grants });
    await bootAndPeer(env);
    await startSessionLog(env.clients, grants);
    session = sessionFor(appOwnerKey());
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is authorised as its owner on each node it names', async function () {
    this.timeout(60000);
    for (const index of [A, B]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await ask(session, index);
      expect(res.status, `node ${index}`).to.equal(200);
      expect(messageOf(res), `node ${index}`).to.equal(AUTHORISED);
    }
  });

  it('lets a browser on another origin send a grant\'s headers, and keep that answer for two hours', async function () {
    this.timeout(30000);
    const res = await controlFetch(`${env.clients[A].url}${ROUTE}`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://home.runonflux.io',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,signature,signature-input,content-digest,flux-target,content-type',
      },
    });
    expect(res.status).to.equal(204);
    expect(res.headers.get('access-control-allow-origin')).to.equal('*');
    expect(res.headers.get('access-control-allow-headers').split(','))
      .to.include.members(['authorization', 'signature', 'signature-input', 'content-digest', 'flux-target', 'content-type']);
    expect(res.headers.get('access-control-max-age')).to.equal('7200');
    const answer = await controlFetch(`${env.clients[A].url}/flux/version`, { headers: { Origin: 'https://home.runonflux.io' } });
    expect(answer.headers.get('access-control-expose-headers').split(',')).to.include('retry-after');
  });

  it('leaves a request carrying no credential to the route, which refuses it', async function () {
    this.timeout(30000);
    const res = await env.clients[A].request('POST', ROUTE, { body: {} });
    expect(res.status).to.equal(200);
    expect(messageOf(res)).to.equal(UNAUTHORISED);
  });

  it('accepts the legacy zelidauth header beside grants', async function () {
    this.timeout(30000);
    const { zelidauth } = await authenticate(env.clients[A].url, appOwnerKey());
    const res = await env.clients[A].request('POST', ROUTE, { body: {}, headers: { zelidauth } });
    expect(messageOf(res)).to.equal(AUTHORISED);
  });

  it('refuses a request signed for another node', async function () {
    this.timeout(30000);
    const { sent } = await ask(session, A);
    const res = await resend({ ...sent, url: sent.url.replace(env.clients[A].url, env.clients[B].url) });
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.match(/^the request is for .+, this is .+/);
  });

  it('refuses a request it has already accepted', async function () {
    this.timeout(30000);
    const first = await ask(session, A);
    expect(messageOf(first)).to.equal(AUTHORISED);
    const again = await resend(first.sent);
    expect(again.status).to.equal(401);
    expect(messageOf(again)).to.equal('This request has already been received');
  });

  it('refuses a body other than the one the request signed', async function () {
    this.timeout(30000);
    const sent = await session.prepare(env.clients[A], 'POST', ROUTE, { body: { name: 'signed' } });
    const res = await resend({ ...sent, init: { ...sent.init, body: JSON.stringify({ name: 'swapped' }) } });
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal('The request body is not the one its signature covers');
  });

  it('refuses a request presenting the grant\'s key that another key signed', async function () {
    this.timeout(30000);
    const res = await ask(session, A, { forgedBy: strayKey() });
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal('the request is not signed by the grant\'s key');
  });

  it('refuses a request signed outside the freshness window of its clock', async function () {
    this.timeout(30000);
    const res = await ask(session, A, { clockOffsetMs: -(SESSION_LIMITS.window + 60000) });
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.match(/^the request was signed \d+ s before this node's clock/);
  });

  it('refuses a grant for another network', async function () {
    this.timeout(30000);
    const res = await ask(sessionFor(appOwnerKey(), { network: 'testnet' }), A);
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal('the grant is for testnet, this node is on mainnet');
  });

  it('refuses a grant its Flux ID\'s wallet did not sign', async function () {
    this.timeout(30000);
    const res = await ask(sessionFor(appOwnerKey(), { signedBy: otherOwnerKeys()[0] }), A);
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal('the grant is not signed by its Flux ID');
  });

  it('refuses a grant that has expired', async function () {
    this.timeout(30000);
    const res = await ask(sessionFor(appOwnerKey(), { issued: Date.now() - 2 * HOUR_MS, lifetimeMs: HOUR_MS }), A);
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal('the grant has expired');
  });

  it('refuses a grant that lasts longer than the cap', async function () {
    this.timeout(30000);
    const res = await ask(sessionFor(appOwnerKey(), { lifetimeMs: SESSION_LIMITS.grantLifetime + HOUR_MS }), A);
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal(`a grant lasts at most ${SESSION_LIMITS.grantLifetime / HOUR_MS} hours`);
  });

  // Last: it restarts node A.
  it('still refuses a request it accepted before its FluxOS restarted', async function () {
    this.timeout(300000);
    const first = await ask(session, A);
    expect(messageOf(first)).to.equal(AUTHORISED);

    await env.restartNode(A);
    await waitFor(() => holdsRevocationLog(env.clients[A]), {
      timeout: 240000, interval: 2000, label: 'node A synced the session log after its restart',
    });

    const fresh = await ask(session, A);
    expect(messageOf(fresh), 'a fresh request after the restart').to.equal(AUTHORISED);
    const again = await resend(first.sent);
    expect(again.status).to.equal(401);
    expect(messageOf(again)).to.equal('This request has already been received');
  });
});
