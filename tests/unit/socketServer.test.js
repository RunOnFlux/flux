const { expect } = require('chai');
const config = require('config');
const sinon = require('sinon');
const { EventEmitter } = require('events');
const http = require('node:http');
const net = require('node:net');
const WebSocket = require('ws');
const proxyquire = require('proxyquire').noCallThru();

const handlerA = sinon.stub();
const handlerB = sinon.stub();
const routes = { '/ws/flux/:port': handlerA, '/ws/flux': handlerA, '/ws/testendpoint': handlerB };

const socketServer = require('../../ZelBack/src/lib/socketServer');
const { browserMessage } = require('../../ZelBack/src/lib/browserSocketMessage');

describe('FluxSocketServer tests', () => {
  beforeEach(async () => { });

  afterEach(() => {
    sinon.restore();
  });

  it('takes no websocket message larger than peerFrameMaxBytes', () => {
    const server = new socketServer.FluxWebsocketServer({ routes });
    expect(server.wsServer.options.maxPayload).to.equal(config.fluxapps.peerFrameMaxBytes);
  });

  it('should build route matchers from route parameters', () => {
    const server = new socketServer.FluxWebsocketServer({ routes });
    expect(server.routeMatchers.length).to.be.equal(Object.keys(routes).length);
  });

  it('should call the correct handler for the supplied route', () => {
    const testUrls = ['/ws/flux/3333/', '/ws/flux/', '/ws/testendpoint'];
    const testHandlers = [handlerA, handlerA, handlerB];
    const testParams = [['3333'], [], []];

    const server = new socketServer.FluxWebsocketServer({ routes });
    const fakeRequest = { headers: {}, url: '/test' };

    testUrls.forEach((url, index) => {
      const handler = server.matchRoute(url);
      const sock = `testwebsocket_${index}`;

      expect(handler).to.be.a('function');

      handler(sock, fakeRequest);

      sinon.assert.calledWithExactly(testHandlers[index], sock, ...testParams[index], fakeRequest);
    });
  });

  it('should return no handler if the route does not match', () => {
    const testUrl = '/doesnotexist';

    const server = new socketServer.FluxWebsocketServer({ routes });

    const handler = server.matchRoute(testUrl);

    expect(handler).to.equal(null);
  });

  // A handshake that completes is already a connection: the peer reads our
  // capabilities out of the 101's headers, builds a peer object, counts it and
  // writes to it before this side has run a line of its own. Closing afterwards
  // leaves it holding something it believes in and loses what it wrote. So a
  // refusal has to be answered instead of the handshake, not after it.
  describe('refusing an upgrade', () => {
    // A real upgrade socket is an EventEmitter, and the difference this cares
    // about - a queued write surviving to be flushed - is only visible on one.
    const fakeSocket = () => {
      const socket = new EventEmitter();
      socket.write = sinon.stub();
      socket.destroy = sinon.stub();
      socket.end = sinon.stub().callsFake(() => socket.emit('finish'));
      return socket;
    };

    it('answers with the status and never completes the handshake', () => {
      const admit = sinon.stub().returns({ status: 503, message: 'Service Unavailable', reason: 'node-not-accepting-connections' });
      const server = new socketServer.FluxWebsocketServer({ routes, admit });
      const socket = fakeSocket();
      const request = { url: '/ws/flux/16127', headers: {} };
      const onConnection = sinon.stub();
      server.wsServer.on('connection', onConnection);

      server.handleUpgrade(request, socket, Buffer.alloc(0));

      const written = socket.end.firstCall.args[0];
      expect(written).to.match(/^HTTP\/1\.1 503 Service Unavailable\r\n/);
      expect(written).to.include('X-Flux-Refusal: node-not-accepting-connections');
      expect(written).to.include('Content-Length: 0');
      expect(socket.destroy.calledOnce, 'the socket was left open').to.equal(true);
      expect(onConnection.called, 'the handshake completed anyway').to.equal(false);
    });

    // destroy() does not wait for a queued write. Answering with end() is what
    // makes the status reach the dialler rather than being discarded with the
    // socket that was carrying it, which would leave it a bare reset.
    it('flushes the refusal before closing, rather than closing over it', () => {
      const admit = sinon.stub().returns({ status: 503, message: 'Service Unavailable', reason: 'node-not-accepting-connections' });
      const server = new socketServer.FluxWebsocketServer({ routes, admit });
      const socket = fakeSocket();
      const destroyedBeforeFlush = [];
      socket.end = sinon.stub().callsFake(() => {
        destroyedBeforeFlush.push(socket.destroy.called);
        socket.emit('finish');
      });

      server.handleUpgrade({ url: '/ws/flux/16127', headers: {} }, socket, Buffer.alloc(0));

      expect(socket.end.calledOnce, 'the refusal was not sent through end()').to.equal(true);
      expect(socket.write.called, 'the refusal was written where it could be discarded').to.equal(false);
      expect(destroyedBeforeFlush, 'the socket was destroyed before the status left it').to.deep.equal([false]);
      expect(socket.destroy.calledOnce, 'the socket was not closed after the flush').to.equal(true);
    });

    // http removes its own error listener before handing the socket over, so an
    // error here has nowhere to go - and node throws those, which apiServer
    // turns into an exit. This path only runs during a boot.
    it('handles an error on the refused socket instead of letting it exit the node', () => {
      const admit = sinon.stub().returns({ status: 503, message: 'Service Unavailable', reason: 'node-not-accepting-connections' });
      const server = new socketServer.FluxWebsocketServer({ routes, admit });
      const socket = fakeSocket();

      server.handleUpgrade({ url: '/ws/flux/16127', headers: {} }, socket, Buffer.alloc(0));

      expect(socket.listenerCount('error'), 'nothing was listening for an error on our own socket').to.be.greaterThan(0);
      expect(() => socket.emit('error', new Error('ECONNRESET')), 'an error on the refused socket was left to the process').to.not.throw();
    });

    it('completes the handshake when admission returns nothing', () => {
      const admit = sinon.stub().returns(null);
      const server = new socketServer.FluxWebsocketServer({ routes, admit });
      const socket = fakeSocket();
      const upgrade = sinon.stub(server.wsServer, 'handleUpgrade');

      server.handleUpgrade({ url: '/ws/flux/16127', headers: {} }, socket, Buffer.alloc(0));

      expect(upgrade.calledOnce, 'an admitted upgrade was not handed to ws').to.equal(true);
      expect(socket.write.called, 'an admitted upgrade was answered with a status').to.equal(false);
      expect(socket.destroy.called).to.equal(false);
    });

    it('admits everything when no admission function is supplied', () => {
      const server = new socketServer.FluxWebsocketServer({ routes });
      const socket = fakeSocket();
      const upgrade = sinon.stub(server.wsServer, 'handleUpgrade');

      server.handleUpgrade({ url: '/ws/flux/16127', headers: {} }, socket, Buffer.alloc(0));

      expect(upgrade.calledOnce).to.equal(true);
      expect(socket.destroy.called).to.equal(false);
    });
  });

  // The capability is a wire contract: a peer reads it off this header and uses
  // it to decide whether we can be asked for app state without an uptime bar.
  // Declaring it in the list and never sending it would leave every current
  // build being treated as one that cannot refuse.
  describe('the upgrade response advertises what this build speaks', () => {
    const headersOf = () => {
      const server = new socketServer.FluxWebsocketServer({ routes });
      const headers = [];
      server.wsServer.emit('headers', headers, { headers: {}, url: '/ws/flux' });
      return headers;
    };

    it('says it can refuse a state-sync request', () => {
      const capabilities = headersOf().find((h) => h.startsWith('X-Flux-Capabilities:'));

      expect(capabilities, 'no capabilities header was sent at all').to.be.a('string');
      expect(capabilities.split(':')[1].split(',').map((c) => c.trim()))
        .to.include('appStateSyncRefusal');
    });

    it('still says it speaks the state sync at all', () => {
      const capabilities = headersOf().find((h) => h.startsWith('X-Flux-Capabilities:'));

      expect(capabilities.split(':')[1].split(',').map((c) => c.trim()))
        .to.include('appStateSync');
    });
  });

  // The websocket routes a node answers, as a whole list rather than a set of
  // absences: an assertion that one route is missing holds just as well over a
  // handler table that failed to build.
  describe('the websocket routes a node answers', () => {
    it('is exactly this list', () => {
      // eslint-disable-next-line global-require
      const { socketHandlers } = require('../../ZelBack/src/lib/socketHandlers');

      expect(Object.keys(socketHandlers).sort()).to.deep.equal([
        '/ws/flux',
        '/ws/flux/:port',
        '/ws/id/:loginphrase',
        '/ws/payment/:paymentid',
        '/ws/sign/:message',
      ]);
    });
  });

  describe('admitUpgrade', () => {
    let admission;
    const load = (acceptingConnections) => {
      admission = { admit: sinon.stub().resolves(null) };
      return proxyquire('../../ZelBack/src/lib/socketHandlers', {
        '../services/idService': { wsRespondLoginPhrase: sinon.stub(), wsRespondSignature: sinon.stub() },
        '../services/utils/peerState': {
          peerManager: { acceptingConnections, validateAndAddInbound: sinon.stub() },
        },
        '../services/ephemeralAdmission': admission,
      }).admitUpgrade;
    };
    const plain = { headers: {} };
    const temporary = { headers: { 'x-flux-ephemeral': '1' } };
    const peerRoutes = [{ route: '/ws/flux', params: {} }, { route: '/ws/flux/:port', params: { port: '16127' } }];

    it('refuses a peer upgrade while the node is not accepting connections', () => {
      const admitUpgrade = load(false);

      peerRoutes.forEach((matched) => expect(admitUpgrade(plain, matched)).to.deep.equal({
        status: 503, message: 'Service Unavailable', reason: 'node-not-accepting-connections',
      }));
      expect(admitUpgrade(temporary, peerRoutes[1])).to.include({ status: 503 });
      sinon.assert.notCalled(admission.admit);
    });

    it('admits a peer upgrade once the node is accepting connections', () => {
      const admitUpgrade = load(true);

      peerRoutes.forEach((matched) => expect(admitUpgrade(plain, matched)).to.equal(null));
      sinon.assert.notCalled(admission.admit);
    });

    // Browsers reach these, and whether this node has peers yet has nothing to
    // do with signing a login phrase.
    it('admits the browser routes while the node is not accepting connections', () => {
      const admitUpgrade = load(false);

      expect(admitUpgrade(plain, { route: '/ws/id/:loginphrase', params: {} })).to.equal(null);
      expect(admitUpgrade(plain, { route: '/ws/sign/:message', params: {} })).to.equal(null);
      expect(admitUpgrade(plain, null), 'a url that takes no route').to.equal(null);
    });

    it('leaves a temporary connection to its admission, on either peer route', async () => {
      const admitUpgrade = load(true);
      const refusal = { status: 403, message: 'Forbidden', reason: 'unproven' };
      admission.admit.resolves(refusal);

      expect(await admitUpgrade(temporary, peerRoutes[1])).to.equal(refusal);
      sinon.assert.calledWithExactly(admission.admit, temporary, '16127');
      expect(await admitUpgrade(temporary, peerRoutes[0])).to.equal(refusal);
      sinon.assert.calledWithExactly(admission.admit, temporary, undefined);
    });
  });

  // Admission of a temporary connection waits for a signature to be checked, with the raw
  // socket in this node's hands meanwhile. A real server and real sockets.
  describe('an upgrade whose admission has to wait', () => {
    let httpServer;
    let port;
    let decide;
    let asked;
    let opened;
    let uncaught;
    let raw;
    const onUncaught = (error) => uncaught.push(error);

    beforeEach(async () => {
      uncaught = [];
      opened = [];
      asked = [];
      const server = new socketServer.FluxWebsocketServer({
        routes: { '/ws/flux/:port': (ws) => { opened.push(ws); ws.received = []; ws.on('message', (data) => ws.received.push(data.toString())); } },
        admit: (request, matched) => {
          asked.push(matched);
          return new Promise((resolve, reject) => { decide = { resolve, reject }; });
        },
      });
      httpServer = http.createServer();
      raw = [];
      httpServer.on('connection', (socket) => raw.push(socket));
      httpServer.on('upgrade', (request, socket, head) => server.handleUpgrade(request, socket, head));
      await new Promise((resolve) => { httpServer.listen(0, '127.0.0.1', resolve); });
      ({ port } = httpServer.address());
      process.on('uncaughtException', onUncaught);
    });

    afterEach(async () => {
      process.off('uncaughtException', onUncaught);
      raw.forEach((socket) => socket.destroy());
      await new Promise((resolve) => { httpServer.close(resolve); });
    });

    const pause = (ms = 30) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const until = async (condition) => { while (!condition()) await pause(2); }; // eslint-disable-line no-await-in-loop
    const upgradeOf = (path) => `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
      + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';
    // A raw client: what it was answered, and the socket.
    const dial = async (path = '/ws/flux/16127') => {
      const socket = net.connect(port, '127.0.0.1');
      const client = { socket, answer: '' };
      socket.on('data', (data) => { client.answer += data.toString('latin1'); });
      socket.on('error', () => {});
      socket.write(upgradeOf(path));
      await until(() => asked.length > 0);
      return client;
    };

    it('completes the handshake only once it is admitted', async () => {
      const client = await dial();
      await pause();
      expect(client.answer, 'answered before it was judged').to.equal('');

      decide.resolve(null);
      await until(() => opened.length === 1);
      await until(() => client.answer.includes('\r\n\r\n'));
      expect(client.answer).to.match(/^HTTP\/1\.1 101 /);
      client.socket.destroy();
    });

    it('answers a refusal with its status and reason, opening nothing', async () => {
      const client = await dial();
      decide.resolve({ status: 403, message: 'Forbidden', reason: 'unproven' });
      await new Promise((resolve) => { client.socket.on('close', resolve); });

      expect(client.answer).to.match(/^HTTP\/1\.1 403 Forbidden\r\n/);
      expect(client.answer).to.include('X-Flux-Refusal: unproven');
      expect(opened).to.have.length(0);
    });

    it('answers 503 when it cannot be judged', async () => {
      const client = await dial();
      decide.reject(new Error('the list cannot be read'));
      await new Promise((resolve) => { client.socket.on('close', resolve); });

      expect(client.answer).to.match(/^HTTP\/1\.1 503 /);
      expect(opened).to.have.length(0);
    });

    for (const [verdict, name] of [[null, 'admitted'], [{ status: 403, message: 'Forbidden', reason: 'unproven' }, 'refused']]) {
      it(`lets go of one whose dialler reset it while it was judged, then ${name}`, async () => {
        const client = await dial();
        client.socket.resetAndDestroy();
        await pause();
        decide.resolve(verdict);
        await pause();

        expect(uncaught, 'an error reached the process').to.deep.equal([]);
        expect(opened).to.have.length(0);
      });
    }

    it('delivers what its dialler sent before the answer', async () => {
      const client = await dial();
      // One masked text frame: 'hi'.
      client.socket.write(Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0x68, 0x69]));
      await pause();
      decide.resolve(null);
      await until(() => opened.length === 1 && opened[0].received.length === 1);

      expect(opened[0].received).to.deep.equal(['hi']);
      client.socket.destroy();
    });

    it('judges a path by the route that takes it, whatever its case', async () => {
      const client = await dial('/WS/Flux/16127');
      expect(asked[0]).to.include({ route: '/ws/flux/:port' });
      expect({ ...asked[0].params }).to.deep.equal({ port: '16127' });
      client.socket.destroy();
    });
  });

  describe('the format a browser socket agrees in its handshake', () => {
    const message = { status: 'success', data: { message: 'Payment received', txid: 'a b' } };
    let httpServer;
    let port;

    beforeEach(async () => {
      const server = new socketServer.FluxWebsocketServer({
        routes: { '/ws/payment/:paymentid': (ws) => ws.send(browserMessage(ws, message)) },
      });
      httpServer = http.createServer();
      httpServer.on('upgrade', (request, socket, head) => server.handleUpgrade(request, socket, head));
      await new Promise((resolve) => { httpServer.listen(0, '127.0.0.1', resolve); });
      ({ port } = httpServer.address());
    });

    afterEach(async () => {
      httpServer.closeAllConnections();
      await new Promise((resolve) => { httpServer.close(resolve); });
    });

    // The protocol the handshake settled on, and the first message sent.
    async function connect(protocols) {
      const client = new WebSocket(`ws://127.0.0.1:${port}/ws/payment/p1`, protocols);
      const first = await new Promise((resolve, reject) => {
        client.once('message', (data) => resolve(data.toString()));
        client.once('error', reject);
      });
      client.close();
      return { protocol: client.protocol, first };
    }

    it('sends JSON to a browser that offers flux-json, wherever it offers it', async () => {
      for (const offered of [['flux-json'], ['flux-xml', 'flux-json']]) {
        // eslint-disable-next-line no-await-in-loop
        const { protocol, first } = await connect(offered);
        expect(protocol, offered.join()).to.equal('flux-json');
        expect(JSON.parse(first)).to.deep.equal(message);
      }
    });

    it('sends the form encoding to a client that offers nothing', async () => {
      const { protocol, first } = await connect(undefined);
      expect(protocol).to.equal('');
      expect(first).to.equal('status=success&data%5Bmessage%5D=Payment%20received&data%5Btxid%5D=a%20b');
    });

    it('accepts the first of other subprotocols, as before, and sends the form encoding', async () => {
      const { protocol, first } = await connect(['flux-xml', 'flux-yaml']);
      expect(protocol).to.equal('flux-xml');
      expect(first).to.equal('status=success&data%5Bmessage%5D=Payment%20received&data%5Btxid%5D=a%20b');
    });
  });
});
