const { expect } = require('chai');
const crypto = require('node:crypto');
const express = require('express');
const request = require('supertest');
const apicache = require('apicache');
const { SpecConstraintsV9 } = require('@runonflux/flux-spec');

const {
  registerRoutes, chainFor, DEFAULT_BODY_BYTES, LIMITS, NODE_BODY_BYTES,
} = require('../../ZelBack/src/routeBuilder');
const routeTable = require('../../ZelBack/src/routeTableV1');
const { requireBootSettled, rejectQueryParameters } = require('../../ZelBack/src/services/utils/routeGuards');
const cacheGroups = require('../../ZelBack/src/services/utils/cacheGroups');
const sinon = require('sinon');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const { Privilege, PUBLIC } = require('../../ZelBack/src/services/utils/privileges');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const appInstaller = require('../../ZelBack/src/services/appLifecycle/appInstaller');
const { SessionCaller } = require('../../ZelBack/src/services/sessionGrants/sessionCaller');
const { NodeForm } = require('../../ZelBack/src/services/nodeRequests/nodeRequest');

// apicache.clear() with no target empties the store but leaves each entry's
// expiry timer armed; clearing entry by entry stops both.
function clearCache() {
  apicache.getIndex().all.forEach((key) => apicache.clear(key));
}

const NONE = Object.freeze({ privilege: PUBLIC, teamApproval: false });

function appWith(table) {
  const app = express();
  // express logs a handler's error to stderr outside test mode
  app.set('env', 'test');
  registerRoutes(app, table);
  return app;
}

describe('routeBuilder', () => {
  let handlers;

  beforeEach(() => {
    clearCache();
    handlers = {
      calls: 0,
      answer(req, res) {
        handlers.calls += 1;
        res.json({ answered: 'answer' });
      },
      reject() {
        return Promise.reject(new Error('handler failed'));
      },
    };
  });

  afterEach(() => {
    clearCache();
  });

  it('registers the guards in order, then the session grant check, then the body, then the cache, then the limit, then the handler', () => {
    const chain = chainFor({
      method: 'get',
      path: '/x',
      auth: NONE,
      guards: ['rejectQueryParameters', 'requireBootSettled'],
      cache: '30 seconds',
      limit: 'permanentMessageQuery',
      module: handlers,
      fn: 'answer',
    });

    expect(chain).to.have.length(8);
    expect(chain[0]).to.equal(rejectQueryParameters);
    expect(chain[1]).to.equal(requireBootSettled);
    expect(chain.slice(2, 5).map((step) => step.name)).to.deep.equal(['authenticateSessionGrant', 'noBody', 'checkSignedBody']);
    expect(chain[5].name).to.equal('cache');
    expect(chain[6]).to.equal(LIMITS.permanentMessageQuery);
  });

  it('registers only the session grant check, no body and the handler for a GET with no guard, cache or limit', () => {
    const chain = chainFor({ method: 'get', path: '/x', auth: NONE, module: handlers, fn: 'answer' });
    expect(chain.slice(0, -1).map((step) => step.name)).to.deep.equal(['authenticateSessionGrant', 'noBody', 'checkSignedBody']);
  });

  describe('the body', () => {
    afterEach(() => sinon.restore());

    const OVER = 'x'.repeat(DEFAULT_BODY_BYTES + 1);
    const TEAM_ROUTE = Object.freeze({ privilege: Privilege.FLUX_TEAM, teamApproval: false });
    const OWNER_ROUTE = Object.freeze({ privilege: Privilege.APP_OWNER_OR_FLUX_TEAM, app: 'appname', teamApproval: false });

    it('is read on a POST after the headers have decided who may call it', () => {
      const chain = chainFor({
        method: 'post', path: '/x', auth: TEAM_ROUTE, module: handlers, fn: 'answer',
      });
      expect(chain.slice(0, -1).map((step) => step.name))
        .to.deep.equal(['authenticateSessionGrant', 'authorise', 'readBody', 'parseBody', 'checkSignedBody']);
    });

    it('is not read for a caller its route refuses', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const app = appWith([{
        method: 'post', path: '/team', auth: TEAM_ROUTE, module: handlers, fn: 'answer',
      }]);

      const res = await request(app).post('/team').set('Content-Type', 'application/json').send(JSON.stringify({ a: OVER }));

      expect(res.status, 'the body was read before the caller was refused').to.equal(200);
      expect(res.body.data.message).to.equal('Unauthorized. Access denied.');
    });

    it('is read before a POST naming its app is authorised, once the caller is signed in', () => {
      const chain = chainFor({
        method: 'post', path: '/x', auth: OWNER_ROUTE, module: handlers, fn: 'answer',
      });
      expect(chain.slice(0, -1).map((step) => step.name))
        .to.deep.equal(['authenticateSessionGrant', 'authoriseFromHeaders', 'readBody', 'parseBody', 'checkSignedBody', 'authorise']);
    });

    it('is not read for a caller who is not signed in, on a POST naming its app', async () => {
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const app = appWith([{
        method: 'post', path: '/owner', auth: OWNER_ROUTE, module: handlers, fn: 'answer',
      }]);

      const res = await request(app).post('/owner').set('Content-Type', 'application/json').send(JSON.stringify({ appname: 'shop', a: OVER }));

      expect(res.status, 'the body was read before the caller was refused').to.equal(200);
      expect(res.body.data.message).to.equal('Unauthorized. Access denied.');
      expect(verify.getCalls().map((call) => call.args[0])).to.deep.equal([Privilege.USER]);
    });

    it('is read up to the limit a route declares', async () => {
      const app = appWith([{
        method: 'post', path: '/small', bodyLimit: 100, auth: NONE, module: handlers, fn: 'answer',
      }]);

      expect((await request(app).post('/small').send({ a: 'x'.repeat(200) })).status).to.equal(413);
      expect((await request(app).post('/small').send({ a: 'x' })).body).to.deep.equal({ answered: 'answer' });
    });

    it('is read up to DEFAULT_BODY_BYTES on a route that declares no limit', async () => {
      const app = appWith([{
        method: 'post', path: '/x', auth: NONE, module: handlers, fn: 'answer',
      }]);
      const send = (bytes) => request(app).post('/x').set('Content-Type', 'application/json').send(JSON.stringify({ a: 'x'.repeat(bytes - 8) }));

      expect((await send(DEFAULT_BODY_BYTES)).status).to.equal(200);
      const over = await send(DEFAULT_BODY_BYTES + 1);
      expect(over.status).to.equal(413);
      expect(over.body.data.message).to.equal(`A request body is at most ${DEFAULT_BODY_BYTES} bytes`);
    });

    it('is a form or an upload only on a route that declares it', async () => {
      const route = { method: 'post', auth: NONE, module: handlers, fn: 'answer' };
      const app = appWith([{ ...route, path: '/json' }, { ...route, path: '/form', form: true }, { ...route, path: '/upload', upload: true }]);
      const form = (path) => request(app).post(path).type('form').send('a=1');
      const upload = (path) => request(app).post(path).attach('file', Buffer.from('content'), 'a.txt');

      expect([(await form('/json')).status, (await form('/form')).status, (await form('/upload')).status]).to.deep.equal([415, 200, 415]);
      expect([(await upload('/json')).status, (await upload('/form')).status, (await upload('/upload')).status]).to.deep.equal([415, 415, 200]);
    });

    it('is refused at registration when declared as anything but true, or on a route that takes none', () => {
      const route = { path: '/x', auth: NONE, module: handlers, fn: 'answer' };
      for (const bad of [{ method: 'post', form: 'yes' }, { method: 'post', upload: false }, { method: 'get', form: true }]) {
        expect(() => chainFor({ ...route, ...bad }), JSON.stringify(bad)).to.throw('route');
      }
    });

    it('is a form on the routes clients send one to, and an upload on the upload route', () => {
      const declaring = (key) => routeTable.filter((route) => route[key]).map((route) => route.path.split('/:')[0]).sort();
      expect(declaring('form')).to.deep.equal([
        '/apps/getpublickey',
        '/id/checkprivilege', '/id/logoutspecificsession', '/id/providesign', '/id/verifylogin',
        '/payment/verifypayment',
        '/zelid/checkprivilege', '/zelid/logoutspecificsession', '/zelid/providesign', '/zelid/verifylogin',
      ]);
      expect(declaring('upload')).to.deep.equal(['/ioutils/fileupload']);
    });

    it('has room for the largest app specification on every route that carries one', () => {
      const largest = SpecConstraintsV9.maxEncryptedSpecBytes;
      for (const path of ['/apps/appregister', '/apps/appupdate', '/apps/verifyappregistrationspecifications', '/apps/verifyappupdatespecifications',
        '/apps/calculateprice', '/apps/calculatefiatandfluxprice', '/id/providesign', '/zelid/providesign']) {
        expect(routeTable.find((route) => route.method === 'post' && route.path === path).bodyLimit, path).to.be.greaterThan(largest);
      }
    });

    it('is read up to NODE_BODY_BYTES on a route a Flux node calls', async () => {
      const app = appWith([{
        method: 'post', path: '/node', auth: { privilege: PUBLIC, nodeForms: [NodeForm.ADDRESSED], teamApproval: false }, module: handlers, fn: 'answer',
      }]);

      const res = await request(app).post('/node').set('Content-Type', 'application/json').send(JSON.stringify({ a: 'x'.repeat(NODE_BODY_BYTES) }));
      expect(res.status).to.equal(413);
    });
  });

  describe('authorisation', () => {
    afterEach(() => sinon.restore());

    const OWNER = Object.freeze({ privilege: Privilege.APP_OWNER_OR_FLUX_TEAM, app: 'appname', teamApproval: false });

    it('runs after the session grant check and before the cache', () => {
      const chain = chainFor({
        method: 'get', path: '/x', auth: { privilege: Privilege.USER, teamApproval: false }, cache: '30 seconds', module: handlers, fn: 'answer',
      });
      expect(chain.slice(0, -1).map((step) => step.name)).to.deep.equal(['authenticateSessionGrant', 'authorise', 'noBody', 'checkSignedBody', 'cache']);
    });

    it('refuses a caller its route does not admit, without running the handler', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const app = appWith([{
        method: 'post', path: '/team', auth: { privilege: Privilege.FLUX_TEAM, teamApproval: false }, module: handlers, fn: 'answer',
      }]);
      const res = await request(app).post('/team').set('zelidauth', 'zelid=1A&loginPhrase=p&signature=s');
      expect(res.status).to.equal(200);
      expect(res.body.data.message).to.equal('Unauthorized. Access denied.');
      expect(handlers.calls, 'the handler ran').to.equal(0);
    });

    it('admits a caller holding any of its privileges', async () => {
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').callsFake(async (privilege) => privilege === Privilege.FLUX_TEAM);
      const app = appWith([{
        method: 'get', path: '/either', auth: { privilege: [Privilege.NODE_OPERATOR, Privilege.FLUX_TEAM], teamApproval: false }, module: handlers, fn: 'answer',
      }]);
      expect((await request(app).get('/either')).body).to.deep.equal({ answered: 'answer' });
      expect(verify.getCalls().map((call) => call.args[0])).to.deep.equal([Privilege.NODE_OPERATOR, Privilege.FLUX_TEAM]);
    });

    it('checks an app route against the app its URL, query or body names, a container name reduced to the app', async () => {
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const app = express();
      app.set('env', 'test');
      registerRoutes(app, [
        { method: 'get', path: '/apps/:appname', auth: OWNER, module: handlers, fn: 'answer' },
        { method: 'get', path: '/byquery', auth: OWNER, module: handlers, fn: 'answer' },
        { method: 'post', path: '/bybody', auth: OWNER, module: handlers, fn: 'answer' },
      ]);
      await request(app).get('/apps/fluxweb_shop');
      await request(app).get('/byquery?appname=shop');
      await request(app).post('/bybody').send({ appname: 'shop' });
      const appChecks = verify.getCalls().filter((call) => call.args[0] === Privilege.APP_OWNER_OR_FLUX_TEAM);
      expect(appChecks.map((call) => call.args[2])).to.deep.equal([{ appName: 'shop' }, { appName: 'shop' }, { appName: 'shop' }]);
    });

    it('refuses a request naming its app in two places with different values, without checking the app or running the handler', async () => {
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const app = express();
      app.set('env', 'test');
      registerRoutes(app, [
        { method: 'get', path: '/apps/:appname', auth: OWNER, module: handlers, fn: 'answer' },
        { method: 'post', path: '/bybody', auth: OWNER, module: handlers, fn: 'answer' },
      ]);
      const answers = [
        await request(app).get('/apps/shop?appname=other'),
        await request(app).post('/bybody?appname=shop').send({ appname: 'other' }),
        await request(app).get('/apps/fluxweb_shop?appname=shop'),
      ];
      answers.forEach((res) => expect(res.body.data.message).to.equal('Unauthorized. Access denied.'));
      sinon.assert.neverCalledWith(verify, Privilege.APP_OWNER_OR_FLUX_TEAM);
      expect(handlers.calls, 'the handler ran').to.equal(0);
    });

    it('admits a request naming its app in two places with the same value', async () => {
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const app = express();
      app.set('env', 'test');
      registerRoutes(app, [{ method: 'post', path: '/bybody', auth: OWNER, module: handlers, fn: 'answer' }]);
      expect((await request(app).post('/bybody?appname=shop').send({ appname: 'shop' })).body).to.deep.equal({ answered: 'answer' });
      sinon.assert.calledWith(verify, Privilege.APP_OWNER_OR_FLUX_TEAM, sinon.match.any, { appName: 'shop' });
    });

    describe('a route a signed-in caller may call only for a pending app message they sign', () => {
      const SIGNS = Object.freeze({ privilege: [Privilege.FLUX_TEAM, Privilege.USER], signs: 'appname', teamApproval: false });
      const OWNER = '1PendingOwner';
      const as = (zelid) => `zelid=${zelid}&loginPhrase=p&signature=s`;
      const signedIn = (team) => sinon.stub(verificationHelper, 'verifyPrivilege')
        .callsFake(async (privilege) => privilege === Privilege.USER || (team && privilege === Privilege.FLUX_TEAM));

      beforeEach(() => {
        handlers.admittedAs = (req, res) => res.json({ admittedAs: req.admittedAs });
        sinon.stub(appInstaller, 'pendingMessageSignerOf').callsFake(async (name) => (name === 'temphash' ? OWNER : null));
      });

      const route = (fn = 'admittedAs') => ({
        method: 'get', path: '/test/:appname?', auth: SIGNS, module: handlers, fn,
      });

      it('admits the caller who signs the message the request names', async () => {
        signedIn(false);
        const res = await request(appWith([route()])).get('/test/temphash').set('zelidauth', as(OWNER));
        expect(res.body).to.deep.equal({ admittedAs: Privilege.USER });
      });

      it('admits that caller through a session grant', async () => {
        signedIn(false);
        const app = express();
        app.set('env', 'test');
        // As the session grant check leaves a verified caller: with the digest its
        // request signed, here a GET's empty body.
        app.use((req, res, next) => {
          req.sessionCaller = new SessionCaller({ fluxid: OWNER, team: false });
          req.sessionContentDigest = crypto.createHash('sha256').digest();
          next();
        });
        registerRoutes(app, [route()]);
        expect((await request(app).get('/test/temphash')).body).to.deep.equal({ admittedAs: Privilege.USER });
      });

      [
        ['another signed-in user', () => signedIn(false), '/test/temphash', as('1SomeoneElse')],
        ['a caller who is not signed in', () => sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false), '/test/temphash', as(OWNER)],
        ['a signed-in user naming an app no pending message is', () => signedIn(false), '/test/someCustomerApp', as(OWNER)],
      ].forEach(([who, arrange, url, zelidauth]) => {
        it(`refuses ${who}, without running the handler`, async () => {
          arrange();
          const res = await request(appWith([route('answer')])).get(url).set('zelidauth', zelidauth);
          expect(res.body.data.message).to.equal('Unauthorized. Access denied.');
          expect(handlers.calls).to.equal(0);
        });
      });

      it('admits the flux team for any app', async () => {
        signedIn(true);
        const res = await request(appWith([route()])).get('/test/someCustomerApp').set('zelidauth', as('1Team'));
        expect(res.body).to.deep.equal({ admittedAs: Privilege.FLUX_TEAM });
      });

      it('refuses to register a declaration of it it does not understand', () => {
        const base = { method: 'get', path: '/x', module: handlers, fn: 'answer' };
        [
          { privilege: Privilege.FLUX_TEAM, signs: 'appname', teamApproval: false },
          { privilege: [Privilege.FLUX_TEAM, Privilege.USER], signs: 'hash', teamApproval: false },
        ].forEach((auth) => {
          expect(() => chainFor({ ...base, auth }), JSON.stringify(auth)).to.throw(/declares no valid auth/);
        });
      });
    });

    describe('a route that reports which privilege its caller holds', () => {
      const REPORTS = Object.freeze({ privilege: PUBLIC, reportsPrivilege: true, teamApproval: false });
      const LOGIN = { zelid: '1Caller', loginPhrase: 'p', signature: 's' };

      beforeEach(() => {
        handlers.privilege = (req, res) => res.json({ privilege: req.callerPrivilege });
      });

      const app = (prepare) => {
        const reporting = express();
        reporting.set('env', 'test');
        if (prepare) reporting.use(prepare);
        registerRoutes(reporting, [{
          method: 'post', path: '/priv', form: true, auth: REPORTS, module: handlers, fn: 'privilege',
        }]);
        return reporting;
      };
      const holding = (held, credential) => sinon.stub(verificationHelper, 'verifyPrivilege')
        .callsFake(async (privilege, auth) => held.includes(privilege) && auth === credential);

      it('reads the login an older frontend sends in its body', async () => {
        holding([Privilege.FLUX_TEAM], JSON.stringify(LOGIN));
        const res = await request(app()).post('/priv').type('form').send(new URLSearchParams(LOGIN).toString());
        expect(res.body).to.deep.equal({ privilege: Privilege.FLUX_TEAM });
      });

      it('reads a zelidauth header ahead of a login in the body', async () => {
        holding([Privilege.USER], 'zelid=1Header&loginPhrase=p&signature=s');
        const res = await request(app()).post('/priv').set('zelidauth', 'zelid=1Header&loginPhrase=p&signature=s')
          .type('form').send(new URLSearchParams(LOGIN).toString());
        expect(res.body).to.deep.equal({ privilege: Privilege.USER });
      });

      it('reads the caller a session grant verified', async () => {
        const caller = new SessionCaller({ fluxid: '1Grant', team: false });
        holding([Privilege.USER], caller);
        const res = await request(app((req, _res, next) => {
          req.sessionCaller = caller;
          req.sessionContentDigest = crypto.createHash('sha256').digest();
          next();
        })).post('/priv');
        expect(res.body).to.deep.equal({ privilege: Privilege.USER });
      });

      it('reports the highest privilege the caller holds', async () => {
        holding([Privilege.USER, Privilege.FLUX_TEAM, Privilege.NODE_OPERATOR], JSON.stringify(LOGIN));
        const res = await request(app()).post('/priv').type('form').send(new URLSearchParams(LOGIN).toString());
        expect(res.body).to.deep.equal({ privilege: Privilege.NODE_OPERATOR });
      });

      it('reports none for a login missing a field, asking nothing', async () => {
        const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
        const res = await request(app()).post('/priv').type('form').send('zelid=1Caller&loginPhrase=p');
        expect(res.body).to.deep.equal({ privilege: null });
        sinon.assert.notCalled(verify);
      });

      it('refuses to register it on a route that is not public', () => {
        expect(() => chainFor({
          method: 'post', path: '/x', auth: { privilege: Privilege.USER, reportsPrivilege: true, teamApproval: false }, module: handlers, fn: 'answer',
        })).to.throw(/declares no valid auth/);
      });
    });

    describe('a route a Flux node calls', () => {
      const NODE = Object.freeze({
        privilege: [Privilege.FLUX_TEAM, Privilege.FLUX_NODE], nodeForms: [NodeForm.ADDRESSED], teamApproval: false,
      });
      const HOLDS = Object.freeze({ ...NODE, nodeHolds: 'folder' });

      beforeEach(() => {
        handlers.admittedAs = (req, res) => res.json({ admittedAs: req.admittedAs });
      });

      it('identifies the node from the body it read, then authorises', () => {
        const chain = chainFor({
          method: 'post', path: '/x', auth: NODE, module: handlers, fn: 'answer',
        });
        expect(chain.slice(0, -1).map((step) => step.name))
          .to.deep.equal(['authenticateSessionGrant', 'readBody', 'parseBody', 'checkSignedBody', 'identifyFluxNode', 'authorise']);
      });

      it('asks FLUX_NODE of the node caller the router identified, and leaves on the request what admitted it', async () => {
        const verify = sinon.stub(verificationHelper, 'verifyPrivilege').callsFake(async (privilege) => privilege === Privilege.FLUX_NODE);
        const app = appWith([{
          method: 'post', path: '/node', auth: NODE, module: handlers, fn: 'admittedAs',
        }]);

        expect((await request(app).post('/node')).body).to.deep.equal({ admittedAs: Privilege.FLUX_NODE });
        sinon.assert.calledWithExactly(verify, Privilege.FLUX_NODE, null);
      });

      it('refuses a node that does not hold what the route names, without running the handler', async () => {
        sinon.stub(verificationHelper, 'verifyPrivilege').callsFake(async (privilege) => privilege === Privilege.FLUX_NODE);
        sinon.stub(appQueryService, 'nodeHoldsFolder').resolves(false);
        const app = appWith([{
          method: 'post', path: '/holds', auth: HOLDS, module: handlers, fn: 'answer',
        }]);

        const res = await request(app).post('/holds');

        expect(res.body.data.message).to.equal('Unauthorized. Access denied.');
        expect(handlers.calls, 'the handler ran').to.equal(0);
      });

      it('admits a node that holds what the route names', async () => {
        sinon.stub(verificationHelper, 'verifyPrivilege').callsFake(async (privilege) => privilege === Privilege.FLUX_NODE);
        sinon.stub(appQueryService, 'nodeHoldsFolder').resolves(true);
        const app = appWith([{
          method: 'post', path: '/holds', auth: HOLDS, module: handlers, fn: 'admittedAs',
        }]);

        expect((await request(app).post('/holds')).body).to.deep.equal({ admittedAs: Privilege.FLUX_NODE });
      });

      it('does not ask the flux team what it holds', async () => {
        sinon.stub(verificationHelper, 'verifyPrivilege').callsFake(async (privilege) => privilege === Privilege.FLUX_TEAM);
        const holds = sinon.stub(appQueryService, 'nodeHoldsFolder').resolves(false);
        const app = appWith([{
          method: 'post', path: '/holds', auth: HOLDS, module: handlers, fn: 'admittedAs',
        }]);

        expect((await request(app).post('/holds')).body).to.deep.equal({ admittedAs: Privilege.FLUX_TEAM });
        sinon.assert.notCalled(holds);
      });

      it('identifies a node on a public route that names node forms, and refuses nobody', () => {
        const chain = chainFor({
          method: 'post', path: '/x', auth: { privilege: PUBLIC, nodeForms: [NodeForm.ADDRESSED], teamApproval: false }, module: handlers, fn: 'answer',
        });
        expect(chain.slice(0, -1).map((step) => step.name)).to.deep.equal(['authenticateSessionGrant', 'readBody', 'parseBody', 'checkSignedBody', 'identifyFluxNode']);
      });

      it('refuses to register a node declaration it does not understand', () => {
        const route = { method: 'post', path: '/x', module: handlers, fn: 'answer' };
        [
          { ...NODE, nodeForms: undefined },
          { ...NODE, nodeForms: [NodeForm.UNSTAMPED] },
          { ...NODE, nodeForms: [NodeForm.ADDRESSED, NodeForm.UNSTAMPED, NodeForm.SECONDS] },
          { ...NODE, nodeForms: [NodeForm.ADDRESSED, 'other'] },
          { privilege: Privilege.FLUX_TEAM, nodeForms: [NodeForm.ADDRESSED], teamApproval: false },
          { ...NODE, nodeHolds: 'app' },
          { privilege: PUBLIC, nodeForms: [NodeForm.ADDRESSED], nodeHolds: 'folder', teamApproval: false },
        ].forEach((auth) => {
          expect(() => chainFor({ ...route, auth }), JSON.stringify(auth)).to.throw(/declares no valid auth/);
        });
      });
    });

    it('lets anyone call a public route, checking nothing', async () => {
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const app = appWith([{ method: 'get', path: '/open', auth: NONE, module: handlers, fn: 'answer' }]);
      expect((await request(app).get('/open')).body).to.deep.equal({ answered: 'answer' });
      sinon.assert.notCalled(verify);
    });
  });

  it('reads the handler function from its module on every call', async () => {
    const app = appWith([{ method: 'get', path: '/live', auth: NONE, module: handlers, fn: 'answer' }]);
    expect((await request(app).get('/live')).body).to.deep.equal({ answered: 'answer' });

    handlers.answer = (req, res) => res.json({ answered: 'replaced' });

    expect((await request(app).get('/live')).body).to.deep.equal({ answered: 'replaced' });
  });

  it('answers 500 for a handler that rejects, rather than dropping the promise', async () => {
    const app = appWith([{ method: 'get', path: '/fails', auth: NONE, module: handlers, fn: 'reject' }]);

    expect((await request(app).get('/fails')).status).to.equal(500);
  });

  it('answers a cached route from its cache, without calling the handler again', async () => {
    const app = appWith([{ method: 'get', path: '/cached', auth: NONE, cache: '30 seconds', module: handlers, fn: 'answer' }]);

    await request(app).get('/cached');
    await request(app).get('/cached');

    expect(handlers.calls).to.equal(1);
  });

  it('answers a route declaring its query parameters from one cached answer per value of them, and refuses any other parameter', async () => {
    const app = appWith([{
      method: 'get', path: '/read', auth: NONE, cache: { duration: '30 seconds', query: ['owner'] }, module: handlers, fn: 'answer',
    }]);

    await request(app).get('/read?owner=a').expect(200);
    await request(app).get('/read?owner=a').expect(200);
    await request(app).get('/read?owner=b').expect(200);
    expect(handlers.calls).to.equal(2);

    await request(app).get('/read?probe=1').expect(400);
    expect(handlers.calls).to.equal(2);
  });

  it('answers a route keeping its answers in a group anew once the group changes', async () => {
    const app = appWith([{
      method: 'get', path: '/grouped', auth: NONE, cache: { duration: '30 seconds', group: 'routeBuilderTest' }, module: handlers, fn: 'answer',
    }]);

    await request(app).get('/grouped');
    await request(app).get('/grouped');
    expect(handlers.calls).to.equal(1);

    cacheGroups.changed('routeBuilderTest');
    await request(app).get('/grouped');
    expect(handlers.calls).to.equal(2);
  });

  it('refuses to register a route whose cache names an option cache does not take, or no duration', () => {
    expect(() => chainFor({
      method: 'get', path: '/x', auth: NONE, cache: { duration: '30 seconds', querry: ['a'] }, module: handlers, fn: 'answer',
    })).to.throw(/GET \/x declares a cache other than a duration and its query and group/);
    expect(() => chainFor({
      method: 'get', path: '/x', auth: NONE, cache: { query: ['a'] }, module: handlers, fn: 'answer',
    })).to.throw(/GET \/x declares a cache other than a duration and its query and group/);
  });

  it('refuses to register a route that declares no auth, or one it does not understand', () => {
    const route = { method: 'get', path: '/x', module: handlers, fn: 'answer' };
    for (const auth of [undefined, {}, { teamApproval: 'yes', privilege: PUBLIC }, { teamApproval: false, privilege: PUBLIC, scope: 'admin' },
      { teamApproval: false, privilege: PUBLIC, other: 1 }, { teamApproval: false }, { teamApproval: false, privilege: 'nobody' },
      { teamApproval: false, privilege: Privilege.APP_OWNER }, { teamApproval: false, privilege: Privilege.USER, app: 'appname' },
      { teamApproval: false, privilege: [] }]) {
      expect(() => chainFor({ ...route, auth }), JSON.stringify(auth)).to.throw(/GET \/x declares no valid auth/);
    }
    expect(() => chainFor({
      ...route,
      auth: {
        privilege: Privilege.APP_OWNER_OR_FLUX_TEAM, app: 'appname', teamApproval: true, scope: 'files',
      },
    })).to.not.throw();
    expect(() => chainFor({ ...route, auth: { privilege: [Privilege.USER, Privilege.FLUX_TEAM], teamApproval: false } })).to.not.throw();
  });

  it('refuses to register a route naming an unknown guard, an unknown limit, or a function its module lacks', () => {
    expect(() => chainFor({ method: 'get', path: '/x', auth: NONE, guards: ['noSuchGuard'], module: handlers, fn: 'answer' }))
      .to.throw(/GET \/x names unknown guard noSuchGuard/);
    expect(() => chainFor({ method: 'get', path: '/x', auth: NONE, limit: 'noSuchLimit', module: handlers, fn: 'answer' }))
      .to.throw(/GET \/x names unknown limit noSuchLimit/);
    expect(() => chainFor({ method: 'post', path: '/x', auth: NONE, module: handlers, fn: 'missing' }))
      .to.throw(/POST \/x names missing/);
    expect(() => chainFor({ method: 'post', path: '/x', auth: NONE, fn: 'answer' }))
      .to.throw(/POST \/x names answer/);
  });
});
