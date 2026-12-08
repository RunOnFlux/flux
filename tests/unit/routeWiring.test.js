// A guard is worth exactly what it is wired to.
//
// rejectQueryParameters had a full suite of its own, all green, while
// /apps/heldcomponents ran cached and unguarded: the guard was never applied to
// the route. apicache keys on the request URL, so an anonymous caller varying a
// parameter missed the cache every time and got one docker call per request -
// under a comment promising a bound of one a second.
//
// A test of the guard cannot catch that, because nothing about the guard was
// wrong. So this reads the real route table instead: routes.js registers against
// a recording stand-in for express, and the assertions are made against the
// middleware chain it actually built.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');

const { expect } = require('chai');
const espree = require('espree');
const express = require('express');
const request = require('supertest');
const apicache = require('apicache');
const sinon = require('sinon');

const registerRoutes = require('../../ZelBack/src/routes');
const messageVerifier = require('../../ZelBack/src/services/appMessaging/messageVerifier');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const { registryWritten } = require('../../ZelBack/src/services/utils/registryCache');
const daemonServiceFluxnodeRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceFluxnodeRpcs');
const { FluxRpc } = require('../../ZelBack/src/services/utils/fluxRpc');
const {
  asyncRoute,
  cache,
  rejectQueryParameters,
  requireAppStateReady,
  requireBootSettled,
  requireRegistryReady,
} = require('../../ZelBack/src/services/utils/routeGuards');

// apicache.clear() with no target empties the store but leaves each entry's
// expiry timer armed; clearing entry by entry stops both.
function clearCache() {
  apicache.getIndex().all.forEach((key) => apicache.clear(key));
}

/**
 * The route table routes.js builds, as a list of {method, path, chain}.
 * @returns {Array<{method: string, path: string, chain: Function[]}>}
 */
function recordRouteTable() {
  const routes = [];
  // routes.js also calls app.use and the websocket helpers; a proxy answers
  // whatever it reaches for and returns itself, so chained calls keep working.
  const recorder = new Proxy({}, {
    get: (_target, method) => (...args) => {
      const [path, ...chain] = args;
      // app.get doubles as express's settings reader - a lone string is a
      // setting being read, not a route being declared
      if (typeof path === 'string' && chain.length) {
        routes.push({ method, path, chain });
      }
      return recorder;
    },
  });
  registerRoutes(recorder);
  return routes;
}

const SRC_DIR = path.join(__dirname, '../../ZelBack/src');

const parse = (src) => espree.parse(src, { ecmaVersion: 2022, sourceType: 'script', range: true });

const walk = (node, visit, state) => {
  if (!node || typeof node.type !== 'string') return;
  const next = visit(node, state);
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit, next));
    else if (value && typeof value.type === 'string') walk(value, visit, next);
  }
};

/** Local name -> module path, from routes.js's own requires. */
const requiredModules = (ast) => {
  const found = new Map();
  walk(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
        && node.init && node.init.type === 'CallExpression'
        && node.init.callee.name === 'require'
        && typeof node.init.arguments[0]?.value === 'string') {
      found.set(node.id.name, node.init.arguments[0].value);
    }
    return null;
  });
  return found;
};

const METHODS = new Set(['get', 'post', 'put', 'delete', 'ws', 'use']);

/**
 * Every registration routes.js makes, read from its own source.
 *
 * The recorded table above answers neither of the two questions this is read
 * for. By the time express holds a chain entry it is a closure, so the module
 * function behind it is gone; and the wrapper asyncRoute returns is a
 * three-argument middleware indistinguishable from any other.
 * @returns {Array<{method: string, path: string, cached: boolean, cacheQuery: string[]|null, wrapped: boolean, handlers: Array<{module: string, fn: string}>}>}
 */
function recordRegistrations() {
  const ast = parse(fs.readFileSync(path.join(SRC_DIR, 'routes.js'), 'utf8'));
  const modules = requiredModules(ast);
  const registrations = [];

  walk(ast, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return null;
    if (node.callee.object.name !== 'app' || !METHODS.has(node.callee.property.name)) return null;
    if (typeof node.arguments[0]?.value !== 'string' || node.arguments.length < 2) return null;

    const chain = node.arguments.slice(1);
    // Whatever is registered last is the handler; everything ahead of it is
    // middleware express runs first.
    const handler = chain[chain.length - 1];
    const handlers = [];
    chain.forEach((arg) => walk(arg, (inner) => {
      if (inner.type === 'MemberExpression' && inner.object.type === 'Identifier'
          && modules.has(inner.object.name) && inner.property.type === 'Identifier') {
        handlers.push({ module: modules.get(inner.object.name), fn: inner.property.name });
      }
      return null;
    }));

    const cacheCall = chain.find((arg) => arg.type === 'CallExpression' && arg.callee.name === 'cache');
    const queryOption = cacheCall?.arguments[1]?.properties?.find((prop) => prop.key?.name === 'query');
    registrations.push({
      method: node.callee.property.name,
      path: node.arguments[0].value,
      cached: Boolean(cacheCall),
      // the query parameters a cached route declares it reads; null on a route with no cache
      cacheQuery: cacheCall ? (queryOption?.value.elements ?? []).map((element) => element.value) : null,
      wrapped: handler.type === 'CallExpression' && handler.callee.type === 'Identifier'
        && handler.callee.name === 'asyncRoute',
      handlers,
    });
    return null;
  });

  return registrations;
}


/**
 * The query fields a handler reads, following the request into the functions of
 * its own module it hands it to. A read of the whole query, or a request handed to
 * another module, is named as such, so it cannot pass unseen.
 * @param {string} modulePath routes.js's require path for the handler's module
 * @param {string} fnName
 * @returns {string[]}
 */
function queryFieldsRead(modulePath, fnName) {
  const ast = parse(fs.readFileSync(path.join(SRC_DIR, `${modulePath}.js`), 'utf8'));
  const functions = new Map();
  walk(ast, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id) functions.set(node.id.name, node);
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
        && ['ArrowFunctionExpression', 'FunctionExpression'].includes(node.init?.type)) functions.set(node.id.name, node.init);
    return null;
  });
  const fields = new Set();
  const seen = new Set();
  const isQuery = (node, req) => node?.type === 'MemberExpression' && node.object.name === req && node.property.name === 'query';
  const read = (fn, req) => {
    if (seen.has(fn)) return;
    seen.add(fn);
    walk(fn.body, (node) => {
      if (node.type === 'MemberExpression' && isQuery(node.object, req)) fields.add(node.computed ? '[computed]' : node.property.name);
      if (node.type === 'VariableDeclarator' && isQuery(node.init, req)) {
        if (node.id.type === 'ObjectPattern') node.id.properties.forEach((prop) => fields.add(prop.key?.name ?? '[rest]'));
        else fields.add('[the whole query]');
      }
      if (node.type === 'CallExpression') {
        if (node.arguments.some((arg) => isQuery(arg, req))) fields.add('[the whole query]');
        const at = node.arguments.findIndex((arg) => arg.type === 'Identifier' && arg.name === req);
        if (at !== -1) {
          const local = node.callee.type === 'Identifier' && functions.get(node.callee.name);
          if (local && local.params[at]?.type === 'Identifier') read(local, local.params[at].name);
          else fields.add('[the request, handed to another module]');
        }
      }
      return null;
    });
  };
  const fn = functions.get(fnName);
  if (!fn) return [`[${fnName} not found]`];
  if (fn.params[0]?.type === 'Identifier') read(fn, fn.params[0].name);
  return [...fields];
}

describe('route wiring', () => {
  let table;

  before(() => {
    table = recordRouteTable();
  });

  it('registers a route table at all, so an empty one cannot pass every assertion below', () => {
    expect(table.length).to.be.greaterThan(100);
  });

  describe('the ports a node holds', () => {
    // A POST rather than a guarded GET, and that is the point rather than an
    // oversight: it carries a signature, so the question is a body. Answering it
    // means reading and decrypting this node's own specifications, which is why
    // it is not open - the same signature check /flux/checkappavailability makes.
    it('is registered as a POST, not a GET', () => {
      const post = table.find((entry) => entry.path === '/flux/portsinuse' && entry.method === 'post');
      const get = table.find((entry) => entry.path === '/flux/portsinuse' && entry.method === 'get');

      expect(post, '/flux/portsinuse is not registered as a POST').to.not.equal(undefined);
      expect(get, '/flux/portsinuse is still registered as a GET').to.equal(undefined);
    });

    it('caches no response, because the value it wraps is what is cached', () => {
      // A route cache stores whatever the handler produced, including a 200
      // carrying an error - which is what routes.js says must never be
      // remembered. portsInUse caches the value instead, and a throw produces
      // no value to cache.
      const post = table.find((entry) => entry.path === '/flux/portsinuse' && entry.method === 'post');

      expect(post.chain.some((fn) => fn && fn.name === 'cache')).to.equal(false);
    });
  });

  describe('whether this node reaches a Flux node at an address', () => {
    it('answers from its node list and the address as they are now, never from a cache', () => {
      const get = table.find((entry) => entry.path === '/flux/checkfluxavailability/:ip?/:port?' && entry.method === 'get');

      expect(get, '/flux/checkfluxavailability is not registered').to.not.equal(undefined);
      expect(get.chain.some((fn) => fn && fn.name === 'cache')).to.equal(false);
    });
  });

  describe('the peers this node holds', () => {
    // Read from memory, and asked with a query string by callers that predate the
    // cache's refusal of one.
    ['/flux/connectedpeers', '/flux/connectedpeersinfo', '/flux/incomingconnections', '/flux/incomingconnectionsinfo'].forEach((path) => {
      it(`${path} answers from memory and takes a query string it does not read`, () => {
        const get = table.find((entry) => entry.path === path && entry.method === 'get');

        expect(get, `${path} is not registered as a GET`).to.not.equal(undefined);
        expect(get.chain.some((fn) => fn && fn.name === 'cache'), `${path} is cached`).to.equal(false);
        expect(get.chain, `${path} refuses a query string`).to.not.include(rejectQueryParameters);
      });
    });
  });

  describe('which node this is', () => {
    // Every answer is to one caller's challenge. A cached answer is a recording,
    // and refusing a recording is what the challenge is for.
    it('is registered as a POST, not a GET, and caches nothing', () => {
      const post = table.find((entry) => entry.path === '/flux/identity' && entry.method === 'post');
      const get = table.find((entry) => entry.path === '/flux/identity' && entry.method === 'get');

      expect(post, '/flux/identity is not registered as a POST').to.not.equal(undefined);
      expect(get, '/flux/identity is registered as a GET').to.equal(undefined);
      expect(post.chain.some((fn) => fn && fn.name === 'cache')).to.equal(false);
    });
  });

  // A cached answer is filed under the request url, so a query parameter the
  // route does not read would be a new entry, and a miss, apiece: cache()
  // refuses every parameter its route does not declare, and so each route
  // declares every one its handler reads.
  describe('cached endpoints and the query parameters they read', () => {
    const cachedGets = recordRegistrations().filter((entry) => entry.method === 'get' && entry.cached);

    it('finds the cached routes', () => {
      expect(cachedGets.length).to.be.greaterThan(100);
    });

    cachedGets.forEach((route) => {
      it(`${route.path} declares every query parameter its handler reads`, () => {
        const read = route.handlers.flatMap(({ module, fn }) => queryFieldsRead(module, fn));
        expect(read.filter((field) => !route.cacheQuery.includes(field))).to.deep.equal([]);
      });
    });
  });

  describe('endpoints that take no query parameters', () => {
    // Every route registered with rejectQueryParameters: none reads a query
    // string, and a cached one would otherwise store an answer per spelling.
    const guarded = [
      '/apps/heldcomponents',
      '/apps/promotedfolders',
      '/apps/placementlocations',
      '/flux/outboundpath',
      '/apps/registrystatus',
      '/flux/uplink',
      '/flux/kernel',
      '/flux/health',
    ];

    guarded.forEach((path) => {
      it(`${path} rejects query parameters`, () => {
        const route = table.find((entry) => entry.path === path && entry.method === 'get');
        expect(route, `${path} is not registered as a GET`).to.not.equal(undefined);
        expect(route.chain).to.include(rejectQueryParameters);
      });

      it(`${path} rejects them before anything caches the response`, () => {
        const route = table.find((entry) => entry.path === path && entry.method === 'get');
        const guardAt = route.chain.indexOf(rejectQueryParameters);
        const cacheAt = route.chain.findIndex((fn) => fn && fn.name === 'cache');
        // A route with no cache has nothing to order against, and the guard
        // still has to be there - asserted above.
        if (cacheAt !== -1) expect(guardAt).to.be.lessThan(cacheAt);
      });
    });
  });

  // A handler that reads `req.params.appname || req.query.appname` is offering two
  // forms, and express only matches the second when the parameter is optional.
  // Registered without the `?`, the query form its own handler implements returns
  // 404 with nothing to say why - and every sibling under /apps accepts both.
  describe('endpoints that name an app', () => {
    const byAppName = [
      '/apps/appcomponentnames/:appname?',
      '/apps/appowner/:appname?',
      '/apps/apporiginalowner/:appname?',
      '/apps/appinspect/:appname?',
      '/apps/apptop/:appname?',
      '/apps/appchanges/:appname?',
    ];

    byAppName.forEach((path) => {
      it(`${path} takes the app name in the path or the query`, () => {
        const route = table.find((entry) => entry.path === path && entry.method === 'get');

        expect(route, `${path} is not registered as a GET - a required :appname would read as a different path`).to.not.equal(undefined);
      });
    });
  });

  // A read of a store that is rebuilt at boot answers 503 until the store stands,
  // so a caller such as FDM waits and asks again instead of taking an empty or
  // partial answer as the network's. The guard runs ahead of the cache, so a
  // closed gate is never answered with a response remembered while it was open.
  describe('endpoints held until the store they read is ready', () => {
    const storeGated = [
      { guard: requireRegistryReady, path: '/apps/globalappsspecifications/:hash?/:owner?/:appname?' },
      { guard: requireRegistryReady, path: '/apps/appspecifications/:appname/:decrypt?' },
      { guard: requireRegistryReady, path: '/apps/appcomponentnames/:appname?' },
      { guard: requireRegistryReady, path: '/apps/appowner/:appname?' },
      { guard: requireAppStateReady, path: '/apps/location/:appname?' },
      { guard: requireAppStateReady, path: '/apps/locations' },
      { guard: requireAppStateReady, path: '/apps/installinglocation/:appname?' },
      { guard: requireAppStateReady, path: '/apps/installinglocations' },
      { guard: requireAppStateReady, path: '/apps/installingerrorslocation/:appname?' },
      { guard: requireAppStateReady, path: '/apps/installingerrorslocations' },
    ];

    storeGated.forEach(({ guard, path }) => {
      it(`GET ${path} is held by ${guard.name}, ahead of any cache`, () => {
        const route = table.find((entry) => entry.path === path && entry.method === 'get');
        expect(route, `${path} is not registered as a GET`).to.not.equal(undefined);
        const guardAt = route.chain.indexOf(guard);
        expect(guardAt, `${path} does not carry ${guard.name}`).to.not.equal(-1);
        const cacheAt = route.chain.findIndex((fn) => fn && fn.name === 'cache');
        if (cacheAt !== -1) expect(guardAt).to.be.lessThan(cacheAt);
      });
    });
  });

  describe('endpoints held until boot settles', () => {
    // The boot gate is worth exactly what it is wired to, and the file-operation
    // endpoints were the half it missed: ten legacy commands carried
    // requireBootSettled while eight endpoints that also create a container - the
    // four object operations, the upload, and create/rename/remove - ran
    // unguarded, which is what left boot recovery able to race a live operation.
    const bootGated = [
      { method: 'get', path: '/apps/appstart/:appname?/:global?' },
      { method: 'get', path: '/apps/appstop/:appname?/:global?' },
      { method: 'get', path: '/apps/apprestart/:appname?/:global?' },
      { method: 'get', path: '/apps/appkill/:appname?' },
      { method: 'get', path: '/apps/apppause/:appname?/:global?' },
      { method: 'get', path: '/apps/appunpause/:appname?/:global?' },
      { method: 'get', path: '/apps/appremove/:appname?/:force?/:global?' },
      { method: 'get', path: '/apps/installapplocally/:appname?' },
      { method: 'get', path: '/apps/testappinstall/:appname?' },
      { method: 'get', path: '/apps/redeploy/:appname?/:force?/:global?' },
      { method: 'get', path: '/apps/redeploycomponent/:appname?/:component?/:force?' },
      { method: 'post', path: '/ioutils/fileupload/:type?/:appname?/:component?/:folder?/:filename?' },
      { method: 'get', path: '/apps/createfolder/:appname?/:component?/:folder?' },
      { method: 'get', path: '/apps/renameobject/:appname?/:component?/:oldpath?/:newname?' },
      { method: 'get', path: '/apps/removeobject/:appname?/:component?/:object?' },
      { method: 'post', path: '/apps/moveobject' },
      { method: 'post', path: '/apps/copyobject' },
      { method: 'post', path: '/apps/compressobject' },
      { method: 'post', path: '/apps/extractobject' },
    ];

    bootGated.forEach(({ method, path }) => {
      it(`${method.toUpperCase()} ${path} is held until boot settles`, () => {
        const route = table.find((entry) => entry.path === path && entry.method === method);
        expect(route, `${path} is not registered as a ${method.toUpperCase()}`).to.not.equal(undefined);
        expect(route.chain).to.include(requireBootSettled);
      });
    });
  });

  // Anyone may ask for the permanent message log, and it is the largest answer a
  // node gives. Asserted through each route's own chain, with a handler that holds
  // every request it takes open, so the limit is the one the route is wired to.
  describe('reads of the permanent message log', () => {
    let server;
    let url;
    let held;

    async function serveRoute(routePath) {
      const route = table.find((entry) => entry.path === routePath && entry.method === 'get');
      expect(route, `${routePath} is not registered as a GET`).to.not.equal(undefined);
      held = [];
      const app = express();
      app.get(routePath, ...route.chain.slice(0, -1), function holdRequest(req, res) {
        held.push(res);
      });
      server = http.createServer(app);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      url = `http://127.0.0.1:${server.address().port}`;
      return route;
    }

    // The limits are the node's own, shared by every test: each test's requests
    // have to have let go of their places before the next one starts.
    afterEach(async () => {
      const released = held.map((res) => once(res, 'close'));
      server.closeAllConnections();
      server.close();
      await Promise.all([...released, once(server, 'close')]);
      clearCache();
    });

    // `from` is the caller's address: any 127.0.0.x reaches the server on 127.0.0.1.
    function open(requestPath, from = '127.0.0.1') {
      const req = http.get(`${url}${requestPath}`, { localAddress: from });
      req.answered = new Promise((resolve) => {
        req.on('response', function readStatus(res) {
          res.resume();
          resolve(res.statusCode);
        });
      });
      req.on('error', () => {});
      return req;
    }

    async function untilHeld(count) {
      const deadline = Date.now() + 1000;
      while (held.length < count && Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 5); });
      }
      expect(held).to.have.lengthOf(count);
    }

    it('GET /apps/permanentmessages limits the requests its cache does not answer', async () => {
      const route = await serveRoute('/apps/permanentmessages/:hash?/:owner?/:appname?');

      const cacheAt = route.chain.findIndex((fn) => fn && fn.name === 'cache');
      const limitAt = route.chain.findIndex((fn) => fn && fn.name === 'limitConcurrent');
      expect(limitAt, 'the route carries no limit').to.not.equal(-1);
      expect(cacheAt, 'the route carries no cache').to.not.equal(-1);
      expect(limitAt).to.be.greaterThan(cacheAt);
    });

    it('GET /apps/permanentmessages answers one lookup without a hash at a time', async () => {
      await serveRoute('/apps/permanentmessages/:hash?/:owner?/:appname?');

      open('/apps/permanentmessages');
      await untilHeld(1);

      expect(await open('/apps/permanentmessages?owner=alice').answered).to.equal(503);
      expect(await open('/apps/permanentmessages?appname=logapp').answered).to.equal(503);
      expect(held).to.have.lengthOf(1);
    });

    it('GET /apps/permanentmessages answers a lookup by hash however many others it is answering', async () => {
      await serveRoute('/apps/permanentmessages/:hash?/:owner?/:appname?');

      open('/apps/permanentmessages');
      await untilHeld(1);
      open('/apps/permanentmessages/a1b2');
      open('/apps/permanentmessages?hash=c3d4');

      await untilHeld(3);
    });

    it('GET /apps/permanentmessagesbyheight serves four logs at a time', async () => {
      await serveRoute('/apps/permanentmessagesbyheight');

      for (let i = 1; i <= 4; i += 1) open(`/apps/permanentmessagesbyheight?fromHeight=0&toHeight=${i}`, `127.0.0.${i}`);
      await untilHeld(4);

      expect(await open('/apps/permanentmessagesbyheight?fromHeight=0&toHeight=9', '127.0.0.5').answered).to.equal(503);
      expect(held).to.have.lengthOf(4);
    });

    it('GET /apps/permanentmessagesbyheight serves one log at a time to one caller', async () => {
      await serveRoute('/apps/permanentmessagesbyheight');

      open('/apps/permanentmessagesbyheight?fromHeight=0&toHeight=1', '127.0.0.1');
      await untilHeld(1);

      expect(await open('/apps/permanentmessagesbyheight?fromHeight=0&toHeight=2', '127.0.0.1').answered).to.equal(503);
      open('/apps/permanentmessagesbyheight?fromHeight=0&toHeight=3', '127.0.0.2');
      await untilHeld(2);
    });
  });

  // Every route hands its failures to express, which answers 500 - so a failure
  // is a response now, and apicache stores whatever a handler produced. Without
  // a bound on what may be stored, one transient rejection is served to every
  // later caller for the whole window, up to a day on the longest of these, and
  // only a restart clears it.
  //
  // A failure arrives in two shapes and the store has to refuse both. Express
  // writes a 500 when a handler rejects; a handler that catches its own error
  // answers 200 and says so in the body, which no status rule can see.
  // /benchmark/getstoredbenchmark is the one that shows the cost: it reports
  // no benchmark data for as long as a booted node has not benchmarked, and it
  // caches for an hour.
  //
  // Asserted through a real express stack rather than by reading the options
  // back: the property is that a failure is not remembered, and the options are
  // only the mechanism that currently delivers it.
  // Each answers from what the permanent messages and the specifications in force
  // hold, kept until either is written.
  describe('answers drawn from the registry', () => {
    const drawn = [
      ['/apps/permanentmessages/:hash?/:owner?/:appname?', '/apps/permanentmessages?owner=someone', messageVerifier, 'getAppsPermanentMessages'],
      ['/apps/globalappsspecifications/:hash?/:owner?/:appname?', '/apps/globalappsspecifications?owner=someone', registryManager, 'getGlobalAppsSpecifications'],
      ['/apps/appowner/:appname?', '/apps/appowner/someapp', registryManager, 'getApplicationOwnerAPI'],
      ['/apps/apporiginalowner/:appname?', '/apps/apporiginalowner/someapp', appQueryService, 'getApplicationOriginalOwner'],
    ];
    let wasReady;

    beforeEach(() => {
      clearCache();
      wasReady = globalState.dbReady;
      globalState.dbReady = true;
    });

    afterEach(() => {
      globalState.dbReady = wasReady;
      sinon.restore();
      clearCache();
    });

    drawn.forEach(([routePath, url, module, fn]) => {
      it(`${url} answers from its cache until the registry changes`, async () => {
        const handler = sinon.stub(module, fn).callsFake((req, res) => res.json({ status: 'success', data: [] }));
        const entry = table.find((route) => route.path === routePath && route.method === 'get');
        const app = express();
        app.get(entry.path, ...entry.chain);

        await request(app).get(url).expect(200);
        await request(app).get(url).expect(200);
        expect(handler.callCount, 'answered again before the registry changed').to.equal(1);

        registryWritten();
        await request(app).get(url).expect(200);
        expect(handler.callCount, 'answered from the cache after the registry changed').to.equal(2);
      });
    });
  });

  describe('what a cache is allowed to remember', () => {
    let app;
    let calls;

    beforeEach(() => {
      clearCache();
      calls = { boom: 0, reported: 0, fine: 0 };
      app = express();
      app.get('/boom', cache('30 seconds'), asyncRoute(async () => {
        calls.boom += 1;
        throw new Error('transient');
      }));
      app.get('/reported', cache('30 seconds'), asyncRoute(async (req, res) => {
        calls.reported += 1;
        res.json({ status: 'error', data: { message: 'transient' } });
      }));
      app.get('/fine', cache('30 seconds'), asyncRoute(async (req, res) => {
        calls.fine += 1;
        res.json({ status: 'success', data: 42 });
      }));
    });

    afterEach(() => {
      clearCache();
    });

    it('does not answer a later caller from a handler that failed', async () => {
      const first = await request(app).get('/boom');
      const second = await request(app).get('/boom');

      expect(first.status).to.equal(500);
      expect(second.status).to.equal(500);
      expect(calls.boom, 'the second caller was served the first one\'s failure').to.equal(2);
    });

    it('does not answer a later caller from a handler that reported a failure at 200', async () => {
      const first = await request(app).get('/reported');
      const second = await request(app).get('/reported');

      expect(first.body.status).to.equal('error');
      expect(second.body.status).to.equal('error');
      expect(calls.reported, 'the second caller was served the first one\'s error').to.equal(2);
    });

    // The control: without it the two assertions above pass on a cache that is
    // simply not working at all.
    it('still answers a later caller from a handler that succeeded', async () => {
      await request(app).get('/fine');
      const second = await request(app).get('/fine');

      expect(second.status).to.equal(200);
      expect(second.body).to.deep.equal({ status: 'success', data: 42 });
      expect(calls.fine, 'the cache did not serve the second caller').to.equal(1);
    });
  });

  // apicache answers from its store BEFORE the handler runs, and keys an entry on
  // the request URL alone - nothing about the caller. So the privilege check
  // inside the handler never runs for the second caller, who is handed the first
  // caller's response, and whatever the handler would have DONE never happens.
  //
  // Both halves were staged against a node: one user's session row, login phrase
  // included, was served to a different user, and a second user's logout was
  // answered from the first user's cached success while their session stayed
  // live. A cache in front of any of these is wrong however cheap the route is.
  //
  // Read from the sources rather than from a list. A list of paths is only ever
  // as good as the last person to update it: it caught a cache put back on a
  // route it named and was blind to a new route added with one, which is the
  // direction this will actually be broken from. The route table alone cannot
  // say which handler checks a privilege - that lives in the service module
  // behind the route, and by the time a test sees the route it is a closure - so
  // the route file and those modules are parsed instead.
  describe('endpoints that decide who is asking', () => {
    /**
     * The functions in one module that reach a privilege check, directly or
     * through another function of the same module - which is the shape the Api
     * halves use, the check in one and the work in the one beside it.
     */
    const checkersIn = (() => {
      const memo = new Map();

      return (modulePath) => {
        if (memo.has(modulePath)) return memo.get(modulePath);
        const file = path.join(SRC_DIR, `${modulePath.replace(/^\.\//, '')}.js`);
        if (!fs.existsSync(file)) { memo.set(modulePath, null); return null; }

        const ast = parse(fs.readFileSync(file, 'utf8'));
        const reaches = new Set();
        const calls = new Map();

        walk(ast, (node, enclosing) => {
          const here = (node.type === 'FunctionDeclaration' && node.id) ? node.id.name : enclosing;
          if (node.type === 'CallExpression' && here) {
            const { callee } = node;
            if (callee.type === 'MemberExpression' && callee.property.name === 'verifyPrivilege') reaches.add(here);
            if (callee.type === 'Identifier') {
              if (!calls.has(here)) calls.set(here, new Set());
              calls.get(here).add(callee.name);
            }
          }
          return here;
        }, null);

        for (let grew = true; grew;) {
          grew = false;
          for (const [fn, callees] of calls) {
            if (reaches.has(fn)) continue;
            if ([...callees].some((callee) => reaches.has(callee))) { reaches.add(fn); grew = true; }
          }
        }

        memo.set(modulePath, reaches);
        return reaches;
      };
    })();

    let registrations;

    before(() => {
      registrations = recordRegistrations();
    });

    // Everything below reads a handler out of a registration, so a registration
    // whose handler cannot be read is not a route this covers - and would be
    // silently exempt from the assertion that matters.
    it('resolves every route to exactly one handler', () => {
      const unresolved = registrations
        .filter((route) => route.handlers.length !== 1)
        .map((route) => `${route.method} ${route.path} (${route.handlers.length} handlers)`);

      expect(unresolved, 'these routes could not be read').to.deep.equal([]);
    });

    it('reads every module a route hands off to', () => {
      const unreadable = [...new Set(registrations
        .filter((route) => route.handlers.length === 1)
        .map((route) => route.handlers[0].module)
        .filter((modulePath) => checkersIn(modulePath) === null))];

      expect(unreadable, 'these modules could not be parsed').to.deep.equal([]);
    });

    // Without this the assertion below passes on an analysis that resolved
    // nothing at all. A floor rather than a count: removing fluxd's wallet RPCs
    // took their operator checks with them, and a route surface that is
    // deliberately shrinking must not need this edited every time it does.
    it('finds the privilege checks it is looking for', () => {
      const checked = registrations.filter((route) => route.handlers.length === 1
        && (checkersIn(route.handlers[0].module) || new Set()).has(route.handlers[0].fn));

      expect(checked.length).to.be.greaterThan(150);
    });

    it('are answered by their handler, never from a cache', () => {
      const cached = registrations
        .filter((route) => route.cached && route.handlers.length === 1)
        .filter((route) => (checkersIn(route.handlers[0].module) || new Set()).has(route.handlers[0].fn))
        .map((route) => `${route.method} ${route.path} -> ${route.handlers[0].fn}`);

      expect(cached, 'these check a privilege behind a cache that answers first').to.deep.equal([]);
    });
  });

  // A handler that rejects without express hearing about it is not a 500 - it
  // is an unhandled rejection, apiServer's handler, and process.exit. asyncRoute
  // is the wrapper that makes it a 500, and until this nothing said routes.js
  // used it: two registrations reverted to the bare arrow left every other
  // assertion in this file green, which is the blindness the header describes.
  //
  // Read from the source, because the wrapper asyncRoute returns cannot be told
  // apart from any other middleware once express holds it.
  describe('routes whose handler fails', () => {
    let registrations;

    before(() => {
      registrations = recordRegistrations();
    });

    it('are read from a route file that registered something, so an empty read cannot pass', () => {
      expect(registrations.length).to.be.greaterThan(300);
    });

    it('answer the caller, rather than taking the node down with them', () => {
      const dropped = registrations
        .filter((route) => !route.wrapped)
        .map((route) => `${route.method} ${route.path}`);

      expect(dropped, 'these discard the promise their handler returns').to.deep.equal([]);
    });
  });
  // The daemon RPCs a node publishes, as a whole list rather than a set of
  // absences. FluxOS used to proxy every wallet RPC fluxd has - key export and
  // import, spending, signing, the shielded pool - and a fluxnode has no wallet
  // to drive: its only daemon-side secret is the node identity, and the one call
  // that uses it creates the confirmation transaction. Those routes are gone.
  //
  // Pinned as the full surface because the guarantee is which RPCs a node
  // answers at all, and an assertion that one route is missing holds just as
  // well over a route table that failed to build. A wallet RPC coming back fails
  // this, and so does a lookup quietly disappearing.
  describe('the daemon RPCs a node publishes', () => {
    const expected = [
      'get /daemon/addnode/:node?/:command?',
      'get /daemon/clearbanned',
      'get /daemon/createfluxnodekey',
      'get /daemon/createmultisig/:n?/:keys?',
      'get /daemon/createrawtransaction/:transactions?/:addresses?/:locktime?/:expiryheight?',
      'get /daemon/createzelnodekey',
      'get /daemon/decoderawtransaction/:hexstring?',
      'get /daemon/decodescript/:hex?',
      'get /daemon/disconnectnode/:node?',
      'get /daemon/estimatefee/:nblocks?',
      'get /daemon/estimatepriority/:nblocks?',
      'get /daemon/fluxnodecurrentwinner',
      'get /daemon/getaddednodeinfo/:dns?/:node?',
      'get /daemon/getaddressbalance/:address?',
      'get /daemon/getaddressdeltas/:address?/:start?/:end?/:chaininfo?',
      'get /daemon/getaddressmempool/:address?',
      'get /daemon/getaddresstxids/:address?/:start?/:end?',
      'get /daemon/getaddressutxos/:address?/:chaininfo?',
      'get /daemon/getbenchmarks',
      'get /daemon/getbenchstatus',
      'get /daemon/getbestblockhash',
      'get /daemon/getblock/:hashheight?/:verbosity?',
      'get /daemon/getblockchaininfo',
      'get /daemon/getblockcount',
      'get /daemon/getblockdeltas/:hash?',
      'get /daemon/getblockhash/:index?',
      'get /daemon/getblockhashes/:high?/:low?/:noorphans?/:logicaltimes?',
      'get /daemon/getblockheader/:hash?/:verbose?',
      'get /daemon/getblocksubsidy/:height?',
      'get /daemon/getblocktemplate/:jsonrequestobject?',
      'get /daemon/getconnectioncount',
      'get /daemon/getdeprecationinfo',
      'get /daemon/getdifficulty',
      'get /daemon/getdoslist',
      'get /daemon/getfluxnodecount',
      'get /daemon/getfluxnodeoutputs',
      'get /daemon/getfluxnodestatus',
      'get /daemon/getidentitykey/:txid?/:index?/:height?',
      'get /daemon/getidentitystate/:txid?/:index?',
      'get /daemon/getinfo',
      'get /daemon/getlocalsolps',
      'get /daemon/getmempoolinfo',
      'get /daemon/getmininginfo',
      'get /daemon/getnettotals',
      'get /daemon/getnetworkhashps/:blocks?/:height?',
      'get /daemon/getnetworkinfo',
      'get /daemon/getnetworksolps/:blocks?/:height?',
      'get /daemon/getpeerinfo',
      'get /daemon/getrawmempool/:verbose?',
      'get /daemon/getrawtransaction/:txid?/:verbose?',
      'get /daemon/getspentinfo/:txid?/:index?',
      'get /daemon/getstartlist',
      'get /daemon/gettxout/:txid?/:n?/:includemempool?',
      'get /daemon/gettxoutproof/:txids?/:blockhash?',
      'get /daemon/gettxoutsetinfo',
      'get /daemon/getzelnodecount',
      'get /daemon/getzelnodeoutputs',
      'get /daemon/getzelnodestatus',
      'get /daemon/help/:command?',
      'get /daemon/listbanned',
      'get /daemon/listfluxnodeconf/:filter?',
      'get /daemon/listfluxnodedelegates/:txid?/:index?',
      'get /daemon/listfluxnodes/:filter?',
      'get /daemon/listzelnodeconf/:filter?',
      'get /daemon/listzelnodes/:filter?',
      'get /daemon/ping',
      'get /daemon/prioritisetransaction/:txid?/:prioritydelta?/:feedelta?',
      'get /daemon/reindex',
      'get /daemon/restart',
      'get /daemon/sendrawtransaction/:hexstring?/:allowhighfees?',
      'get /daemon/setban/:ip?/:command?/:bantime?/:absolute?',
      'get /daemon/start',
      'get /daemon/startbenchmark',
      'get /daemon/startdeterministicfluxnode/:alias?/:lockwallet?',
      'get /daemon/startdeterministiczelnode/:alias?/:lockwallet?',
      'get /daemon/startfluxnode/:set?/:lockwallet?/:alias?',
      'get /daemon/startzelnode/:set?/:lockwallet?/:alias?',
      'get /daemon/stop',
      'get /daemon/stopbenchmark',
      'get /daemon/submitblock/:hexdata?/:jsonparametersobject?',
      'get /daemon/validateaddress/:fluxaddress?',
      'get /daemon/verifychain/:checklevel?/:numblocks?',
      'get /daemon/verifymessage/:fluxaddress?/:signature?/:message?',
      'get /daemon/verifytxoutproof/:proof?',
      'get /daemon/viewdeterministicfluxnodelist/:filter?',
      'get /daemon/viewdeterministiczelnodelist/:filter?',
      'get /daemon/zvalidateaddress/:zaddr?',
      'post /daemon/createmultisig',
      'post /daemon/createrawtransaction',
      'post /daemon/decoderawtransaction',
      'post /daemon/decodescript',
      'post /daemon/getaddressbalance',
      'post /daemon/getaddressdeltas',
      'post /daemon/getaddressmempool',
      'post /daemon/getaddresstxids',
      'post /daemon/getaddressutxos',
      'post /daemon/getblockhashes',
      'post /daemon/getspentinfo',
      'post /daemon/sendrawtransaction',
      'post /daemon/submitblock',
      'post /daemon/verifymessage',
    ];

    it('is exactly this list', () => {
      const daemon = recordRouteTable()
        .filter((route) => route.path.startsWith('/daemon'))
        .map((route) => `${route.method} ${route.path}`)
        .sort();

      expect(daemon).to.deep.equal(expected);
    });

    it('keeps the confirmation transaction the node re-confirms itself with', () => {
      expect(daemonServiceFluxnodeRpcs.createConfirmationTransaction).to.be.a('function');
    });

    it('can no longer ask fluxd for a wallet RPC at all', () => {
      const client = new FluxRpc('http://127.0.0.1:16124', { mode: 'fluxd' });
      const walletRpcs = ['dumpprivkey', 'importprivkey', 'sendtoaddress', 'gettransaction',
        'signrawtransaction', 'fundrawtransaction', 'z_exportkey', 'z_sendmany'];

      const reachable = walletRpcs.filter((method) => client.methods.has(method));

      expect(reachable, 'the rpc client still names these methods').to.deep.equal([]);
      expect(client.methods.has('createconfirmationtransaction')).to.equal(true);
    });
  });
});
