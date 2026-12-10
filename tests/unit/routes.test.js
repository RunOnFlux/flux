const { expect } = require('chai');
const sinon = require('sinon');
const routes = require('../../ZelBack/src/routes');
const alwaysRespond = require('../../ZelBack/src/middlewares/alwaysRespond');
const isLocal = require('../../ZelBack/src/middlewares/isLocal');
const { refuseBannedCaller } = require('../../ZelBack/src/services/appSecurity/clientBans');
const appInspector = require('../../ZelBack/src/services/appManagement/appInspector');
const appController = require('../../ZelBack/src/services/appManagement/appController');
const monitoringOrchestrator = require('../../ZelBack/src/services/appMonitoring/monitoringOrchestrator');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const messageVerifier = require('../../ZelBack/src/services/appMessaging/messageVerifier');
const daemonServiceFluxnodeRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceFluxnodeRpcs');

// Nothing else builds the routing table, so a route wired to the wrong handler, or a
// middleware that was never mounted, reaches production unopposed. Build it against a
// recording app and assert what each path actually resolves to.
describe('routes tests', () => {
  let registered;

  before(() => {
    registered = [];
    const record = (method) => (path, ...handlers) => {
      registered.push({ method, path, handlers });
    };
    routes({
      get: record('get'),
      post: record('post'),
      put: record('put'),
      delete: record('delete'),
      use: record('use'),
      ws: record('ws'),
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  function routeFor(prefix) {
    const route = registered.find((r) => r.path === prefix || r.path.startsWith(`${prefix}/:`));
    expect(route, `no route registered for ${prefix}`).to.not.be.undefined;
    return route;
  }

  function invoke(prefix, req = {}, res = {}) {
    const route = routeFor(prefix);
    return route.handlers[route.handlers.length - 1](req, res);
  }

  it('should build the routing table', () => {
    expect(registered.length).to.be.greaterThan(0);
  });

  it('should register a callable handler for every route', () => {
    const bad = registered.filter((r) => r.handlers.some((h) => typeof h !== 'function'));

    expect(bad.map((r) => r.path)).to.deep.equal([]);
  });

  // The assertion above cannot fail. Every route is wrapped in
  // `(req, res) => { service.fn(req, res); }`, so the handler is ALWAYS a
  // function - even when `service.fn` does not exist. Three endpoints shipped
  // wired to names their service no longer exported and nothing here noticed;
  // they answered 500 on the first request a user made.
  //
  // Resolved statically rather than by calling the handlers: invoking ~200
  // production handlers to find out whether they exist is not a test, it is an
  // outage. This reads routes.js, maps each `const x = require(...)`, and checks
  // that every `x.fn(` the file names is actually exported.
  it('should wire every route to a function its service actually exports', () => {
    const fs = require('fs');
    const path = require('path');
    const routesPath = path.join(__dirname, '../../ZelBack/src/routes.js');
    const src = fs.readFileSync(routesPath, 'utf8');

    // simple `const name = require('./path')` only - destructured requires bind
    // bare identifiers and are covered by the callable-handler check above
    const modules = {};
    const requireRe = /^const\s+([A-Za-z_$][\w$]*)\s*=\s*require\('([^']+)'\);$/gm;
    let m = requireRe.exec(src);
    while (m) {
      const [, name, rel] = m;
      if (rel.startsWith('.')) {
        // eslint-disable-next-line global-require, import/no-dynamic-require
        modules[name] = require(path.resolve(path.dirname(routesPath), rel));
      }
      m = requireRe.exec(src);
    }
    expect(Object.keys(modules).length, 'no service requires parsed - the scan is broken').to.be.greaterThan(20);

    const missing = [];
    const callRe = /\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/g;
    let c = callRe.exec(src);
    while (c) {
      const [, obj, fn] = c;
      if (modules[obj] && typeof modules[obj][fn] !== 'function') {
        missing.push(`${obj}.${fn}`);
      }
      c = callRe.exec(src);
    }

    expect(
      [...new Set(missing)],
      'routes.js names service functions that do not exist - these endpoints answer 500 on the first request',
    ).to.deep.equal([]);
  });

  describe('handler wiring', () => {
    it('should route appmonitor to the inspector handler', () => {
      const stub = sinon.stub(appInspector, 'appMonitorAPI');
      const req = {};
      const res = {};

      invoke('/apps/appmonitor', req, res);

      sinon.assert.calledOnceWithExactly(stub, req, res);
    });

    it('should route appstats to the inspector handler', () => {
      const stub = sinon.stub(appInspector, 'appStats');
      const req = {};
      const res = {};

      invoke('/apps/appstats', req, res);

      sinon.assert.calledOnceWithExactly(stub, req, res);
    });

    it('should route the monitoring control to the orchestrator', () => {
      const start = sinon.stub(monitoringOrchestrator, 'startAppMonitoringAPI');
      const stop = sinon.stub(monitoringOrchestrator, 'stopAppMonitoringAPI');

      invoke('/apps/startmonitoring');
      invoke('/apps/stopmonitoring');

      sinon.assert.calledOnce(start);
      sinon.assert.calledOnce(stop);
    });

    [
      ['/apps/heldcomponents', 'heldComponentsAnswer'],
      ['/apps/promotedfolders', 'promotedFolderHoldings'],
    ].forEach(([path, handler]) => {
      it(`should route POST ${path} to the handler that signs its answer`, async () => {
        const stub = sinon.stub(appQueryService, handler).resolves();
        const route = registered.find((r) => r.method === 'post' && r.path === path);
        const req = { body: {} };
        const res = {};

        await route.handlers[route.handlers.length - 1](req, res);

        sinon.assert.calledOnceWithExactly(stub, req, res);
      });
    });

    ['/apps/newestspecifications/owner', '/apps/newestspecifications/app'].forEach((path) => {
      it(`should route ${path} to the newest specifications of its apps`, async () => {
        const stub = sinon.stub(messageVerifier, 'getNewestAppSpecifications').resolves();
        const req = {};
        const res = {};

        await invoke(path, req, res);

        sinon.assert.calledOnceWithExactly(stub, req, res);
      });
    });

    [
      ['/daemon/listfluxnodedelegates', 'listFluxNodeDelegates'],
      ['/daemon/getidentitykey', 'getIdentityKey'],
      ['/daemon/getidentitystate', 'getIdentityState'],
    ].forEach(([path, handler]) => {
      it(`should route ${path} to fluxd's ${handler}`, async () => {
        const stub = sinon.stub(daemonServiceFluxnodeRpcs, handler).resolves();
        const req = {};
        const res = {};

        await invoke(path, req, res);

        sinon.assert.calledOnceWithExactly(stub, req, res);
      });
    });

    it('should route appstop to the controller', () => {
      const stub = sinon.stub(appController, 'appStop');
      const req = {};
      const res = {};

      invoke('/apps/appstop', req, res);

      sinon.assert.calledOnceWithExactly(stub, req, res);
    });
  });

  describe('middleware mounting', () => {
    // Repeating one of these must not collapse to a bodiless 304, or the caller cannot
    // tell whether the action ran.
    const CONTROL_ROUTES = [
      '/apps/appstart',
      '/apps/appstop',
      '/apps/apprestart',
      '/apps/apppause',
      '/apps/appunpause',
      '/apps/appremove',
      '/apps/redeploy',
      '/apps/redeploycomponent',
      // Retired, and the reason they need this most: the body is byte-identical
      // every time, so express ETags it and a revalidating caller gets an empty
      // 304 from the second call on - unable to read the deprecation notice that
      // is now the only thing these routes exist to serve.
      '/apps/startmonitoring',
      '/apps/stopmonitoring',
    ];

    CONTROL_ROUTES.forEach((prefix) => {
      it(`should answer ${prefix} in full on every call`, () => {
        expect(routeFor(prefix).handlers).to.include(alwaysRespond);
      });
    });

    it('should not mount alwaysRespond on read endpoints', () => {
      expect(routeFor('/apps/appstats').handlers).to.not.include(alwaysRespond);
      expect(routeFor('/apps/appmonitor').handlers).to.not.include(alwaysRespond);
    });

    it('should keep the backend folder local only', () => {
      expect(routeFor('/flux/backendfolder').handlers).to.include(isLocal);
    });

    // Every route that takes or prepares an app message turns a banned caller away
    // before anything else runs for it.
    const SUBMISSION_ROUTES = [
      '/apps/appregister',
      '/apps/appupdate',
      '/apps/verifyappregistrationspecifications',
      '/apps/verifyappupdatespecifications',
      '/apps/placementfeasibility',
      '/apps/calculateprice',
      '/apps/calculatefiatandfluxprice',
      '/apps/getpublickey',
      '/apps/checkdockerexistance',
      '/apps/testappinstall',
    ];

    SUBMISSION_ROUTES.forEach((prefix) => {
      it(`should refuse a banned caller at ${prefix} before anything else`, () => {
        expect(routeFor(prefix).handlers[0]).to.equal(refuseBannedCaller);
      });
    });

    it('should guard no other route against banned callers', () => {
      const guarded = registered.filter((route) => route.handlers.includes(refuseBannedCaller)).map((route) => route.path.split('/:')[0]);
      expect(guarded.sort()).to.deep.equal([...SUBMISSION_ROUTES].sort());
    });
  });
});
