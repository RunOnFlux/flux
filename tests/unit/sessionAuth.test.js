const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const express = require('express');
const request = require('supertest');
const { SessionClient, approvalFor, buildApproval, buildDelegation, buildGrant, newNonce, p2pkhAddressOf, rawSessionSigner, signLine, signSessionRequest } = require('@runonflux/flux-spec-crypto');
const { registerRoutes } = require('../../ZelBack/src/routeBuilder');
const { requestBody } = require('../../ZelBack/src/services/utils/requestBody');
const sessionStores = require('../../ZelBack/src/services/sessionGrants/sessionStores');
const sessionLog = require('../../ZelBack/src/services/sessionGrants/sessionLog');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const verificationHelperUtils = require('../../ZelBack/src/services/verificationHelperUtils');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const { PUBLIC } = require('../../ZelBack/src/services/utils/privileges');

const NODE = '203.0.113.7:16127';
const OTHER = '203.0.113.8:16127';

describe('the session grant route guard', () => {
  let owner;
  let team;
  let signer;
  let handlers;
  let app;

  const NONE = Object.freeze({ privilege: PUBLIC, teamApproval: false });

  before(() => {
    owner = { kind: 'btc', privateKey: new Uint8Array(32).fill(21) };
    owner.address = p2pkhAddressOf(owner.privateKey);
    team = { kind: 'btc', privateKey: new Uint8Array(32).fill(22) };
    team.address = p2pkhAddressOf(team.privateKey);
    signer = rawSessionSigner('Ed25519', new Uint8Array(32).fill(23));
  });

  beforeEach(() => {
    handlers = {
      answer: (req, res) => res.json({ caller: req.sessionCaller ?? null, body: req.body }),
    };
    app = express();
    app.set('env', 'test');
    app.use(requestBody);
    registerRoutes(app, [
      { method: 'get', path: '/read', auth: NONE, module: handlers, fn: 'answer' },
      { method: 'post', path: '/write', auth: NONE, module: handlers, fn: 'answer' },
      { method: 'get', path: '/change', auth: { privilege: PUBLIC, teamApproval: true }, module: handlers, fn: 'answer' },
      { method: 'get', path: '/apps/x/:appname', auth: { privilege: PUBLIC, teamApproval: true, scope: 'control' }, module: handlers, fn: 'answer' },
      { method: 'get', path: '/download', auth: { privilege: PUBLIC, teamApproval: false, signedUrl: true }, module: handlers, fn: 'answer' },
    ]);
    sinon.stub(fluxNetworkHelper, 'getKnownLocalSocketAddress').returns(NODE);
    sinon.stub(serviceHelper, 'semverAtLeast').returns(true);
    sinon.stub(sessionStores, 'recordNonce').resolves(true);
    sinon.stub(sessionStores, 'recordApproval').resolves(true);
    sinon.stub(sessionStores, 'revocationCutoff').resolves(null);
    sinon.stub(sessionLog, 'logStart').resolves(0);
    globalState.setSyncStreamComplete('sessionrevocations', true);
  });

  afterEach(() => {
    sinon.restore();
    globalState.setSyncStreamComplete('sessionrevocations', false);
  });

  const grantFor = (wallet) => {
    const { line } = buildGrant({ network: config.network, fluxid: wallet.address, keyid: signer.keyid, lifetimeMs: 1_800_000 });
    return { grant: line, sig: signLine(line, wallet) };
  };

  const signed = async ({
    method = 'GET', target, body, fluxTarget = NODE, wallet = owner, extra = {},
  }) => signSessionRequest(
    { method, target, body: body === undefined ? undefined : Buffer.from(body), fluxTarget },
    {
      signer, created: Math.floor(Date.now() / 1000), nonce: newNonce(), credential: { ...grantFor(wallet), ...extra },
    },
  );

  const send = (method, target, headers, body) => {
    let r = request(app)[method](target);
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    if (body !== undefined) r = r.set('content-type', 'application/json').send(body);
    return r;
  };

  it('passes a request with no grant through untouched', async () => {
    const res = await request(app).get('/read').set('zelidauth', 'zelid=a&signature=b&loginPhrase=c');
    expect(res.status).to.equal(200);
    expect(res.body.caller).to.equal(null);
  });

  it('verifies a signed request and attaches its caller', async () => {
    const res = await send('get', '/read', await signed({ target: '/read' }));
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.caller).to.include({ fluxid: owner.address, team: false, scope: null });
    sinon.assert.calledOnce(sessionStores.recordNonce);
  });

  it('refuses a grant until the version floor admits grants, and while revocations or its own address are not known', async () => {
    serviceHelper.semverAtLeast.returns(false);
    expect((await send('get', '/read', await signed({ target: '/read' }))).status).to.equal(401);
    serviceHelper.semverAtLeast.returns(true);
    globalState.setSyncStreamComplete('sessionrevocations', false);
    expect((await send('get', '/read', await signed({ target: '/read' }))).status).to.equal(503);
    globalState.setSyncStreamComplete('sessionrevocations', true);
    fluxNetworkHelper.getKnownLocalSocketAddress.returns(null);
    expect((await send('get', '/read', await signed({ target: '/read' }))).status).to.equal(503);
  });

  it('refuses a grant while the session log has not started, and one issued before the log starts', async () => {
    sessionLog.logStart.resolves(null);
    const notStarted = await send('get', '/read', await signed({ target: '/read' }));
    expect(notStarted.status).to.equal(503);
    sessionLog.logStart.resolves(Date.now() + 60_000);
    const before = await send('get', '/read', await signed({ target: '/read' }));
    expect(before.status).to.equal(401);
    expect(before.body.data.message).to.match(/before this network's session log starts/);
    sinon.assert.notCalled(sessionStores.recordNonce);
  });

  it('refuses a request for another node, and a repeat of one already received', async () => {
    const other = await send('get', '/read', await signed({ target: '/read', fluxTarget: OTHER }));
    expect(other.status).to.equal(401);
    sessionStores.recordNonce.resolves(false);
    const repeat = await send('get', '/read', await signed({ target: '/read' }));
    expect(repeat.status).to.equal(401);
    expect(repeat.body.data.message).to.match(/already been received/);
  });

  it('accepts a body the signature covers, and refuses another body under the same signature', async () => {
    const body = JSON.stringify({ appname: 'myapp' });
    const headers = await signed({ method: 'POST', target: '/write', body });
    const ok = await send('post', '/write', headers, body);
    expect(ok.status, JSON.stringify(ok.body)).to.equal(200);
    expect(ok.body.body).to.deep.equal({ appname: 'myapp' });
    const swapped = await send('post', '/write', headers, JSON.stringify({ appname: 'otherapp' }));
    expect(swapped.status).to.equal(401);
  });

  it('asks a team caller on a changing route for an approval, for this node, used once', async () => {
    sinon.stub(verificationHelperUtils, 'fluxSupportTeamZelids').returns([team.address]);
    const without = await send('get', '/change', await signed({ target: '/change', wallet: team }));
    expect(without.status).to.equal(403);

    const approval = buildApproval({
      network: config.network, fluxid: team.address, keyid: signer.keyid, method: 'GET', target: '/change', targets: [NODE, OTHER],
    });
    const extra = approvalFor(approval, signLine(approval.line, team), NODE);
    const approved = await send('get', '/change', await signed({ target: '/change', wallet: team, extra }));
    expect(approved.status, JSON.stringify(approved.body)).to.equal(200);
    expect(approved.body.caller.team).to.equal(true);

    sessionStores.recordApproval.resolves(false);
    const reused = await send('get', '/change', await signed({ target: '/change', wallet: team, extra }));
    expect(reused.status).to.equal(403);

    const owners = await send('get', '/change', await signed({ target: '/change' }));
    expect(owners.status, 'an owner on the same route needs no approval').to.equal(200);
  });

  it('carries a delegation and the route\'s scope to the privilege check', async () => {
    const delegate = { kind: 'btc', privateKey: new Uint8Array(32).fill(24) };
    delegate.address = p2pkhAddressOf(delegate.privateKey);
    const d = buildDelegation({
      network: config.network, fluxid: owner.address, to: delegate.address, app: 'myapp', scopes: ['control'], lifetimeMs: 86_400_000,
    });
    const extra = { delegation: d.line, 'delegation-sig': signLine(d.line, owner) };
    const res = await send('get', '/apps/x/myapp', await signed({ target: '/apps/x/myapp', wallet: delegate, extra }));
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.caller.scope).to.equal('control');
    expect(res.body.caller.delegationCredential.delegation).to.equal(d.line);
  });

  it('takes a signed URL only on a route that admits one', async () => {
    const client = new SessionClient({ signer, ...grantFor(owner), fetch: async () => {} });
    const download = await client.signedUrl('/download', { target: NODE });
    const ok = await request(app).get(download);
    expect(ok.status, JSON.stringify(ok.body)).to.equal(200);
    expect(ok.body.caller.fluxid).to.equal(owner.address);
    const elsewhere = await request(app).get((await client.signedUrl('/read', { target: NODE })));
    expect(elsewhere.body.caller, 'a URL credential on another route is not a credential').to.equal(null);
  });
});
