// The guards that run before a route's response cache.
//
// The cache keys on the full request URL, so the guard's job is to stop a
// parameter the handler never reads from becoming part of that key. These
// assert through a real express stack with the real cache middleware behind
// them, because the ordering - guard first, cache second - is the whole point
// and a direct call to the guard cannot show it.

const http = require('node:http');
const { once } = require('node:events');

const { expect } = require('chai');
const sinon = require('sinon');
const express = require('express');
const request = require('supertest');
const apicache = require('apicache');
const cacheGroups = require('../../ZelBack/src/services/utils/cacheGroups');

const {
  answerDaemonUnavailable,
  asyncRoute,
  cache,
  isDaemonUnavailable,
  limitConcurrent,
  limitRate,
  rejectQueryParameters,
  requireBootSettled,
  requireDatabase,
  requireDatabaseFirst,
  requireInstallErrorsReady,
  requireInstallingLocationsReady,
  requireInstructionsReady,
  requireLocationsReady,
  requireNetworkState,
  requireOwnIdentity,
  requireOwnIdentityHoldingNothingWhenOut,
  requirePolicyReady,
  requireRegistryReady,
  requireUpnpKnown,
} = require('../../ZelBack/src/services/utils/routeGuards');
const { peerManager } = require('../../ZelBack/src/services/utils/peerState');
const bootDeadline = require('../../ZelBack/src/services/utils/bootDeadline');
const upnpd = require('../../ZelBack/src/services/upnpd');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const { holdStream } = require('./fixtures/globalState');

// apicache.clear() with no target empties the store but leaves each entry's
// expiry timer armed; clearing entry by entry stops both.
function clearCache() {
  apicache.getIndex().all.forEach((key) => apicache.clear(key));
}

// Resolves once predicate() is truthy, checked between the server's turns.
async function waitUntil(predicate) {
  if (predicate()) return;
  await new Promise((resolve) => { setImmediate(resolve); });
  await waitUntil(predicate);
}

async function closeServer(server) {
  server.close();
  await once(server, 'close');
}

describe('routeGuards', () => {
  describe('rejectQueryParameters', () => {
    let app;
    let server;
    let handlerCalls;

    // apicache's store and its expiry timers are module-global, so this suite
    // both starts clean and leaves nothing behind for whatever runs next
    beforeEach(() => {
      clearCache();
      handlerCalls = 0;
      app = express();
      app.get(
        '/answer',
        rejectQueryParameters,
        apicache.middleware('30 seconds', (req, res) => res.statusCode === 200),
        (req, res) => {
          handlerCalls += 1;
          res.json({ status: 'success', data: { answer: 42 } });
        },
      );
    });

    afterEach(async () => {
      clearCache();
      if (server) { await closeServer(server); server = null; }
    });

    // One server for the test, rather than one per request. supertest binds a
    // fresh ephemeral server on every request(app) call, and a test making
    // several of them opens several - which under a full-suite load produced a
    // transient 'Parse Error: Expected HTTP/' from a socket that was not the
    // one being spoken to. The lifetime is explicit here instead.
    const get = (path) => {
      if (!server) server = app.listen(0);
      return request(server).get(path);
    };

    it('answers a request that carries no query string', async () => {
      const res = await get('/answer');
      expect(res.status).to.equal(200);
      expect(res.body.data.answer).to.equal(42);
      expect(handlerCalls).to.equal(1);
    });

    it('refuses a query parameter the endpoint does not read', async () => {
      const res = await get('/answer?x=1');
      expect(res.status).to.equal(400);
      expect(res.body.status).to.equal('error');
      expect(res.body.data.message).to.equal('This endpoint takes no query parameters');
    });

    it('refuses a parameter with no value, and one repeated', async () => {
      expect((await get('/answer?x')).status).to.equal(400);
      expect((await get('/answer?x=1&x=2')).status).to.equal(400);
    });

    // express resolves '?=1' to an empty query object, so a guard reading
    // req.query waves it through - while the cache still files it under a key
    // of its own. The decision has to be made on the raw url.
    it('refuses a query string that parses to nothing but still varies the url', async () => {
      expect((await get('/answer?=1')).status).to.equal(400);
      expect((await get('/answer?&&')).status).to.equal(400);
    });

    it('answers a bare question mark, which carries no parameter', async () => {
      const res = await get('/answer?');
      expect(res.status).to.equal(200);
    });

    it('never lets a refused request reach the handler', async () => {
      await get('/answer?x=1');
      await get('/answer?y=2');
      expect(handlerCalls).to.equal(0);
    });

    // the defect this exists for: without the guard each novel query string is
    // a distinct cache key, so it both recomputes the answer and retains
    // another copy of it for the cache window
    it('keeps the cache to one entry however many parameters are tried', async () => {
      await get('/answer');
      await get('/answer?x=1');
      await get('/answer?x=2');
      await get('/answer?x=3');
      await get('/answer');

      expect(handlerCalls).to.equal(1);
      // scoped to this route: the index is module-global, so asserting on its
      // whole contents would make this test hostage to anything else cached
      const mine = apicache.getIndex().all.filter((key) => key.includes('/answer'));
      expect(mine).to.have.lengthOf(1);
    });
  });

  describe('requireBootSettled', () => {
    let app;
    let server;
    let handlerCalls;

    // The gate is process-global, and a node that has settled never unsettles,
    // so a test that opened it would leave every later one running against an
    // open gate. Restored either way.
    let settledBefore;

    beforeEach(() => {
      settledBefore = globalState.bootContainerStateSettled;
      globalState.bootContainerStateSettled = false;
      handlerCalls = 0;
      app = express();
      app.get('/apps/appstart/:appname', requireBootSettled, (req, res) => {
        handlerCalls += 1;
        res.json({ status: 'success', data: 'started' });
      });
    });

    afterEach(async () => {
      globalState.bootContainerStateSettled = settledBefore;
      if (server) { await closeServer(server); server = null; }
    });

    const get = (path) => {
      if (!server) server = app.listen(0);
      return request(server).get(path);
    };

    it('refuses while boot reconciliation has not decided which apps this node keeps', async () => {
      const res = await get('/apps/appstart/myapp');
      expect(res.status).to.equal(503);
      expect(res.body.status).to.equal('error');
      expect(res.body.data.message).to.equal('Node is still reconciling its applications after boot');
    });

    // A 503 with no Retry-After tells a caller to come back without saying when,
    // and a dashboard's answer to that is to poll as fast as it can.
    it('says when to come back', async () => {
      const res = await get('/apps/appstart/myapp');
      expect(res.headers['retry-after']).to.equal('15');
    });

    // The defect this exists for: an app created before the boot decision has no
    // location record to be kept by, so reconciliation removes it as one that
    // moved. A refusal the handler runs behind is not a refusal.
    it('never lets a refused call reach the handler', async () => {
      await get('/apps/appstart/myapp');
      await get('/apps/appstart/other');
      expect(handlerCalls).to.equal(0);
    });

    it('answers once the node has settled', async () => {
      globalState.bootContainerStateSettled = true;
      const res = await get('/apps/appstart/myapp');
      expect(res.status).to.equal(200);
      expect(handlerCalls).to.equal(1);
    });
  });
  describe('requireUpnpKnown', () => {
    let app;
    let server;
    let handlerCalls;

    beforeEach(() => {
      handlerCalls = 0;
      app = express();
      app.get('/apps/installapplocally/:appname', requireUpnpKnown, (req, res) => {
        handlerCalls += 1;
        res.json({ status: 'success', data: 'installed' });
      });
    });

    afterEach(async () => {
      sinon.restore();
      if (server) { await closeServer(server); server = null; }
    });

    const get = (path) => {
      if (!server) server = app.listen(0);
      return request(server).get(path);
    };

    it('refuses an install until flux-upnpd has said whether the node maps through UPnP', async () => {
      sinon.stub(upnpd, 'upnpKnown').returns(false);

      const res = await get('/apps/installapplocally/myapp');

      expect(res.status).to.equal(503);
      expect(res.headers['retry-after']).to.equal('15');
      expect(res.body.data.message).to.equal('Node does not yet know whether it maps its ports through UPnP');
      expect(handlerCalls).to.equal(0);
    });

    it('lets an install through once it is known', async () => {
      sinon.stub(upnpd, 'upnpKnown').returns(true);

      const res = await get('/apps/installapplocally/myapp');

      expect(res.status).to.equal(200);
      expect(handlerCalls).to.equal(1);
    });
  });

  // A request another node signs, on a node that does not yet know who it is.
  // A caller reads this 403 as "the node holds nothing" and may start a second primary on it.
  describe('requireOwnIdentityHoldingNothingWhenOut', () => {
    let server;
    let held;
    let handlerCalls;

    beforeEach(() => {
      handlerCalls = 0;
      held = sinon.stub();
      const app = express();
      app.post('/apps/heldcomponents', requireOwnIdentityHoldingNothingWhenOut(held), (req, res) => {
        handlerCalls += 1;
        res.json({ status: 'success', data: 'answered' });
      });
      server = app.listen(0);
    });

    afterEach(async () => {
      sinon.restore();
      await closeServer(server);
    });

    it('answers 503 while an out-of-service node still holds something, and does not run the handler', async () => {
      sinon.stub(bootDeadline, 'standing').returns({ state: 'outOfService' });
      held.resolves(['fluxgame_myapp']);

      const res = await request(server).post('/apps/heldcomponents');

      expect(res.status).to.equal(503);
      expect(res.headers['retry-after']).to.equal('15');
      expect(res.body.data.message).to.equal('Node is out of service and still removing what it holds');
      expect(handlerCalls).to.equal(0);
    });

    it('answers 503 while an out-of-service node cannot say what it holds', async () => {
      sinon.stub(bootDeadline, 'standing').returns({ state: 'outOfService' });
      held.resolves(null);

      expect((await request(server).post('/apps/heldcomponents')).status).to.equal(503);
    });

    it('answers 503 when reading what it holds fails', async () => {
      sinon.stub(bootDeadline, 'standing').returns({ state: 'outOfService' });
      held.rejects(new Error('docker did not answer'));

      expect((await request(server).post('/apps/heldcomponents')).status).to.equal(503);
    });

    it('answers 403 once an out-of-service node holds nothing', async () => {
      sinon.stub(bootDeadline, 'standing').returns({ state: 'outOfService' });
      held.resolves([]);

      const res = await request(server).post('/apps/heldcomponents');

      expect(res.status).to.equal(403);
      expect(res.body.data.message).to.equal(`Node is out of service: ${bootDeadline.OUT_OF_SERVICE}`);
      expect(handlerCalls).to.equal(0);
    });

    it('reads what it holds at most once a second', async () => {
      sinon.stub(bootDeadline, 'standing').returns({ state: 'outOfService' });
      held.resolves(['fluxgame_myapp']);

      await request(server).post('/apps/heldcomponents');
      await request(server).post('/apps/heldcomponents');

      sinon.assert.calledOnce(held);
    });

    it('is requireOwnIdentity for a node that knows its collateral, or is starting', async () => {
      const standing = sinon.stub(bootDeadline, 'standing').returns({ state: 'known' });
      expect((await request(server).post('/apps/heldcomponents')).status).to.equal(200);

      standing.returns({ state: 'starting', secondsLeft: 20 });
      expect((await request(server).post('/apps/heldcomponents')).status).to.equal(503);
      sinon.assert.notCalled(held);
    });
  });

  describe('requireOwnIdentity', () => {
    let app;
    let server;
    let handlerCalls;

    beforeEach(() => {
      handlerCalls = 0;
      app = express();
      app.post('/flux/identity', requireOwnIdentity, (req, res) => {
        handlerCalls += 1;
        res.json({ status: 'success', data: 'answered' });
      });
    });

    afterEach(async () => {
      sinon.restore();
      if (server) { await closeServer(server); server = null; }
    });

    const post = (path) => {
      if (!server) server = app.listen(0);
      return request(server).post(path);
    };

    it('answers 503 while the node is starting, with the time left before boot stops waiting for fluxd', async () => {
      sinon.stub(bootDeadline, 'standing').returns({ state: 'starting', secondsLeft: 217 });

      const res = await post('/flux/identity');

      expect(res.status).to.equal(503);
      expect(res.headers['retry-after']).to.equal('217');
      expect(res.body.data.message).to.equal('Node is starting and does not know its collateral yet');
      expect(handlerCalls).to.equal(0);
    });

    it('answers 403 once boot has stopped waiting for fluxd, and says it is out of service', async () => {
      sinon.stub(bootDeadline, 'standing').returns({ state: 'outOfService' });

      const res = await post('/flux/identity');

      expect(res.status).to.equal(403);
      expect(res.headers['retry-after']).to.equal(undefined);
      expect(res.body.data.message).to.equal(`Node is out of service: ${bootDeadline.OUT_OF_SERVICE}`);
      expect(handlerCalls).to.equal(0);
    });

    // Not on the peer door: a node fluxd no longer confirms still answers as itself.
    it('answers once the node knows its collateral, whether or not it accepts peers', async () => {
      sinon.stub(bootDeadline, 'standing').returns({ state: 'known' });
      const accepting = peerManager.acceptingConnections;
      peerManager.acceptingConnections = false;
      let res;
      try {
        res = await post('/flux/identity');
      } finally {
        peerManager.acceptingConnections = accepting;
      }

      expect(res.status).to.equal(200);
      expect(handlerCalls).to.equal(1);
    });
  });

  describe('requirePolicyReady', () => {
    let app;
    let server;
    let handlerCalls;

    // Derived from the store rather than written directly, and process-global like
    // the boot gate, so it is restored either way.
    let policyBefore;

    beforeEach(() => {
      policyBefore = globalState.policyReady;
      globalState.policyReady = false;
      handlerCalls = 0;
      app = express();
      app.get('/apps/redeploy/:appname', requirePolicyReady, (req, res) => {
        handlerCalls += 1;
        res.json({ status: 'success', data: 'redeployed' });
      });
    });

    afterEach(async () => {
      globalState.policyReady = policyBefore;
      if (server) { await closeServer(server); server = null; }
    });

    const get = (path) => {
      if (!server) server = app.listen(0);
      return request(server).get(path);
    };

    it('refuses while this node has not obtained the network policy', async () => {
      const res = await get('/apps/redeploy/myapp');
      expect(res.status).to.equal(503);
      expect(res.body.status).to.equal('error');
      expect(res.body.data.message).to.equal('Node has not yet obtained the network policy');
    });

    it('says when to come back', async () => {
      const res = await get('/apps/redeploy/myapp');
      expect(res.headers['retry-after']).to.equal('30');
    });

    // THE DEFECT THIS EXISTS FOR. A redeploy uninstalls before it installs, and the
    // install is what needs the policy, so a refusal the handler runs behind costs
    // the app: only a successful install writes the local row back.
    it('never lets a refused call reach the handler', async () => {
      await get('/apps/redeploy/myapp');
      await get('/apps/redeploy/other');
      expect(handlerCalls).to.equal(0);
    });

    // Named apart from the boot refusal because the remedies differ: boot settles on
    // its own, policy may need another node. A caller that cannot tell them apart is
    // what this gate exists to answer.
    it('names the policy rather than boot', async () => {
      const res = await get('/apps/redeploy/myapp');
      // Anchored on the message SAYING something first: "does not mention boot" is
      // also true of a refusal that never happened, and would pass against a gate
      // that let the call straight through.
      expect(res.body.data.message).to.match(/policy/i);
      expect(res.body.data.message).to.not.match(/boot/i);
    });

    it('answers once the node holds policy it may act on', async () => {
      globalState.policyReady = true;
      const res = await get('/apps/redeploy/myapp');
      expect(res.status).to.equal(200);
      expect(handlerCalls).to.equal(1);
    });
  });

  describe('requireNetworkState', () => {
    let app;
    let handlerCalls;

    beforeEach(() => {
      handlerCalls = 0;
      app = express();
      app.post('/apps/folderrecords', requireNetworkState, (req, res) => {
        handlerCalls += 1;
        res.json({ status: 'success' });
      });
    });

    afterEach(() => sinon.restore());

    // A peer reads a request held open past its timeout as this node being gone.
    it('answers 503 with a Retry-After at once, before the node list has arrived', async () => {
      sinon.stub(networkStateService, 'isReady').returns(false);

      const res = await request(app).post('/apps/folderrecords');

      expect(res.status).to.equal(503);
      expect(res.headers['retry-after']).to.match(/^\d+$/);
      expect(handlerCalls).to.equal(0);
    });

    it('lets the request through once the node list has arrived', async () => {
      sinon.stub(networkStateService, 'isReady').returns(true);

      const res = await request(app).post('/apps/folderrecords');

      expect(res.status).to.equal(200);
      expect(handlerCalls).to.equal(1);
    });
  });

  describe('isDaemonUnavailable', () => {
    it('is true while the daemon loads its block index', () => {
      expect(isDaemonUnavailable({ code: -28, message: 'Loading block index...' })).to.equal(true);
    });

    it('is true when nothing answers on the daemon port', () => {
      ['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT'].forEach((code) => {
        expect(isDaemonUnavailable({ code }), code).to.equal(true);
      });
    });

    it('is false for an answer the daemon gave', () => {
      expect(isDaemonUnavailable({ code: -5, message: 'No information available about transaction' })).to.equal(false);
      expect(isDaemonUnavailable(new Error('Unrecognised Flux Node tier'))).to.equal(false);
      expect(isDaemonUnavailable(undefined)).to.equal(false);
    });
  });

  describe('answerDaemonUnavailable', () => {
    let app;
    let server;
    let daemonError;
    let handlerCalls;

    // A handler that asks the daemon and reports what it raised, the way
    // getNodeTier does, through a real express stack so the status, the header
    // and the body are what a caller receives.
    beforeEach(() => {
      handlerCalls = 0;
      app = express();
      app.get('/flux/nodetier', (req, res) => {
        if (answerDaemonUnavailable(res, daemonError)) return;
        handlerCalls += 1;
        res.json({
          status: 'error',
          data: { code: daemonError.code, name: daemonError.name, message: daemonError.message },
        });
      });
    });

    afterEach(async () => {
      if (server) { await closeServer(server); server = null; }
    });

    const get = (path) => {
      if (!server) server = app.listen(0);
      return request(server).get(path);
    };

    const raised = (message, code) => Object.assign(new Error(message), { code });

    it('refuses while the daemon is still loading', async () => {
      daemonError = raised('Loading block index...', -28);
      const res = await get('/flux/nodetier');
      expect(res.status).to.equal(503);
      expect(res.body).to.deep.equal({
        status: 'error',
        data: { code: 503, name: 'ServiceUnavailable', message: 'Loading block index...' },
      });
      expect(handlerCalls).to.equal(0);
    });

    it('says when to come back', async () => {
      daemonError = raised('Loading block index...', -28);
      const res = await get('/flux/nodetier');
      expect(res.headers['retry-after']).to.equal('5');
    });

    it('refuses while nothing is listening on the daemon port', async () => {
      daemonError = raised('connect ECONNREFUSED 127.0.0.1:16124', 'ECONNREFUSED');
      const res = await get('/flux/nodetier');
      expect(res.status).to.equal(503);
      expect(res.body.data.name).to.equal('ServiceUnavailable');
      expect(res.headers['retry-after']).to.equal('5');
      expect(handlerCalls).to.equal(0);
    });

    // A daemon that answered with an error of its own gave a verdict: the
    // handler reports it, as it does any error that is not the daemon's absence.
    it('leaves a daemon error that is an answer to the handler', async () => {
      daemonError = raised('Invalid parameter', -8);
      const res = await get('/flux/nodetier');
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({
        status: 'error',
        data: { code: -8, name: 'Error', message: 'Invalid parameter' },
      });
      expect(handlerCalls).to.equal(1);
    });

    it('leaves an error with no code to the handler', async () => {
      daemonError = new Error('Unrecognised Flux node tier');
      const res = await get('/flux/nodetier');
      expect(res.status).to.equal(200);
      expect(res.body.data.message).to.equal('Unrecognised Flux node tier');
      expect(handlerCalls).to.equal(1);
    });
  });

  // A store that is rebuilt or resynced is read through a gate that is open only
  // while the store stands. Both edges matter: a gate that never closes again
  // serves an empty store the next time it is rebuilt, and one that never opens
  // turns a booted node away for good. Asserted through the real cache, because
  // a closed gate must also win over an answer the cache remembered while it was
  // open.
  const streamFlag = (stream) => ({
    read: () => globalState.syncStream(stream).ready,
    write: (value) => holdStream(stream, value),
  });
  [
    {
      name: 'requireRegistryReady',
      guard: requireRegistryReady,
      flag: {
        read: () => globalState.appDatabase.ready,
        write: (open) => (open ? globalState.appDatabase.open('test') : globalState.appDatabase.close('test')),
      },
      path: '/apps/globalappsspecifications',
      names: /registry/i,
      notNames: /location/i,
    },
    {
      name: 'requireLocationsReady (apprunning)',
      guard: requireLocationsReady,
      flag: streamFlag('apprunning'),
      path: '/apps/locations',
      names: /application locations/i,
      notNames: /registry|installing|errors/i,
    },
    {
      name: 'requireInstallingLocationsReady (appinstalling)',
      guard: requireInstallingLocationsReady,
      flag: streamFlag('appinstalling'),
      path: '/apps/installinglocations',
      names: /installing locations/i,
      notNames: /registry|errors/i,
    },
    {
      name: 'requireInstallErrorsReady (apperrors)',
      guard: requireInstallErrorsReady,
      flag: streamFlag('apperrors'),
      path: '/apps/installingerrorslocations',
      names: /install errors/i,
      notNames: /registry|locations/i,
    },
    {
      name: 'requireInstructionsReady (appinstructions)',
      guard: requireInstructionsReady,
      flag: streamFlag('appinstructions'),
      path: '/apps/instructions/x',
      names: /application instructions/i,
      notNames: /registry|locations|errors/i,
    },
  ].forEach(({
    name, guard, flag, path, names, notNames,
  }) => {
    describe(name, () => {
      let app;
      let server;
      let handlerCalls;
      let flagBefore;

      beforeEach(() => {
        clearCache();
        flagBefore = flag.read();
        flag.write(false);
        handlerCalls = 0;
        app = express();
        app.get(path, guard, cache('30 seconds'), (req, res) => {
          handlerCalls += 1;
          res.json({ status: 'success', data: [] });
        });
      });

      afterEach(async () => {
        flag.write(flagBefore);
        clearCache();
        if (server) { await closeServer(server); server = null; }
      });

      const get = () => {
        if (!server) server = app.listen(0);
        return request(server).get(path);
      };

      it('refuses while the store is not ready, and says when to come back', async () => {
        const res = await get();
        expect(res.status).to.equal(503);
        expect(res.headers['retry-after']).to.equal('15');
        expect(res.body.status).to.equal('error');
        expect(handlerCalls).to.equal(0);
      });

      it('names the store it is waiting for', async () => {
        const res = await get();
        expect(res.body.data.message).to.match(names);
        expect(res.body.data.message).to.not.match(notNames);
      });

      it('answers from the handler once the store is ready, not from a remembered refusal', async () => {
        await get();
        flag.write(true);
        const res = await get();
        expect(res.status).to.equal(200);
        expect(handlerCalls).to.equal(1);
      });

      it('refuses again when the store stops being ready, over an answer the cache remembered', async () => {
        flag.write(true);
        const open = await get();
        expect(open.status).to.equal(200);
        flag.write(false);
        const res = await get();
        expect(res.status).to.equal(503);
        expect(handlerCalls).to.equal(1);
      });
    });
  });

  // The API answers before FluxOS has connected to MongoDB. A route read from
  // the database is refused until it has, through the real cache, so a refusal
  // is never what the cache remembers.
  describe('cache in a group', () => {
    let server;
    let calls;
    let slowRead;

    beforeEach(() => {
      clearCache();
      calls = { grouped: 0, other: 0, slow: 0 };
      slowRead = null;
      const app = express();
      // Reads what is stored when it starts, and answers once the test lets it.
      app.get('/slow', cache('60 seconds', { group: 'testGroup' }), async (req, res) => {
        calls.slow += 1;
        const read = calls.slow;
        await new Promise((resolve) => { slowRead = resolve; });
        res.json({ status: 'success', data: read });
      });
      app.get('/grouped', cache('60 seconds', { group: 'testGroup' }), (req, res) => {
        calls.grouped += 1;
        res.json({ status: 'success', data: calls.grouped });
      });
      app.get('/other', cache('60 seconds'), (req, res) => {
        calls.other += 1;
        res.json({ status: 'success', data: calls.other });
      });
      server = app.listen(0);
    });

    afterEach(async () => {
      clearCache();
      await closeServer(server);
    });

    it('answers from the cache until its group is emptied, and the group holds only its own', async () => {
      await request(server).get('/grouped');
      await request(server).get('/grouped');
      await request(server).get('/other');
      expect(calls).to.eql({ grouped: 1, other: 1, slow: 0 });

      cacheGroups.changed('testGroup');
      await request(server).get('/grouped');
      await request(server).get('/other');
      expect(calls).to.eql({ grouped: 2, other: 1, slow: 0 });
    });

    it('never answers with a read that started before its group changed, however late that read ends', async () => {
      const started = request(server).get('/slow').then((res) => res);
      await waitUntil(() => slowRead);
      const releaseFirst = slowRead;
      cacheGroups.changed('testGroup');
      releaseFirst();
      expect((await started).body.data, 'the read that spanned the change answers its own caller').to.equal(1);

      const after = request(server).get('/slow').then((res) => res);
      await waitUntil(() => slowRead !== releaseFirst && slowRead);
      slowRead();
      expect((await after).body.data, 'the next request reads again').to.equal(2);

      expect((await request(server).get('/slow')).body.data, 'and that read is the one kept').to.equal(2);
      expect(calls.slow).to.equal(2);
    });

    ['x-apicache-bypass', 'x-apicache-force-fetch'].forEach((header) => {
      it(`answers from the cache to a caller sending ${header}`, async () => {
        await request(server).get('/other');
        await request(server).get('/other').set(header, '1');
        await request(server).get('/other').set(header, 'true');
        expect(calls.other).to.equal(1);
      });
    });
  });

  describe('cache with the query parameters it reads', () => {
    let server;
    let calls;

    beforeEach(() => {
      clearCache();
      calls = 0;
      const app = express();
      app.get('/owned', cache('60 seconds', { query: ['owner'] }), (req, res) => {
        calls += 1;
        res.json({ status: 'success', data: req.query.owner ?? null });
      });
      app.get('/none', cache('60 seconds'), (req, res) => {
        calls += 1;
        res.json({ status: 'success', data: calls });
      });
      server = app.listen(0);
    });

    afterEach(async () => {
      clearCache();
      await closeServer(server);
    });

    it('answers each value of a parameter it reads once, from the cache after', async () => {
      await request(server).get('/owned?owner=a');
      await request(server).get('/owned?owner=a');
      const other = await request(server).get('/owned?owner=b');

      expect(other.body.data).to.equal('b');
      expect(calls).to.equal(2);
    });

    it('answers one request spelt in any case, with or without a trailing slash, from one copy', async () => {
      const spellings = ['/owned?owner=AbC', '/OWNED?owner=AbC', '/Owned/?owner=AbC', '/owned/?owner=AbC'];
      // eslint-disable-next-line no-restricted-syntax
      for (const spelling of spellings) {
        // eslint-disable-next-line no-await-in-loop
        const res = await request(server).get(spelling);
        expect(res.body.data, spelling).to.equal('AbC');
      }
      expect(calls, 'the handler ran once').to.equal(1);
      expect(apicache.getIndex().all, 'one copy kept').to.have.length(1);
    });

    it('keeps a value\'s own case: two owners differing only in case are two requests', async () => {
      await request(server).get('/owned?owner=abc');
      const other = await request(server).get('/owned?owner=ABC');

      expect(other.body.data).to.equal('ABC');
      expect(calls).to.equal(2);
    });

    it('answers a route\'s path parameters as given, in any case of the route', async () => {
      const app = express();
      let read = 0;
      app.get('/apps/owned/:owner?', cache('60 seconds', { query: ['owner'] }), (req, res) => {
        read += 1;
        res.json({ status: 'success', data: req.params.owner });
      });
      const routed = app.listen(0);
      try {
        expect((await request(routed).get('/apps/owned/1AbC')).body.data).to.equal('1AbC');
        expect((await request(routed).get('/APPS/Owned/1AbC/')).body.data).to.equal('1AbC');
        expect((await request(routed).get('/apps/owned/1abc')).body.data).to.equal('1abc');
        expect(read).to.equal(2);
      } finally {
        await closeServer(routed);
      }
    });

    it('refuses a parameter it does not read, naming the ones it takes, before the handler runs', async () => {
      const res = await request(server).get('/owned?owner=a&_=1');

      expect(res.status).to.equal(400);
      expect(res.body.data.message).to.equal('This endpoint takes only the query parameters owner, each once');
      expect(calls).to.equal(0);
    });

    ['/owned?owner=', '/owned?owner'].forEach((url) => {
      it(`refuses a parameter it reads given no value (${url}), naming it, before the handler runs`, async () => {
        const res = await request(server).get(url);

        expect(res.status).to.equal(400);
        expect(res.body.data.message).to.equal('The query parameter owner is given no value');
        expect(calls).to.equal(0);
      });
    });

    // A value that is not UTF-8 has no one reading: the cache key would read %FE and %FF
    // alike, and the handler as two raw strings.
    ['/owned?owner=pay%FE', '/owned?owner=pay%FF', '/owned?owner=pay%E', '/owned?owner=pay%ZZ', '/owned?own%FFer=a'].forEach((url) => {
      it(`refuses a query that is not percent-encoded UTF-8 (${url}), before the cache or the handler`, async () => {
        const res = await request(server).get(url);

        expect(res.status).to.equal(400);
        expect(res.body.data.message).to.equal('The query string is not percent-encoded UTF-8');
        expect(calls).to.equal(0);
        expect(apicache.getIndex().all).to.have.lengthOf(0);
      });
    });

    it('answers a value in percent-encoded UTF-8, and a + as a space, as the handler reads them', async () => {
      expect((await request(server).get('/owned?owner=caf%C3%A9')).body.data).to.equal('café');
      expect((await request(server).get('/owned?owner=a+b')).body.data).to.equal('a b');
      expect(calls).to.equal(2);
    });

    it('refuses a parameter it reads named twice', async () => {
      expect((await request(server).get('/owned?owner=a&owner=b')).status).to.equal(400);
      expect(calls).to.equal(0);
    });

    it('refuses any query string on a route that reads none', async () => {
      const res = await request(server).get('/none?timestamp=1');

      expect(res.status).to.equal(400);
      expect(res.body.data.message).to.equal('This endpoint takes no query parameters');
      expect(calls).to.equal(0);
    });

    it('keeps one entry however many parameters it does not read are tried', async () => {
      await request(server).get('/owned?owner=a');
      await request(server).get('/owned?owner=a&x=1');
      await request(server).get('/owned?owner=a&x=2');
      await request(server).get('/owned?y=3');

      expect(calls).to.equal(1);
      expect(apicache.getIndex().all.filter((key) => key.includes('/owned'))).to.have.lengthOf(1);
    });
  });

  describe('requireDatabase', () => {
    let app;
    let server;
    let handlerCalls;
    let connection;

    beforeEach(() => {
      clearCache();
      connection = null;
      sinon.stub(dbHelper, 'databaseConnection').callsFake(() => connection);
      handlerCalls = 0;
      app = express();
      app.get('/flux/info', requireDatabase, cache('60 seconds'), (req, res) => {
        handlerCalls += 1;
        res.json({ status: 'success', data: {} });
      });
    });

    afterEach(async () => {
      sinon.restore();
      clearCache();
      if (server) { await closeServer(server); server = null; }
    });

    const get = () => {
      if (!server) server = app.listen(0);
      return request(server).get('/flux/info');
    };

    it('refuses before the database is connected, and says when to come back', async () => {
      const res = await get();
      expect(res.status).to.equal(503);
      expect(res.headers['retry-after']).to.equal('15');
      expect(res.body.data.name).to.equal('ServiceUnavailable');
      expect(res.body.data.message).to.match(/database/i);
      expect(handlerCalls).to.equal(0);
    });

    it('answers from the handler once connected, not from a remembered refusal', async () => {
      await get();
      connection = { db: () => ({}) };
      const res = await get();
      expect(res.status).to.equal(200);
      expect(handlerCalls).to.equal(1);
    });
  });

  describe('requireDatabaseFirst', () => {
    let server;
    let connection;

    beforeEach(() => {
      connection = null;
      sinon.stub(dbHelper, 'databaseConnection').callsFake(() => connection);
      const app = express();
      app.use(requireDatabaseFirst);
      ['/flux/version', '/flux/checkfluxavailability/:ip?/:port?', '/flux/eventstream', '/flux/teststate/orchestrator', '/id/loginphrase'].forEach((route) => {
        app.get(route, (req, res) => res.json({ status: 'success' }));
      });
      server = app.listen(0);
    });

    afterEach(async () => {
      sinon.restore();
      await closeServer(server);
    });

    it('answers every route but those that read no database 503, with a Retry-After, until FluxOS has connected', async () => {
      const login = await request(server).get('/id/loginphrase');
      expect(login.status).to.equal(503);
      expect(login.headers['retry-after']).to.match(/^\d+$/);
      expect((await request(server).get('/flux/version')).status).to.equal(200);
      expect((await request(server).get('/flux/eventstream')).status, 'the event bus reads no database').to.equal(200);
      expect((await request(server).get('/flux/teststate/orchestrator')).status).to.equal(200);
      connection = { db: () => ({}) };
      expect((await request(server).get('/id/loginphrase')).status).to.equal(200);
    });

    it('answers a route that reads no database named with a trailing slash, and the availability check 503, before FluxOS has connected', async () => {
      expect((await request(server).get('/flux/version/')).status).to.equal(200);
      expect((await request(server).get('/flux/checkfluxavailability/203.0.113.7/16127')).status, 'the check needs the node list, started once FluxOS has connected').to.equal(503);
      expect((await request(server).get('/id/loginphrase/')).status, 'a slash opens no other route').to.equal(503);
      expect((await request(server).get('/')).status, 'the root is not a route that reads no database').to.equal(503);
    });

    it('stands ahead of every route the API serves', () => {
      const { FluxServer } = require('../../ZelBack/src/lib/fluxServer');
      expect(FluxServer.defaultMiddlewares).to.include(requireDatabaseFirst);
    });
  });

  describe('limitRate', () => {
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      clock.restore();
    });

    /** Calls the limit as express would, from `ip`; resolves to the status, or 'next' when it passed. */
    function call(limit, ip) {
      const res = {
        headers: {},
        statusCode: null,
        setHeader(name, value) { this.headers[name] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      };
      let passed = false;
      limit({ ip, socket: { remoteAddress: ip }, headers: {} }, res, () => { passed = true; });
      return passed ? 'next' : res;
    }

    it('admits as many requests from one address as the limit allows in a window, and answers the next 429', () => {
      const limit = limitRate(3, 60000, 'Too many');
      expect([1, 2, 3].map(() => call(limit, '203.0.113.1'))).to.deep.equal(['next', 'next', 'next']);
      const refused = call(limit, '203.0.113.1');
      expect(refused.statusCode).to.equal(429);
      expect(refused.body.data.message).to.equal('Too many');
      expect(refused.headers['Retry-After']).to.equal('60');
    });

    it('counts each address alone', () => {
      const limit = limitRate(1, 60000, 'Too many');
      expect(call(limit, '203.0.113.1')).to.equal('next');
      expect(call(limit, '203.0.113.2')).to.equal('next');
      expect(call(limit, '203.0.113.1').statusCode).to.equal(429);
    });

    it('admits an address again once the window that started with its first request has passed', () => {
      const limit = limitRate(1, 60000, 'Too many');
      expect(call(limit, '203.0.113.1')).to.equal('next');
      clock.tick(30000);
      const refused = call(limit, '203.0.113.1');
      expect(refused.statusCode, 'a refused request restarted the window').to.equal(429);
      expect(refused.headers['Retry-After']).to.equal('30');
      clock.tick(30001);
      expect(call(limit, '203.0.113.1')).to.equal('next');
    });
  });

  describe('limitConcurrent', () => {
    let server;
    let url;
    let held;

    function withoutHash(req) {
      return !req.params.hash;
    }

    // The handler holds every request it takes open until the test answers it,
    // as a long read holds its place.
    beforeEach(async () => {
      held = [];
      const app = express();
      app.get('/read/:hash?', limitConcurrent(2, 'Busy reading', { limited: withoutHash }), (req, res) => {
        held.push(res);
      });
      server = http.createServer(app);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      url = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
      server.closeAllConnections();
      await closeServer(server);
    });

    /** Starts a GET, returning the client request; its answer is `answered`. */
    function open(path) {
      const req = http.get(`${url}${path}`);
      req.answered = new Promise((resolve, reject) => {
        req.on('response', function readBody(res) {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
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

    it('admits as many requests at once as its limit', async () => {
      open('/read');
      open('/read');
      await untilHeld(2);
    });

    it('refuses one more with a 503, the error envelope and when to come back', async () => {
      open('/read');
      open('/read');
      await untilHeld(2);

      const refused = await open('/read').answered;

      expect(refused.status).to.equal(503);
      expect(refused.headers['retry-after']).to.equal('10');
      expect(JSON.parse(refused.body)).to.deep.equal({
        status: 'error',
        data: { code: 503, name: 'ServiceUnavailable', message: 'Busy reading' },
      });
      expect(held).to.have.lengthOf(2);
    });

    it('admits another once an answer has finished', async () => {
      const first = open('/read');
      open('/read');
      await untilHeld(2);

      held[0].json({ status: 'success' });
      await first.answered;
      open('/read');

      await untilHeld(3);
    });

    it('admits another once a client has gone without its answer', async () => {
      const first = open('/read');
      open('/read');
      await untilHeld(2);

      const closed = once(held[0], 'close');
      first.destroy();
      await closed;
      open('/read');

      await untilHeld(3);
    });

    it('lets a request it does not limit straight through, however many it is holding', async () => {
      open('/read');
      open('/read');
      await untilHeld(2);

      open('/read/abc');

      await untilHeld(3);
    });
  });

  describe('limitConcurrent with a limit per caller', () => {
    let server;
    let url;
    let held;

    // Two places, one per caller address; the handler holds each request open
    // until the test closes it.
    beforeEach(async () => {
      held = [];
      const app = express();
      app.get('/read', limitConcurrent(2, 'Busy reading', { perCaller: 1 }), (req, res) => {
        held.push(res);
      });
      server = http.createServer(app);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      url = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
      server.closeAllConnections();
      await closeServer(server);
    });

    /** Starts a GET from `from` (any 127.0.0.x reaches the server); its answer is `answered`. */
    function openFrom(from) {
      const req = http.get(`${url}/read`, { localAddress: from });
      req.answered = new Promise((resolve, reject) => {
        req.on('response', function readBody(res) {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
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

    it('refuses a caller a second place while it holds one, with a 503 and when to come back', async () => {
      openFrom('127.0.0.1');
      await untilHeld(1);

      const refused = await openFrom('127.0.0.1').answered;

      expect(refused.status).to.equal(503);
      expect(refused.headers['retry-after']).to.equal('10');
      expect(JSON.parse(refused.body).data.message).to.equal('Busy reading for one caller');
      expect(held).to.have.lengthOf(1);
    });

    it('admits another caller beside it', async () => {
      openFrom('127.0.0.1');
      await untilHeld(1);

      openFrom('127.0.0.2');

      await untilHeld(2);
    });

    it('admits the caller again once its place has closed', async () => {
      const first = openFrom('127.0.0.1');
      await untilHeld(1);

      const closed = once(held[0], 'close');
      first.destroy();
      await closed;
      openFrom('127.0.0.1');

      await untilHeld(2);
    });
  });

  // Every route is registered through this. A handler that rejects must reach
  // express, because the alternative is not a 500 - it is an unhandled
  // rejection, apiServer's uncaughtException handler, and process.exit.
  describe('asyncRoute', () => {
    it('hands a rejection to express rather than dropping it', async () => {
      const boom = new Error('handler-exploded');
      let forwarded;

      await asyncRoute(async () => { throw boom; })({}, {}, (err) => { forwarded = err; });

      expect(forwarded).to.equal(boom);
    });

    it('answers 500, so the caller is told rather than left waiting', async () => {
      const app = express();
      app.get('/boom', asyncRoute(async () => { throw new Error('handler-exploded'); }));

      const res = await request(app).get('/boom');

      expect(res.status).to.equal(500);
    });

    it('leaves a handler that resolves exactly as it was', async () => {
      const app = express();
      app.get('/fine', asyncRoute(async (req, res) => res.status(200).json({ ok: true })));

      const res = await request(app).get('/fine');

      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ ok: true });
    });
  });
});
