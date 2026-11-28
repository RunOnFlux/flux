const { expect } = require('chai');
const express = require('express');
const request = require('supertest');
const apicache = require('apicache');

const {
  registerRoutes, chainFor, LIMITS,
} = require('../../ZelBack/src/routeBuilder');
const { requireBootSettled, rejectQueryParameters } = require('../../ZelBack/src/services/utils/routeGuards');
const cacheGroups = require('../../ZelBack/src/services/utils/cacheGroups');

// apicache.clear() with no target empties the store but leaves each entry's
// expiry timer armed; clearing entry by entry stops both.
function clearCache() {
  apicache.getIndex().all.forEach((key) => apicache.clear(key));
}

const NONE = Object.freeze({ teamApproval: false });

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

  it('registers the guards in order, then the session grant check, then the cache, then the limit, then the handler', () => {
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

    expect(chain).to.have.length(6);
    expect(chain[0]).to.equal(rejectQueryParameters);
    expect(chain[1]).to.equal(requireBootSettled);
    expect(chain[2].name).to.equal('authenticateSessionGrant');
    expect(chain[3].name).to.equal('cache');
    expect(chain[4]).to.equal(LIMITS.permanentMessageQuery);
  });

  it('registers only the session grant check and the handler for a route with no guard, cache or limit', () => {
    const chain = chainFor({ method: 'get', path: '/x', auth: NONE, module: handlers, fn: 'answer' });
    expect(chain).to.have.length(2);
    expect(chain[0].name).to.equal('authenticateSessionGrant');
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
    for (const auth of [undefined, {}, { teamApproval: 'yes' }, { teamApproval: false, scope: 'admin' }, { teamApproval: false, other: 1 }]) {
      expect(() => chainFor({ ...route, auth }), JSON.stringify(auth)).to.throw(/GET \/x declares no valid auth/);
    }
    expect(() => chainFor({ ...route, auth: { teamApproval: true, scope: 'files' } })).to.not.throw();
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
