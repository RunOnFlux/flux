/* eslint-disable no-underscore-dangle */
const EventEmitter = require('node:events');
const { specHash } = require('./fixtures/specHash');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const config = require('config');
const objectHash = require('object-hash');
const http = require('node:http');
const WebSocket = require('ws');
const { expect } = require('chai');
const { MongoNetworkTimeoutError, MongoServerError } = require('mongodb');
const log = require('../../ZelBack/src/lib/log');
const { FluxTTLCache } = require('../../ZelBack/src/services/utils/cacheManager');
const { default: cacheManager } = require('../../ZelBack/src/services/utils/cacheManager');
const fluxCommunication = require('../../ZelBack/src/services/fluxCommunication');
const fluxCommunicationMessagesSender = require('../../ZelBack/src/services/fluxCommunicationMessagesSender');
const policyStore = require('../../ZelBack/src/services/policyStore');
const nodeOperators = require('../../ZelBack/src/services/nodeOperators');
const { handlerFor } = require('../../ZelBack/src/services/utils/messageRoutes');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const { requireMongo, releaseMongo } = require('./dbTestHelper');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const nodeConfirmationService = require('../../ZelBack/src/services/nodeConfirmationService');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const heldAppMessages = require('../../ZelBack/src/services/appMessaging/heldAppMessages');
const messageVerifier = require('../../ZelBack/src/services/appMessaging/messageVerifier');
const admissionQuorum = require('../../ZelBack/src/services/appMessaging/admissionQuorum');
const arcaneLink = require('../../ZelBack/src/services/arcaneLink');
const tempMessageHold = require('../../ZelBack/src/services/appMessaging/tempMessageHold');
const sessionRevocations = require('../../ZelBack/src/services/sessionGrants/sessionRevocations');
const appInstructions = require('../../ZelBack/src/services/appInstructions/appInstructions');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const generalService = require('../../ZelBack/src/services/generalService');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const daemonServiceFluxnodeRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceFluxnodeRpcs');

/**
 * Where this node's fluxd lists it, and the node list updates on which a pending move
 * of its own reads that: `listAt(address)` then `listUpdated()` lists it there.
 * @returns {{listAt: function(string): void, listUpdated: function(): Promise<void>}}
 */
function stubOwnListing() {
  let listed = null;
  const listeners = new Set();
  sinon.stub(daemonServiceFluxnodeRpcs, 'getFluxNodeStatus').callsFake(async () => ({ status: 'success', data: { ip: listed } }));
  sinon.stub(networkStateService, 'onUpdated').callsFake((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  return {
    listAt: (address) => { listed = address; },
    listUpdated: async () => { await Promise.all([...listeners].map((listener) => listener())); },
  };
}
const verifyPool = require('../../ZelBack/src/services/utils/verifyPool');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const daemonNodeKey = require('../../ZelBack/src/services/daemonService/daemonNodeKey');
const { peerManager } = require('../../ZelBack/src/services/utils/peerState');
const announcementFetch = require('../../ZelBack/src/services/utils/announcementFetch');
const fluxPeerSocketModule = require('../../ZelBack/src/services/utils/FluxPeerSocket');
const fluxPeerManagerModule = require('../../ZelBack/src/services/utils/FluxPeerManager');
const appConstants = require('../../ZelBack/src/services/utils/appConstants');

const { PEER_SOURCE, FluxPeerSocket } = fluxPeerSocketModule;
const { NetworkStateManager } = require('../../ZelBack/src/services/utils/networkStateManager');

// What fluxCommunication installs on the shared peer manager as it loads.
const PEER_MANAGER_HOOKS = ['linkHandshake', 'messageDispatcher', 'linkMessageDispatcher', 'syncResponseDispatcher', 'hashHandlers'];
const PEER_MANAGER_EVENTS = ['peerConnected', 'peerDisconnected', 'authenticatedLinkLost', 'authenticatedLinkGained'];

/**
 * fluxCommunication loaded again with these proxyquire stubs, installed on the
 * shared peer manager as production installs it. restore() stops this copy's
 * discovery, puts the hooks back and removes the listeners this copy added.
 * @param {object} [stubs]
 * @returns {{mod: object, hooks: object, restore: function(): void}}
 */
function loadFluxCommunication(stubs = {}) {
  const hooks = Object.fromEntries(PEER_MANAGER_HOOKS.map((name) => [name, peerManager[name]]));
  const listeners = Object.fromEntries(PEER_MANAGER_EVENTS.map((event) => [event, peerManager.listeners(event)]));
  const mod = proxyquire('../../ZelBack/src/services/fluxCommunication', stubs);
  return {
    mod,
    hooks,
    restore() {
      mod.stopDiscovery();
      PEER_MANAGER_HOOKS.forEach((name) => { peerManager[name] = hooks[name]; });
      PEER_MANAGER_EVENTS.forEach((event) => peerManager.listeners(event)
        .filter((listener) => !listeners[event].includes(listener))
        .forEach((listener) => peerManager.off(event, listener)));
    },
  };
}

/**
 * fluxCommunication loaded again as an Arcane node (loadFluxCommunication).
 * @param {object} [stubs] More proxyquire stubs.
 * @returns {{mod: object, hooks: object, restore: function(): void}}
 */
function loadArcaneFluxCommunication(stubs = {}) {
  return loadFluxCommunication({ './utils/appConstants': { ...appConstants, isArcane: true }, ...stubs });
}

/**
 * A ws client that records the address it was opened to and never connects, so a
 * dial made through it leaves nothing behind.
 */
class UnansweredWebSocket extends EventEmitter {
  static dialled = [];

  static options = [];

  constructor(uri, options) {
    super();
    UnansweredWebSocket.dialled.push(uri);
    UnansweredWebSocket.options.push(options);
    this.readyState = WebSocket.CONNECTING;
  }

  close() { this.readyState = WebSocket.CLOSED; }

  terminate() { this.readyState = WebSocket.CLOSED; }
}
Object.assign(UnansweredWebSocket, {
  CONNECTING: WebSocket.CONNECTING, OPEN: WebSocket.OPEN, CLOSING: WebSocket.CLOSING, CLOSED: WebSocket.CLOSED,
});
const rateLimit = require('../../ZelBack/src/services/utils/rateLimit');
const { appSyncEvents, EVENTS: SYNC_EVENTS } = require('../../ZelBack/src/services/utils/appSyncEvents');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

let localWsServer;
let localWsUrl;

const connectWs = () => new Promise((resolve, reject) => {
  const ws = new WebSocket(localWsUrl);
  ws.onopen = () => {
    resolve(ws);
  };
  ws.onerror = (err) => {
    reject(err);
  };
});

/**
 * Poll until predicate returns true, or timeout.
 * @param {Function} predicate - returns truthy when condition is met
 * @param {number} [timeout=3000]
 * @param {number} [interval=10]
 */
function waitFor(predicate, timeout = 3000, interval = 10) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeout) return reject(new Error('waitFor timed out'));
      return setTimeout(check, interval);
    };
    check();
  });
}

describe('fluxCommunication tests', () => {
  after(releaseMongo);

  before((done) => {
    localWsServer = new WebSocket.Server({ port: 0 }, () => {
      const { port } = localWsServer.address();
      localWsUrl = `ws://127.0.0.1:${port}`;
      done();
    });
  });

  after((done) => {
    // Force-close any lingering client connections (tests override ws.close with a no-op)
    localWsServer.clients.forEach((client) => client.terminate());
    localWsServer.close(done);
  });

  after(() => {
    fluxCommunication.stopDiscovery();
    peerManager.reset();
    cacheManager.resetCaches();
  });

  describe('addOutgoingPeer tests', () => {
    const listed = { ip: '127.0.0.1:16127', pubkey: '02ownkey' };
    const ask = (ip) => {
      const res = { json: sinon.fake((body) => body) };
      return fluxCommunication.addOutgoingPeer({ params: { ip }, query: {}, ip: '127.0.0.1' }, res).then(() => res.json.firstCall.args[0]);
    };

    beforeEach(() => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);
      sinon.stub(fluxCommunicationUtils, 'deterministicFluxList').resolves([listed]);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('connects to a listed node at the address its own move leads to', async () => {
      sinon.stub(registryManager, 'listedNodeMovedTo').resolves(listed);

      const answer = await ask('127.0.0.1:1');

      expect(answer.status).to.equal('success');
      sinon.assert.calledWith(registryManager.listedNodeMovedTo, '127.0.0.1:1', [listed]);
    });

    it('refuses an address no listed node is at or moved to', async () => {
      sinon.stub(registryManager, 'listedNodeMovedTo').resolves(null);

      const answer = await ask('127.0.0.1:1');

      expect(answer.status).to.equal('error');
      expect(answer.data.message).to.contain('is not confirmed on the network');
    });
  });

  describe('initializeDiscovery tests', () => {
    // Being confirmed is not the same as being ready to peer. Every message an
    // inbound peer sends is checked against the node list, so a peer admitted
    // before the list arrives is refused however legitimate it is. Measured at
    // 1391ms on a live node holding 6091 nodes - short, but it is the whole of
    // the window the node was turning real peers away in.
    let onConfirmationChange;
    let onChange;
    let onReady;
    let allowConnections;
    let disconnectAll;

    beforeEach(() => {
      onConfirmationChange = sinon.stub(nodeConfirmationService.confirmed, 'onChange');
      onReady = sinon.stub(networkStateService, 'onReady');
      // eslint-disable-next-line global-require
      const ownCollateral = require('../../ZelBack/src/services/utils/ownCollateral');
      sinon.stub(ownCollateral, 'get').returns(`${'ab'.repeat(32)}:1`);
      onChange = sinon.stub(ownCollateral, 'onChange');
      allowConnections = sinon.stub(peerManager, 'allowConnections');
      disconnectAll = sinon.stub(peerManager, 'disconnectAll');
      sinon.stub(log, 'info');
    });

    afterEach(() => {
      sinon.restore();
    });

    // Runs initializeDiscovery and hands back the confirmation callback it
    // registered, which is the only way into this code.
    function confirmationHandler() {
      fluxCommunication.initializeDiscovery();

      expect(onConfirmationChange.calledOnce).to.equal(true);

      return onConfirmationChange.firstCall.args[0];
    }

    it('does not accept peers on confirmation alone', () => {
      const confirmed = confirmationHandler();

      confirmed(true);

      expect(onReady.calledOnce).to.equal(true);
      expect(allowConnections.called).to.equal(false);
    });

    it('accepts peers once the node list has arrived', () => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);

      const confirmed = confirmationHandler();

      confirmed(true);
      onReady.firstCall.args[0]();

      expect(allowConnections.calledOnce).to.equal(true);
    });

    it('does not accept peers while this node cannot name its collateral', () => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);
      // eslint-disable-next-line global-require
      require('../../ZelBack/src/services/utils/ownCollateral').get.returns(null);

      const confirmed = confirmationHandler();
      confirmed(true);
      onReady.firstCall.args[0]();

      expect(allowConnections.called).to.equal(false);
    });

    it('does not re-open after confirmation is lost while waiting for the list', () => {
      // onReady fires whenever the list lands, which can be after a
      // disconnectAll. Without the re-check this hands the door straight back.
      const isConfirmed = sinon.stub(nodeConfirmationService, 'isConfirmed');
      const confirmed = confirmationHandler();

      confirmed(true);

      isConfirmed.returns(false);
      confirmed(false);

      onReady.firstCall.args[0]();

      expect(disconnectAll.calledOnce).to.equal(true);
      expect(allowConnections.called).to.equal(false);
    });

    it('drops every peer and accepts peers again, under the new collateral, when this node\'s collateral changes', () => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);
      fluxCommunication.initializeDiscovery();

      onChange.firstCall.args[0](`${'cd'.repeat(32)}:0`, `${'ab'.repeat(32)}:1`);
      onReady.firstCall.args[0]();

      sinon.assert.callOrder(disconnectAll, allowConnections);
      expect(allowConnections.calledOnce).to.equal(true);
    });

    it('disconnects every peer when confirmation is lost, without consulting the list', () => {
      const confirmed = confirmationHandler();

      confirmed(false);

      expect(disconnectAll.calledOnce).to.equal(true);
      expect(onReady.called).to.equal(false);
      expect(allowConnections.called).to.equal(false);
    });
  });

  describe('handleAppProposal tests', () => {
    const appHash = 'b'.repeat(64);
    const envelope = {
      version: 1,
      timestamp: Date.now(),
      pubKey: 'entryKey',
      signature: 'frameSig',
      data: {
        type: 'fluxappregister', version: 1, hash: appHash, appSpecifications: { name: 'App' }, timestamp: 1, signature: 's',
      },
    };
    let peer;
    let broadcastHashStub;

    // Each keeps what was sent to it, whichever peer the test holds now.
    const fakePeer = (connectionId) => {
      const fake = {
        ip: '10.0.0.1', port: '16127', key: '10.0.0.1:16127', connectionId, sent: [],
      };
      fake.send = (frame) => { fake.sent.push(JSON.parse(frame)); return true; };
      return fake;
    };
    const receipts = () => peer.sent.filter((m) => m.type === 'appreceipt').map(({ state, reason }) => (reason ? `${state}: ${reason}` : state));
    const propose = (env = envelope) => fluxCommunication.handleAppProposal({ type: 'appproposal', envelope: { ...env, timestamp: Date.now() } }, peer);

    beforeEach(() => {
      globalState.appDatabase.open('test');
      peer = fakePeer(9001);
      broadcastHashStub = sinon.stub(peerManager, 'broadcastHash');
      sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').resolves(fluxCommunicationUtils.VerifyResult.OK);
      sinon.stub(messageVerifier, 'checkAppMessageExistence').resolves(false);
      sinon.stub(messageVerifier, 'checkAppTemporaryMessageExistence').resolves(false);
      cacheManager.announcementSeen.clear();
    });

    afterEach(() => {
      admissionQuorum.resetState();
      sinon.restore();
    });

    it('should hold a message that passes its checks, and write and relay it only on the commit', async () => {
      let written = false;
      sinon.stub(messageStore, 'storeAppTemporaryMessage').callsFake(async (message, options) => {
        if (!(await options.beforeWrite())) return false;
        written = true;
        return true;
      });

      const handled = propose();
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(receipts()).to.eql(['received', 'held']);
      expect(written).to.equal(false);
      sinon.assert.notCalled(broadcastHashStub);

      admissionQuorum.onCommit(peer, { type: 'appcommit', hash: appHash });
      await handled;

      expect(written).to.equal(true);
      sinon.assert.calledOnceWithExactly(broadcastHashStub, objectHash(envelope.data), peer.key, undefined, null);
      expect(cacheManager.announcementSeen.has(objectHash(envelope.data))).to.equal(true);
      expect(messageStore.storeAppTemporaryMessage.firstCall.args[1].frame.pubKey).to.equal('entryKey');
      expect(messageStore.storeAppTemporaryMessage.firstCall.args[1].authenticated).to.equal(true);
    });

    it('holds no opinion while its registry is rebuilt, as its checks read it', async () => {
      globalState.appDatabase.close('test');
      const store = sinon.stub(messageStore, 'storeAppTemporaryMessage');

      await propose();

      expect(receipts()).to.eql(['received', 'refused: its registry is not ready']);
      sinon.assert.notCalled(store);
      globalState.appDatabase.open('test');
    });

    it('should refuse, with why, a message admission does not take', async () => {
      sinon.stub(messageStore, 'storeAppTemporaryMessage').callsFake(async (message, options) => {
        options.onRefusal('its client has no allowance left');
        return false;
      });

      await propose();

      expect(receipts()).to.eql(['received', 'refused: its client has no allowance left']);
    });

    it('should refuse, with why, a message a check throws on', async () => {
      sinon.stub(messageStore, 'storeAppTemporaryMessage').rejects(new Error('Flux App App already registered'));

      await propose();

      expect(receipts()).to.eql(['received', 'refused: Flux App App already registered']);
    });

    it('should refuse an envelope that does not verify, before any check', async () => {
      fluxCommunicationUtils.verifyFluxBroadcast.resolves(fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE);
      const store = sinon.stub(messageStore, 'storeAppTemporaryMessage');

      await propose();

      expect(receipts()).to.eql(['received', 'refused: its envelope does not verify: badSignature']);
      sinon.assert.notCalled(store);
    });

    it('should refuse an envelope outside the broadcast window', async () => {
      const store = sinon.stub(messageStore, 'storeAppTemporaryMessage');

      await fluxCommunication.handleAppProposal({ type: 'appproposal', envelope: { ...envelope, timestamp: Date.now() - 600000 } }, peer);

      expect(receipts()).to.eql(['received', 'refused: its envelope is outside the broadcast window']);
      sinon.assert.notCalled(store);
    });

    it('should answer held for a message it already stores', async () => {
      messageVerifier.checkAppTemporaryMessageExistence.resolves({ hash: appHash });
      const store = sinon.stub(messageStore, 'storeAppTemporaryMessage');

      await propose();

      expect(receipts()).to.eql(['received', 'held']);
      sinon.assert.notCalled(store);
    });

    it('should answer a second node proposing a message already being checked from the same checks', async () => {
      sinon.stub(messageStore, 'storeAppTemporaryMessage').callsFake(async (message, options) => options.beforeWrite());
      const first = propose();
      peer = fakePeer(9002);

      await propose();
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(receipts()).to.eql(['received', 'held']);
      sinon.assert.calledOnce(messageStore.storeAppTemporaryMessage);
      admissionQuorum.onCommit(peer, { type: 'appcommit', hash: appHash });
      await first;
    });

    it('should write a message whose commit arrived before its checks finished', async () => {
      let written = false;
      let releaseChecks;
      const checks = new Promise((resolve) => { releaseChecks = resolve; });
      sinon.stub(messageStore, 'storeAppTemporaryMessage').callsFake(async (message, options) => {
        await checks;
        if (!(await options.beforeWrite())) return false;
        written = true;
        return true;
      });

      const handled = propose();
      await new Promise((resolve) => { setImmediate(resolve); });
      admissionQuorum.onCommit(peer, { type: 'appcommit', hash: appHash });
      releaseChecks();
      await handled;

      expect(written).to.equal(true);
    });

    it('should tell the store an app message arrived over an authenticated link when its frame carried the link MAC', async () => {
      // A frame through a real socket pair whose link has authenticated.
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      const keyAtoB = Buffer.alloc(32, 1);
      const keyBtoA = Buffer.alloc(32, 2);
      const fakeWs = () => Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, send: sinon.stub() });
      let delivered;
      const manager = { messageDispatcher: async (msgObj) => { delivered = msgObj; } };
      const sender = new FluxPeerSocket(fakeWs(), '10.0.0.2', '16127', manager);
      const receiver = new FluxPeerSocket(fakeWs(), '10.0.0.1', '16127', manager);
      sender.link = {
        authenticated: true, sendKey: keyAtoB, recvKey: keyBtoA, sendNumber: 0, recvNumber: -1,
      };
      receiver.link = {
        authenticated: true, sendKey: keyBtoA, recvKey: keyAtoB, sendNumber: 0, recvNumber: -1,
      };
      sender.send(JSON.stringify({ ...envelope, timestamp: Date.now() }));
      receiver.ws.onmessage({ data: sender.ws.send.firstCall.args[0] });
      await new Promise((resolve) => { setImmediate(resolve); });
      sinon.stub(tempMessageHold, 'isPaidAndMissing').resolves(false);
      const hold = sinon.stub(tempMessageHold, 'hold').resolves(1);

      await fluxCommunication.handleAppMessages(delivered, '10.0.0.2', '16127');

      expect(hold.firstCall.args[0][0].authenticated).to.equal(true);
    });

    it('should ignore a proposal that is not an app message', async () => {
      await propose({ ...envelope, data: { ...envelope.data, type: 'fluxapprunning' } });
      await propose({ ...envelope, data: { ...envelope.data, hash: 'short' } });

      expect(peer.sent).to.have.length(0);
    });
  });

  describe('handleAppMessages tests', () => {
    const privateKey = 'KxA2iy4aVuVKXsK8pBnJGM9vNm4z6PLNRTzsPuSFBw6vWL5StbqD';
    const ownerAddress = '13ienDRfUwFEgfZxm5dk4drTQsmj5hDGwL';
    let broadcastHashSpy;

    before(requireMongo);

    beforeEach(async () => {
      peerManager.reset();
      await dbHelper.initiateDB();
      broadcastHashSpy = sinon.stub(peerManager, 'broadcastHash');
      sinon.stub(tempMessageHold, 'isPaidAndMissing').resolves(false);
      sinon.stub(tempMessageHold, 'hold').resolves(1);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('holds a message for checking, with what relays it afterwards', async () => {
      const store = sinon.stub(messageStore, 'storeAppTemporaryMessage');
      const message = { data: { type: 'fluxappregister', hash: 'h1' } };

      await fluxCommunication.handleAppMessages(message, '127.0.0.5', '16127');

      sinon.assert.calledOnceWithExactly(tempMessageHold.hold, [{ message: message.data, authenticated: false, relay: { message, from: '127.0.0.5:16127' } }]);
      sinon.assert.notCalled(store);
    });

    it('stores a message the chain has paid for straight away, as a hash sync waits on it', async () => {
      tempMessageHold.isPaidAndMissing.resolves(true);
      const store = sinon.stub(messageStore, 'storeAppTemporaryMessage').resolves(false);
      const message = { data: { type: 'fluxappregister', hash: 'h1' } };

      await fluxCommunication.handleAppMessages(message, '127.0.0.5', '16127');

      sinon.assert.calledOnceWithExactly(store, message.data, { frame: message, authenticated: false });
      sinon.assert.notCalled(tempMessageHold.hold);
    });

    it('releases the filter for a message it could not keep', async () => {
      tempMessageHold.hold.rejects(new Error('database gone'));
      const message = { data: { type: 'fluxappregister', hash: 'h2' } };
      cacheManager.announcementSeen.set(objectHash(message.data), true);

      await fluxCommunication.handleAppMessages(message, '127.0.0.5', '16127');

      expect(cacheManager.announcementSeen.has(objectHash(message.data))).to.equal(false);
    });

    it('relays nothing the store did not take as new', () => {
      fluxCommunication.settleHeldAppMessage({ message: { timestamp: Date.now(), data: { hash: 'h4' } }, from: 'p' }, false);
      sinon.assert.notCalled(broadcastHashSpy);
    });

    it('reports a held message that was refused', () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      fluxCommunication.settleHeldAppMessage({ message: { data: { hash: 'h5' } }, from: 'p' }, new Error('no'));
      sinon.assert.calledOnceWithExactly(publish, 'network:appmessageRefused', {
        hash: 'h5', type: undefined, name: undefined, reason: 'no',
      });
      sinon.assert.notCalled(broadcastHashSpy);
    });

    it('does not relay a broadcast too old for peers to take', () => {
      const message = { timestamp: Date.now() - 10 * 60 * 1000, data: { type: 'fluxappregister', hash: 'h3' } };

      fluxCommunication.settleHeldAppMessage({ message, from: '127.0.0.5:16127' }, true);

      sinon.assert.notCalled(broadcastHashSpy);
    });

    it('should broadcast the app message if a proper data is given', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const appSpecifications = {
        name: 'website',
        commands: [
          '--chain',
          'kusama',
        ],
        containerData: '/chaindata',
        cpu: 0.8,
        description: 'This is my test app',
        domains: [
          'testing.runonflux.io',
          'testing.runonflux.io',
          'testing.runonflux.io',
        ],
        enviromentParameters: [],
        hdd: 20,
        owner: ownerAddress,
        ram: 1800,
        repotag: 'yurinnick/folding-at-home:latest',
        tiered: false,
        containerPorts: [
          '30333',
          '9933',
          '9944',
        ],
        ports: [
          '31113',
          '31112',
          '31111',
        ],
        version: 2,
      };
      const type = 'fluxappregister';
      const version = 1;
      const timestamp = 1592988806887;
      const messageToSign = type + version + JSON.stringify(appSpecifications) + timestamp;
      const signature = verificationHelper.signMessage(messageToSign, privateKey);
      const messageToHash = type + version + JSON.stringify(appSpecifications) + timestamp + signature;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        timestamp: Date.now(),
        data:
        {
          type,
          version,
          appSpecifications,
          timestamp,
          signature,
          hash,
        },
      };

      const wsOutgoing = await connectWs();
      wsOutgoing.ip = '127.8.8.1';
      wsOutgoing.port = port;
      wsOutgoing._socket = {
        remoteAddress: '127.8.8.1',
        end: sinon.fake(() => true),
      };
      wsOutgoing.on = sinon.stub();
      peerManager.add(wsOutgoing, wsOutgoing.ip, port, { source: PEER_SOURCE.RANDOM });

      const wsIncoming = await connectWs();
      wsIncoming.ip = '127.8.8.1';
      wsIncoming.port = port;
      wsIncoming._socket = {
        remoteAddress: '::ffff:127.8.8.1',
        end: sinon.fake(() => true),
      };
      wsIncoming.on = sinon.stub();
      peerManager.add(wsIncoming, wsIncoming.ip, port, { source: PEER_SOURCE.INBOUND });

      fluxCommunication.settleHeldAppMessage({ message, from: `${fromIp}:${port}` }, true);

      sinon.assert.calledOnceWithExactly(broadcastHashSpy, objectHash(message.data), `${fromIp}:${port}`, undefined, null);
      // Announcing is what makes it fetchable: a peer answering the hash asks for it here.
      expect(cacheManager.announcementStore.has(objectHash(message.data))).to.equal(true);
    }).timeout(10000);

    it('keeps for its peers only what a broadcast is', async () => {
      const hop = [5, `${'a'.repeat(87)}=`];
      const data = { type: 'fluxappregister', hash: 'a'.repeat(64) };
      const frame = {
        version: 1, timestamp: 1, pubKey: 'key', signature: 's', data, networkPath: [hop], padding: 'x'.repeat(100),
      };

      fluxCommunication.settleHeldAppMessage({ message: frame, from: '1.2.3.4:16127' }, new Error('refused'));
      expect(cacheManager.announcementStore.has(objectHash(data))).to.equal(false);
      sinon.stub(fluxCommunicationUtils, 'mayRelay').returns(true);
      fluxCommunication.settleHeldAppMessage({ message: frame, from: '1.2.3.4:16127' }, true);

      expect(cacheManager.announcementStore.get(objectHash(data))).to.deep.equal({
        version: 1, timestamp: 1, pubKey: 'key', signature: 's', data, networkPath: [hop],
      });
    });

    it('should not send broadcast if signature is invalid', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const appSpecifications = {
        name: 'website',
        commands: [
          '--chain',
          'kusama',
        ],
        containerData: '/chaindata',
        cpu: 0.8,
        description: 'This is my test app',
        domains: [
          'testing.runonflux.io',
          'testing.runonflux.io',
          'testing.runonflux.io',
        ],
        enviromentParameters: [],
        hdd: 20,
        owner: ownerAddress,
        ram: 1800,
        repotag: 'yurinnick/folding-at-home:latest',
        tiered: false,
        containerPorts: [
          '30333',
          '9933',
          '9944',
        ],
        ports: [
          '31113',
          '31112',
          '31111',
        ],
        version: 2,
      };
      const type = 'fluxappregister';
      const version = 1;
      const timestamp = 1592988806887;
      const signature = 'testing1234invalidsignature';
      const messageToHash = type + version + JSON.stringify(appSpecifications) + timestamp + signature;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        data:
        {
          type,
          version,
          appSpecifications,
          timestamp,
          signature,
          hash,
        },
      };

      await fluxCommunication.handleAppMessages(message, fromIp, port);

      sinon.assert.notCalled(broadcastHashSpy);
      // Nothing this node did not announce is kept, because nothing else can be asked of it.
      expect(cacheManager.announcementStore.has(objectHash(message.data))).to.equal(false);
    });

    it('should not send broadcast if app data is invalid', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const appSpecifications = {
        name: 'website',
        randomProperty: 'testing1',
      };
      const type = 'fluxappregister';
      const version = 1;
      const timestamp = 1592988806887;
      const messageToSign = type + version + JSON.stringify(appSpecifications) + timestamp;
      const signature = verificationHelper.signMessage(messageToSign, privateKey);
      const messageToHash = type + version + JSON.stringify(appSpecifications) + timestamp + signature;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        data:
        {
          type,
          version,
          appSpecifications,
          timestamp,
          signature,
          hash,
        },
      };

      await fluxCommunication.handleAppMessages(message, fromIp, port);

      sinon.assert.notCalled(broadcastHashSpy);
    });
  });

  describe('a refused move', () => {
    // eslint-disable-next-line global-require
    const fluxnodeAddressRecord = require('../../ZelBack/src/services/fluxnodeAddressRecord');
    const peerSocket = {
      ip: '127.0.0.8',
      port: '16127',
      key: '127.0.0.8:16127',
      direction: 'outgoing',
      badMessageTimestamps: [],
      close: () => {},
      closeCodes: {},
      sendNak: () => {},
    };
    const COLLATERAL_ID = `${'ab'.repeat(32)}:2`;
    let verify;
    // the address record telling which nodes a block confirmed
    let confirmed;

    beforeEach(() => {
      cacheManager.announcementSeen.clear();
      verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').resolves(fluxCommunicationUtils.VerifyResult.MOVE_REFUSED);
      sinon.stub(fluxCommunicationUtils, 'moveSignerCollateral').resolves(COLLATERAL_ID);
      confirmed = null;
      sinon.stub(fluxnodeAddressRecord, 'onConfirmed').callsFake((listener) => {
        confirmed = listener;
        return () => { confirmed = null; };
      });
    });

    afterEach(() => {
      // the block that confirms the signer leaves no move of this test held
      confirmed?.([COLLATERAL_ID]);
      sinon.restore();
    });

    const copy = (broadcastedAt) => ({
      version: 1,
      pubKey: '0400',
      timestamp: Date.now(),
      signature: 'sig',
      data: {
        type: 'fluxipchanged', version: 1, oldIP: '203.0.113.7:16127', newIP: '203.0.113.8:16127', broadcastedAt,
      },
    });

    it('is verified once: its copies are dropped while its node is not confirmed again', async () => {
      const at = Date.now();

      await peerManager.messageDispatcher(copy(at), peerSocket);
      await peerManager.messageDispatcher(copy(at), peerSocket);
      await peerManager.messageDispatcher(copy(at), peerSocket);

      expect(verify.callCount).to.equal(1);
    });

    it('is judged again once the chain confirms its node, and no longer listened for', async () => {
      const at = Date.now();
      await peerManager.messageDispatcher(copy(at), peerSocket);

      confirmed([`${'cd'.repeat(32)}:0`]);
      await peerManager.messageDispatcher(copy(at), peerSocket);
      expect(verify.callCount, 'another node confirmed').to.equal(1);

      confirmed([COLLATERAL_ID]);
      expect(confirmed, 'listening').to.equal(null);
      await peerManager.messageDispatcher(copy(at), peerSocket);
      expect(verify.callCount).to.equal(2);
    });

    it('is asked of no peer that announces it while it stands refused, and is asked once it no longer does', async () => {
      // eslint-disable-next-line global-require
      const announcementFetch = require('../../ZelBack/src/services/utils/announcementFetch');
      const requested = sinon.stub(peerManager, 'sendHashRequest');
      const at = Date.now();
      const messageHash = objectHash(copy(at).data);
      announcementFetch.reset();

      announcementFetch.announced(messageHash, '127.0.0.9:16127');
      announcementFetch.announced(messageHash, '127.0.0.11:16127');
      expect(requested.callCount, 'asked before the move was refused').to.equal(1);
      await peerManager.messageDispatcher(copy(at), peerSocket);
      announcementFetch.announced(messageHash, '127.0.0.10:16127');
      expect(requested.callCount, 'asked while refused').to.equal(1);

      confirmed([COLLATERAL_ID]);
      announcementFetch.announced(messageHash, '127.0.0.10:16127');
      expect(requested.callCount).to.equal(2);
      announcementFetch.settled(messageHash);
    });

    it('is judged again once it is too old to be applied', async () => {
      const at = Date.now() - messageStore.IP_CHANGED_VALIDITY_MS + 50;
      await peerManager.messageDispatcher(copy(at), peerSocket);
      await new Promise((resolve) => { setTimeout(resolve, 100); });

      await peerManager.messageDispatcher(copy(at), peerSocket);

      expect(verify.callCount).to.equal(2);
    });

    Object.entries(fluxCommunicationUtils.VerifyResult)
      .filter(([, result]) => ![fluxCommunicationUtils.VerifyResult.OK, fluxCommunicationUtils.VerifyResult.UNREADABLE, fluxCommunicationUtils.VerifyResult.MOVE_REFUSED].includes(result))
      .forEach(([name, result]) => {
        it(`holds nothing for a move refused as ${name}, which its node may not have signed`, async () => {
          verify.resolves(result);
          const at = Date.now();

          await peerManager.messageDispatcher(copy(at), peerSocket);
          await peerManager.messageDispatcher(copy(at), peerSocket);

          expect(verify.callCount).to.equal(2);
        });
      });

    it('is not counted against the peer that relayed it', async () => {
      peerSocket.badMessageTimestamps.length = 0;

      await peerManager.messageDispatcher(copy(Date.now()), peerSocket);

      expect(peerSocket.badMessageTimestamps).to.have.length(0);
    });

    it('holds nothing for a move whose signer no address it names lists', async () => {
      fluxCommunicationUtils.moveSignerCollateral.resolves(null);
      const at = Date.now();

      await peerManager.messageDispatcher(copy(at), peerSocket);
      await peerManager.messageDispatcher(copy(at), peerSocket);

      expect(verify.callCount).to.equal(2);
    });
  });

  describe('the flood filter cannot be talked out of deduplicating', () => {
    // The dispatcher is not exported - the transport installs it on the peer manager as
    // it loads, which is the same object production calls.
    const peerSocket = {
      ip: '127.0.0.9',
      port: '16127',
      key: '127.0.0.9:16127',
      direction: 'outgoing',
      badMessageTimestamps: [],
      close: () => {},
      sendNak: () => {},
    };

    let verify;

    beforeEach(() => {
      cacheManager.announcementSeen.clear();
      peerSocket.badMessageTimestamps.length = 0;
      verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
        .resolves(fluxCommunicationUtils.VerifyResult.OK);
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
      sinon.stub(peerManager, 'broadcastHash');
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(false);
      sinon.stub(policyStore, 'notePeerSeq');
    });

    // A dispatch hands its handler to setImmediate and resolves: the handler finishes
    // here, against these stubs, and not inside a later test.
    afterEach(async () => {
      for (let i = 0; i < 6; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
      sinon.restore();
    });

    const envelope = (data) => ({
      version: 1, pubKey: '0400', timestamp: Date.now(), signature: 'sig', data,
    });

    it('deduplicates an announce type that claims to be an ask', async () => {
      // A marker inside the signed payload survives every relay, so a node that could
      // sign one would otherwise have every honest node announce it onward again.
      const data = {
        type: 'fluxipchanged',
        version: 1,
        oldIP: '1.1.1.1',
        newIP: '2.2.2.2',
        broadcastedAt: Date.now(),
        intent: 'ask',
      };

      await peerManager.messageDispatcher(envelope(data), peerSocket);
      expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(true);
      expect(verify.callCount).to.equal(1);

      await peerManager.messageDispatcher(envelope(data), peerSocket);
      // The filter sits in front of verification, so a second copy costs nothing.
      expect(verify.callCount).to.equal(1);
    });

    it('still lets two peers answer the same question', async () => {
      // The other half, and the reason the marker exists: an answer carries no sender,
      // so two peers answering "seq 5" are byte-identical and a content filter would
      // deliver the first and drop the rest.
      const data = {
        type: 'fluxpolicyseq', version: 1, seq: 5, intent: 'answer', correlationId: 'abc',
      };

      await peerManager.messageDispatcher(envelope(data), peerSocket);
      await peerManager.messageDispatcher(envelope(data), peerSocket);

      expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(false);
      expect(verify.callCount).to.equal(2);
    });

    // AN UNMARKED POLICY ANNOUNCEMENT IS NOT FILTERED EITHER, for the reason the answer
    // above is not: it carries nothing about its sender, and the sender is the whole of
    // what it says. Two peers announcing the same sequence are two peers to ask, and the
    // type is never relayed - so a content filter cannot be discarding a second route to
    // one fact, only the second peer offering it.
    it('does not deduplicate an unmarked policy announcement either', async () => {
      const data = { type: 'fluxpolicyseq', version: 1, seq: 5 };

      await peerManager.messageDispatcher(envelope(data), peerSocket);
      await peerManager.messageDispatcher(envelope(data), peerSocket);

      expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(false);
      expect(verify.callCount, 'the second peer to announce it is still heard').to.equal(2);
    });

    // A message that never verified was never established as anything, so the fingerprint
    // it left behind must not stand as one this node has seen. Left there, it suppresses
    // the genuine message that hashes the same for the whole of the cache's ttl - which is
    // a forged copy of any announcement silencing the real one.
    it('gives the slot back when a message does not verify', async () => {
      const data = {
        type: 'fluxapprunning', version: 2, apps: [], ip: '1.2.3.4:16127', broadcastedAt: 1, osUptime: 1, staticIp: false,
      };
      verify.resolves(fluxCommunicationUtils.VerifyResult.NODE_NOT_FOUND);

      await peerManager.messageDispatcher(envelope(data), peerSocket);

      expect(
        cacheManager.announcementSeen.has(objectHash(data)),
        'a message that failed verification is holding the fingerprint',
      ).to.equal(false);
    });

    // Its node signed the date; a relay on a release that does not check it passes it on as sent.
    it('drops a misdated message without counting it against the peer that relayed it', async () => {
      peerSocket.badMessageTimestamps.length = 0;
      const data = {
        type: 'fluxapprunning', version: 2, apps: [], ip: '1.2.3.4:16127', broadcastedAt: Date.now() + 600000, osUptime: 1, staticIp: false,
      };
      verify.resolves(fluxCommunicationUtils.VerifyResult.MISDATED);

      await peerManager.messageDispatcher(envelope(data), peerSocket);

      expect(peerSocket.badMessageTimestamps, 'the relay was charged').to.have.length(0);
      expect(cacheManager.announcementSeen.has(objectHash(data)), 'the misdated message holds its fingerprint').to.equal(false);
    });

    // A node whose fluxd sees the upgrade active a little sooner passes one on in good faith.
    it('drops a version 2 message before version 2 is in force, without counting it against the peer that relayed it', async () => {
      const data = {
        type: 'fluxapprunning', version: 2, apps: [], ip: '1.2.3.6:16127', broadcastedAt: Date.now(), osUptime: 1, staticIp: false,
      };
      verify.resolves(fluxCommunicationUtils.VerifyResult.VERSION_NOT_IN_FORCE);

      await peerManager.messageDispatcher(envelope(data), peerSocket);

      expect(peerSocket.badMessageTimestamps, 'the relay was charged').to.have.length(0);
      sinon.assert.notCalled(peerManager.broadcastHash);
      expect(cacheManager.announcementSeen.has(objectHash(data)), 'the dropped message holds its fingerprint').to.equal(false);
    });

    it('counts a malformed message against the peer that relayed it', async () => {
      peerSocket.badMessageTimestamps.length = 0;
      verify.resolves(fluxCommunicationUtils.VerifyResult.MALFORMED);

      await peerManager.messageDispatcher(envelope({ type: 'fluxapprunning', version: 2, ip: '1.2.3.5:16127' }), peerSocket);

      expect(peerSocket.badMessageTimestamps).to.have.length(1);
      peerSocket.badMessageTimestamps.length = 0;
    });

    // A version 2 certificate names no node key, so a key this node's list does not show
    // yet reads as a bad signature.
    [
      ['a version 2 message', 2, false, 0],
      ['a version 2 message', 2, true, 1],
      ['a version 1 message', 1, false, 1],
    ].forEach(([what, version, synced, charges]) => {
      it(`counts ${what} whose signature does not verify against the relay ${charges ? 'once' : 'not at all'} while this node's fluxd is ${synced ? 'synced' : 'behind'}`, async () => {
        // eslint-disable-next-line global-require
        const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
        sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ status: 'success', data: { synced } });
        verify.resolves(fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE);

        const signed = version === 2 ? { from: `${'ab'.repeat(32)}:0`, cert: 'cert' } : {};
        await peerManager.messageDispatcher({
          ...envelope({ type: 'fluxapprunning', version: 2, ip: `1.2.3.${version}:16127` }), version, ...signed,
        }, peerSocket);

        expect(peerSocket.badMessageTimestamps).to.have.length(charges);
      });
    });

    it('holds a message its database could not verify and dispatches it again, once, later', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true });
      const data = {
        type: 'fluxipchanged', version: 1, oldIP: '1.1.1.3', newIP: '2.2.2.3', broadcastedAt: Date.now(),
      };
      verify.onFirstCall().resolves(fluxCommunicationUtils.VerifyResult.UNREADABLE);

      await peerManager.messageDispatcher(envelope(data), peerSocket);
      await peerManager.messageDispatcher(envelope(data), peerSocket);

      expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(true);
      expect(verify.callCount, 'a copy waits with it').to.equal(1);
      sinon.assert.notCalled(messageStore.storeIPChangedMessage);

      // the handler runs after verification, in its own turn: the store is what
      // shows the re-dispatched broadcast was handled
      const stored = new Promise((resolve) => { messageStore.storeIPChangedMessage.callsFake(async () => { resolve(); return false; }); });
      await clock.tickAsync(30 * 1000);
      await clock.tickAsync(100);
      await stored;

      expect(verify.callCount).to.equal(2);
      sinon.assert.calledOnce(messageStore.storeIPChangedMessage);
    });

    it('gives the slot back for a message its database could not verify within its window', async () => {
      const data = {
        type: 'fluxipchanged', version: 1, oldIP: '1.1.1.4', newIP: '2.2.2.4', broadcastedAt: Date.now(),
      };
      verify.resolves(fluxCommunicationUtils.VerifyResult.UNREADABLE);
      fluxCommunicationUtils.verifyTimestampInFluxBroadcast.returns(false);

      await peerManager.messageDispatcher(envelope(data), peerSocket);

      expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(false);
      expect(peerSocket.badMessageTimestamps).to.deep.equal([]);
    });

    // The canary: the same type, verifying, DOES hold it - so the release above is the
    // verification failing and not the filter having been switched off.
    it('keeps the slot for a message that verifies', async () => {
      const data = {
        type: 'fluxapprunning', version: 2, apps: [], ip: '1.2.3.4:16127', broadcastedAt: 2, osUptime: 1, staticIp: false,
      };

      await peerManager.messageDispatcher(envelope(data), peerSocket);

      expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(true);
    });
  });

  describe('a copy of an app message that cannot settle it on an Arcane node', () => {
    const peerSocket = {
      ip: '127.0.0.9',
      port: '16127',
      key: '127.0.0.9:16127',
      direction: 'outgoing',
      badMessageTimestamps: [],
      close: () => {},
      sendNak: () => {},
    };
    const authenticated = new WeakSet();
    let arcane;
    let saved;
    let verify;
    let store;

    before(() => {
      arcane = loadArcaneFluxCommunication({
        './utils/FluxPeerSocket': { ...fluxPeerSocketModule, arrivedAuthenticated: (msg) => authenticated.has(msg) },
      });
      saved = arcane.hooks;
    });

    after(() => {
      arcane.restore();
    });

    beforeEach(() => {
      cacheManager.announcementSeen.clear();
      verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').resolves(fluxCommunicationUtils.VerifyResult.OK);
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
      sinon.stub(admissionQuorum, 'takeRelay').returns(false);
      sinon.stub(tempMessageHold, 'isPaidAndMissing').resolves(false);
      store = sinon.stub(tempMessageHold, 'hold').resolves(1);
    });

    // A dispatch hands its handler to setImmediate and resolves: the handler finishes
    // here, against these stubs, and not inside a later test.
    afterEach(async () => {
      // eslint-disable-next-line no-use-before-define
      await handled();
      sinon.restore();
    });

    const data = {
      type: 'fluxappregister', version: 1, appSpecifications: { name: 'someapp' }, hash: 'a'.repeat(64), timestamp: 1, signature: 's',
    };
    const copy = ({ signed = false } = {}) => {
      const frame = {
        version: 1, pubKey: '0400', timestamp: Date.now(), signature: 'sig', data,
      };
      if (signed) authenticated.add(frame);
      return frame;
    };
    const handled = async () => {
      for (let i = 0; i < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    };

    it('asks the next announcer after a copy that cannot settle the message', async () => {
      const request = sinon.stub(peerManager, 'sendHashRequest');
      announcementFetch.reset();
      announcementFetch.announced(objectHash(data), 'A');
      announcementFetch.announced(objectHash(data), 'B');

      await peerManager.messageDispatcher(copy(), peerSocket);
      await handled();

      expect(request.getCalls().map((c) => c.args[0])).to.deep.equal(['A', 'B']);
      announcementFetch.reset();
    });

    it('asks nobody further after a copy that settles it', async () => {
      const request = sinon.stub(peerManager, 'sendHashRequest');
      announcementFetch.reset();
      announcementFetch.announced(objectHash(data), 'A');
      announcementFetch.announced(objectHash(data), 'B');

      await peerManager.messageDispatcher(copy({ signed: true }), peerSocket);
      await handled();

      expect(request.getCalls().map((c) => c.args[0])).to.deep.equal(['A']);
      announcementFetch.reset();
    });

    it('leaves no mark when refused for its route, so the authenticated copy after it is handled', async () => {
      await peerManager.messageDispatcher(copy(), peerSocket);
      await handled();
      expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(false);

      await peerManager.messageDispatcher(copy({ signed: true }), peerSocket);
      await handled();

      sinon.assert.calledTwice(store);
      expect(store.firstCall.args[0][0].authenticated).to.equal(false);
      expect(store.secondCall.args[0][0].authenticated).to.equal(true);
      expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(true);
    });

    it('is dropped once an authenticated copy has marked the message', async () => {
      await peerManager.messageDispatcher(copy({ signed: true }), peerSocket);
      await handled();

      await peerManager.messageDispatcher(copy(), peerSocket);
      await handled();

      sinon.assert.calledOnce(store);
      sinon.assert.calledOnce(verify);
    });

    it('is handled one at a time with copies like it, and lets the next in once handled', async () => {
      let finish;
      store.onFirstCall().returns(new Promise((resolve) => { finish = () => resolve(false); }));

      await peerManager.messageDispatcher(copy(), peerSocket);
      await handled();
      await peerManager.messageDispatcher(copy(), peerSocket);
      await handled();
      sinon.assert.calledOnce(store);

      finish();
      await handled();
      await peerManager.messageDispatcher(copy(), peerSocket);
      await handled();
      sinon.assert.calledTwice(store);
    });

    it('still marks any other announcement from any link', async () => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(false);
      const ipChanged = {
        type: 'fluxipchanged', version: 1, oldIP: '1.1.1.1', newIP: '2.2.2.2', broadcastedAt: Date.now(),
      };
      const frame = {
        version: 1, pubKey: '0400', timestamp: Date.now(), signature: 'sig', data: ipChanged,
      };

      await peerManager.messageDispatcher(frame, peerSocket);

      expect(cacheManager.announcementSeen.has(objectHash(ipChanged))).to.equal(true);
    });

    it('marks the message on a node that is not Arcane, from any link', async () => {
      // the dispatcher of the module as this test process loaded it: not Arcane
      await saved.messageDispatcher(copy(), peerSocket);
      await handled();
      await saved.messageDispatcher(copy(), peerSocket);
      await handled();

      sinon.assert.calledOnce(store);
      expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(true);
    });
  });

  describe('the peers route', () => {
    const peerOf = (ip, link) => ({
      ip,
      port: '16127',
      direction: 'outbound',
      connectedAt: Date.now(),
      badMessageTimestamps: [],
      remoteCapabilities: new Set(['arcaneLink']),
      link,
    });

    afterEach(() => {
      sinon.restore();
    });

    it('says which links are authenticated, and why a failed one is not', () => {
      sinon.stub(peerManager, 'allValues').returns([
        peerOf('192.0.2.1', { authenticated: true, failed: null }),
        peerOf('192.0.2.2', { authenticated: false, failed: 'notListedHere' }),
        peerOf('192.0.2.3', undefined),
      ]);
      const res = { json: sinon.stub() };

      fluxCommunication.getPeers({ params: {} }, res);

      const peers = res.json.firstCall.args[0].data;
      expect(peers.map(({ ip, authenticated, linkFailed }) => ({ ip, authenticated, linkFailed }))).to.deep.equal([
        { ip: '192.0.2.1', authenticated: true, linkFailed: null },
        { ip: '192.0.2.2', authenticated: false, linkFailed: 'notListedHere' },
        { ip: '192.0.2.3', authenticated: false, linkFailed: null },
      ]);
    });
  });

  describe('holding authenticated links', () => {
    let arcane;
    let mod;
    let linked;

    const linkPeer = (ip, port = '16127') => ({
      ip, port, key: `${ip}:${port}`, link: { authenticated: true }, send: sinon.stub(), source: PEER_SOURCE.RANDOM,
    });

    before(() => {
      // Its dials open no socket: each test announces the connection itself.
      arcane = loadArcaneFluxCommunication({ ws: UnansweredWebSocket });
      ({ mod } = arcane);
    });

    after(() => {
      arcane.restore();
    });

    beforeEach(() => {
      linked = [];
      sinon.stub(peerManager, 'getAuthenticatedPeers').callsFake(() => linked);
      sinon.stub(peerManager, 'authenticatedIpCount').callsFake(() => new Set(linked.map((peer) => peer.ip)).size);
      sinon.stub(peerManager, 'getOwnSocketAddress').returns('203.0.113.1:16127');
    });

    afterEach(() => {
      sinon.restore();
    });

    describe('a peer\'s report of its authenticated links', () => {
      let replace;

      beforeEach(() => {
        replace = sinon.stub(networkStateService, 'replaceArcaneReport').callsFake((reporter, addresses) => addresses.length);
      });

      it('replaces that peer\'s marks with the valid addresses it names, never this node\'s own', () => {
        const reporter = linkPeer('198.51.100.7');

        mod.takeArcanePeers({ type: 'arcanepeers', peers: ['203.0.113.9:16127', '203.0.113.1:16127', 'not-an-address', '10.0.0.5:16127', 7] }, reporter);

        sinon.assert.calledOnceWithExactly(replace, reporter.key, ['203.0.113.9:16127']);
      });

      it('takes at most 32 addresses from one report', () => {
        const peers = Array.from({ length: 40 }, (_, i) => `203.0.113.${i + 10}:16127`);

        mod.takeArcanePeers({ type: 'arcanepeers', peers }, linkPeer('198.51.100.7'));

        expect(replace.firstCall.args[1]).to.have.length(32);
      });

      it('ignores a report that carries no list', () => {
        mod.takeArcanePeers({ type: 'arcanepeers', peers: 'x' }, linkPeer('198.51.100.7'));

        sinon.assert.notCalled(replace);
      });
    });

    describe('telling a peer this node\'s authenticated links', () => {
      it('names every other authenticated link, and not the peer it tells', () => {
        const told = linkPeer('198.51.100.7');
        linked = [told, linkPeer('198.51.100.8'), linkPeer('198.51.100.9', '16137')];
        sinon.stub(peerManager, 'get').callsFake((key) => linked.find((peer) => peer.key === key));
        sinon.stub(networkStateService, 'markArcane');

        peerManager.emit('peerConnected', told.key);

        const sent = JSON.parse(told.send.firstCall.args[0]);
        expect(sent).to.deep.equal({ type: 'arcanepeers', version: 1, peers: ['198.51.100.8:16127', '198.51.100.9:16137'] });
        sinon.assert.calledWithExactly(networkStateService.markArcane, told.key, NetworkStateManager.SELF_REPORTED);
      });

      it('tells a joined peer whose link authenticated after it joined, as it tells one that joined authenticated', () => {
        const told = linkPeer('198.51.100.7');
        linked = [told, linkPeer('198.51.100.8')];
        sinon.stub(peerManager, 'get').callsFake((key) => linked.find((peer) => peer.key === key));
        sinon.stub(networkStateService, 'markArcane');

        peerManager.emit('authenticatedLinkGained', told.key);

        const sent = JSON.parse(told.send.firstCall.args[0]);
        expect(sent).to.deep.equal({ type: 'arcanepeers', version: 1, peers: ['198.51.100.8:16127'] });
        sinon.assert.calledWithExactly(networkStateService.markArcane, told.key, NetworkStateManager.SELF_REPORTED);
      });

      it('tells nothing to a peer whose link did not authenticate', () => {
        const peer = { ...linkPeer('198.51.100.7'), link: { authenticated: false } };
        sinon.stub(peerManager, 'get').returns(peer);
        sinon.stub(networkStateService, 'markArcane');

        peerManager.emit('peerConnected', peer.key);

        sinon.assert.notCalled(peer.send);
        sinon.assert.notCalled(networkStateService.markArcane);
      });
    });

    describe('a pass that holds the target', () => {
      const MY_GROUP = '203.0.0.0';
      let draw;
      let unmark;

      beforeEach(() => {
        sinon.stub(peerManager, 'isPending').returns(false);
        sinon.stub(peerManager, 'canAcceptPeer').returns(true);
        unmark = sinon.stub(networkStateService, 'unmarkArcane');
        draw = sinon.stub(networkStateService, 'getRandomArcaneSocketAddress');
      });

      // Each candidate the draw would answer with, honouring the pass's own avoid rule.
      const offering = (...candidates) => {
        draw.callsFake(async (local, avoid) => candidates.find((c) => !avoid(c.socketAddress, c.reporter)) ?? null);
      };

      it('dials marked nodes until it holds the target, and reports it held', async () => {
        linked = [linkPeer('45.0.0.1'), linkPeer('45.1.0.1')];
        offering(
          { socketAddress: '45.2.0.1:16127', reporter: 'r1' },
          { socketAddress: '45.3.0.1:16127', reporter: 'r2' },
          { socketAddress: '45.4.0.1:16127', reporter: 'r3' },
          { socketAddress: '45.5.0.1:16127', reporter: 'r4' },
        );
        const dial = sinon.stub().callsFake(async (address) => { linked.push(linkPeer(address.split(':')[0])); return true; });

        expect(await mod.holdAuthenticatedLinks('203.0.113.1:16127', MY_GROUP, dial)).to.equal(true);

        expect(dial.args.map(([address]) => address)).to.deep.equal(['45.2.0.1:16127', '45.3.0.1:16127', '45.4.0.1:16127']);
      });

      it('dials nothing while it already holds the target', async () => {
        linked = ['45.0.0.1', '45.1.0.1', '45.2.0.1', '45.3.0.1', '45.4.0.1'].map((ip) => linkPeer(ip));
        const dial = sinon.stub();

        expect(await mod.holdAuthenticatedLinks('203.0.113.1:16127', MY_GROUP, dial)).to.equal(true);
        sinon.assert.notCalled(dial);
      });

      it('takes at most one candidate per reporter and per IP group in a pass, except its own marks', async () => {
        offering(
          { socketAddress: '45.2.0.1:16127', reporter: 'r1' },
          { socketAddress: '45.3.0.1:16127', reporter: 'r1' },
          { socketAddress: '45.2.0.2:16127', reporter: 'r2' },
          { socketAddress: '45.4.0.1:16127', reporter: NetworkStateManager.SELF_REPORTED },
          { socketAddress: '45.5.0.1:16127', reporter: NetworkStateManager.SELF_REPORTED },
        );
        const dial = sinon.stub().resolves(false);

        await mod.holdAuthenticatedLinks('203.0.113.1:16127', MY_GROUP, dial);

        expect(dial.args.map(([address]) => address)).to.deep.equal(['45.2.0.1:16127', '45.4.0.1:16127', '45.5.0.1:16127']);
      });

      it('skips a node it is linked to, connected to or dialling already', async () => {
        linked = [linkPeer('45.2.0.1', '16137')];
        peerManager.isPending.callsFake((key) => key === '45.3.0.1:16127');
        peerManager.canAcceptPeer.callsFake((ip) => ip !== '45.4.0.1');
        offering(
          { socketAddress: '45.2.0.1:16127', reporter: 'r1' },
          { socketAddress: '45.3.0.1:16127', reporter: 'r2' },
          { socketAddress: '45.4.0.1:16127', reporter: 'r3' },
          { socketAddress: '45.5.0.1:16127', reporter: 'r4' },
        );
        const dial = sinon.stub().resolves(false);

        await mod.holdAuthenticatedLinks('203.0.113.1:16127', MY_GROUP, dial);

        expect(dial.args.map(([address]) => address)).to.deep.equal(['45.5.0.1:16127']);
      });

      it('takes the mark away from a node whose link did not authenticate', async () => {
        offering({ socketAddress: '45.2.0.1:16127', reporter: 'r1' });
        const dial = sinon.stub().resolves(false);

        expect(await mod.holdAuthenticatedLinks('203.0.113.1:16127', MY_GROUP, dial)).to.equal(false);
        sinon.assert.calledOnceWithExactly(unmark, '45.2.0.1:16127');
      });

      it('makes at most twice the target\'s attempts in a pass', async () => {
        draw.callsFake(async () => ({ socketAddress: `45.${draw.callCount}.0.1:16127`, reporter: `r${draw.callCount}` }));
        const dial = sinon.stub().resolves(false);

        expect(await mod.holdAuthenticatedLinks('203.0.113.1:16127', MY_GROUP, dial)).to.equal(false);
        expect(dial.callCount).to.equal(config.fluxapps.admissionLinkTarget * 2);
      });
    });

    describe('dialling a marked node', () => {
      const address = '127.0.0.1:1';

      it('answers true once its link joins authenticated', async () => {
        const peer = linkPeer('127.0.0.1', '1');
        sinon.stub(peerManager, 'get').returns(peer);

        const dialled = mod.dialForLink(address);
        peerManager.emit('peerConnected', peer.key);

        expect(await dialled).to.equal(true);
      });

      it('closes a connection it opened whose link joins unauthenticated, as not an Arcane link', async () => {
        const peer = { ...linkPeer('127.0.0.1', '1'), link: null, source: PEER_SOURCE.ARCANE, close: sinon.stub() };
        sinon.stub(peerManager, 'get').returns(peer);

        const dialled = mod.dialForLink(address);
        peerManager.emit('peerConnected', peer.key);

        expect(await dialled).to.equal(false);
        sinon.assert.calledOnceWithExactly(peer.close, fluxPeerSocketModule.CLOSE_CODES.NOT_ARCANE_LINK, 'not an Arcane link');
      });

      it('leaves a connection it did not open, though it is not authenticated', async () => {
        const peer = { ...linkPeer('127.0.0.1', '1'), link: null, source: PEER_SOURCE.INBOUND, close: sinon.stub() };
        sinon.stub(peerManager, 'get').returns(peer);

        const dialled = mod.dialForLink(address);
        peerManager.emit('peerConnected', peer.key);

        expect(await dialled).to.equal(false);
        sinon.assert.notCalled(peer.close);
      });

      it('answers false when the connection closes first', async () => {
        const dialled = mod.dialForLink(address);
        peerManager.emit('peerDisconnected', '127.0.0.1:1');

        expect(await dialled).to.equal(false);
      });
    });

    describe('the wait before a pass brought forward', () => {
      beforeEach(() => {
        // a pass that held the target starts the wait over
        mod.discoveryRetryMs();
      });

      it('starts at five seconds, doubles while passes end short, and stops at the retry interval', () => {
        sinon.stub(Math, 'random').returns(0);
        const first = mod.linkRecoveryDelay();
        const afterOne = mod.linkRecoveryDelay(true);
        const afterTwo = mod.linkRecoveryDelay(true);
        for (let i = 0; i < 10; i += 1) mod.linkRecoveryDelay(true);
        const capped = mod.linkRecoveryDelay();

        expect([first, afterOne, afterTwo]).to.deep.equal([5000, 10000, 20000]);
        expect(capped).to.equal(config.fluxapps.discoveryRetryMs ?? 60000);
      });

      it('is spread by up to two seconds', () => {
        sinon.stub(Math, 'random').returns(0.999);

        expect(mod.linkRecoveryDelay()).to.equal(6998);
      });

      it('starts over after a pass that held the target', () => {
        sinon.stub(Math, 'random').returns(0);
        mod.linkRecoveryDelay(true);
        mod.linkRecoveryDelay(true);

        expect(mod.discoveryRetryMs()).to.equal(config.fluxapps.discoveryRetryMs ?? 60000);
        expect(mod.linkRecoveryDelay()).to.equal(5000);
      });
    });

    describe('the discovery schedule', () => {
      let clock;
      let passes;

      beforeEach(() => {
        // Before the clock is faked: whatever an earlier test left due is on the real one.
        mod.stopDiscovery();
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        passes = [];
        // A pass ends at once here: its first question finds the daemon unsynced.
        sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').callsFake(() => {
          passes.push(Date.now());
          return { data: { synced: false } };
        });
      });

      afterEach(() => {
        mod.stopDiscovery();
        clock.restore();
      });

      it('runs one pass at the earlier of two requests', async () => {
        const start = Date.now();
        mod.scheduleDiscovery(10000);
        mod.scheduleDiscovery(3000);

        await clock.tickAsync(11000);

        expect(passes.map((at) => at - start)).to.deep.equal([3000]);
      });

      it('is not put back by a later request', async () => {
        const start = Date.now();
        mod.scheduleDiscovery(3000);
        mod.scheduleDiscovery(10000);

        await clock.tickAsync(11000);

        expect(passes.map((at) => at - start)).to.deep.equal([3000]);
      });

      it('runs a request made during a pass once the pass ends, in place of its own next', async () => {
        const start = Date.now();
        daemonServiceMiscRpcs.isDaemonSynced.callsFake(() => {
          passes.push(Date.now());
          if (passes.length === 1) mod.scheduleDiscovery(1000);
          return { data: { synced: false } };
        });
        mod.scheduleDiscovery(2000);

        await clock.tickAsync(4000);

        expect(passes.map((at) => at - start)).to.deep.equal([2000, 3000]);
      });
    });

    describe('a lost authenticated link', () => {
      let clock;

      beforeEach(() => {
        mod.stopDiscovery();
        fluxCommunication.stopDiscovery();
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: false } });
      });

      afterEach(() => {
        mod.stopDiscovery();
        fluxCommunication.stopDiscovery();
        clock.restore();
      });

      it('brings a discovery pass forward while this node is short and accepting peers', async () => {
        sinon.stub(peerManager, 'acceptingConnections').value(true);
        sinon.stub(Math, 'random').returns(0);

        peerManager.emit('authenticatedLinkLost', '198.51.100.7:16127');
        await clock.tickAsync(20000);

        expect(daemonServiceMiscRpcs.isDaemonSynced.called, 'no pass ran').to.equal(true);
      });

      it('brings nothing forward while this node is not accepting peers', async () => {
        sinon.stub(peerManager, 'acceptingConnections').value(false);

        peerManager.emit('authenticatedLinkLost', '198.51.100.7:16127');
        await clock.tickAsync(20000);

        sinon.assert.notCalled(daemonServiceMiscRpcs.isDaemonSynced);
      });
    });
  });

  describe('handleAppRunningMessage tests', () => {
    let broadcastHashSpy;

    before(requireMongo);

    beforeEach(async () => {
      peerManager.reset();
      await dbHelper.initiateDB();
      broadcastHashSpy = sinon.stub(peerManager, 'broadcastHash');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should broadcast the app message if a proper data is given', async () => {
      sinon.stub(messageStore, 'storeAppRunningMessage').resolves({
        stored: true, rebroadcast: true, written: [{ name: 'myApp', hash: specHash('myapphash') }], refused: [], cleared: false,
      });
      sinon.stub(messageStore, 'storeAppStateEvent');
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 0 } });
      const fromIp = '127.0.0.5';
      const port = '16127';
      const type = 'fluxappregister';
      const name = 'myApp';
      const version = 1;
      const timestamp = Date.now();
      const broadcastedAt = Date.now();
      const messageToHash = type + version + name + timestamp;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        data:
        {
          type,
          name,
          broadcastedAt,
          version,
          hash,
          ip: fromIp,
        },
        timestamp,
      };

      await fluxCommunication.handleAppRunningMessage(message, fromIp, port);

      sinon.assert.calledOnceWithExactly(broadcastHashSpy, objectHash(message.data), `${fromIp}:${port}`, undefined, null);
    }).timeout(10000);

    it('should not send broadcast if message is older than 3900 seconds', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const type = 'fluxappregister';
      const name = 'myApp';
      const version = 1;
      const timestamp = 1592988806887;
      const broadcastedAt = Date.now() - (80 * 60 * 1000);
      const messageToHash = type + version + name + timestamp;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        data:
        {
          type,
          name,
          broadcastedAt,
          version,
          timestamp,
          hash,
          ip: fromIp,
        },
      };

      const wsOutgoing = await connectWs();
      wsOutgoing.ip = '127.8.8.1';
      wsOutgoing.port = port;
      wsOutgoing._socket = {
        remoteAddress: '127.8.8.1',
        end: sinon.fake(() => true),
      };
      wsOutgoing.on = sinon.stub();
      peerManager.add(wsOutgoing, wsOutgoing.ip, port, { source: PEER_SOURCE.RANDOM });

      const wsIncoming = await connectWs();
      wsIncoming.ip = '127.8.8.1';
      wsIncoming.port = port;
      wsIncoming._socket = {
        remoteAddress: '::ffff:127.8.8.1',
        end: sinon.fake(() => true),
      };
      wsIncoming.on = sinon.stub();
      peerManager.add(wsIncoming, wsIncoming.ip, port, { source: PEER_SOURCE.INBOUND });

      await fluxCommunication.handleAppRunningMessage(message, fromIp, port);

      sinon.assert.notCalled(broadcastHashSpy);
    }).timeout(5000);

    const runningMessage = () => ({
      data: {
        type: 'fluxapprunning',
        version: 2,
        apps: [{ name: 'myApp', hash: 'myapphash', runningSince: '2026-11-01T00:00:00.000Z' }],
        broadcastedAt: Date.now(),
        ip: '203.0.113.31:16127',
        osUptime: 1,
        staticIp: false,
      },
      timestamp: Date.now(),
    });
    const apprunningPublished = (publish) => publish.getCalls().filter((call) => call.args[0] === 'network:apprunning');

    it('publishes nothing for a message that wrote, cleared and relayed nothing', async () => {
      sinon.stub(messageStore, 'storeAppRunningMessage').resolves({
        stored: false, rebroadcast: false, written: [], cleared: false,
      });
      sinon.stub(messageStore, 'storeAppStateEvent');
      const publish = sinon.stub(fluxEventBus, 'publish');

      await fluxCommunication.handleAppRunningMessage(runningMessage(), '127.0.0.5', '16127');

      expect(apprunningPublished(publish)).to.have.lengthOf(0);
    });

    // A refused message is logged where it arrived, and goes no further.
    it('logs a message its store refuses, and does not relay it', async () => {
      sinon.stub(messageStore, 'storeAppRunningMessage').resolves(new Error('Invalid Flux App Running message for storing'));
      sinon.stub(messageStore, 'storeAppStateEvent');
      const warn = sinon.stub(log, 'warn');
      const fromIp = '127.0.0.5';
      const port = '16127';
      const message = {
        data: {
          type: 'fluxapprunning', version: 2, apps: 'not an array', broadcastedAt: Date.now(), ip: '203.0.113.30:16127',
        },
        timestamp: Date.now(),
      };

      await fluxCommunication.handleAppRunningMessage(message, fromIp, port);

      sinon.assert.notCalled(broadcastHashSpy);
      sinon.assert.calledWithMatch(warn, /handleAppRunningMessage - not stored, from 127\.0\.0\.5:16127 for 203\.0\.113\.30:16127: Invalid Flux App Running message for storing/);
    });
  });

  describe('the installing claim handlers', () => {
    // Each handler records the claim, stores the signed broadcast this node serves
    // to peers syncing from it, and relays the claim only once both are recorded.
    const handlers = [
      {
        name: 'handleAppInstallingMessage',
        type: 'fluxappinstalling',
        storeClaim: 'storeAppInstallingMessage',
        storeSigned: 'storeSignedAppInstallingBroadcast',
      },
      {
        name: 'handleAppInstallingErrorMessage',
        type: 'fluxappinstallingerror',
        storeClaim: 'storeAppInstallingErrorMessage',
        storeSigned: 'storeSignedAppInstallingErrorBroadcast',
      },
    ];
    const fromIp = '127.0.0.5';
    const port = '16127';
    const claim = (type) => ({
      timestamp: Date.now(),
      data: {
        type, version: 1, name: 'claimedapp', ip: '127.0.0.9:16127', broadcastedAt: Date.now(),
      },
    });
    let broadcastHash;

    beforeEach(() => {
      broadcastHash = sinon.stub(peerManager, 'broadcastHash');
      sinon.stub(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    handlers.forEach(({
      name, type, storeClaim, storeSigned,
    }) => {
      describe(name, () => {
        beforeEach(() => {
          sinon.stub(messageStore, storeClaim).resolves(true);
        });

        it('a canary: relays a claim whose signed broadcast is stored', async () => {
          sinon.stub(messageStore, storeSigned).resolves();
          const message = claim(type);

          await fluxCommunication[name](message, fromIp, port);

          sinon.assert.calledOnceWithExactly(broadcastHash, objectHash(message.data), `${fromIp}:${port}`, undefined, null);
        });

        it('does not relay a claim whose signed broadcast could not be stored, and gives the database\'s error to be held', async () => {
          const storeSignedStub = sinon.stub(messageStore, storeSigned).rejects(new MongoNetworkTimeoutError('connection timed out'));

          let thrown = null;
          await fluxCommunication[name](claim(type), fromIp, port).catch((error) => { thrown = error; });

          expect(thrown).to.be.instanceOf(MongoNetworkTimeoutError);
          sinon.assert.calledOnce(storeSignedStub);
          sinon.assert.notCalled(broadcastHash);
        });
      });
    });
  });


  describe('connectedPeers tests', () => {
    const generateResponse = () => {
      const res = { test: 'testing' };
      res.status = sinon.stub().returns(res);
      res.json = sinon.fake((param) => param);
      return res;
    };

    beforeEach(() => {
      peerManager.reset();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return connected peers\' ips', async () => {
      const port = '16127';
      const wsOutgoing1 = await connectWs();
      wsOutgoing1.ip = '127.8.8.1';
      wsOutgoing1.port = port;
      wsOutgoing1._socket = { remoteAddress: '127.8.8.1', end: sinon.fake(() => true) };
      wsOutgoing1.on = sinon.stub();
      peerManager.add(wsOutgoing1, wsOutgoing1.ip, port, { source: PEER_SOURCE.RANDOM });

      const wsOutgoing2 = await connectWs();
      wsOutgoing2.ip = '127.8.8.2';
      wsOutgoing2.port = port;
      wsOutgoing2._socket = { remoteAddress: '127.8.8.2', end: sinon.fake(() => true) };
      wsOutgoing2.on = sinon.stub();
      peerManager.add(wsOutgoing2, wsOutgoing2.ip, port, { source: PEER_SOURCE.RANDOM });

      const expectedResult = { status: 'success', data: ['127.8.8.1', '127.8.8.2'] };

      const res = generateResponse();

      await fluxCommunication.connectedPeers(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    }).timeout(5000);

    it('should empty list if no peers are connected', async () => {
      const res = generateResponse();
      const expectedResult = { status: 'success', data: [] };

      await fluxCommunication.connectedPeers(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });
  });

  describe('connectedPeersInfo tests', () => {
    const generateResponse = () => {
      const res = { test: 'testing' };
      res.status = sinon.stub().returns(res);
      res.json = sinon.fake((param) => param);
      return res;
    };

    beforeEach(() => {
      peerManager.reset();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return connected connected websockets', async () => {
      // peerManager.add creates FluxPeerSocket objects whose toPeerInfo() returns
      // { ip, port, latency: null, lastPingTime: null } for outbound peers
      const ws1 = await connectWs();
      ws1.ip = '127.0.3.1';
      ws1.port = '16127';
      ws1.on = sinon.stub();
      peerManager.add(ws1, '127.0.3.1', '16127', { source: PEER_SOURCE.RANDOM });

      const ws2 = await connectWs();
      ws2.ip = '192.168.0.0';
      ws2.port = '16127';
      ws2.on = sinon.stub();
      peerManager.add(ws2, '192.168.0.0', '16127', { source: PEER_SOURCE.RANDOM });

      const expectedResult = {
        status: 'success',
        data: [
          {
            ip: '127.0.3.1',
            port: '16127',
            latency: null,
            lastPingTime: null,
          },
          {
            ip: '192.168.0.0',
            port: '16127',
            latency: null,
            lastPingTime: null,
          },
        ],
      };

      const res = generateResponse();

      await fluxCommunication.connectedPeersInfo(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });

    it('should empty list if no peers are connected', async () => {
      const res = generateResponse();
      const expectedResult = { status: 'success', data: [] };

      await fluxCommunication.connectedPeersInfo(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });
  });

  describe('removePeer tests', () => {

    beforeEach(async () => {
      peerManager.reset();

      // Add two outbound peers via peerManager
      const ws1 = await connectWs();
      ws1.ip = '127.0.3.1';
      ws1.port = '16127';
      ws1.close = () => true;
      ws1.on = sinon.stub();
      peerManager.add(ws1, '127.0.3.1', '16127', { source: PEER_SOURCE.RANDOM });

      const ws2 = await connectWs();
      ws2.ip = '192.168.0.0';
      ws2.port = '16137';
      ws2.close = () => true;
      ws2.on = sinon.stub();
      peerManager.add(ws2, '192.168.0.0', '16137', { source: PEER_SOURCE.RANDOM });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should close the connection with ip given in params if it exists', async () => {
      const expectedResult = {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'Outgoing connection to 127.0.3.1:16127 closed',
        },
      };
      const req = {
        params: {
          ip: '127.0.3.1',
          port: 16127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removePeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    }).timeout(5000);

    it('should close the connection with ip given in query if it exists', async () => {
      const expectedResult = {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'Outgoing connection to 127.0.3.1:16127 closed',
        },
      };
      const req = {
        params: {
          test: 'test',
        },
        query: {
          ip: '127.0.3.1',
          port: 16127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removePeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });

    it('should issue a warning if a connection does not exist', async () => {
      // Clear peers so none exist
      peerManager.reset();
      const expectedResult = {
        status: 'warning',
        data: {
          code: undefined,
          name: undefined,
          message: 'Connection to 127.0.3.1:16127 does not exists.',
        },
      };
      const req = {
        params: {
          ip: '127.0.3.1',
          port: 16127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removePeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });

    it('should issue an error message if ip is not provided', async () => {
      const expectedResult = {
        status: 'error',
        data: {
          code: undefined,
          name: undefined,
          message: 'Unparsable `ip` parameter',
        },
      };
      const req = {
        params: {
          test: 'test1',
        },
        query: {
          test2: 'test3',
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removePeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });
  });

  describe('removeIncomingPeer tests', () => {

    beforeEach(async () => {
      peerManager.reset();

      const port = '16127';

      const wsIncoming1 = await connectWs();
      wsIncoming1.ip = '127.0.3.1';
      wsIncoming1.port = port;
      wsIncoming1.close = () => true;
      wsIncoming1.on = sinon.stub();
      peerManager.add(wsIncoming1, '127.0.3.1', port, { source: PEER_SOURCE.INBOUND });

      const wsIncoming2 = await connectWs();
      wsIncoming2.ip = '192.168.0.0';
      wsIncoming2.port = port;
      wsIncoming2.close = () => true;
      wsIncoming2.on = sinon.stub();
      peerManager.add(wsIncoming2, '192.168.0.0', port, { source: PEER_SOURCE.INBOUND });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should close the connection with ip given in params if it exists', async () => {
      const expectedResult = {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'Incoming connection to 127.0.3.1:16127 closed',
        },
      };
      const req = {
        params: {
          ip: '127.0.3.1',
          port: 16127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removeIncomingPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    }).timeout(5000);

    it('should close the connection with ip given in query if it exists', async () => {
      const expectedResult = {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'Incoming connection to 127.0.3.1:16127 closed',
        },
      };
      const req = {
        params: {
          test: 'test',
        },
        query: {
          ip: '127.0.3.1',
          port: 16127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removeIncomingPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    }).timeout(5000);

    it('should issue a warning if a connection does not exist', async () => {
      const expectedResult = {
        status: 'warning',
        data: {
          code: undefined,
          name: undefined,
          message: 'Connection from 127.0.4.1:16127 does not exists.',
        },
      };
      const req = {
        params: {
          ip: '127.0.4.1',
          port: 16127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removeIncomingPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });

    it('should issue an error message if ip is not provided', async () => {
      const expectedResult = {
        status: 'error',
        data: {
          code: undefined,
          name: undefined,
          message: 'Unparsable `ip` parameter',
        },
      };
      const req = {
        params: {
          test: 'test1',
        },
        query: {
          test2: 'test3',
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removeIncomingPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });
  });

  describe('initiateAndHandleConnection refuses this node itself', () => {
    beforeEach(() => {
      peerManager.reset();
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11:16127');
    });

    afterEach(() => {
      sinon.restore();
      peerManager.reset();
    });

    // Every outbound dial arrives here - manual, deterministic, reconnect and
    // random - and only one of those callers filtered its own address before
    // calling. The reconnect queue in particular re-dials whatever it holds
    // without asking whose address it is. A self-connection is not just a wasted
    // socket: it takes a peer slot, is offered back as a peer to gossip and to
    // sync from, and answers every question with what this node already knows.
    const dialFrom = async (address) => {
      UnansweredWebSocket.dialled = [];
      const dialler = loadFluxCommunication({ ws: UnansweredWebSocket });
      try {
        await dialler.mod.initiateAndHandleConnection(address);
      } finally {
        dialler.restore();
      }
      return UnansweredWebSocket.dialled.map((uri) => new URL(uri).host);
    };

    it('refuses to connect to this node\'s own address', async () => {
      expect(await dialFrom('44.192.51.11:16127')).to.deep.equal([]);
      expect(peerManager.outboundCount).to.equal(0);
      expect(peerManager.isPending('44.192.51.11:16127'), 'left itself marked pending').to.equal(false);
    });

    it('still connects to a different node at the same port', async () => {
      expect(await dialFrom('44.192.51.12:16127')).to.deep.equal(['44.192.51.12:16127']);
    });

    it('takes no websocket message larger than peerFrameMaxBytes from the peer it dials', async () => {
      UnansweredWebSocket.options = [];
      await dialFrom('44.192.51.12:16127');
      expect(UnansweredWebSocket.options.map((options) => options.maxPayload)).to.deep.equal([config.fluxapps.peerFrameMaxBytes]);
    });

  });

  // Where the dial gets that address from. Asking benchmark is an uncached RPC
  // and this runs on every attempt - discovery's deterministic loop, the
  // reconnect queue, the random draw, the manual add and /flux/addpeer - so it
  // asks the peer manager, which is told every refresh by the one place the node
  // learns what it is, and already answers this same question for the sync draw.
  describe('initiateAndHandleConnection asks the owner for this node\'s address', () => {
    let fetched;

    beforeEach(() => {
      peerManager.reset();
      peerManager.setOwnSocketAddress(null);
      fetched = sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('44.192.51.11:16127');
    });

    afterEach(() => {
      sinon.restore();
      peerManager.reset();
      peerManager.setOwnSocketAddress(null);
    });

    it('does not ask benchmark once the node has been told its own address', async () => {
      peerManager.setOwnSocketAddress('44.192.51.11:16127');

      await fluxCommunication.initiateAndHandleConnection('44.192.51.11:16127');

      sinon.assert.notCalled(fetched);
      expect(peerManager.outboundCount, 'dialled itself').to.equal(0);
    });

    // The value the owner holds is the one that decides, so a dial refuses
    // itself on it - not on whatever benchmark would have said.
    it('refuses this node on the address the owner holds', async () => {
      peerManager.setOwnSocketAddress('44.192.51.99:16127');

      await fluxCommunication.initiateAndHandleConnection('44.192.51.99:16127');

      sinon.assert.notCalled(fetched);
      expect(peerManager.isPending('44.192.51.99:16127'), 'left itself marked pending').to.equal(false);
    });

    // A dial can arrive before the first refresh has happened. Asking once then
    // is right; asking every time is what this replaces.
    it('asks once when the node has not been told yet', async () => {
      await fluxCommunication.initiateAndHandleConnection('44.192.51.11:16127');

      sinon.assert.calledOnce(fetched);
      expect(peerManager.outboundCount).to.equal(0);
    });
  });

  describe('the crossing-dial rule: the pair keeps the connection the lower address dialed', () => {
    let port;
    let key;
    let held;

    beforeEach(async () => {
      peerManager.reset();
      peerManager.setOwnSocketAddress(null);
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: false, height: 0 } });
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11:16127');
      ({ port } = localWsServer.address());
      key = `127.0.0.1:${port}`;
      // The pair's other connection, held as the far end's inbound dial.
      held = await connectWs();
      held.on = sinon.stub();
    });

    afterEach(() => {
      sinon.restore();
      peerManager.reset();
      peerManager.setOwnSocketAddress(null);
    });

    // The dial's own socket, as the server accepted it.
    const nextServerSocket = () => new Promise((resolve) => {
      localWsServer.once('connection', (ws) => resolve(ws));
    });

    // Both ends can dial the same pair at once, and each then holds the other's
    // dial when its own opens. Both ends keep the connection the lower address
    // dialed; until this node knows its own address it cannot order the pair,
    // and the held connection stays.
    it('a dial opening into a live held pair closes itself while this node cannot order the pair', async () => {
      const dialAccepted = nextServerSocket();
      const dial = fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC);
      // Land the held connection while the dial is still handshaking.
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);
      expect(original, 'the held connection is in place before the dial opens').to.not.equal(undefined);

      await dial;
      const dialSocket = await dialAccepted;
      // Settled one way or the other: the dial closed itself, or it was held.
      await waitFor(() => dialSocket.readyState === WebSocket.CLOSED || peerManager.outboundCount > 0, 5000);

      expect(peerManager.get(key), 'the held connection is still the one held').to.equal(original);
      expect(peerManager.get(key).direction).to.equal('inbound');
      expect(held.readyState, 'the held connection was never closed').to.equal(WebSocket.OPEN);
      expect(dialSocket.readyState, 'the dial that lost the race is closed').to.equal(WebSocket.CLOSED);
      expect(peerManager.outboundCount).to.equal(0);
      expect(peerManager.inboundCount).to.equal(1);
    });

    it('a dial opening into a held connection whose link is still handshaking closes itself while this node cannot order the pair', async () => {
      const dialAccepted = nextServerSocket();
      const dial = fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC);
      const { linkHandshake } = peerManager;
      peerManager.linkHandshake = () => new Promise(() => {});
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      peerManager.linkHandshake = linkHandshake;
      const original = peerManager.connectionTo(key);
      expect(peerManager.get(key), 'the held connection has not joined').to.equal(undefined);

      await dial;
      const dialSocket = await dialAccepted;
      await waitFor(() => dialSocket.readyState === WebSocket.CLOSED || peerManager.outboundCount > 0, 5000);

      expect(peerManager.connectionTo(key)).to.equal(original);
      expect(dialSocket.readyState, 'the dial that met the handshaking connection is closed').to.equal(WebSocket.CLOSED);
      expect(peerManager.outboundCount).to.equal(0);
    });

    it('a dial opening into a live held inbound replaces it when this node has the lower address', async () => {
      peerManager.setOwnSocketAddress('1.1.1.1:16127');
      const resolve = sinon.spy(peerManager, 'resolveCrossing');
      const dialAccepted = nextServerSocket();
      const dial = fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC);
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);

      await dial;
      await dialAccepted;
      await waitFor(() => peerManager.outboundCount === 1, 5000);

      expect(peerManager.get(key)).to.not.equal(original);
      expect(peerManager.get(key).direction).to.equal('outbound');
      expect(peerManager.inboundCount).to.equal(0);
      sinon.assert.calledOnceWithExactly(resolve, original, 'outbound');
      await waitFor(() => held.readyState === WebSocket.CLOSED, 5000);
    });

    it('a dial opening into a live held inbound closes itself when the peer has the lower address', async () => {
      peerManager.setOwnSocketAddress('200.1.1.1:16127');
      const resolve = sinon.spy(peerManager, 'resolveCrossing');
      const dialAccepted = nextServerSocket();
      const dial = fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC);
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);

      await dial;
      const dialSocket = await dialAccepted;
      await waitFor(() => dialSocket.readyState === WebSocket.CLOSED || peerManager.outboundCount > 0, 5000);

      expect(peerManager.get(key)).to.equal(original);
      expect(peerManager.get(key).direction).to.equal('inbound');
      expect(held.readyState).to.equal(WebSocket.OPEN);
      expect(dialSocket.readyState).to.equal(WebSocket.CLOSED);
      sinon.assert.calledOnceWithExactly(resolve, original, 'outbound');
    });

    it('a dial completing into a dead held connection replaces it', async () => {
      const dialAccepted = nextServerSocket();
      const dial = fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC);
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);
      held.terminate();
      expect(original.isAlive, 'the held connection reads as dead').to.equal(false);

      await dial;
      await dialAccepted;
      await waitFor(() => peerManager.outboundCount === 1, 5000);

      expect(peerManager.get(key)).to.not.equal(original);
      expect(peerManager.get(key).direction).to.equal('outbound');
      expect(peerManager.inboundCount).to.equal(0);
    });
  });

  describe('initiateAndHandleConnection tests', () => {
    before(function () { if (process.platform !== 'linux') this.skip(); });

    let wsserver;
    let logSpy;
    let lruRateLimitStub;
    let daemonServiceMiscRpcsStub;

    beforeEach(() => {
      logSpy = sinon.spy(log, 'info');
      lruRateLimitStub = sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      peerManager.reset();
      daemonServiceMiscRpcsStub = sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced');
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11:16127');
    });

    afterEach(() => {
      sinon.restore();
      if (wsserver && typeof wsserver.close === 'function') {
        wsserver.close();
      }
    });

    it('marks a temporary connection as one and a peer connection not', async () => {
      const marked = (wss) => new Promise((resolve) => {
        wss.on('connection', (_ws, req) => resolve(req.headers['x-flux-ephemeral']));
      });
      wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
      const askedServer = new WebSocket.Server({ host: '127.0.0.3', port: 16127 });
      try {
        daemonServiceMiscRpcsStub.returns({ data: { synced: false, height: 0 } });
        const peerMark = marked(wsserver);
        await fluxCommunication.initiateAndHandleConnection('127.0.0.2');
        expect(await peerMark).to.equal(undefined);

        const temporaryMark = marked(askedServer);
        await fluxCommunication.openEphemeralConnection('127.0.0.3:16127');
        expect(await temporaryMark).to.equal('1');
      } finally {
        askedServer.clients.forEach((client) => client.terminate());
        askedServer.close();
      }
    });

    describe('a temporary connection and its proof', () => {
      const withProof = (proofFor) => loadFluxCommunication({
        './ephemeralAdmission': { proofFor, PROOF_HEADER: 'x-flux-ephemeral-proof' },
      });
      // A node that answers the upgrade as `admit` says, and what it was sent.
      const askingNode = async (host, admit) => {
        const server = new WebSocket.Server({ noServer: true });
        const httpServer = http.createServer();
        const proofs = [];
        httpServer.on('upgrade', (request, socket, head) => {
          proofs.push(request.headers['x-flux-ephemeral-proof']);
          if (admit(request)) server.handleUpgrade(request, socket, head, () => {});
          else socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        });
        await new Promise((resolve) => { httpServer.listen(16127, host, resolve); });
        const shut = () => {
          server.clients.forEach((client) => client.terminate());
          httpServer.closeAllConnections();
          httpServer.close();
        };
        return { proofs, shut };
      };
      // A node learns the port it serves on as it dials its first peer.
      const dialledAPeer = async (loaded) => {
        daemonServiceMiscRpcsStub.returns({ data: { synced: false, height: 0 } });
        wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
        await loaded.mod.initiateAndHandleConnection('127.0.0.2');
      };
      const opened = async (proofFor, admit) => {
        const loaded = withProof(proofFor);
        const server = await askingNode('127.0.0.4', admit);
        try {
          await dialledAPeer(loaded);
          const peer = await loaded.mod.openEphemeralConnection('127.0.0.4:16127');
          return { peer, proofs: server.proofs, pending: peerManager.isPending('127.0.0.4:16127') };
        } finally {
          server.shut();
          loaded.restore();
        }
      };

      it('carries its proof in the upgrade, and is held once the node reached takes it', async () => {
        const proofFor = sinon.stub().resolves('the-proof');
        const { peer, proofs, pending } = await opened(proofFor, () => true);

        sinon.assert.calledOnceWithExactly(proofFor, '127.0.0.4:16127');
        expect(proofs).to.deep.equal(['the-proof']);
        expect(peer, 'held').to.not.equal(null);
        expect(pending).to.equal(false);
      });

      it('is none, and leaves the node free to be dialled again, when the upgrade is refused', async () => {
        const { peer, proofs, pending } = await opened(async () => 'the-proof', () => false);

        expect(proofs).to.have.length(1);
        expect(peer).to.equal(null);
        expect(pending).to.equal(false);
      });

      it('goes without a proof from a node that cannot sign, as a release that asks for none takes it', async () => {
        const { peer, proofs } = await opened(async () => null, () => true);

        expect(proofs).to.deep.equal([undefined]);
        expect(peer).to.not.equal(null);
      });

      it('is none, and leaves the node free to be dialled again, when making its proof fails', async () => {
        const { peer, proofs, pending } = await opened(async () => { throw new Error('no list'); }, () => true);

        expect(proofs, 'dialled').to.deep.equal([]);
        expect(peer).to.equal(null);
        expect(pending).to.equal(false);
      });

      it('marks the node dialled as pending while it signs', async () => {
        let whileSigning = null;
        await opened(async (key) => { whileSigning = peerManager.isPending(key); return 'the-proof'; }, () => true);

        expect(whileSigning).to.equal(true);
      });
    });

    it('offers the link on a peer connection and not on a temporary one', async () => {
      const offered = (wss) => new Promise((resolve) => {
        wss.on('connection', (_ws, req) => resolve(req.headers['x-flux-capabilities'].split(',')));
      });
      // What an Arcane node advertises: FluxPeerSocket adds the link capability as it loads there.
      const arcane = loadArcaneFluxCommunication({
        './utils/FluxPeerManager': {
          ...fluxPeerManagerModule,
          FLUX_CAPABILITIES: Object.freeze([...fluxPeerManagerModule.FLUX_CAPABILITIES, arcaneLink.CAPABILITY]),
        },
      });
      wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
      const askedServer = new WebSocket.Server({ host: '127.0.0.3', port: 16127 });
      try {
        daemonServiceMiscRpcsStub.returns({ data: { synced: false, height: 0 } });
        const peerOffer = offered(wsserver);
        await arcane.mod.initiateAndHandleConnection('127.0.0.2');
        expect(await peerOffer, 'fixture: a peer connection offers the link').to.include(arcaneLink.CAPABILITY);

        const temporaryOffer = offered(askedServer);
        await arcane.mod.openEphemeralConnection('127.0.0.3:16127');
        expect(await temporaryOffer).to.not.include(arcaneLink.CAPABILITY);
      } finally {
        askedServer.clients.forEach((client) => client.terminate());
        askedServer.close();
        arcane.restore();
      }
    });

    it('Should add server to outgoing connections after connection have been established', async () => {
      const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
        wss.on('connection', () => {
          resolve();
        });
        // eslint-disable-next-line no-param-reassign
        wss.onerror = (err) => {
          reject(err);
        };
      });
      const ip = '127.0.0.2';
      wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
      daemonServiceMiscRpcsStub.returns({
        data:
        {
          synced: false,
          height: 0,
        },
      });
      await fluxCommunication.initiateAndHandleConnection(ip);

      await waitForWsConnected(wsserver);
      await waitFor(() => peerManager.outboundCount === 1);

      const peer = peerManager.get(`${ip}:16127`);
      expect(peer).to.not.be.undefined;
      expect(peer.ip).to.equal(ip);
    });

    it('should remove peer if server has closed', async () => {
      const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
        wss.on('connection', (ws) => {
          // Close the websocket connection from server side
          setTimeout(() => {
            ws.close();
            wss.close();
          }, 100);
          resolve();
        });
        // eslint-disable-next-line no-param-reassign
        wss.onerror = (err) => {
          reject(err);
        };
      });
      const ip = '127.0.0.2';
      wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
      daemonServiceMiscRpcsStub.returns({
        data:
        {
          synced: false,
          height: 0,
        },
      });

      await fluxCommunication.initiateAndHandleConnection(ip);

      await waitForWsConnected(wsserver);

      // Wait for the close event to be processed
      await waitFor(() => logSpy.calledWith('Connection 127.0.0.2:16127 removed from peerManager (outbound, code: 1005)'), 3000, 100);

      expect(peerManager.outboundCount).to.equal(0);
      sinon.assert.calledWith(logSpy, 'Outgoing connection to 127.0.0.2:16127 closed with code 1005');
      sinon.assert.calledWith(logSpy, 'Connection 127.0.0.2:16127 removed from peerManager (outbound, code: 1005)');
    }).timeout(5000);

    it('should not react to the message if rate limit is exceeded', async () => {
      const message = JSON.stringify({
        timestamp: Date.now(),
        pubKey: '1234asd',
        data: {
          type: 'fluxapprunning',
        },
      });
      const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
        wss.on('connection', (ws) => {
          ws.send(message);
          resolve();
        });
        // eslint-disable-next-line no-param-reassign
        wss.onerror = (err) => {
          reject(err);
        };
      });
      const ip = '127.0.0.2';
      wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
      daemonServiceMiscRpcsStub.returns({
        data:
        {
          synced: false,
          height: 0,
        },
      });
      lruRateLimitStub.returns(false);
      const checkObjectSpy = sinon.spy(fluxCommunicationUtils, 'verifyOriginalFluxBroadcast');
      await fluxCommunication.initiateAndHandleConnection(ip);

      await waitForWsConnected(wsserver);
      await waitFor(() => peerManager.outboundCount === 1);

      sinon.assert.notCalled(checkObjectSpy);
    });

    const appRequestCommands = ['fluxapprequest'];
    // eslint-disable-next-line no-restricted-syntax
    for (const command of appRequestCommands) {
      // eslint-disable-next-line no-loop-func
      it(`should handle the ${command} message properly`, async () => {
        const message = JSON.stringify({
          timestamp: Date.now(),
          pubKey: '1234asd',
          signature: 'blabla',
          version: 1,
          data: {
            type: `${command}`,
          },
        });
        const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
          wss.on('connection', (ws) => {
            ws.send(message);
            resolve();
          });
          // eslint-disable-next-line no-param-reassign
          wss.onerror = (err) => {
            reject(err);
          };
        });
        const ip = '127.0.0.2';
        wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
        lruRateLimitStub.returns(true);
        sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
        const verifyFluxBroadcastStub = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').returns(fluxCommunicationUtils.VerifyResult.OK);
        sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
        const respondWithAppMessageStub = sinon.stub(fluxCommunicationMessagesSender, 'respondWithAppMessage').returns(true);
        daemonServiceMiscRpcsStub.returns({
          data:
          {
            synced: false,
            height: 0,
          },
        });
        await fluxCommunication.initiateAndHandleConnection(ip);

        await waitForWsConnected(wsserver);
        await waitFor(() => respondWithAppMessageStub.called);

        sinon.assert.calledOnceWithExactly(verifyFluxBroadcastStub, JSON.parse(message), undefined, sinon.match.number);
        sinon.assert.calledWith(respondWithAppMessageStub, JSON.parse(message));
      });
    }

    // Policy arrives over the same dispatch, and each of the three types goes somewhere
    // different: a request is answered, a claimed sequence is a prompt to ask, and a bundle
    // is verified before it is believed. None of that had coverage.
    const policyCases = [
      { type: 'fluxpolicyrequest', data: { seq: 4 }, target: 'respondWithPolicy', on: () => fluxCommunicationMessagesSender },
      { type: 'fluxpolicyseq', data: { seq: 12 }, target: 'notePeerSeq', on: () => policyStore },
      { type: 'fluxpolicy', data: { bundle: '{"payload_b64":"x"}' }, target: 'offerBundle', on: () => policyStore },
    ];
    // eslint-disable-next-line no-restricted-syntax
    for (const testCase of policyCases) {
      // eslint-disable-next-line no-loop-func
      it(`routes ${testCase.type} to ${testCase.target}`, async () => {
        const message = JSON.stringify({
          timestamp: Date.now(),
          pubKey: '1234asd',
          signature: 'blabla',
          version: 1,
          data: { type: testCase.type, version: 1, ...testCase.data },
        });
        const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
          wss.on('connection', (ws) => {
            ws.send(message);
            resolve();
          });
          // eslint-disable-next-line no-param-reassign
          wss.onerror = (err) => { reject(err); };
        });
        const ip = '127.0.0.2';
        wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
        lruRateLimitStub.returns(true);
        sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
        sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').returns(fluxCommunicationUtils.VerifyResult.OK);
        sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
        const handler = sinon.stub(testCase.on(), testCase.target).returns(true);
        daemonServiceMiscRpcsStub.returns({ data: { synced: false, height: 0 } });

        await fluxCommunication.initiateAndHandleConnection(ip);
        await waitForWsConnected(wsserver);
        await waitFor(() => handler.called);

        expect(handler.called).to.equal(true);
      });
    }

    const registerUpdateAppList = ['zelappregister', 'zelappupdate', 'fluxappregister', 'fluxappupdate'];
    // eslint-disable-next-line no-restricted-syntax
    for (const command of registerUpdateAppList) {
      // eslint-disable-next-line no-loop-func
      it(`should handle the ${command} message properly`, async () => {
        const message = JSON.stringify({
          timestamp: Date.now(),
          pubKey: '1234asd',
          signature: 'blabla',
          version: 1,
          data: {
            type: `${command}`, version: 1, appSpecifications: { name: 'app' }, hash: 'a'.repeat(64), timestamp: Date.now(), signature: 'ownersig',
          },
        });
        const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
          wss.on('connection', (ws) => {
            ws.send(message);
            resolve();
          });
          // eslint-disable-next-line no-param-reassign
          wss.onerror = (err) => {
            reject(err);
          };
        });
        const ip = '127.0.0.2';
        wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
        lruRateLimitStub.returns(true);
        sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
        const verifyFluxBroadcast = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').returns(fluxCommunicationUtils.VerifyResult.OK);
        sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
        sinon.stub(tempMessageHold, 'isPaidAndMissing').resolves(false);
        const holdStub = sinon.stub(tempMessageHold, 'hold').resolves(1);
        daemonServiceMiscRpcsStub.returns({
          data:
          {
            synced: false,
            height: 0,
          },
        });
        await fluxCommunication.initiateAndHandleConnection(ip);

        await waitForWsConnected(wsserver);
        await waitFor(() => holdStub.called);

        sinon.assert.calledOnceWithExactly(verifyFluxBroadcast, JSON.parse(message), undefined, sinon.match.number);
        expect(holdStub.firstCall.args[0][0].message).to.deep.equal(JSON.parse(message).data);
      });
    }

    const appRunningMessageList = ['fluxapprunning'];
    // eslint-disable-next-line no-restricted-syntax
    for (const command of appRunningMessageList) {
      // eslint-disable-next-line no-loop-func
      it(`should handle the ${command} message properly`, async () => {
        const message = JSON.stringify({
          timestamp: Date.now(),
          pubKey: '1234asd',
          signature: 'blabla',
          version: 1,
          data: {
            type: `${command}`, version: 2, ip: '127.0.0.2:16127', broadcastedAt: Date.now(), apps: [], osUptime: 1, staticIp: false,
          },
        });
        const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
          wss.on('connection', (ws) => {
            ws.send(message);
            resolve();
          });
          // eslint-disable-next-line no-param-reassign
          wss.onerror = (err) => {
            reject(err);
          };
        });
        const ip = '127.0.0.2';
        wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16127 });
        lruRateLimitStub.returns(true);
        sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
        const verifyFluxBroadcast = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').returns(fluxCommunicationUtils.VerifyResult.OK);
        sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
        const storeAppStateEventStub = sinon.stub(messageStore, 'storeAppStateEvent').resolves();
        const storeAppRunningMessageStub = sinon.stub(messageStore, 'storeAppRunningMessage').returns(false);
        daemonServiceMiscRpcsStub.returns({
          data:
          {
            synced: false,
            height: 0,
          },
        });
        await fluxCommunication.initiateAndHandleConnection(ip);

        await waitForWsConnected(wsserver);
        await waitFor(() => storeAppRunningMessageStub.called);

        sinon.assert.calledOnceWithExactly(verifyFluxBroadcast, JSON.parse(message), undefined, sinon.match.number);
        sinon.assert.calledOnceWithExactly(storeAppStateEventStub, messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, { signedBroadcast: JSON.parse(message) });
        sinon.assert.calledOnceWithExactly(storeAppRunningMessageStub, JSON.parse(message).data);
      });
    }
  });

  describe('addPeer tests', () => {
    const generateResponse = () => ({
      status: sinon.stub(),
      json: sinon.stub(),
    });

    beforeEach(() => {
      peerManager.reset();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return an error message if ip is undefined', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);

      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };

      const res = generateResponse();

      const expectedResult = {
        status: 'error',
        data: {
          code: undefined,
          message: 'Unparsable `ip` parameter',
          name: undefined,
        },
      };

      await fluxCommunication.addPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });

    it('should return an error message if ip is null', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);

      const req = {
        params: {
          ip: null,
        },
        query: {
          ip: null,
        },
      };

      const res = generateResponse();

      const expectedResult = {
        status: 'error',
        data: {
          code: undefined,
          message: 'Unparsable `ip` parameter',
          name: undefined,
        },
      };

      await fluxCommunication.addPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });

    it('should return error message if peer is already added', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);

      const ip = '123.4.1.1';
      const port = '16127';

      const req = {
        params: {
          ip,
          port,
        },
      };

      const expectedResult = {
        status: 'error',
        data: {
          code: undefined,
          message: `Already connected to ${ip}:${port}`,
          name: undefined,
        },
      };

      // Add the peer via peerManager so addPeer sees it as already connected
      const socket = await connectWs();
      socket.ip = ip;
      socket.port = port;
      socket.on = sinon.stub();
      peerManager.add(socket, ip, port, { source: PEER_SOURCE.RANDOM });

      const res = generateResponse();

      await fluxCommunication.addPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });

    it('should return success message if connection can be initiated', async () => {
      const ip = '123.4.1.1';
      const port = '16127';
      const req = {
        params: {
          ip,
          port,
        },
      };

      const res = generateResponse();

      const expectedMessage = {
        status: 'success',
        data: {
          code: undefined,
          message: 'Outgoing connection to 123.4.1.1:16127 initiated',
          name: undefined,
        },
      };


      await fluxCommunication.addPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedMessage);
    });
  });

  describe('fluxDiscovery tests', () => {
    let logSpy;
    let daemonServiceStub;
    beforeEach(() => {
      // Discovery reschedules itself on both its success and failure paths, by
      // design. Left real, that timer outlives this file and keeps dialling
      // peers against restored stubs for the rest of the run.
      sinon.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true });
      logSpy = sinon.spy(log, 'warn');
      daemonServiceStub = sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should send warning if deamon is not synced', async () => {
      daemonServiceStub.returns({
        data: {
          synced: false,
        },
      });
      await fluxCommunication.fluxDiscovery();

      sinon.assert.calledOnceWithExactly(logSpy, 'Daemon not yet synced. Flux discovery is awaiting.');
    });

    it('should return warning if ip cannot be detected', async () => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns(null);
      daemonServiceStub.returns({
        data: {
          synced: true,
        },
      });

      await fluxCommunication.fluxDiscovery();

      sinon.assert.calledOnceWithExactly(logSpy, 'Flux IP not detected. Flux discovery is awaiting.');
    });

    it('should return warning if node is not confirmed', async () => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(false);
      daemonServiceStub.returns({
        data: {
          synced: true,
        },
      });

      await fluxCommunication.fluxDiscovery();

      sinon.assert.calledOnceWithExactly(logSpy, 'Node not confirmed. Flux discovery is awaiting.');
    });

    it('dials its deterministic peers and a random one when everything is set up', async () => {
      const fluxNodeList = [
        '44.192.51.10',
        '44.192.51.12',
        '44.192.51.13:16137',
        '44.192.51.14:16147',
        '44.192.51.15:16157',
        '44.192.51.16:16167',
        '44.192.51.17:16177',
        '44.192.51.18:16187',
        '44.192.51.19:16197',
        '44.192.51.11',
      ];
      const randomAddresses = ['1.2.3.4:16137', '1.2.3.5:16137', '1.2.3.6:16137'];
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11');
      sinon.stub(peerManager, 'getOwnSocketAddress').returns('44.192.51.11:16127');
      sinon.stub(fluxCommunicationUtils, 'getFluxnodeFromFluxList').returns('44.192.51.11');
      sinon.stub(fluxCommunicationUtils, 'deterministicFluxList').returns(fluxNodeList);
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(networkStateService, 'isReady').returns(true);
      let addressIndex = 0;
      sinon.stub(networkStateService, 'getRandomSocketAddress').callsFake(async () => {
        addressIndex += 1;
        return randomAddresses[(addressIndex - 1) % randomAddresses.length];
      });
      sinon.stub(serviceHelper, 'axiosGet').resolves({ data: { status: 'success', data: { message: 'all is good!' } } });
      daemonServiceStub.returns({ data: { synced: true } });
      const infoSpy = sinon.spy(log, 'info');
      UnansweredWebSocket.dialled = [];
      const discovery = loadFluxCommunication({ ws: UnansweredWebSocket });
      try {
        await discovery.mod.fluxDiscovery();
      } finally {
        discovery.restore();
        peerManager.reset();
      }

      sinon.assert.calledWith(infoSpy, 'My node was found on index: 9 of 10 nodes');
      const dialledAddresses = UnansweredWebSocket.dialled.map((uri) => new URL(uri).host);
      expect(dialledAddresses, 'no deterministic peer dialled').to.include('44.192.51.10:16127');
      expect(dialledAddresses.some((address) => randomAddresses.includes(address)), `no random peer dialled: ${dialledAddresses}`).to.equal(true);
    });
  });

  describe('handleNodeSigtermMessage tests', () => {
    let broadcastHashSpy;
    let updateInDatabaseStub;
    let logInfoSpy;

    before(requireMongo);

    beforeEach(async () => {
      peerManager.reset();
      await dbHelper.initiateDB();
      broadcastHashSpy = sinon.stub(peerManager, 'broadcastHash');
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 1000000 } });

      // Mock database operations
      const mockDb = {
        db: sinon.stub().returns({
          collection: sinon.stub(),
        }),
      };
      sinon.stub(dbHelper, 'databaseConnection').returns(mockDb);
      sinon.stub(dbHelper, 'findInDatabase');
      updateInDatabaseStub = sinon.stub(dbHelper, 'updateInDatabase').resolves();
      sinon.stub(messageStore, 'storeAppStateEvent');
      sinon.stub(registryManager, 'appLocationFromEvents').resolves([]);
      sinon.stub(registryManager, 'currentAddressesOf').callsFake(async (sayings) => sayings.map(({ ip }) => ip));

      logInfoSpy = sinon.spy(log, 'info');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should process sigterm message and rebroadcast when apps exist for the node', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const broadcastedAt = Date.now();
      const message = {
        data: {
          type: 'fluxnodesigterm',
          ip: '192.168.1.100:16127',
          broadcastedAt,
          version: 1,
        },
        timestamp: broadcastedAt,
      };

      registryManager.appLocationFromEvents.resolves([{ name: 'app1', ip: '192.168.1.100:16127' }, { name: 'app2', ip: '192.168.1.100:16127' }]);

      const wsOutgoing = await connectWs();
      wsOutgoing.ip = '127.8.8.1';
      wsOutgoing.port = port;
      wsOutgoing._socket = { remoteAddress: '127.8.8.1' };
      wsOutgoing.on = sinon.stub();
      peerManager.add(wsOutgoing, wsOutgoing.ip, port, { source: PEER_SOURCE.RANDOM });

      await fluxCommunication.handleNodeSigtermMessage(message, fromIp, port);

      sinon.assert.calledWith(logInfoSpy, sinon.match(/Received SIGTERM notification from node/));
      sinon.assert.calledWith(logInfoSpy, sinon.match(/Found 2 apps for node/));
      sinon.assert.calledOnce(updateInDatabaseStub);
      // only rows broadcast before the sigterm, and only ever shortened
      expect(updateInDatabaseStub.firstCall.args[2]).to.deep.equal({ ip: '192.168.1.100:16127', broadcastedAt: { $lt: new Date(broadcastedAt) } });
      expect(updateInDatabaseStub.firstCall.args[3]).to.have.all.keys('$min');
      sinon.assert.calledOnce(broadcastHashSpy);
    }).timeout(10000);

    it('should not rebroadcast when no apps exist for the node', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const broadcastedAt = Date.now();
      const message = {
        data: {
          type: 'fluxnodesigterm',
          ip: '192.168.1.100:16127',
          broadcastedAt,
          version: 1,
        },
        timestamp: broadcastedAt,
      };

      // appLocationFromEvents defaults to [] (no apps for this IP)

      await fluxCommunication.handleNodeSigtermMessage(message, fromIp, port);

      sinon.assert.calledWith(logInfoSpy, sinon.match(/No apps found for node.*event log view/));
      sinon.assert.notCalled(updateInDatabaseStub);
      sinon.assert.notCalled(broadcastHashSpy);
    });

    it('applies a sigterm too old to relay, and does not pass it on', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const broadcastedAt = Date.now() - fluxCommunicationUtils.BROADCAST_RELAY_MS - 1000;
      const message = {
        data: {
          type: 'fluxnodesigterm',
          ip: '192.168.1.100:16127',
          broadcastedAt,
          version: 1,
        },
        timestamp: broadcastedAt,
      };
      registryManager.appLocationFromEvents.resolves([{ name: 'app1', ip: '192.168.1.100:16127' }]);

      await fluxCommunication.handleNodeSigtermMessage(message, fromIp, port);

      sinon.assert.calledOnce(updateInDatabaseStub);
      sinon.assert.notCalled(broadcastHashSpy);
    });

    it('passes a database error up, so the sigterm is held and applied again', async () => {
      const broadcastedAt = Date.now();
      const message = {
        data: {
          type: 'fluxnodesigterm', ip: '192.168.1.100:16127', broadcastedAt, version: 1,
        },
        timestamp: broadcastedAt,
      };
      const lost = new Error('connection closed');
      sinon.stub(dbHelper, 'isDatabaseError').callsFake((error) => error === lost);
      registryManager.appLocationFromEvents.rejects(lost);

      const handled = await fluxCommunication.handleNodeSigtermMessage(message, '127.0.0.5', '16127').then(() => null, (error) => error);

      expect(handled).to.equal(lost);
      sinon.assert.notCalled(broadcastHashSpy);
    });

    it('should exclude sender from rebroadcast list', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const broadcastedAt = Date.now();
      const message = {
        data: {
          type: 'fluxnodesigterm',
          ip: '192.168.1.100:16127',
          broadcastedAt,
          version: 1,
        },
        timestamp: broadcastedAt,
      };

      registryManager.appLocationFromEvents.resolves([{ name: 'app1', ip: '192.168.1.100:16127' }]);

      // Add sender connection
      const wsSender = await connectWs();
      wsSender.ip = fromIp;
      wsSender.port = port;
      wsSender._socket = { remoteAddress: fromIp };
      wsSender.on = sinon.stub();
      peerManager.add(wsSender, fromIp, port, { source: PEER_SOURCE.RANDOM });

      // Add another connection
      const wsOther = await connectWs();
      wsOther.ip = '127.8.8.1';
      wsOther.port = port;
      wsOther._socket = { remoteAddress: '127.8.8.1' };
      wsOther.on = sinon.stub();
      peerManager.add(wsOther, wsOther.ip, port, { source: PEER_SOURCE.RANDOM });

      await fluxCommunication.handleNodeSigtermMessage(message, fromIp, port);

      // Verify that relay was called with the sender's key as the excludeKey
      sinon.assert.calledOnce(broadcastHashSpy);
      const excludeKey = broadcastHashSpy.getCall(0).args[1];
      expect(excludeKey).to.equal(`${fromIp}:${port}`);
    }).timeout(10000);

    it('should handle null apps result gracefully', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const broadcastedAt = Date.now();
      const message = {
        data: {
          type: 'fluxnodesigterm',
          ip: '192.168.1.100:16127',
          broadcastedAt,
          version: 1,
        },
        timestamp: broadcastedAt,
      };

      registryManager.appLocationFromEvents.resolves(null);

      await fluxCommunication.handleNodeSigtermMessage(message, fromIp, port);

      sinon.assert.calledWith(logInfoSpy, sinon.match(/No apps found for node.*event log view/));
      sinon.assert.notCalled(broadcastHashSpy);
    });
  });

  // Completion is counted per peer, so a completion that does not say which
  // peer it came from cannot be counted at all. These handlers have had the key
  // in scope all along - they log it, and publish it on sync:chunkVerified two
  // lines earlier - and this is what makes them hand it on.
  // A synced state event is applied to the location rows it speaks for, and the
  // order it arrives in says nothing about when it was sent: a restart replays
  // every unexpired event, so a node's old sigterm routinely lands after its
  // newer apprunning. Which rows it may touch belongs to messageStore; the
  // handler has to hand over the event's own broadcast time for that to work.
  describe('a synced state event is applied by its own broadcast time', () => {
    const PEER_SOCKET = { key: '10.0.0.9:16127', connectionId: 7 };
    const SENDER = '203.0.113.7:16127';
    const PUB = `04${'ab'.repeat(64)}`;
    const envelope = { version: 1, timestamp: 1, pubKey: PUB, signature: 'SIG' };
    let expireStub;
    let removeStub;

    beforeEach(() => {
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      sinon.stub(networkStateService, 'getFluxnodeBySocketAddress').resolves({ pubkey: PUB });
      sinon.stub(verifyPool, 'verify').callsFake(async (items) => items.map(() => true));
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);
      sinon.stub(messageStore, 'pruneAppRunningLocations').resolves();
      expireStub = sinon.stub(messageStore, 'expireLocationsForSigterm').resolves();
      removeStub = sinon.stub(messageStore, 'removeLocationForAppRemoved').resolves();
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({ collection: () => ({}) }) });
      // the chain has recorded the senders' last confirmations, none of them after a move
      // eslint-disable-next-line global-require
      const fluxnodeAddressRecord = require('../../ZelBack/src/services/fluxnodeAddressRecord');
      sinon.stub(fluxnodeAddressRecord, 'whenRecorded').resolves(true);
      sinon.stub(fluxnodeAddressRecord, 'lastConfirmation').resolves(null);
    });

    afterEach(() => {
      sinon.restore();
    });

    describe('a broadcast the database does not write', () => {
      const socket = {
        key: '1.2.3.4:16127', ip: '1.2.3.4', port: '16127', direction: 'inbound', closeCodes: {}, msgMap: new Map(), close: sinon.stub(), sendNak: sinon.stub(),
      };
      const removal = () => ({
        ...envelope,
        timestamp: Date.now(),
        data: {
          type: 'fluxappremoved', version: 1, ip: SENDER, appName: `app${removals += 1}`, broadcastedAt: Date.now(),
        },
      });
      let holdStub;
      let removals = 0;
      // The handler runs off the dispatch, a few turns later.
      const settled = async (done) => {
        for (let turn = 0; turn < 50 && !done(); turn += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => { setImmediate(resolve); });
        }
      };

      beforeEach(() => {
        sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').resolves(fluxCommunicationUtils.VerifyResult.OK);
        sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
        holdStub = sinon.stub(heldAppMessages, 'hold');
      });

      it('is held to be handled again', async () => {
        messageStore.storeAppStateEvent.rejects(new MongoNetworkTimeoutError('connection timed out'));
        const message = removal();

        await peerManager.messageDispatcher(message, socket);
        await settled(() => holdStub.called);

        sinon.assert.calledOnce(holdStub);
        expect(holdStub.firstCall.args[0]).to.equal(message);
        expect(holdStub.firstCall.args[2]).to.be.a('function');
      });

      it('a canary: one the database writes is not held', async () => {
        await peerManager.messageDispatcher(removal(), socket);
        await settled(() => messageStore.storeAppStateEvent.called);

        sinon.assert.calledOnce(messageStore.storeAppStateEvent);
        sinon.assert.notCalled(holdStub);
      });

      // Two upserts of one row racing: the database answers a duplicate key, and the
      // write goes through when made again.
      it('is handled again at once, and not held, when the database answered with an error and then writes it', async () => {
        messageStore.storeAppStateEvent.onFirstCall().rejects(new MongoServerError({ message: 'E11000 duplicate key error', code: 11000 }));
        messageStore.storeAppStateEvent.resolves();

        await peerManager.messageDispatcher(removal(), socket);
        await settled(() => messageStore.storeAppStateEvent.calledTwice);
        await settled(() => false);

        sinon.assert.calledTwice(messageStore.storeAppStateEvent);
        sinon.assert.notCalled(holdStub);
      });

      it('is held when the database answers with an error twice', async () => {
        messageStore.storeAppStateEvent.rejects(new MongoServerError({ message: 'E11000 duplicate key error', code: 11000 }));
        const message = removal();

        await peerManager.messageDispatcher(message, socket);
        await settled(() => holdStub.called);

        sinon.assert.calledTwice(messageStore.storeAppStateEvent);
        sinon.assert.calledOnce(holdStub);
        expect(holdStub.firstCall.args[0]).to.equal(message);
      });

      it('is held at once, not handled again, when the database did not answer in time', async () => {
        messageStore.storeAppStateEvent.rejects(new MongoServerError({ message: 'operation exceeded time limit', code: 50, codeName: 'MaxTimeMSExpired' }));

        await peerManager.messageDispatcher(removal(), socket);
        await settled(() => holdStub.called);

        sinon.assert.calledOnce(messageStore.storeAppStateEvent);
        sinon.assert.calledOnce(holdStub);
      });
    });

    describe('a signed broadcast that is not well formed', () => {
      const socket = {
        key: '1.2.3.4:16127', ip: '1.2.3.4', port: '16127', direction: 'inbound', closeCodes: {}, msgMap: new Map(), close: sinon.stub(), sendNak: sinon.stub(),
      };
      const frame = (data) => ({
        ...envelope, data,
      });
      let handled;

      beforeEach(() => {
        sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').resolves(fluxCommunicationUtils.VerifyResult.OK);
        sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
        handled = sinon.spy(fluxEventBus, 'publish');
      });

      const dropped = () => handled.getCalls().filter((call) => call.args[0] === 'peers:frameDropped' && call.args[1].reason === 'malformed');

      it('is dropped before its handler', async () => {
        await peerManager.messageDispatcher(frame({ type: 'fluxappremoved', ip: SENDER, broadcastedAt: { $add: [1, 2] } }), socket);

        expect(dropped()).to.have.length(1);
      });

      it('a canary: a well formed one is not', async () => {
        await peerManager.messageDispatcher(frame({
          type: 'fluxappremoved', version: 1, ip: SENDER, appName: 'app', broadcastedAt: Date.now(),
        }), socket);

        expect(dropped()).to.have.length(0);
      });

      it('is dropped before anything acts on its verdict', async () => {
        await peerManager.messageDispatcher(frame({ type: 'fluxnodesigterm', ip: SENDER, broadcastedAt: { $add: [1, 2] } }), socket);
        await new Promise((resolve) => { setImmediate(resolve); });

        expect(dropped()).to.have.length(1);
        sinon.assert.notCalled(expireStub);
      });

      it('a move with no broadcastedAt is dropped, not held, though the chain refuses it', async () => {
        fluxCommunicationUtils.verifyFluxBroadcast.resolves(fluxCommunicationUtils.VerifyResult.MOVE_REFUSED);
        const move = { type: 'fluxipchanged', version: 1, oldIP: '1.2.3.5:16127', newIP: SENDER };

        await peerManager.messageDispatcher(frame(move), socket);

        expect(dropped()).to.have.length(1);
        expect(handled.getCalls().filter((call) => call.args[0] === 'gossip:moveRefused'), 'the move was refused and held').to.have.length(0);
      });

      it('drops a further copy unverified: it is the same data', async () => {
        const data = { type: 'fluxappremoved', ip: SENDER, broadcastedAt: { $add: [3, 4] } };
        await peerManager.messageDispatcher(frame(data), socket);

        await peerManager.messageDispatcher(frame(data), { ...socket, key: '1.2.3.6:16127', ip: '1.2.3.6' });

        sinon.assert.calledOnce(fluxCommunicationUtils.verifyFluxBroadcast);
      });

      it('ends the fetch for it, and keeps it seen', async () => {
        const settled = sinon.spy(announcementFetch, 'settled');
        const sigterm = { type: 'fluxnodesigterm', ip: SENDER, broadcastedAt: 'soon' };

        await peerManager.messageDispatcher(frame(sigterm), socket);

        expect(dropped()).to.have.length(1);
        sinon.assert.calledOnceWithExactly(settled, objectHash(sigterm));
        expect(cacheManager.announcementSeen.has(objectHash(sigterm)), 'no slot held for it').to.equal(true);
      });

      it('drops an app message whose hash is a query before anything reads it', async () => {
        const paid = sinon.stub(tempMessageHold, 'isPaidAndMissing').resolves(false);
        const held = sinon.stub(tempMessageHold, 'hold').resolves(0);

        await peerManager.messageDispatcher(frame({
          type: 'fluxappregister', version: 1, appSpecifications: { name: 'app' }, hash: { $regex: '(a+)+$' }, timestamp: Date.now(), signature: 'sig',
        }), socket);
        await new Promise((resolve) => { setImmediate(resolve); });

        expect(dropped()).to.have.length(1);
        sinon.assert.notCalled(paid);
        sinon.assert.notCalled(held);
      });
    });

    it('takes no event its type does not match what was signed', async () => {
      const data = {
        type: 'fluxapprunning', version: 2, ip: SENDER, broadcastedAt: Date.now(), apps: [],
      };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'sigterm', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.notCalled(expireStub);
    });

    it('takes no signed event that is not well formed', async () => {
      const data = { type: 'fluxnodesigterm', ip: SENDER, broadcastedAt: { $add: [1, 2] } };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'sigterm', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.notCalled(expireStub);
    });

    it('verifies no signed event that is not well formed', async () => {
      const verify = sinon.spy(fluxCommunicationUtils, 'verifyBroadcasts');
      const malformed = { type: 'fluxnodesigterm', ip: SENDER, broadcastedAt: { $add: [1, 2] } };
      const wellFormedOne = { type: 'fluxnodesigterm', ip: '1.2.3.9:16127', broadcastedAt: Date.now() };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: {
          type: 'fluxapprunningsync',
          messages: [{
            type: 'sigterm', ip: SENDER, envelope: { ...envelope, data: malformed }, data: malformed,
          }, {
            type: 'sigterm', ip: '1.2.3.9:16127', envelope: { ...envelope, data: wellFormedOne }, data: wellFormedOne,
          }],
          done: true,
        },
      }, PEER_SOCKET);

      const checked = verify.getCalls().flatMap((call) => call.args[0]).map((broadcast) => broadcast.data?.ip);
      expect(checked, 'a canary: the well formed one is verified').to.include('1.2.3.9:16127');
      expect(checked, 'the malformed one is verified').to.not.include(SENDER);
    });

    it('takes no eviction of an address that is not text', async () => {
      const applyEviction = sinon.stub(messageStore, 'applyEviction').resolves();

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'evicted', ip: ['1.2.3.4'], createdAt: new Date().toISOString() }], done: true },
      }, PEER_SOCKET);

      sinon.assert.notCalled(applyEviction);
    });

    it('hands a sigterm to messageStore with the time it was sent', async () => {
      const broadcastedAt = Date.now() - 90 * 60 * 1000;
      const data = { type: 'fluxnodesigterm', ip: SENDER, broadcastedAt };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'sigterm', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.calledOnceWithExactly(expireStub, SENDER, broadcastedAt);
    });

    it('hands an appremoved to messageStore with the app and the time it was sent', async () => {
      const broadcastedAt = Date.now() - 30 * 60 * 1000;
      const data = { type: 'fluxappremoved', version: 1, appName: 'app', ip: SENDER, broadcastedAt };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'appremoved', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.calledOnceWithExactly(removeStub, SENDER, 'app', broadcastedAt);
    });

    it('applies a synced move to the location rows, as a move that arrives by gossip is', async () => {
      const NEW = '198.51.100.40:16127';
      const data = {
        type: 'fluxipchanged', version: 1, oldIP: SENDER, newIP: NEW, broadcastedAt: Date.now() - 60000,
      };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'ipchanged', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.calledOnceWithExactly(messageStore.storeIPChangedMessage, data);
    });

    it('takes a synced move it applied for the links refused at the new address', async () => {
      const taken = sinon.stub(arcaneLink, 'noteMoveTaken').resolves();
      const NEW = '198.51.100.40:16127';
      const data = {
        type: 'fluxipchanged', version: 1, oldIP: SENDER, newIP: NEW, broadcastedAt: Date.now() - 60000,
      };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'ipchanged', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.calledOnceWithExactly(taken, NEW, envelope.pubKey, data.broadcastedAt + messageStore.IP_CHANGED_VALIDITY_MS);
    });

    it('drops a synced move away from an address listed under another key, though the signer is listed at the new one', async () => {
      const NEW = '198.51.100.40:16127';
      networkStateService.getFluxnodeBySocketAddress.callsFake(async (address) => (address === NEW ? { pubkey: PUB } : { pubkey: 'OTHER' }));
      const data = {
        type: 'fluxipchanged', version: 1, oldIP: SENDER, newIP: NEW, broadcastedAt: Date.now() - 60000,
      };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'ipchanged', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.notCalled(messageStore.storeAppStateEvent);
      sinon.assert.notCalled(messageStore.storeIPChangedMessage);
    });

    // A node's newest well-formed broadcast says which of its rows stand; a
    // malformed one is refused at the door and says nothing.
    describe('pruning against what a synced node runs', () => {
      const apprunning = (apps, broadcastedAt = Date.now() - 60000) => ({
        type: 'apprunning',
        ip: SENDER,
        envelope,
        data: {
          type: 'fluxapprunning', version: 2, apps, ip: SENDER, broadcastedAt, osUptime: 1, staticIp: false,
        },
      });

      const web = { name: 'web', hash: specHash('h1'), runningSince: '2026-11-01T00:00:00.000Z' };

      beforeEach(() => {
        sinon.stub(messageStore, 'storeBatchAppRunningMessages').resolves({ stored: 1, writeFailed: false });
      });

      it('prunes against the apps the broadcast names', async () => {
        await fluxCommunication.handleAppRunningSyncResponse({
          data: { type: 'fluxapprunningsync', messages: [apprunning([web, { ...web, name: 'db' }])], done: true },
        }, PEER_SOCKET);

        const [newestByIp] = messageStore.pruneAppRunningLocations.firstCall.args;
        expect(newestByIp.get(SENDER).names).to.deep.equal(['web', 'db']);
      });

      it('never prunes against a broadcast with a malformed app', async () => {
        await fluxCommunication.handleAppRunningSyncResponse({
          data: { type: 'fluxapprunningsync', messages: [apprunning([{ name: 'probe' }])], done: true },
        }, PEER_SOCKET);

        const [newestByIp] = messageStore.pruneAppRunningLocations.firstCall.args;
        expect(newestByIp.has(SENDER), 'pruned the sender\'s rows against an empty list').to.equal(false);
      });

      it('prunes against the newest well-formed broadcast, past a later malformed one', async () => {
        const now = Date.now();
        await fluxCommunication.handleAppRunningSyncResponse({
          data: {
            type: 'fluxapprunningsync',
            messages: [apprunning([web], now - 120000), apprunning([web, { name: 'probe' }], now - 60000)],
            done: true,
          },
        }, PEER_SOCKET);

        const [newestByIp] = messageStore.pruneAppRunningLocations.firstCall.args;
        expect(newestByIp.get(SENDER)).to.deep.equal({ names: ['web'], broadcastedAt: now - 120000 });
      });
    });

    it('hands an eviction to messageStore with the time it was made', async () => {
      const evictStub = sinon.stub(messageStore, 'applyEviction').resolves();
      const createdAt = new Date(Date.now() - 45 * 60 * 1000);

      await fluxCommunication.handleAppRunningSyncResponse({
        data: {
          type: 'fluxapprunningsync',
          messages: [{ type: 'evicted', ip: SENDER, dedupKey: 'evicted', createdAt: createdAt.toISOString() }],
          done: true,
        },
      }, PEER_SOCKET);

      sinon.assert.calledOnceWithExactly(evictStub, SENDER, createdAt.getTime());
    });

    it('hands an eviction without a time over as unreadable, for messageStore to take as now', async () => {
      const evictStub = sinon.stub(messageStore, 'applyEviction').resolves();

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'evicted', ip: SENDER }], done: true },
      }, PEER_SOCKET);

      sinon.assert.calledOnce(evictStub);
      expect(evictStub.firstCall.args[0]).to.equal(SENDER);
      expect(Number.isNaN(evictStub.firstCall.args[1])).to.equal(true);
    });
  });

  describe('a sync response says which peer completed it, and whether it declined', () => {
    const PEER = '198.51.100.7:16127';
    // The handlers are given the SOCKET, because a response is an answer to a
    // request written into one connection - not to whatever holds that address
    // next. `wanted` stands in for the orchestrator's request record.
    const PEER_SOCKET = { key: PEER, connectionId: 41 };
    let wanted;
    let completions;
    let refusals;
    let progress;
    let handler;
    let refusedHandler;
    let progressHandler;

    beforeEach(() => {
      completions = [];
      refusals = [];
      progress = [];
      handler = (syncType, peerKey) => completions.push({ syncType, peerKey });
      refusedHandler = (syncType, peerKey) => refusals.push({ syncType, peerKey });
      progressHandler = (peerKey) => progress.push(peerKey);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, handler);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, refusedHandler);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, progressHandler);
      wanted = (socket) => socket === PEER_SOCKET;
      sinon.stub(peerManager, 'isSyncResponseWanted').callsFake((socket) => wanted(socket));
      sinon.stub(peerManager, 'isSyncArrivalWanted').callsFake((socket) => wanted(socket));
      // The dispatcher verifies the envelope before it reaches a handler, and
      // these fixtures carry no signature. Stubbed so the chain under test is
      // arrival -> queue -> handler rather than the envelope check.
      sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
        .resolves(fluxCommunicationUtils.VerifyResult.OK);
      // An empty final batch is the whole path here: processInSlices does
      // nothing, and apprunning's pruning is the only step that needs a store.
      sinon.stub(messageStore, 'pruneAppRunningLocations').resolves();
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({ collection: () => ({}) }) });
    });

    afterEach(() => {
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, handler);
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, refusedHandler);
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, progressHandler);
      sinon.restore();
    });

    // Every stream a peer can be asked for. Each is credited by itself, so each
    // has to name the peer it came from, tell a refusal from an empty survey, and
    // ask whether a response for its own stream is still wanted.
    const cases = [
      ['apprunning', 'fluxapprunningsync', 'handleAppRunningSyncResponse'],
      ['appinstalling', 'fluxappinstallingsync', 'handleAppInstallingSyncResponse'],
      ['apperrors', 'fluxappinstallingerrorssync', 'handleAppInstallingErrorsSyncResponse'],
      ['apptemp', 'fluxapptempsync', 'handleTempSyncResponse'],
      ['sessionrevocations', 'fluxsessionrevocationssync', 'handleSessionRevocationsSyncResponse'],
    ];

    cases.forEach(([syncType, wireType, fn]) => {
      it(`names the peer on the ${syncType} completion`, async () => {
        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true } }, PEER_SOCKET);

        expect(completions).to.deep.equal([{ syncType, peerKey: PEER }]);
      });

      it(`asks whether a response for ${syncType} is still wanted`, async () => {
        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true } }, PEER_SOCKET);

        sinon.assert.calledWith(peerManager.isSyncResponseWanted, PEER_SOCKET, syncType);
      });

      it(`counts nothing when the ${syncType} request has ended, though the peer's other streams are open`, async () => {
        peerManager.isSyncResponseWanted.callsFake((socket, stream) => socket === PEER_SOCKET && stream !== syncType);

        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true } }, PEER_SOCKET);

        expect(completions).to.deep.equal([]);
      });

      it(`says nothing until the ${syncType} response is done`, async () => {
        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: false } }, PEER_SOCKET);

        expect(completions).to.deep.equal([]);
      });

      // Declining is an answer, and it is not a completion. Counting it was the
      // defect: three booting peers could tell a node the network was empty.
      it(`reports a declined ${syncType} response as a refusal, not a completion`, async () => {
        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true, refused: true } }, PEER_SOCKET);

        expect(refusals).to.deep.equal([{ syncType, peerKey: PEER }]);
        expect(completions, 'a refusal was counted as a completed survey').to.deep.equal([]);
      });

      // A network with nothing running answers with an empty list, and that IS
      // a survey. If it read as a refusal such a fleet would never sync.
      it(`counts an empty ${syncType} response as a completion`, async () => {
        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true } }, PEER_SOCKET);

        expect(completions).to.deep.equal([{ syncType, peerKey: PEER }]);
        expect(refusals).to.deep.equal([]);
      });

      // Progress is announced where a response ARRIVES, so a handler that has
      // not run yet - or is slow - cannot make a peer look silent. Asserted
      // through the dispatcher, because that is where arrival happens; calling
      // the handler directly skips the very step under test.
      it(`reports every ${syncType} arrival as progress, not only the last`, async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        await dispatch({ data: { type: wireType, messages: [], done: false } }, PEER_SOCKET);
        await dispatch({ data: { type: wireType, messages: [], done: false } }, PEER_SOCKET);
        await dispatch({ data: { type: wireType, messages: [], done: true } }, PEER_SOCKET);

        expect(progress).to.deep.equal([PEER, PEER, PEER]);
        expect(completions, 'a mid-answer batch was counted as a completion').to.deep.equal([{ syncType, peerKey: PEER }]);
      });

      it(`reports no ${syncType} progress for a refusal`, async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        await dispatch({ data: { type: wireType, messages: [], done: true, refused: true } }, PEER_SOCKET);

        expect(progress, 'a refusal kept its request alive as though it were working').to.deep.equal([]);
      });

      // THE DEADLINE EXISTS TO TAKE THE SLOT BACK. Credited on arrival alone,
      // unverifiable bytes renewed it: a peer sending rubbish inside every stall
      // window held one of the answers this node needs for the whole attempt
      // while never answering at all, and the deadline that would have offered
      // its slot to someone else could not fire.
      it(`credits no ${syncType} progress for a chunk that fails verification`, async () => {
        fluxCommunicationUtils.verifyFluxBroadcast
          .resolves(fluxCommunicationUtils.VerifyResult.MALFORMED);
        const dispatch = peerManager.syncResponseDispatcher;

        await dispatch({ data: { type: wireType, messages: [], done: false } }, PEER_SOCKET);

        expect(progress, 'unverifiable bytes renewed the deadline that reclaims the slot')
          .to.deep.equal([]);
        expect(completions, 'an unverifiable chunk was counted as an answer').to.deep.equal([]);
      });

      // ip:port names a node; the request was written into a connection. A peer
      // that dropped and dialled back in has not answered anything, and
      // crediting it would let a reconnect complete a survey it never made.
      it(`ignores a ${syncType} response arriving on a connection nobody asked`, async () => {
        const reconnected = { key: PEER, connectionId: PEER_SOCKET.connectionId + 1 };

        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true } }, reconnected);

        expect(completions, 'an unasked connection completed a sync under an asked peer\'s name').to.deep.equal([]);
        expect(progress).to.deep.equal([]);
      });
    });

    // THE QUEUE IS THE ORDER. Chunks carry meaning by position - the sender
    // sorts by timestamp and an eviction carries none, so evictions arrive in
    // the FIRST chunk and clear a node's locations outright, and `done` means
    // "nothing after this". A chunk taking its place in the queue only once its
    // envelope check came back put the order in the hands of whichever check
    // finished first.
    // A response whose writes failed is not all recorded here: the peer has not
    // answered, so another is asked. Credited, the node goes authoritative on a
    // partial view and serves it to its own peers as complete.
    describe('a response whose writes failed', () => {
      const broadcast = () => ({
        version: 1, timestamp: Date.now(), pubKey: '04key', signature: 'sig',
        data: { ip: '1.2.3.4:16127', name: 'a', broadcastedAt: Date.now() },
      });

      beforeEach(() => {
        sinon.stub(fluxCommunicationUtils, 'verifyBroadcasts')
          .callsFake(async (items) => items.map(() => ({ result: fluxCommunicationUtils.VerifyResult.OK })));
      });

      it('is not counted as a completed appinstalling survey', async () => {
        sinon.stub(messageStore, 'storeBatchAppInstallingMessages').resolves({ stored: 1, writeFailed: true });

        await fluxCommunication.handleAppInstallingSyncResponse({ data: { type: 'fluxappinstallingsync', messages: [broadcast()], done: true } }, PEER_SOCKET);

        expect(messageStore.storeBatchAppInstallingMessages.called, 'the fixture never reached the store').to.be.true;
        expect(completions).to.deep.equal([]);
      });

      it('is not counted as a completed apperrors survey', async () => {
        sinon.stub(messageStore, 'storeBatchAppInstallingErrorMessages').resolves({ stored: 1, writeFailed: true });

        await fluxCommunication.handleAppInstallingErrorsSyncResponse({ data: { type: 'fluxappinstallingerrorssync', messages: [broadcast()], done: true } }, PEER_SOCKET);

        expect(messageStore.storeBatchAppInstallingErrorMessages.called, 'the fixture never reached the store').to.be.true;
        expect(completions).to.deep.equal([]);
      });

      it('is not counted as a completed apprunning survey', async () => {
        sinon.stub(messageStore, 'storeBatchAppRunningMessages').resolves({ stored: 1, writeFailed: true });
        const event = {
          type: 'apprunning',
          envelope: { version: 1, timestamp: Date.now(), pubKey: '04key', signature: 'sig' },
          data: { type: 'fluxapprunning', version: 2, ip: '1.2.3.4:16127', broadcastedAt: Date.now(), apps: [{ name: 'a', hash: specHash('h'), runningSince: '2026-11-01T00:00:00.000Z' }], osUptime: 1, staticIp: false },
        };

        await fluxCommunication.handleAppRunningSyncResponse({ data: { type: 'fluxapprunningsync', messages: [event], done: true } }, PEER_SOCKET);

        expect(messageStore.storeBatchAppRunningMessages.called, 'the fixture never reached the store').to.be.true;
        expect(completions).to.deep.equal([]);
      });

      it('a canary: the same response written in full is counted', async () => {
        sinon.stub(messageStore, 'storeBatchAppInstallingMessages').resolves({ stored: 1, writeFailed: false });

        await fluxCommunication.handleAppInstallingSyncResponse({ data: { type: 'fluxappinstallingsync', messages: [broadcast()], done: true } }, PEER_SOCKET);

        expect(completions).to.deep.equal([{ syncType: 'appinstalling', peerKey: PEER }]);
      });

      // An answer comes as several messages and only the last says done, so the
      // request ends at the message whose writes failed, wherever it falls.
      describe('ends the peer\'s request at a message before its last', () => {
        let writeFailures;
        const onWriteFailed = (stream, peerKey) => writeFailures.push({ stream, peerKey });
        const running = () => ({
          type: 'apprunning',
          envelope: { version: 1, timestamp: Date.now(), pubKey: '04key', signature: 'sig' },
          data: { type: 'fluxapprunning', version: 2, ip: '1.2.3.4:16127', broadcastedAt: Date.now(), apps: [{ name: 'a', hash: specHash('h'), runningSince: '2026-11-01T00:00:00.000Z' }], osUptime: 1, staticIp: false },
        });

        beforeEach(() => {
          writeFailures = [];
          appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
        });

        afterEach(() => {
          appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
        });

        [
          ['appinstalling', 'storeBatchAppInstallingMessages', 'handleAppInstallingSyncResponse', 'fluxappinstallingsync', broadcast],
          ['apperrors', 'storeBatchAppInstallingErrorMessages', 'handleAppInstallingErrorsSyncResponse', 'fluxappinstallingerrorssync', broadcast],
          ['apprunning', 'storeBatchAppRunningMessages', 'handleAppRunningSyncResponse', 'fluxapprunningsync', running],
        ].forEach(([syncType, store, handler, type, event]) => {
          it(`for ${syncType}`, async () => {
            sinon.stub(messageStore, store).resolves({ stored: 1, writeFailed: true });

            await fluxCommunication[handler]({ data: { type, messages: [event()], done: false } }, PEER_SOCKET);

            expect(messageStore[store].called, 'the fixture never reached the store').to.be.true;
            expect(writeFailures).to.deep.equal([{ stream: syncType, peerKey: PEER }]);
          });

          it(`a canary: a ${syncType} message written in full ends nothing`, async () => {
            sinon.stub(messageStore, store).resolves({ stored: 1, writeFailed: false });

            await fluxCommunication[handler]({ data: { type, messages: [event()], done: false } }, PEER_SOCKET);

            expect(messageStore[store].called, 'the fixture never reached the store').to.be.true;
            expect(writeFailures).to.deep.equal([]);
          });
        });
      });
    });

    // A call that throws part way through a message loses the rest of it, so the
    // answer is not all recorded: the peer's request ends and another is asked,
    // and the done that follows is not counted.
    describe('a response whose calls threw', () => {
      let writeFailures;
      let verdict;
      const onWriteFailed = (stream, peerKey) => writeFailures.push({ stream, peerKey });
      const envelope = () => ({ version: 1, timestamp: Date.now(), pubKey: '04key', signature: 'sig' });
      const broadcast = () => ({ ...envelope(), data: { ip: '1.2.3.4:16127', name: 'a', broadcastedAt: Date.now() } });
      const running = () => ({
        type: 'apprunning', envelope: envelope(), data: { type: 'fluxapprunning', version: 2, ip: '1.2.3.4:16127', broadcastedAt: Date.now(), apps: [{ name: 'a', hash: specHash('h'), runningSince: '2026-11-01T00:00:00.000Z' }], osUptime: 1, staticIp: false },
      });
      const sigterm = () => ({ type: 'sigterm', envelope: envelope(), data: { type: 'fluxnodesigterm', ip: '1.2.3.4:16127', broadcastedAt: Date.now() } });
      const respond = (handler, type, messages, done) => fluxCommunication[handler]({ data: { type, messages, done } }, PEER_SOCKET);

      beforeEach(() => {
        writeFailures = [];
        verdict = fluxCommunicationUtils.VerifyResult.OK;
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
        sinon.stub(fluxCommunicationUtils, 'verifyBroadcasts').callsFake(async (items) => items.map(() => ({ result: verdict })));
        sinon.stub(messageStore, 'storeBatchAppRunningMessages').resolves({ stored: 1, writeFailed: false });
        sinon.stub(messageStore, 'storeBatchAppInstallingMessages').resolves({ stored: 1, writeFailed: false });
        sinon.stub(messageStore, 'storeBatchAppInstallingErrorMessages').resolves({ stored: 1, writeFailed: false });
        sinon.stub(messageStore, 'storeAppStateEvent').resolves();
        sinon.stub(messageStore, 'expireLocationsForSigterm').resolves();
      });

      afterEach(() => {
        appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
      });

      [
        ['appinstalling', 'handleAppInstallingSyncResponse', 'fluxappinstallingsync', broadcast],
        ['apperrors', 'handleAppInstallingErrorsSyncResponse', 'fluxappinstallingerrorssync', broadcast],
        ['apprunning', 'handleAppRunningSyncResponse', 'fluxapprunningsync', running],
      ].forEach(([syncType, handler, type, event]) => {
        it(`ends the ${syncType} request when a broadcast it sent cannot be verified for want of the database`, async () => {
          verdict = fluxCommunicationUtils.VerifyResult.UNREADABLE;

          await respond(handler, type, [event()], true);

          expect(writeFailures, 'a response the node could not verify left the request open').to.deep.equal([{ stream: syncType, peerKey: PEER }]);
          expect(completions, 'a response the node could not verify was counted').to.deep.equal([]);
        });

        it(`a canary: the same ${syncType} response verified and stored is counted`, async () => {
          await respond(handler, type, [event()], true);

          expect(writeFailures).to.deep.equal([]);
          expect(completions).to.deep.equal([{ syncType, peerKey: PEER }]);
        });
      });

      it('ends the appinstalling request when its store throws', async () => {
        messageStore.storeBatchAppInstallingMessages.rejects(new Error('operation exceeded time limit'));

        await respond('handleAppInstallingSyncResponse', 'fluxappinstallingsync', [broadcast()], true);

        expect(writeFailures).to.deep.equal([{ stream: 'appinstalling', peerKey: PEER }]);
        expect(completions).to.deep.equal([]);
      });

      it('ends the apprunning request when pruning its locations throws', async () => {
        messageStore.pruneAppRunningLocations.rejects(new Error('operation exceeded time limit'));

        await respond('handleAppRunningSyncResponse', 'fluxapprunningsync', [running()], true);

        expect(messageStore.pruneAppRunningLocations.called, 'the fixture never reached the prune').to.be.true;
        expect(writeFailures).to.deep.equal([{ stream: 'apprunning', peerKey: PEER }]);
        expect(completions).to.deep.equal([]);
      });

      it('ends the apprunning request when storing a state event throws', async () => {
        messageStore.storeAppStateEvent.rejects(new Error('operation exceeded time limit'));

        await respond('handleAppRunningSyncResponse', 'fluxapprunningsync', [running(), sigterm()], true);

        expect(messageStore.storeAppStateEvent.called, 'the fixture never reached the state event').to.be.true;
        expect(writeFailures).to.deep.equal([{ stream: 'apprunning', peerKey: PEER }]);
        expect(completions).to.deep.equal([]);
      });

      it('a canary: the same apprunning response with its state event stored is counted', async () => {
        await respond('handleAppRunningSyncResponse', 'fluxapprunningsync', [running(), sigterm()], true);

        expect(messageStore.storeAppStateEvent.called, 'the fixture never reached the state event').to.be.true;
        expect(writeFailures).to.deep.equal([]);
        expect(completions).to.deep.equal([{ syncType: 'apprunning', peerKey: PEER }]);
      });

      describe('a pending registration', () => {
        const temp = () => ({
          type: 'fluxappregister', version: 1, signature: 'sig', timestamp: Date.now(), hash: 'h1', appSpecifications: { name: 'a' },
        });

        it('that this node could not keep ends the apptemp request', async () => {
          sinon.stub(tempMessageHold, 'hold').rejects(new MongoNetworkTimeoutError('connection timed out'));

          await respond('handleTempSyncResponse', 'fluxapptempsync', [temp(), temp()], true);

          expect(writeFailures, 'a response the node could not keep left the request open').to.deep.equal([{ stream: 'apptemp', peerKey: PEER }]);
          expect(completions, 'a response the node could not keep was counted').to.deep.equal([]);
        });

        it('counts as answered once it is kept, before any of it is checked', async () => {
          const store = sinon.stub(messageStore, 'storeAppTemporaryMessage');
          const hold = sinon.stub(tempMessageHold, 'hold').resolves(2);

          await respond('handleTempSyncResponse', 'fluxapptempsync', [temp(), temp()], true);

          expect(writeFailures).to.deep.equal([]);
          expect(completions).to.deep.equal([{ syncType: 'apptemp', peerKey: PEER }]);
          expect(hold.firstCall.args[0]).to.have.length(2);
          sinon.assert.notCalled(store);
        });

        it('is not stored when it is over the per-message limit, and the rest of the answer is', async () => {
          const hold = sinon.stub(tempMessageHold, 'hold').resolves(1);
          const oversized = { ...temp(), hash: 'h2', appSpecifications: { name: 'a', description: 'x'.repeat(config.fluxapps.gossipMessageMaxBytes) } };

          await peerManager.syncResponseDispatcher({ data: { type: 'fluxapptempsync', messages: [temp(), oversized], done: true } }, PEER_SOCKET);

          expect(hold.firstCall.args[0].map(({ message }) => message.hash)).to.deep.equal(['h1']);
          expect(completions).to.deep.equal([{ syncType: 'apptemp', peerKey: PEER }]);
        });

        it('holds a sync answer that carried no link MAC as unauthenticated', async () => {
          const hold = sinon.stub(tempMessageHold, 'hold').resolves(1);

          await respond('handleTempSyncResponse', 'fluxapptempsync', [temp()], true);

          expect(hold.firstCall.args[0][0].authenticated).to.equal(false);
        });
      });

      // The request this answer belonged to ended while it was being stored - the
      // peer reconnected and was asked again - so a failure here ends nothing.
      it('ends nothing when the request it answered has already ended', async () => {
        messageStore.storeBatchAppInstallingMessages.callsFake(async () => {
          wanted = () => false;
          throw new Error('operation exceeded time limit');
        });

        await respond('handleAppInstallingSyncResponse', 'fluxappinstallingsync', [broadcast()], true);

        expect(messageStore.storeBatchAppInstallingMessages.called, 'the fixture never reached the store').to.be.true;
        expect(writeFailures, 'a failure ended a request it did not belong to').to.deep.equal([]);
      });
    });

    describe('a chunk takes its place in the queue when it arrives', () => {
      const chunkFor = (marker) => ({
        data: { type: 'fluxapprunningsync', messages: [{ marker }], done: false },
      });

      let processed;

      beforeEach(() => {
        processed = [];
        sinon.stub(serviceHelper, 'processInSlices').callsFake(async (messages) => {
          processed.push(messages[0].marker);
        });
      });

      it('processes chunks in arrival order when a later check finishes first', async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        let admitFirst;
        fluxCommunicationUtils.verifyFluxBroadcast
          .onFirstCall().returns(new Promise((resolve) => { admitFirst = resolve; }));

        const first = dispatch(chunkFor('a'), PEER_SOCKET);
        await dispatch(chunkFor('b'), PEER_SOCKET);

        expect(processed, 'a chunk was processed while an earlier one was still being checked')
          .to.deep.equal([]);

        admitFirst(fluxCommunicationUtils.VerifyResult.OK);
        await first;

        expect(processed, 'the second chunk overtook the first because its check finished first')
          .to.deep.equal(['a', 'b']);
      });

      // A HOLE IS NOT A SURVEY. Stepping over the chunk left the node counting a
      // peer as having surveyed the network out of an answer it knows part of is
      // missing - and it cannot say which part, because the chunk it could not
      // attribute is the one it cannot read.
      it('ends the request on a chunk it cannot verify, and processes no more of the stream', async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        const unverified = [];
        const onUnverified = (peerKey) => unverified.push(peerKey);
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        let admitFirst;
        fluxCommunicationUtils.verifyFluxBroadcast
          .onFirstCall().returns(new Promise((resolve) => { admitFirst = resolve; }));
        fluxCommunicationUtils.verifyFluxBroadcast
          .onSecondCall().resolves(fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE);

        try {
          const first = dispatch(chunkFor('a'), PEER_SOCKET);
          await dispatch(chunkFor('b'), PEER_SOCKET);
          admitFirst(fluxCommunicationUtils.VerifyResult.OK);
          await first;
        } finally {
          appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        }

        expect(processed, 'the stream carried on past a chunk that could not be verified')
          .to.deep.equal(['a']);
        expect(unverified, 'a stream with a hole in it did not end the request').to.deep.equal([PEER]);
      });

      // A drain serves ONE connection. A backlog left behind by a connection
      // that has since been replaced still runs, and a failure in it says
      // nothing about the peer that dialled back in - which by then holds a
      // request of its own, or none at all.
      it('reports no failure for a connection it is no longer serving', async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        const reconnected = { key: PEER, connectionId: PEER_SOCKET.connectionId + 1 };
        const unverified = [];
        const onUnverified = (peerKey) => unverified.push(peerKey);
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        let admitFirst;
        fluxCommunicationUtils.verifyFluxBroadcast
          .onFirstCall().returns(new Promise((resolve) => { admitFirst = resolve; }));
        fluxCommunicationUtils.verifyFluxBroadcast
          .onSecondCall().resolves(fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE);

        try {
          const stale = dispatch(chunkFor('a'), PEER_SOCKET);
          await dispatch(chunkFor('bad'), PEER_SOCKET);
          wanted = (socket) => socket === reconnected;
          admitFirst(fluxCommunicationUtils.VerifyResult.OK);
          await stale;
        } finally {
          appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        }

        expect(unverified, 'a dead connection\'s bad chunk was reported against the peer at that address')
          .to.deep.equal([]);
      });

      it('credits no progress and ends the request when the first chunk cannot be verified', async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        const unverified = [];
        const onUnverified = (peerKey) => unverified.push(peerKey);
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        fluxCommunicationUtils.verifyFluxBroadcast
          .resolves(fluxCommunicationUtils.VerifyResult.MALFORMED);

        try {
          await dispatch(chunkFor('a'), PEER_SOCKET);
        } finally {
          appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        }

        expect(processed).to.deep.equal([]);
        expect(progress, 'unverifiable bytes renewed the deadline that reclaims the slot').to.deep.equal([]);
        expect(unverified).to.deep.equal([PEER]);
      });
    });

    // THE DEADLINE IS A STATEMENT ABOUT THE PEER, and processing time is a
    // statement about us. Everything one peer sends goes through a single
    // queue, one chunk at a time, and the temp-message stream re-verifies every
    // pending registration it is given. A peer that answered all four requests
    // at once went unheard for as long as WE took on the first of them, was
    // recorded as having said nothing, and had the answers already queued
    // behind it thrown away with the record.
    //
    // Driven per stream because the first slow step is a different call in
    // each: the three surveys hand a batch to processInSlices, the temp stream
    // stores one message at a time. The boundary is the same either way -
    // whether the peer SIGNED this is about the peer and is settled at arrival,
    // storing what it sent is about us - and anything below it is on our clock.
    const arrivalCases = [
      ['apprunning', 'fluxapprunningsync', [], () => [serviceHelper, 'processInSlices']],
      ['appinstalling', 'fluxappinstallingsync', [], () => [serviceHelper, 'processInSlices']],
      ['apperrors', 'fluxappinstallingerrorssync', [], () => [serviceHelper, 'processInSlices']],
      ['apptemp', 'fluxapptempsync', [{ hash: 'abc' }], () => [tempMessageHold, 'hold']],
    ];

    arrivalCases.forEach(([syncType, wireType, messages, slowStep]) => {
      it(`runs no clock against a peer while its ${syncType} chunks are worked through`, async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        const busy = [];
        const onBusy = (peerKey) => busy.push(peerKey);
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_BUSY, onBusy);
        let busyAtWork = null;
        let progressAtWork = null;
        const [owner, method] = slowStep();
        sinon.stub(owner, method).callsFake(async () => {
          busyAtWork = [...busy];
          progressAtWork = [...progress];
          return true;
        });

        await dispatch({ data: { type: wireType, messages, done: false } }, PEER_SOCKET);
        appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_BUSY, onBusy);

        expect(busyAtWork, 'the clock ran while this node did the work').to.deep.equal([PEER]);
        expect(progressAtWork, 'the clock restarted before the work ended').to.deep.equal([]);
        expect(progress, 'the clock never restarted').to.deep.equal([PEER]);
      });
    });
  });

  describe('recordOwnAddressMove tests', () => {
    const OLD = '72.89.45.236:16137';
    const NEW = '108.6.236.4:16137';
    let storeEvent;
    let storeMove;

    beforeEach(() => {
      storeEvent = sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      storeMove = sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('stores its own move as the signed ipchanged event its peers store, and carries its rows to the new address', async () => {
      sinon.stub(fluxCommunicationMessagesSender, 'serialiseAndSignFluxBroadcast').callsFake(async (data) => JSON.stringify({
        version: 1, timestamp: 1791698455000, pubKey: '04own', signature: 'sig', data,
      }));

      await fluxCommunication.recordOwnAddressMove(OLD, NEW, 1791698450000);

      sinon.assert.calledOnce(storeEvent);
      const [type, { message, envelope }] = storeEvent.firstCall.args;
      expect(type).to.equal(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED);
      expect(message).to.deep.equal({
        type: 'fluxipchanged', version: 1, oldIP: OLD, newIP: NEW, broadcastedAt: 1791698450000,
      });
      expect(envelope).to.deep.equal({
        version: 1, timestamp: 1791698455000, pubKey: '04own', signature: 'sig',
      });
      sinon.assert.calledOnceWithExactly(storeMove, message);
    });

    describe('handleOwnAddressMove', () => {
      const AT = 1791698450000;
      let drop;

      beforeEach(() => {
        sinon.stub(fluxCommunicationMessagesSender, 'serialiseAndSignFluxBroadcast').callsFake(async (data) => JSON.stringify({
          version: 1, timestamp: AT, pubKey: '04own', signature: 'sig', data,
        }));
        drop = sinon.stub(peerManager, 'dropAllConnections').returns(0);
        stubOwnListing();
      });

      afterEach(async () => {
        // the move is too old to be applied, so the next connection drops it: nothing is left pending
        sinon.stub(peerManager, 'get').returns({ send: () => true });
        peerManager.emit('peerConnected', '10.0.0.1:16127', 1);
        await new Promise((resolve) => { setImmediate(resolve); });
        await new Promise((resolve) => { setImmediate(resolve); });
      });

      it('records and announces a move it has not recorded', async () => {
        sinon.stub(registryManager, 'addressMovesFrom').resolves(new Map());

        await fluxCommunication.handleOwnAddressMove(OLD, NEW, AT);

        sinon.assert.calledOnce(storeEvent);
        sinon.assert.calledOnce(drop);
      });

      it('records a move as its address switches once, at the time it is given, which carries the rows reported before it', async () => {
        sinon.stub(registryManager, 'addressMovesFrom').resolves(new Map());

        await fluxCommunication.recordOwnAddressMoveAtSwitch(OLD, NEW, AT);

        sinon.assert.calledOnce(storeEvent);
        sinon.assert.calledOnceWithExactly(storeMove, {
          type: 'fluxipchanged', version: 1, oldIP: OLD, newIP: NEW, broadcastedAt: AT,
        });
        sinon.assert.notCalled(drop);
      });

      it('records nothing again when the switch is repeated for a move it recorded', async () => {
        sinon.stub(registryManager, 'addressMovesFrom').resolves(new Map([[OLD, { to: NEW, at: AT, signer: '04own' }]]));

        await fluxCommunication.recordOwnAddressMoveAtSwitch(OLD, NEW, AT);

        sinon.assert.notCalled(storeEvent);
        sinon.assert.notCalled(storeMove);
      });

      it('announces a move recorded as its address switched, recording it no second time', async () => {
        const movesFrom = sinon.stub(registryManager, 'addressMovesFrom').resolves(new Map());
        await fluxCommunication.recordOwnAddressMoveAtSwitch(OLD, NEW, AT);
        movesFrom.resolves(new Map([[OLD, { to: NEW, at: AT, signer: '04own' }]]));

        await fluxCommunication.handleOwnAddressMove(OLD, NEW, AT);

        sinon.assert.calledOnce(storeEvent);
        sinon.assert.calledOnce(drop);
      });

      it('leaves a move an earlier process recorded as it is: no second record, no connections dropped again', async () => {
        sinon.stub(registryManager, 'addressMovesFrom').resolves(new Map([[OLD, { to: NEW, at: AT, signer: '04own' }]]));

        await fluxCommunication.handleOwnAddressMove(OLD, NEW, AT);

        sinon.assert.notCalled(storeEvent);
        sinon.assert.notCalled(storeMove);
        sinon.assert.notCalled(drop);
      });
    });

    it('records nothing when this node cannot sign as itself', async () => {
      sinon.stub(fluxCommunicationMessagesSender, 'serialiseAndSignFluxBroadcast').resolves(null);

      await fluxCommunication.recordOwnAddressMove(OLD, NEW, Date.now());

      sinon.assert.notCalled(storeEvent);
      sinon.assert.notCalled(storeMove);
    });
  });

  describe('handleIPChangedMessage tests', () => {
    const message = {
      version: 1,
      timestamp: Date.now(),
      pubKey: '04peer',
      signature: 'sig',
      data: {
        type: 'fluxipchanged', version: 1, oldIP: '72.89.45.236:16137', newIP: '108.6.236.4:16137', broadcastedAt: Date.now(),
      },
    };
    let relayed;

    beforeEach(() => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
      relayed = sinon.stub(peerManager, 'broadcastHash');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('passes on a move it applied', async () => {
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);

      await fluxCommunication.handleIPChangedMessage(message, '10.0.0.9', '16127');

      sinon.assert.calledOnce(relayed);
    });

    it('takes a move it applied for the links refused at the new address', async () => {
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);
      const taken = sinon.stub(arcaneLink, 'noteMoveTaken').resolves();

      await fluxCommunication.handleIPChangedMessage(message, '10.0.0.9', '16127');

      sinon.assert.calledOnceWithExactly(taken, message.data.newIP, message.pubKey, message.data.broadcastedAt + messageStore.IP_CHANGED_VALIDITY_MS);
    });

    it('does not pass on a move it refused', async () => {
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(new Error('Invalid Flux IP Changed message for storing version 2 not supported'));
      const taken = sinon.stub(arcaneLink, 'noteMoveTaken').resolves();

      await fluxCommunication.handleIPChangedMessage(message, '10.0.0.9', '16127');

      sinon.assert.notCalled(relayed);
      sinon.assert.notCalled(taken);
    });
  });

  describe('handleSessionRevocationsSyncResponse', () => {
    const PEER_SOCKET = { key: '10.0.0.7:16127', connectionId: 3 };
    const answer = (messages, done = true) => ({ data: { type: 'fluxsessionrevocationssync', messages, done } });
    let completions;
    let writeFailures;
    const onComplete = (stream, peerKey) => completions.push({ stream, peerKey });
    const onWriteFailed = (stream, peerKey) => writeFailures.push({ stream, peerKey });

    beforeEach(() => {
      completions = [];
      writeFailures = [];
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
    });

    afterEach(() => {
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
      sinon.restore();
    });

    it('records each line it is sent, as a gossiped revocation is recorded, and counts the answer', async () => {
      const record = sinon.stub(sessionRevocations, 'recordRevocation').resolves({ outcome: 'recorded' });

      await fluxCommunication.handleSessionRevocationsSyncResponse(answer([{ line: 'a', sig: 'A' }, { line: 'b', sig: 'B' }]), PEER_SOCKET);

      expect(record.getCalls().map((call) => call.args)).to.deep.equal([[{ line: 'a', sig: 'A' }, { via: 'sync' }], [{ line: 'b', sig: 'B' }, { via: 'sync' }]]);
      expect(completions).to.deep.equal([{ stream: 'sessionrevocations', peerKey: PEER_SOCKET.key }]);
    });

    it('takes the rest of an answer past a line that does not verify', async () => {
      const record = sinon.stub(sessionRevocations, 'recordRevocation');
      record.onFirstCall().resolves({ outcome: 'refused', message: 'not signed by its Flux ID' });
      record.onSecondCall().resolves({ outcome: 'recorded' });

      await fluxCommunication.handleSessionRevocationsSyncResponse(answer([{ line: 'a', sig: 'X' }, { line: 'b', sig: 'B' }]), PEER_SOCKET);

      sinon.assert.calledTwice(record);
      expect(completions).to.have.lengthOf(1);
    });

    it('ends the request for the session log when a line could not be recorded', async () => {
      sinon.stub(sessionRevocations, 'recordRevocation').rejects(new Error('operation exceeded time limit'));

      await fluxCommunication.handleSessionRevocationsSyncResponse(answer([{ line: 'a', sig: 'A' }]), PEER_SOCKET);

      expect(writeFailures).to.deep.equal([{ stream: 'sessionrevocations', peerKey: PEER_SOCKET.key }]);
      expect(completions).to.deep.equal([]);
    });
  });

  describe('a peer\'s request for the app instructions', () => {
    const request = () => ({
      type: 0x25, sinceTimestamp: 7, requestTimestamp: Date.now(), pubkey: '04peer', signature: 'sig',
    });
    let respond;

    beforeEach(() => {
      respond = sinon.stub(fluxCommunicationMessagesSender, 'respondWithAppInstructions').resolves();
      sinon.stub(networkStateService, 'getFluxnodesByPubkey').resolves([{ ip: '10.0.0.9' }]);
    });

    afterEach(() => {
      sinon.restore();
    });

    const settle = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });

    it('is answered from the time asked, once the request is signed by a node, and once per window', async () => {
      sinon.stub(verificationHelper, 'verifyMessage').returns(true);
      const peer = { key: '10.0.0.9:16127' };

      peerManager.hashHandlers.handleAppInstructionsRequest(peer, request());
      peerManager.hashHandlers.handleAppInstructionsRequest(peer, request());
      await settle();

      sinon.assert.calledOnceWithExactly(respond, peer, 7);
    });

    it('is not answered when its signature does not verify', async () => {
      sinon.stub(verificationHelper, 'verifyMessage').returns(false);

      peerManager.hashHandlers.handleAppInstructionsRequest({ key: '10.0.0.9:16127' }, request());
      await settle();

      sinon.assert.notCalled(respond);
    });
  });

  describe('handleAppInstructionsSyncResponse', () => {
    const PEER_SOCKET = { key: '10.0.0.7:16127', connectionId: 3 };
    const answer = (messages, done = true) => ({ data: { type: 'fluxappinstructionssync', messages, done } });
    let completions;
    let refusals;
    let writeFailures;
    const onComplete = (stream, peerKey) => completions.push({ stream, peerKey });
    const onRefused = (stream, peerKey) => refusals.push({ stream, peerKey });
    const onWriteFailed = (stream, peerKey) => writeFailures.push({ stream, peerKey });

    beforeEach(() => {
      completions = [];
      refusals = [];
      writeFailures = [];
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, onRefused);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
    });

    afterEach(() => {
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, onRefused);
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
      sinon.restore();
    });

    it('records each instruction it is sent, as a gossiped one is recorded, and counts the answer', async () => {
      const record = sinon.stub(appInstructions, 'recordInstruction').resolves({ outcome: 'recorded' });
      const delegated = {
        line: 'b', sig: 'B', delegation: 'd', 'delegation-sig': 'D',
      };

      await fluxCommunication.handleAppInstructionsSyncResponse(answer([{ line: 'a', sig: 'A' }, delegated]), PEER_SOCKET);

      expect(record.getCalls().map((call) => call.args[0])).to.deep.equal([{ line: 'a', sig: 'A' }, delegated]);
      expect(completions).to.deep.equal([{ stream: 'appinstructions', peerKey: PEER_SOCKET.key }]);
    });

    it('takes the rest of an answer past an instruction that is not recorded', async () => {
      const record = sinon.stub(appInstructions, 'recordInstruction');
      record.onFirstCall().resolves({ outcome: 'refused', message: 'not signed by its Flux ID' });
      record.onSecondCall().resolves({ outcome: 'unready', message: 'This node does not yet hold every session revocation' });
      record.onThirdCall().resolves({ outcome: 'held' });

      await fluxCommunication.handleAppInstructionsSyncResponse(answer([{ line: 'a' }, { line: 'b' }, { line: 'c' }]), PEER_SOCKET);

      sinon.assert.calledThrice(record);
      expect(completions).to.have.lengthOf(1);
    });

    it('counts nothing until the answer is done', async () => {
      sinon.stub(appInstructions, 'recordInstruction').resolves({ outcome: 'recorded' });

      await fluxCommunication.handleAppInstructionsSyncResponse(answer([{ line: 'a', sig: 'A' }], false), PEER_SOCKET);

      expect(completions).to.deep.equal([]);
    });

    it('reports a refusal as an answer and records nothing', async () => {
      const record = sinon.stub(appInstructions, 'recordInstruction');

      await fluxCommunication.handleAppInstructionsSyncResponse({ data: { type: 'fluxappinstructionssync', messages: [], done: true, refused: true } }, PEER_SOCKET);

      expect(refusals).to.deep.equal([{ stream: 'appinstructions', peerKey: PEER_SOCKET.key }]);
      expect(completions).to.deep.equal([]);
      sinon.assert.notCalled(record);
    });

    it('ignores an answer this node is not waiting for', async () => {
      peerManager.isSyncResponseWanted.returns(false);
      const record = sinon.stub(appInstructions, 'recordInstruction');

      await fluxCommunication.handleAppInstructionsSyncResponse(answer([{ line: 'a', sig: 'A' }]), PEER_SOCKET);

      sinon.assert.notCalled(record);
      expect(completions).to.deep.equal([]);
    });

    it('ends the request for the instructions when one could not be recorded', async () => {
      sinon.stub(appInstructions, 'recordInstruction').rejects(new Error('operation exceeded time limit'));

      await fluxCommunication.handleAppInstructionsSyncResponse(answer([{ line: 'a', sig: 'A' }]), PEER_SOCKET);

      expect(writeFailures).to.deep.equal([{ stream: 'appinstructions', peerKey: PEER_SOCKET.key }]);
      expect(completions).to.deep.equal([]);
    });
  });

  describe('handleSessionRevocation', () => {
    const message = {
      version: 1,
      timestamp: Date.now(),
      pubKey: '04peer',
      signature: 'sig',
      data: {
        type: 'fluxsessionrevoke', version: 1, line: 'flux-session-revoke v1 network=mainnet fluxid=F before=1', sig: 'walletsig', broadcastedAt: Date.now(),
      },
    };
    let relayed;

    beforeEach(() => {
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
      relayed = sinon.stub(peerManager, 'broadcastHash');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('records the line and its signature, and passes on a revocation new to this node', async () => {
      const record = sinon.stub(sessionRevocations, 'recordRevocation').resolves({ outcome: 'recorded' });

      await fluxCommunication.handleSessionRevocation(message, '10.0.0.9', '16127');

      sinon.assert.calledOnceWithExactly(record, { line: message.data.line, sig: message.data.sig }, { via: 'gossip' });
      sinon.assert.calledOnce(relayed);
    });

    it('does not pass on a revocation it already holds, or one it refused', async () => {
      const record = sinon.stub(sessionRevocations, 'recordRevocation').resolves({ outcome: 'held' });
      await fluxCommunication.handleSessionRevocation(message, '10.0.0.9', '16127');
      record.resolves({ outcome: 'refused', message: 'not signed by its Flux ID' });
      await fluxCommunication.handleSessionRevocation(message, '10.0.0.9', '16127');

      sinon.assert.calledTwice(record);
      sinon.assert.notCalled(relayed);
    });

    it('does not pass on a revocation whose broadcast is outside the relay window', async () => {
      sinon.stub(sessionRevocations, 'recordRevocation').resolves({ outcome: 'recorded' });
      fluxCommunicationUtils.verifyTimestampInFluxBroadcast.returns(false);

      await fluxCommunication.handleSessionRevocation(message, '10.0.0.9', '16127');

      sinon.assert.notCalled(relayed);
    });
  });

  describe('handleAppInstruction', () => {
    const message = {
      version: 1,
      timestamp: Date.now(),
      pubKey: '04peer',
      signature: 'sig',
      data: {
        type: 'fluxappinstruction', version: 1, line: 'flux-app-instruction v1 ...', sig: 'walletsig', broadcastedAt: Date.now(),
      },
    };
    let relayed;

    beforeEach(() => {
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
      relayed = sinon.stub(peerManager, 'broadcastHash');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('records what the message carries, and passes on an instruction new to this node', async () => {
      const record = sinon.stub(appInstructions, 'recordInstruction').resolves({ outcome: 'recorded' });

      await fluxCommunication.handleAppInstruction(message, '10.0.0.9', '16127');

      sinon.assert.calledOnceWithExactly(record, message.data);
      sinon.assert.calledOnce(relayed);
    });

    it('does not pass on an instruction it already holds, refused, or cannot decide yet', async () => {
      const record = sinon.stub(appInstructions, 'recordInstruction').resolves({ outcome: 'held' });
      await fluxCommunication.handleAppInstruction(message, '10.0.0.9', '16127');
      record.resolves({ outcome: 'refused', message: 'not signed by its Flux ID' });
      await fluxCommunication.handleAppInstruction(message, '10.0.0.9', '16127');
      record.resolves({ outcome: 'unready', message: 'This network does not accept app instructions yet' });
      await fluxCommunication.handleAppInstruction(message, '10.0.0.9', '16127');

      sinon.assert.calledThrice(record);
      sinon.assert.notCalled(relayed);
    });

    it('does not pass on an instruction whose broadcast is outside the relay window', async () => {
      sinon.stub(appInstructions, 'recordInstruction').resolves({ outcome: 'recorded' });
      fluxCommunicationUtils.verifyTimestampInFluxBroadcast.returns(false);

      await fluxCommunication.handleAppInstruction(message, '10.0.0.9', '16127');

      sinon.assert.notCalled(relayed);
    });
  });

  describe('handleAppRemovedMessage tests', () => {
    const message = {
      version: 1,
      timestamp: Date.now(),
      pubKey: '04peer',
      signature: 'sig',
      data: {
        type: 'fluxappremoved', version: 1, appName: 'someapp', ip: '72.89.45.236:16137', broadcastedAt: Date.now(),
      },
    };
    let relayed;

    beforeEach(() => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
      relayed = sinon.stub(peerManager, 'broadcastHash');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('passes on a removal it applied', async () => {
      sinon.stub(messageStore, 'storeAppRemovedMessage').resolves(true);

      await fluxCommunication.handleAppRemovedMessage(message, '10.0.0.9', '16127');

      sinon.assert.calledOnce(relayed);
    });

    it('does not pass on a removal it refused', async () => {
      sinon.stub(messageStore, 'storeAppRemovedMessage').resolves(new Error('Invalid Flux App Removed message appName cannot be empty'));

      await fluxCommunication.handleAppRemovedMessage(message, '10.0.0.9', '16127');

      sinon.assert.notCalled(relayed);
    });
  });

  describe('announcing this node\'s own move', () => {
    const OLD = '72.89.45.236:16137';
    const NEW = '108.6.236.4:16137';
    const COLLATERAL = `COutPoint(${'ab'.repeat(32)}, 0)`;
    let drop;
    let peers;
    let clock;
    let listing;

    // A peer that has just connected, and what it was sent.
    const connect = async (key) => {
      peers[key] = { send: sinon.stub().returns(true) };
      peerManager.emit('peerConnected', key, 1);
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
      return peers[key].send.getCalls().map((call) => JSON.parse(call.args[0]).data)
        .filter((data) => data.type === 'fluxipchanged')
        .map(({ oldIP: oldIp, newIP: newIp }) => `${oldIp}>${newIp}`);
    };
    // As many peers as the node must hold outgoing connections, each new to it.
    const ENOUGH = config.fluxapps.minOutgoing;
    const connectPeers = async (count) => {
      const sent = [];
      for (let i = 1; i <= count; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        sent.push(...await connect(`10.1.0.${i}:16127`));
      }
      return sent;
    };
    const sentData = (key) => JSON.parse(peers[key].send.firstCall.args[0]).data;

    beforeEach(() => {
      peers = {};
      clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      sinon.stub(fluxCommunicationMessagesSender, 'serialiseAndSignFluxBroadcast').callsFake(async (data) => JSON.stringify({
        version: 1, timestamp: Date.now(), pubKey: '04own', signature: 'sig', data,
      }));
      drop = sinon.stub(peerManager, 'dropAllConnections').returns(0);
      sinon.stub(peerManager, 'get').callsFake((key) => peers[key]);
      sinon.stub(registryManager, 'addressMovesTo').resolves(new Map());
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(NEW);
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves('04own');
      // eslint-disable-next-line global-require
      sinon.stub(require('../../ZelBack/src/services/utils/ownCollateral'), 'get').returns('tx-own:0');
      daemonNodeKey.take({ collateral: COLLATERAL });
      listing = stubOwnListing();
      listing.listAt(OLD);
    });

    afterEach(async () => {
      // a move left pending by a test is dropped at the next connection once it is too old
      clock.tick(messageStore.IP_CHANGED_VALIDITY_MS);
      await connect('10.255.0.1:16127');
      daemonNodeKey.forget();
      peerManager.listeners('peerConnected').forEach((listener) => {
        if (listener.name === 'sendOwnMovesTo') peerManager.off('peerConnected', listener);
      });
      sinon.restore();
    });

    const listedThere = async (address = NEW) => {
      listing.listAt(address);
      await listing.listUpdated();
    };
    const listening = () => peerManager.listeners('peerConnected').some((listener) => listener.name === 'sendOwnMovesTo');

    it('drops every connection at once and sends the move to each peer as it connects', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());

      sinon.assert.calledOnce(drop);
      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      expect(await connect('10.0.0.2:16127')).to.deep.equal([`${OLD}>${NEW}`]);
    });

    it('goes on sending the move while the chain lists the node where it was, whoever has relayed it', async () => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(false);
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      await connect('10.0.0.1:16127');
      await connectPeers(ENOUGH);
      await fluxCommunication.handleIPChangedMessage({
        version: 1, timestamp: Date.now(), pubKey: '04own', signature: 'sig', data: sentData('10.0.0.1:16127'),
      }, '10.0.0.9', '16127');

      await listing.listUpdated();

      expect(await connect('10.0.0.2:16127')).to.deep.equal([`${OLD}>${NEW}`]);
    });

    it('stops once its fluxd lists the node at the new address and enough peers have been sent the move, and stops listening', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      expect(await connectPeers(ENOUGH)).to.have.lengthOf(ENOUGH);

      await listedThere();

      expect(await connect('10.0.0.2:16127')).to.deep.equal([]);
      expect(listening()).to.equal(false);
    });

    it('goes on with a move the chain lists until enough peers have been sent it', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      await listedThere();

      expect(await connectPeers(ENOUGH - 1)).to.have.lengthOf(ENOUGH - 1);
      await listedThere();
      expect(listening(), 'one peer short').to.equal(true);
      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      expect(await connect('10.0.0.2:16127'), 'listed, and sent to enough').to.deep.equal([]);
      expect(listening()).to.equal(false);
    });

    it('counts a peer that connects again once', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      await listedThere();
      for (let i = 0; i < ENOUGH; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      }

      expect(await connectPeers(ENOUGH)).to.have.lengthOf(ENOUGH - 1);
      expect(listening()).to.equal(false);
    });

    it('does not count a peer the move could not be sent to', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      await listedThere();
      await connectPeers(ENOUGH - 1);
      peers['10.0.0.1:16127'] = { send: sinon.stub().returns(false) };
      peerManager.emit('peerConnected', '10.0.0.1:16127', 1);
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(await connect('10.0.0.2:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      expect(listening()).to.equal(false);
    });

    it('counts the peers of a move that replaces another from none', async () => {
      const first = Date.now();
      fluxCommunication.announceOwnAddressMove(OLD, NEW, first);
      await connectPeers(ENOUGH);

      fluxCommunication.announceOwnAddressMove(NEW, OLD, first + 1000);
      await listedThere(OLD);

      expect(await connectPeers(ENOUGH + 1)).to.deep.equal(Array(ENOUGH).fill(`${NEW}>${OLD}`));
    });

    it('signs the move afresh once half the relay window has passed, keeping the time it was made', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      await connect('10.0.0.1:16127');
      clock.tick(121 * 1000);
      await connect('10.0.0.2:16127');

      const envelope = (key) => JSON.parse(peers[key].send.firstCall.args[0]);
      expect(envelope('10.0.0.2:16127').timestamp).to.be.above(envelope('10.0.0.1:16127').timestamp);
      expect(sentData('10.0.0.2:16127')).to.deep.equal(sentData('10.0.0.1:16127'));
    });

    it('stops sending a move once it is too old to be applied', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      clock.tick(messageStore.IP_CHANGED_VALIDITY_MS);

      expect(await connect('10.0.0.2:16127')).to.deep.equal([]);
      expect(listening()).to.equal(false);
    });

    it('sends only its latest move: a move replaced by a later one is never sent again', async () => {
      const first = Date.now();
      fluxCommunication.announceOwnAddressMove('10.0.0.1:16127', '10.0.0.2:16127', first);
      expect(await connect('10.9.0.1:16127')).to.deep.equal(['10.0.0.1:16127>10.0.0.2:16127']);
      clock.tick(1000);

      fluxCommunication.announceOwnAddressMove('10.0.0.2:16127', '10.0.0.1:16127', Date.now());

      expect(await connect('10.9.0.2:16127')).to.deep.equal(['10.0.0.2:16127>10.0.0.1:16127']);
      await connectPeers(ENOUGH);
      await listedThere('10.0.0.2:16127');
      expect(await connect('10.9.0.3:16127'), 'listed where the replaced move went').to.deep.equal(['10.0.0.2:16127>10.0.0.1:16127']);
    });

    it('keeps the later of two moves when an earlier one is told after it', async () => {
      const later = Date.now();
      fluxCommunication.announceOwnAddressMove(OLD, NEW, later);
      fluxCommunication.announceOwnAddressMove('10.0.0.1:16127', OLD, later - 60000);

      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
    });

    it('sends a port-only move like any other', async () => {
      fluxCommunication.announceOwnAddressMove('198.51.100.40:16127', '198.51.100.40:16157', Date.now());

      expect(await connect('10.0.0.1:16127')).to.deep.equal(['198.51.100.40:16127>198.51.100.40:16157']);
    });

    it('at startup, sends the latest move it signed to the address it holds now, as it was made, and no other', async () => {
      const at = Date.now() - 60000;
      registryManager.addressMovesTo.withArgs(NEW).resolves(new Map([
        [OLD, { to: NEW, at, signer: '04own' }],
        ['72.89.45.238:16137', { to: NEW, at: at - 30000, signer: '04own' }],
        ['72.89.45.237:16137', { to: NEW, at: at + 1000, signer: '04previous' }],
      ]));

      fluxCommunication.announceRecordedOwnMovesWhenConnected();

      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      expect(sentData('10.0.0.1:16127').broadcastedAt).to.equal(at);
    });

    it('at startup, sends a move the chain lists already to enough peers, and no more', async () => {
      registryManager.addressMovesTo.withArgs(NEW).resolves(new Map([[OLD, { to: NEW, at: Date.now() - 60000, signer: '04own' }]]));
      listing.listAt(NEW);

      fluxCommunication.announceRecordedOwnMovesWhenConnected();

      expect(await connectPeers(ENOUGH + 1)).to.deep.equal(Array(ENOUGH).fill(`${OLD}>${NEW}`));
      expect(listening()).to.equal(false);
    });

    it('at startup, sends a move that is both recorded and pending once', async () => {
      const at = Date.now() - 60000;
      registryManager.addressMovesTo.withArgs(NEW).resolves(new Map([[OLD, { to: NEW, at, signer: '04own' }]]));

      fluxCommunication.announceRecordedOwnMovesWhenConnected();
      fluxCommunication.announceOwnAddressMove(OLD, NEW, at);

      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
    });

    it('at startup, sends a recorded move this node signed in version 2, under its collateral', async () => {
      registryManager.addressMovesTo.withArgs(NEW).resolves(new Map([[OLD, { to: NEW, at: Date.now() - 60000, signer: 'tx-own:0' }]]));

      fluxCommunication.announceRecordedOwnMovesWhenConnected();

      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
    });

    it('at startup, reads the recorded moves again on the next connection when the read fails', async () => {
      registryManager.addressMovesTo.withArgs(NEW).onFirstCall().rejects(new Error('connection timed out'));
      registryManager.addressMovesTo.withArgs(NEW).onSecondCall().resolves(new Map([[OLD, { to: NEW, at: Date.now() - 60000, signer: '04own' }]]));

      fluxCommunication.announceRecordedOwnMovesWhenConnected();
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
    });

    it('at startup, reads nothing until fluxd\'s status says where the node key is', async () => {
      daemonNodeKey.forget();
      registryManager.addressMovesTo.withArgs(NEW).resolves(new Map([[OLD, { to: NEW, at: Date.now() - 60000, signer: '04own' }]]));

      fluxCommunication.announceRecordedOwnMovesWhenConnected();
      expect(await connect('10.0.0.1:16127')).to.deep.equal([]);
      sinon.assert.notCalled(registryManager.addressMovesTo);

      daemonNodeKey.take({ collateral: COLLATERAL });
      expect(await connect('10.0.0.2:16127')).to.deep.equal([`${OLD}>${NEW}`]);
    });

    it('at startup, reads the recorded moves again once fluxd can sign with the node key', async () => {
      daemonNodeKey.forget();
      fluxNetworkHelper.getFluxNodePublicKey.resolves(null);
      registryManager.addressMovesTo.withArgs(NEW).resolves(new Map([[OLD, { to: NEW, at: Date.now() - 60000, signer: '04own' }]]));
      daemonNodeKey.take({ collateral: COLLATERAL, identity_state: 'KeyStoreUnavailable' });

      fluxCommunication.announceRecordedOwnMovesWhenConnected();
      expect(await connect('10.0.0.1:16127')).to.deep.equal([]);

      fluxNetworkHelper.getFluxNodePublicKey.resolves('04own');
      daemonNodeKey.take({ collateral: COLLATERAL, identity_state: 'Signing', node_pubkey: '04own' });
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(await connect('10.0.0.2:16127')).to.deep.equal([`${OLD}>${NEW}`]);
    });

    it('at startup with nothing recorded, stops listening after the first connection', async () => {
      fluxCommunication.announceRecordedOwnMovesWhenConnected();

      expect(await connect('10.0.0.1:16127')).to.deep.equal([]);
      expect(listening()).to.equal(false);
    });
  });

  describe('fetching an announced message', () => {
    const peerOf = (ip) => ({
      key: `${ip}:16127`,
      ip,
      port: '16127',
      direction: 'outgoing',
      closeCodes: { badOrigin: 4001 },
      badMessageTimestamps: [],
      fetchRecord: {
        startedAt: Date.now(), misses: 0, served: 0,
      },
      msgMap: new Map([['newHash', 0], ['requestHash', 0]]),
      close: sinon.stub(),
      sendNak: () => {},
      send: sinon.stub(),
    });
    const data = () => ({
      type: 'fluxipchanged', version: 1, oldIP: '1.1.1.1', newIP: '2.2.2.2', broadcastedAt: Date.now(),
    });
    const envelope = (payload) => ({
      version: 1, pubKey: '0400', timestamp: Date.now(), signature: 'sig', data: payload,
    });
    const settled = async () => {
      for (let i = 0; i < 6; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    };
    let request;
    let verify;
    let broadcast;
    const announce = async (hash, peer) => {
      await peerManager.messageDispatcher({ messageHashPresent: hash }, peer);
      await settled();
    };

    beforeEach(() => {
      cacheManager.announcementSeen.clear();
      cacheManager.announcementPeers.clear();
      cacheManager.announcementStore.clear();
      announcementFetch.reset();
      request = sinon.stub(peerManager, 'sendHashRequest');
      broadcast = sinon.stub(peerManager, 'broadcastHash');
      verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').resolves(fluxCommunicationUtils.VerifyResult.OK);
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);
    });

    afterEach(() => {
      announcementFetch.reset();
      sinon.restore();
    });

    describe('a request for a message this node announced', () => {
      const stored = () => {
        const message = envelope(data());
        const hash = objectHash(message.data);
        cacheManager.announcementStore.set(hash, message);
        return hash;
      };

      it('is answered on the connection that asked, in binary', async () => {
        const asking = peerOf('3.3.3.3');
        peerManager.hashHandlers.handleHashRequest(asking, stored());
        await waitFor(() => asking.send.called, 2000);

        sinon.assert.calledOnce(asking.send);
      });

      it('is answered on the connection that asked, in JSON', async () => {
        const asking = peerOf('3.3.3.3');
        await peerManager.messageDispatcher({ requestMessageHash: stored() }, asking);
        await waitFor(() => asking.send.called, 2000);

        sinon.assert.calledOnce(asking.send);
      });
    });

    it('asks one announcer, however many announce', async () => {
      const hash = objectHash(data());
      await announce(hash, peerOf('1.1.1.1'));
      await announce(hash, peerOf('2.2.2.2'));

      expect(request.getCalls().map((c) => c.args[0])).to.deep.equal(['1.1.1.1:16127']);
    });

    it('asks the next announcer at once when a copy does not verify, and counts it against its sender', async () => {
      const payload = data();
      const hash = objectHash(payload);
      const first = peerOf('1.1.1.1');
      await announce(hash, first);
      await announce(hash, peerOf('2.2.2.2'));
      verify.resolves(fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE);

      await peerManager.messageDispatcher(envelope(payload), first);
      await settled();

      expect(request.getCalls().map((c) => c.args[0])).to.deep.equal(['1.1.1.1:16127', '2.2.2.2:16127']);
      expect(first.badMessageTimestamps).to.have.length(1);
    });

    it('asks the next announcer at once when a copy is misdated, and counts nothing against its sender', async () => {
      const payload = data();
      const hash = objectHash(payload);
      const first = peerOf('1.1.1.1');
      await announce(hash, first);
      await announce(hash, peerOf('2.2.2.2'));
      verify.resolves(fluxCommunicationUtils.VerifyResult.MISDATED);

      await peerManager.messageDispatcher(envelope(payload), first);
      await settled();

      expect(request.getCalls().map((c) => c.args[0])).to.deep.equal(['1.1.1.1:16127', '2.2.2.2:16127']);
      expect(first.badMessageTimestamps).to.have.length(0);
    });

    it('asks the sender of a copy that arrived while a forged one was being verified, and handles what it sends', async () => {
      const payload = data();
      let fail;
      verify.onFirstCall().returns(new Promise((resolve) => { fail = resolve; }));
      verify.onSecondCall().resolves(fluxCommunicationUtils.VerifyResult.OK);
      const forged = envelope(payload);
      const forger = peerOf('1.1.1.1');
      const genuine = peerOf('2.2.2.2');
      const stored = messageStore.storeIPChangedMessage;

      const first = peerManager.messageDispatcher(forged, forger);
      await settled();
      const copy = envelope(payload);
      await peerManager.messageDispatcher(copy, genuine);
      fail(fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE);
      await first;
      await settled();

      sinon.assert.calledOnce(verify);
      sinon.assert.calledOnceWithExactly(request, genuine.key, objectHash(payload));

      await peerManager.messageDispatcher(copy, genuine);
      await settled();

      sinon.assert.calledTwice(verify);
      sinon.assert.calledOnce(stored);
      expect(cacheManager.announcementSeen.has(objectHash(payload))).to.equal(true);
    });

    it('keeps the path a message arrived with, for the operator to read', async () => {
      const payload = data();
      const message = envelope(payload);
      const hop = [5, `${'A'.repeat(87)}=`];
      await peerManager.messageDispatcher({ ...message, networkPath: [hop] }, peerOf('1.1.1.1'));
      await settled();
      const res = { json: sinon.stub() };

      await fluxCommunication.getNetworkPaths({ headers: {} }, res);
      const kept = res.json.firstCall.args[0].data.filter((p) => p.hash === objectHash(payload));
      expect(kept).to.have.length(1);
      expect(kept[0].verified).to.equal(false);
    });

    it('does not announce a message back to the peers that announced it', async () => {
      const payload = data();
      const hash = objectHash(payload);
      const first = peerOf('1.1.1.1');
      await announce(hash, first);
      await announce(hash, peerOf('2.2.2.2'));

      await peerManager.messageDispatcher(envelope(payload), first);
      await settled();

      sinon.assert.calledOnce(broadcast);
      expect([...broadcast.firstCall.args[2]]).to.deep.equal(['1.1.1.1:16127', '2.2.2.2:16127']);
    });

    it('disconnects a peer at hashFetchMissesToDisconnect misses inside the window, not before', () => {
      const peer = peerOf('1.1.1.1');
      for (let i = 1; i < config.fluxapps.hashFetchMissesToDisconnect; i += 1) fluxCommunication.noteFetchMiss(peer);
      sinon.assert.notCalled(peer.close);

      fluxCommunication.noteFetchMiss(peer);
      sinon.assert.calledOnce(peer.close);
    });

    it('keeps a peer that serves at least one in hashFetchMissesPerServed, and cuts one that does not', () => {
      const { hashFetchMissesToDisconnect, hashFetchMissesPerServed } = config.fluxapps;
      const served = hashFetchMissesToDisconnect;
      const peer = peerOf('1.1.1.1');
      peer.fetchRecord.served = served;
      for (let i = 0; i < served * hashFetchMissesPerServed; i += 1) fluxCommunication.noteFetchMiss(peer);
      sinon.assert.notCalled(peer.close);

      fluxCommunication.noteFetchMiss(peer);
      sinon.assert.calledOnce(peer.close);
    });

    it('starts a new record once the window has passed', () => {
      const peer = peerOf('1.1.1.1');
      peer.fetchRecord = {
        startedAt: Date.now() - config.fluxapps.hashFetchMissWindowMs, misses: config.fluxapps.hashFetchMissesToDisconnect, served: 0,
      };
      fluxCommunication.noteFetchMiss(peer);

      sinon.assert.notCalled(peer.close);
      expect(peer.fetchRecord.misses).to.equal(1);
    });

    it('serves a requested message with its path, signed by this node when it can sign', async () => {
      const message = envelope(data());
      const hash = objectHash(message.data);
      cacheManager.announcementStore.set(hash, message);
      const peer = peerOf('1.1.1.1');
      sinon.stub(peerManager, 'get').returns(peer);
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves('0400');
      sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves('KyDMNQdx4TY26VcAcR3ezEkVGN9Dvg6v6ioMdmeAQC4M6Rbg4pZv');

      await peerManager.messageDispatcher({ requestMessageHash: hash }, peer);
      await settled();

      const sent = JSON.parse(peer.send.firstCall.args[0]);
      expect(sent.data).to.deep.equal(message.data);
      expect(sent.networkPath).to.have.length(1);
    });
  });

  describe('a link handshake frame', () => {
    const peerOf = () => ({
      key: '1.1.1.1:16127',
      direction: 'outgoing',
      closeCodes: { badOrigin: 4001 },
      badMessageTimestamps: [],
      close: sinon.stub(),
    });
    const frame = { pubKey: '0400', data: { type: 'fluxlinknonce' } };
    const { VerifyResult } = fluxCommunicationUtils;
    let verify;
    let window;

    beforeEach(() => {
      verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').resolves(VerifyResult.OK);
      window = sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('verifies when signed by a listed node inside the window', async () => {
      expect(await peerManager.handshakeFrameVerifier(frame, peerOf())).to.equal(true);
    });

    it('does not verify outside the window', async () => {
      window.returns(false);
      expect(await peerManager.handshakeFrameVerifier(frame, peerOf())).to.equal(false);
    });

    it('counts a forged frame against its sender', async () => {
      verify.resolves(VerifyResult.BAD_SIGNATURE);
      const peer = peerOf();
      expect(await peerManager.handshakeFrameVerifier(frame, peer)).to.equal(false);
      expect(peer.badMessageTimestamps).to.have.length(1);
    });

    it('does not count a frame whose key the list does not hold, which can lag the chain', async () => {
      verify.resolves(VerifyResult.NODE_NOT_FOUND);
      const peer = peerOf();
      expect(await peerManager.handshakeFrameVerifier(frame, peer)).to.equal(false);
      expect(peer.badMessageTimestamps).to.have.length(0);
    });
  });
});

describe('verifySyncRequest in version 2', () => {
  // eslint-disable-next-line global-require
  const peerCodec = require('../../ZelBack/src/services/utils/peerCodec');
  // eslint-disable-next-line global-require
  const ownCollateral = require('../../ZelBack/src/services/utils/ownCollateral');
  const OWN = `${'0a'.repeat(32)}:1`;
  const FROM = `${'0b'.repeat(32)}:2`;
  const peer = { key: '10.0.0.9:16127' };
  const request = (to = OWN) => peerCodec.decodeSignedSyncRequest(peerCodec.encodeSignedSyncRequestV2(
    peerCodec.MSG_TYPE.REQUEST_APP_RUNNING,
    0,
    Date.now(),
    { from: FROM, to, cert: Buffer.alloc(69, 1).toString('base64') },
    Buffer.alloc(65, 2).toString('base64'),
  ));

  beforeEach(() => {
    sinon.stub(ownCollateral, 'get').returns(OWN);
  });

  afterEach(() => {
    sinon.restore();
  });

  it('takes a request for this node signed under a certificate of its sender\'s listed node key', async () => {
    const certifiedSigner = sinon.stub(fluxCommunicationUtils, 'certifiedSigner').resolves({ ip: '10.0.0.9:16127' });
    const decoded = request();

    expect(await fluxCommunication.verifySyncRequest(peer, decoded)).to.equal(true);
    expect(certifiedSigner.firstCall.args[1]).to.equal(peerCodec.buildSyncSignatureMessageV2(
      decoded.type, decoded.sinceTimestamp, decoded.requestTimestamp, FROM, OWN,
    ));
  });

  it('refuses a request for another node before any signature work', async () => {
    const certifiedSigner = sinon.stub(fluxCommunicationUtils, 'certifiedSigner').resolves({ ip: '10.0.0.9:16127' });

    expect(await fluxCommunication.verifySyncRequest(peer, request(`${'0c'.repeat(32)}:1`))).to.equal(false);
    expect(certifiedSigner.called).to.equal(false);
  });

  it('refuses every request while this node\'s collateral is unknown', async () => {
    const certifiedSigner = sinon.stub(fluxCommunicationUtils, 'certifiedSigner').resolves({ ip: '10.0.0.9:16127' });
    ownCollateral.get.returns(null);

    expect(await fluxCommunication.verifySyncRequest(peer, request())).to.equal(false);
    expect(certifiedSigner.called).to.equal(false);
  });

  it('refuses a request no listed node\'s certified runtime key signed', async () => {
    sinon.stub(fluxCommunicationUtils, 'certifiedSigner').resolves(null);

    expect(await fluxCommunication.verifySyncRequest(peer, request())).to.equal(false);
  });
});

describe('a version 2 message from a peer', () => {
  // eslint-disable-next-line global-require
  const { peerManager } = require('../../ZelBack/src/services/utils/peerState');
  const peerSocket = () => ({
    direction: 'inbound',
    key: '10.0.0.9:16127',
    ip: '10.0.0.9',
    port: '16127',
    closeCodes: { invalidMsg: 4016 },
    close: sinon.spy(),
    msgMap: new Map(),
  });
  const message = (fields = {}) => ({
    version: 2,
    timestamp: Date.now(),
    from: `${'0b'.repeat(32)}:2`,
    cert: Buffer.alloc(69, 1).toString('base64'),
    signature: Buffer.alloc(65, 2).toString('base64'),
    data: { type: 'fluxpolicyseq', version: 1, seq: 4 },
    ...fields,
  });

  afterEach(() => {
    sinon.restore();
  });

  it('is verified as the broadcast it is, and does not close the connection for carrying no public key', async () => {
    const verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
      .resolves(fluxCommunicationUtils.VerifyResult.NODE_NOT_FOUND);
    const socket = peerSocket();

    await peerManager.messageDispatcher(message(), socket);

    expect(verify.calledOnce).to.equal(true);
    expect(socket.close.called).to.equal(false);
  });

  it('closes the connection when it names no certificate', async () => {
    const verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
      .resolves(fluxCommunicationUtils.VerifyResult.NODE_NOT_FOUND);
    const socket = peerSocket();

    await peerManager.messageDispatcher(message({ cert: undefined }), socket);

    expect(verify.called).to.equal(false);
    expect(socket.close.calledWith(4016)).to.equal(true);
  });

  describe('a node operator announcement', () => {
    const message = {
      version: 1,
      timestamp: 1,
      pubKey: 'k',
      signature: 's',
      data: {
        type: 'fluxnodeoperator', version: 1, socketAddress: '1.2.3.4:16127', operator: null, broadcastedAt: 1,
      },
    };
    const peer = { key: '5.6.7.8:16127' };

    afterEach(() => {
      sinon.restore();
      cacheManager.announcementStore.clear();
    });

    it('is relayed only to the peers that keep node operators, once it is the node\'s latest', async () => {
      sinon.stub(nodeOperators, 'receive').resolves(true);
      const broadcastHash = sinon.stub(peerManager, 'broadcastHash');
      await handlerFor('fluxnodeoperator')(message, peer);
      sinon.assert.calledOnceWithExactly(broadcastHash, objectHash(message.data), peer.key, undefined, 'nodeOperators');
    });

    it('is not relayed when it is not newer than what this node holds', async () => {
      sinon.stub(nodeOperators, 'receive').resolves(false);
      const broadcastHash = sinon.stub(peerManager, 'broadcastHash');
      await handlerFor('fluxnodeoperator')(message, peer);
      sinon.assert.notCalled(broadcastHash);
    });
  });
});
