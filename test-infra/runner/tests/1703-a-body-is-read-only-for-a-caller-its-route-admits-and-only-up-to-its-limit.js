/*
 * A route reads a request's body only once its headers have shown a caller it admits, and only up
 * to its limit, through the route's real wiring; and the node goes on serving.
 *
 * Each body is declared over the limit. A route that reads it answers 413 before reading any of
 * it; a route that refuses the caller first answers Unauthorized, which is the proof that the body
 * was never read. A body at the limit is the canary: it is handled, not refused. Form fields and
 * multipart bodies are taken only by a route that declares them.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { fluxosPid } from '../framework/container.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { controlFetch } from '../framework/control-fetch.js';

// The largest body a route reads: one that carries an app specification or a raw transaction
// (routeTableV1's SPEC_BODY_LIMIT), any other (routeBuilder's DEFAULT_BODY_BYTES), one a Flux
// node calls (NODE_BODY_BYTES), and the payment callback (paymentRelayService's MAX_BODY_SIZE).
const SPEC_BODY_BYTES = 3 * 1024 * 1024;
const DEFAULT_BODY_BYTES = 100 * 1024;
const NODE_BODY_BYTES = 1024 * 1024;
const CALLBACK_BODY_BYTES = 10000;

// POST routes anyone may call: the body is read for every caller.
const OPEN = [
  '/apps/calculatefiatandfluxprice',
  '/apps/verifyappregistrationspecifications',
  '/apps/verifyappupdatespecifications',
  '/daemon/createmultisig',
  '/daemon/createrawtransaction',
  '/daemon/decoderawtransaction',
  '/daemon/decodescript',
  '/daemon/getaddressbalance',
  '/daemon/getaddressdeltas',
  '/daemon/getaddressmempool',
  '/daemon/getaddresstxids',
  '/daemon/getaddressutxos',
  '/daemon/getblockhashes',
  '/daemon/getspentinfo',
  '/daemon/sendrawtransaction',
  '/daemon/verifymessage',
  '/id/checkprivilege',
  '/id/providesign',
  '/id/verifylogin',
];

// POST routes that admit a signed-in caller or the Flux team: the body is read only for one of
// them. /apps/appexec names its app in the body, so the headers decide only that its caller is
// signed in.
const ADMITTED = [
  '/apps/appexec',
  '/apps/appregister',
  '/apps/appupdate',
  '/apps/checkdockerexistance',
  '/apps/getpublickey',
  '/flux/broadcastmessage',
  '/id/logoutspecificsession',
];

// The routes that carry an app specification or a raw transaction.
const CARRIES_SPEC = new Set([
  '/apps/appregister',
  '/apps/appupdate',
  '/apps/calculatefiatandfluxprice',
  '/apps/verifyappregistrationspecifications',
  '/apps/verifyappupdatespecifications',
  '/daemon/createrawtransaction',
  '/daemon/decoderawtransaction',
  '/daemon/decodescript',
  '/daemon/sendrawtransaction',
  '/id/providesign',
]);
const limitOf = (route) => (CARRIES_SPEC.has(route) ? SPEC_BODY_BYTES : DEFAULT_BODY_BYTES);

// Three nodes, peered, so routes gated on a settled boot and on policy reach their handlers.
const SUBJECT = 1;

describe('a body is read only for a caller its route admits, and only up to its limit', function () {
  let env;
  dumpLogsOnFailure(() => env);

  let node;
  let pidBefore;

  // request() sends the body as JSON text: {"a":"x…"}, `bytes` long on the wire.
  const post = (route, bytes, zelidauth) => node.request('POST', route, {
    body: { a: 'x'.repeat(bytes - 8) },
    headers: { 'Content-Type': 'text/plain', ...(zelidauth ? { zelidauth } : {}) },
  });

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, tickerAutostart: false });
    await bootAndPeer(env);
    node = env.clients[SUBJECT];
    pidBefore = await fluxosPid(node.container);
    expect(pidBefore, 'FluxOS running').to.be.a('number');
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('handles a body at the limit', async function () {
    this.timeout(60000);
    for (const route of ['/daemon/verifymessage', '/daemon/decoderawtransaction']) {
      const res = await post(route, limitOf(route));
      expect(res.status, `${route} ${JSON.stringify(res.data).slice(0, 200)}`).to.equal(200);
    }
  });

  // The fields as they are, where request() makes JSON of a string.
  const sendForm = (route, fields) => controlFetch(`${node.url}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: fields,
  });

  it('takes a login as form fields, as a wallet sends it, and no other route does', async function () {
    this.timeout(60000);
    const login = await sendForm('/id/verifylogin', 'address=1abc&message=short&signature=s');
    expect(login.status).to.equal(200);
    expect((await login.json()).data.message, 'the fields were not read').to.equal('Flux ID is not valid');
    expect((await sendForm('/daemon/decoderawtransaction', 'hexstring=00ff')).status).to.equal(415);
  });

  it('refuses a multipart body on a route that takes no upload', async function () {
    this.timeout(60000);
    expect((await node.upload('/id/verifylogin', { 'a.txt': 'content' })).status).to.equal(415);
  });

  for (const route of OPEN) {
    it(`answers a body over the limit with 413 on ${route}, to anyone`, async function () {
      this.timeout(60000);
      const res = await post(route, limitOf(route) + 1024);
      expect(res.status, JSON.stringify(res.data).slice(0, 200)).to.equal(413);
      expect(res.data?.data?.message).to.equal(`A request body is at most ${limitOf(route)} bytes`);
    });
  }

  for (const route of ADMITTED) {
    it(`refuses an anonymous caller on ${route} without reading its body`, async function () {
      this.timeout(60000);
      const res = await post(route, limitOf(route) + 1024);
      expect(res.status, JSON.stringify(res.data).slice(0, 200)).to.equal(200);
      expect(res.data?.data?.message).to.equal('Unauthorized. Access denied.');
    });

    it(`answers a body over the limit with 413 on ${route}, to the Flux team`, async function () {
      this.timeout(60000);
      const res = await post(route, limitOf(route) + 1024, node.zelidauth);
      expect(res.status, JSON.stringify(res.data).slice(0, 200)).to.equal(413);
    });
  }

  it('reads no more of a Flux node\'s request than a node sends', async function () {
    this.timeout(60000);
    const res = await post('/flux/checkappavailability', NODE_BODY_BYTES + 1024);
    expect(res.status, JSON.stringify(res.data).slice(0, 200)).to.equal(413);
    expect(res.data?.data?.message).to.equal(`A request body is at most ${NODE_BODY_BYTES} bytes`);
  });

  it('refuses a request no Flux node signed on a route a Flux node calls', async function () {
    this.timeout(60000);
    const res = await post('/flux/checkappavailability', 64);
    expect(res.data?.data?.message).to.equal('Unauthorized. Access denied.');
  });

  it('reads no more of a wallet\'s callback than a callback is', async function () {
    this.timeout(60000);
    const res = await post('/payment/verifypayment', CALLBACK_BODY_BYTES + 1024);
    expect(res.status, JSON.stringify(res.data).slice(0, 200)).to.equal(413);
  });

  it('goes on serving, on the FluxOS process it started with', async function () {
    this.timeout(60000);
    const version = await node.request('GET', '/flux/version');
    expect(version.status).to.equal(200);
    expect(await fluxosPid(node.container)).to.equal(pidBefore);
  });
});
