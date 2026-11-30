const { expect } = require('chai');
const sinon = require('sinon');

const { Server } = require('node:http');
const { EventEmitter } = require('node:events');

const handlerA = sinon.stub();
const handlerB = sinon.stub();
const handlers = { a: handlerA, b: handlerB };

const io = require('../../ZelBack/src/lib/socketIoServer');
const { corsPolicy } = require('../../ZelBack/src/lib/corsPolicy');
const fs = require('node:fs');
const path = require('node:path');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const { SessionCaller } = require('../../ZelBack/src/services/sessionGrants/sessionCaller');
const { RESERVED_EVENTS, SOCKET_EVENTS } = require('../../ZelBack/src/lib/socketEventTable');
const { Privilege, PUBLIC } = require('../../ZelBack/src/services/utils/privileges');

// A namespace whose one event anyone may raise, for the tests of what the server does
// with a listener rather than with a caller.
const OPEN_EXEC = Object.freeze({ a: { exec: { privilege: PUBLIC } } });

// Stands in for a connected socket. Registration and removal go through a real
// emitter, so what the guard does to a listener is visible in what the emitter
// then holds; `emit` is a stub because it is what a refused caller is told.
const makeSocket = () => {
  const events = new EventEmitter();
  return {
    on: (event, fn) => events.on(event, fn),
    once: (event, fn) => events.once(event, fn),
    off: (event, fn) => events.off(event, fn),
    removeListener: (event, fn) => events.removeListener(event, fn),
    listeners: (event) => events.listeners(event),
    // Calls the registered listeners directly, so what one returns is visible -
    // which is how the guard's pass-through is asserted.
    fire: (event, ...args) => events.listeners(event).map((fn) => fn(...args)),
    // Goes through the emitter, which is what performs a once listener's own
    // removal. fire() above never would, and the listener would look retained.
    dispatch: (event, ...args) => events.emit(event, ...args),
    emit: sinon.stub(),
  };
};

// The handler a namespace was given, as it is actually registered.
const connectionListenerFor = (ioServer, namespace) => {
  ioServer.attachNamespaceListeners();
  return ioServer.getListenersByNamespace(namespace)[0];
};

describe('FluxSocketServer tests', () => {
  beforeEach(async () => {
    handlerA.resetHistory();
    handlerB.resetHistory();
  });

  afterEach(() => {
    sinon.restore();
  });

  it('should set correct default properties when no parameters used', () => {
    const httpServer = new Server();
    const ioServer = new io.FluxSocketIoServer(httpServer);
    const errorHandlers = ioServer.io.listeners('error');

    expect(ioServer.io.opts.transports).to.deep.equal(['websocket', 'polling', 'flashsocket']);
    expect(ioServer.io.opts.cors).to.deep.equal(corsPolicy);
    expect(errorHandlers.length).to.equal(1);
  });

  it('should set correct properties when parameters used', () => {
    let logged = false;
    const errorHandler = () => { logged = true; };

    const httpServer = new Server();
    const ioServer = new io.FluxSocketIoServer(httpServer, { transports: ['websocket'], cors: { origin: '/test', methods: ['GET'] }, errorHandler });
    const errorHandlers = ioServer.io.listeners('error');

    expect(ioServer.io.opts.transports).to.deep.equal(['websocket']);
    expect(ioServer.io.opts.cors).to.deep.equal({ origin: '/test', methods: ['GET'] });

    // this would be a lot easier to test if the error event called the handler direclty
    errorHandlers[0]();
    expect(logged).to.equal(true);
  });

  it('should add all handlers from socketIoHandlers', () => {
    const httpServer = new Server();
    const ioServer = new io.FluxSocketIoServer(httpServer, { handlers });

    ioServer.attachNamespaceListeners();

    const aListeners = ioServer.getListenersByNamespace('a');
    const bListeners = ioServer.getListenersByNamespace('b');

    expect(aListeners.length).to.equal(1);
    expect(bListeners.length).to.equal(1);

    // What is registered is the guard, not the handler, so this asserts the
    // handler is reached rather than that it is the same function object.
    const socketA = makeSocket();
    aListeners[0](socketA);
    sinon.assert.calledOnce(handlerA);
    expect(handlerA.firstCall.args[0]).to.equal(socketA);
    sinon.assert.notCalled(handlerB);
  });

  describe('the namespace', () => {
    it('is the default one for a listener added without naming one', () => {
      const ioServer = new io.FluxSocketIoServer(new Server());

      ioServer.addListener('connection', handlerA);

      expect(ioServer.io.of('/').listeners('connection')).to.have.lengthOf(1);
    });

    it('is the default one for a room asked for without naming one', () => {
      const ioServer = new io.FluxSocketIoServer(new Server());

      expect(ioServer.getRoom('room').adapter.nsp.name).to.equal('/');
    });

    it('is the one named', () => {
      const ioServer = new io.FluxSocketIoServer(new Server());

      ioServer.addListener('connection', handlerA, { namespace: 'a' });

      expect(ioServer.getListenersByNamespace('a')).to.have.lengthOf(1);
      expect(ioServer.io.of('/').listeners('connection')).to.have.lengthOf(0);
      expect(ioServer.getRoom('room', { namespace: 'a' }).adapter.nsp.name).to.equal('/a');
    });
  });

  // socket.io calls a listener and throws its promise away, so a listener that
  // fails is an unhandled rejection, apiServer's uncaughtException handler, and
  // process.exit. Proven by removing the guard: each of these took the run down
  // with the error it was given instead of answering with it.
  describe('a listener that fails', () => {
    const failing = new Error('listener exploded');

    const serverWith = (handler) => new io.FluxSocketIoServer(new Server(), { handlers: { a: handler }, events: OPEN_EXEC });

    it('answers the client when the connection handler throws', () => {
      const listener = connectionListenerFor(serverWith(() => { throw failing; }), 'a');
      const socket = makeSocket();

      listener(socket);

      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Error handling request.');
    });

    it('answers the client when the connection handler rejects', async () => {
      const listener = connectionListenerFor(serverWith(async () => { throw failing; }), 'a');
      const socket = makeSocket();

      await listener(socket);

      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Error handling request.');
    });

    it('answers the client when an event listener the handler registered throws', () => {
      const listener = connectionListenerFor(serverWith((socket) => {
        socket.on('exec', () => { throw failing; });
      }), 'a');
      const socket = makeSocket();
      listener(socket);

      socket.fire('exec');

      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Error handling request.');
    });

    it('answers the client when an event listener the handler registered rejects', async () => {
      const listener = connectionListenerFor(serverWith((socket) => {
        socket.on('exec', async () => { throw failing; });
      }), 'a');
      const socket = makeSocket();
      listener(socket);

      await Promise.all(socket.fire('exec'));

      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Error handling request.');
    });

    // The control: a guard that answered every call would pass all four above.
    it('leaves a listener that succeeds alone, and what it returns', () => {
      let seen;
      const listener = connectionListenerFor(serverWith((socket) => {
        socket.on('exec', (arg) => { seen = arg; return 'answered'; });
      }), 'a');
      const socket = makeSocket();
      listener(socket);

      const [returned] = socket.fire('exec', 'an argument');

      expect(seen).to.equal('an argument');
      expect(returned).to.equal('answered');
      sinon.assert.notCalled(socket.emit);
    });
  });

  // The guard registers a different function from the one it was handed, so a
  // socket that outlives its listeners has to be able to lose them: removal by
  // identity silently removes nothing otherwise, and the listener goes on
  // firing for as long as the socket is open.
  describe('the listeners a handler leaves behind', () => {
    const serverWith = (handler) => new io.FluxSocketIoServer(new Server(), { handlers: { a: handler }, events: OPEN_EXEC });

    it('registers one listener per on, not two', () => {
      const listener = connectionListenerFor(serverWith((socket) => {
        socket.on('exec', () => {});
      }), 'a');
      const socket = makeSocket();

      listener(socket);

      expect(socket.listeners('exec')).to.have.lengthOf(1);
    });

    it('removes the one it registered when the handler removes its own', () => {
      const registered = sinon.stub();
      const listener = connectionListenerFor(serverWith((socket) => {
        socket.on('exec', registered);
        socket.off('exec', registered);
      }), 'a');
      const socket = makeSocket();

      listener(socket);
      socket.fire('exec');

      expect(socket.listeners('exec'), 'the wrapper outlived the listener it wraps').to.have.lengthOf(0);
      sinon.assert.notCalled(registered);
    });

    it('removes it through removeListener too', () => {
      const registered = sinon.stub();
      const listener = connectionListenerFor(serverWith((socket) => {
        socket.on('exec', registered);
        socket.removeListener('exec', registered);
      }), 'a');
      const socket = makeSocket();

      listener(socket);

      expect(socket.listeners('exec')).to.have.lengthOf(0);
    });

    it('guards a once listener, and it still fires only once', () => {
      const calls = [];
      const listener = connectionListenerFor(serverWith((socket) => {
        socket.once('exec', () => { calls.push(1); throw new Error('after the first'); });
      }), 'a');
      const socket = makeSocket();
      listener(socket);

      socket.dispatch('exec');

      expect(calls).to.have.lengthOf(1);
      expect(socket.listeners('exec'), 'a once listener stayed registered').to.have.lengthOf(0);
      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Error handling request.');
    });
  });
});

describe('who may raise a socket event', () => {
  afterEach(() => sinon.restore());

  // The real table, on a server whose handlers register what each namespace's handler does.
  const connected = (namespace, register) => {
    const server = new io.FluxSocketIoServer(new Server(), { handlers: { [namespace]: register } });
    server.attachNamespaceListeners();
    return server.getListenersByNamespace(namespace)[0];
  };
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });

  it('admits a caller holding the app the event names, asking by the app and not the component', async () => {
    const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
    const subscribe = sinon.stub();
    const socket = makeSocket();
    await connected('applogs', (s) => s.on('subscribe', subscribe))(socket);

    await Promise.all(socket.fire('subscribe', 'zelidauth', 'fluxcomp_myapp'));

    sinon.assert.calledOnceWithExactly(verify, Privilege.APP_OWNER_OR_FLUX_TEAM, 'zelidauth', { appName: 'myapp' });
    sinon.assert.calledOnceWithExactly(subscribe, 'zelidauth', 'fluxcomp_myapp');
  });

  it('asks as the caller a grant-authenticated connection proved, whatever the event carries', async () => {
    const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
    const socket = makeSocket();
    const caller = new SessionCaller({ fluxid: '1Owner', team: false, scope: 'console' });
    socket.data = { sessionCaller: caller };
    await connected('terminal', (s) => s.on('exec', () => {}))(socket);

    await Promise.all(socket.fire('exec', null, 'fluxcomp_myapp'));

    sinon.assert.calledOnceWithExactly(verify, Privilege.APP_OWNER_OR_FLUX_TEAM, caller, { appName: 'myapp' });
  });

  it('refuses a caller the event does not admit, naming the app, without running the handler', async () => {
    sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
    const subscribe = sinon.stub();
    const socket = makeSocket();
    await connected('applogs', (s) => s.on('subscribe', subscribe))(socket);

    await Promise.all(socket.fire('subscribe', 'zelidauth', 'fluxcomp_myapp'));

    sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Not authorized.', 'fluxcomp_myapp');
    sinon.assert.notCalled(subscribe);
  });

  [
    ['a zelidauth that is not a string', [{ zelid: 'x' }, 'fluxcomp_myapp']],
    ['an app that is not a string', ['zelidauth', 12345]],
  ].forEach(([what, args]) => {
    it(`refuses ${what} without asking the verifier`, async () => {
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const exec = sinon.stub();
      const socket = makeSocket();
      await connected('terminal', (s) => s.on('exec', exec))(socket);

      await Promise.all(socket.fire('exec', ...args));

      sinon.assert.notCalled(verify);
      sinon.assert.notCalled(exec);
      expect(socket.emit.firstCall.args.slice(0, 2)).to.deep.equal(['error', 'Not authorized.']);
    });
  });

  it('refuses an event its namespace does not declare', async () => {
    sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
    const undeclared = sinon.stub();
    const socket = makeSocket();
    await connected('terminal', (s) => s.on('shutdown', undeclared))(socket);

    await Promise.all(socket.fire('shutdown', 'zelidauth', 'fluxcomp_myapp'));

    sinon.assert.notCalled(undeclared);
    sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Not authorized.');
  });

  it('runs an event that acts on what the connection already opened, and one socket.io raises, unchecked', async () => {
    const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
    const cmd = sinon.stub();
    const disconnect = sinon.stub();
    const socket = makeSocket();
    await connected('terminal', (s) => { s.on('cmd', cmd); s.on('disconnect', disconnect); })(socket);

    socket.fire('cmd', 'ls');
    socket.fire('disconnect');

    sinon.assert.calledOnce(cmd);
    sinon.assert.calledOnce(disconnect);
    sinon.assert.notCalled(verify);
  });

  describe('a namespace that declares who may connect', () => {
    it('admits the flux team by the zelidauth in the handshake query', async () => {
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const handler = sinon.stub();
      const socket = { ...makeSocket(), handshake: { query: { authDetails: 'zelidauth', roomName: 'r' } }, disconnect: sinon.stub() };

      await connected('debug', handler)(socket);
      await settle();

      sinon.assert.calledOnceWithExactly(verify, Privilege.FLUX_TEAM, 'zelidauth');
      sinon.assert.calledOnce(handler);
    });

    it('refuses anyone else and disconnects them, without running the handler', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const handler = sinon.stub();
      const socket = { ...makeSocket(), handshake: { query: { authDetails: 'zelidauth', roomName: 'r' } }, disconnect: sinon.stub() };

      await connected('debug', handler)(socket);
      await settle();

      sinon.assert.notCalled(handler);
      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Unauthorized');
      sinon.assert.calledOnce(socket.disconnect);
    });
  });

  // Deny by default holds only if every event a handler listens for is in the table.
  it('declares every event the socket handlers listen for', () => {
    const handlerDir = path.join(__dirname, '../../ZelBack/src/lib/socketIoHandlers');
    const namespaceOf = { 'appLogsHandler.js': 'applogs', 'dockerTerminalHandler.js': 'terminal', 'debugHandler.js': 'debug' };
    const undeclared = [];
    Object.entries(namespaceOf).forEach(([file, namespace]) => {
      const source = fs.readFileSync(path.join(handlerDir, file), 'utf8');
      [...source.matchAll(/socket\.(?:on|once)\('([^']+)'/g)].forEach(([, event]) => {
        if (!RESERVED_EVENTS.includes(event) && !SOCKET_EVENTS[namespace][event]) undeclared.push(`${namespace} ${event}`);
      });
    });
    expect(undeclared).to.deep.equal([]);
  });
});
