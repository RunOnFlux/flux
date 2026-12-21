const chai = require('chai');
const config = require('config');
const sinon = require('sinon');
const EventEmitter = require('events');
const WebSocket = require('ws');
const proxyquire = require('proxyquire');

const { expect } = chai;

const {
  FluxPeerSocket, CLOSE_CODES, PEER_SOURCE, DIRECTION, arrivedAuthenticated,
} = require('../../ZelBack/src/services/utils/FluxPeerSocket');
const { FluxPeerManager, peerManager } = require('../../ZelBack/src/services/utils/FluxPeerManager');
const peerCodec = require('../../ZelBack/src/services/utils/peerCodec');
const { AsyncGate } = require('../../ZelBack/src/services/utils/asyncGate');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const log = require('../../ZelBack/src/lib/log');
const messageRoutes = require('../../ZelBack/src/services/utils/messageRoutes');
const { INTENT } = require('../../ZelBack/src/services/utils/messageIntent');
const rateLimit = require('../../ZelBack/src/services/utils/rateLimit');
const { default: cacheManager } = require('../../ZelBack/src/services/utils/cacheManager');
const { NetworkHealthMonitor } = require('../../ZelBack/src/services/utils/NetworkHealthMonitor');
// Loaded for its side effect: the transport declares the routing table as it loads, and the
// ordered-route tests below read it. Declared here rather than relied on - without it this
// file passes only when another spec file in the same run happened to load it first.
require('../../ZelBack/src/services/fluxCommunication');

/**
 * Creates a mock WebSocket object suitable for FluxPeerSocket tests.
 * Extends EventEmitter so on/removeListener/emit work natively.
 */
function createMockWs(ip = '192.168.1.1') {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.ping = sinon.stub();
  ws.send = sinon.stub();
  ws.close = sinon.stub();
  ws.terminate = sinon.stub();
  ws.onclose = null;
  ws.onerror = null;
  ws.onmessage = null;
  ws._socket = { remoteAddress: ip, _peername: { address: ip } };
  return ws;
}

/**
 * Creates a mock HTTP upgrade request object for validateAndAddInbound tests.
 */
function createMockReq(ip = '192.168.1.1', headers = {}) {
  return {
    socket: { remoteAddress: ip },
    headers,
  };
}

describe('FluxPeerSocket tests', () => {
  let manager;

  beforeEach(() => {
    manager = new FluxPeerManager();
    manager.messageDispatcher = sinon.stub().resolves();
    manager.syncResponseDispatcher = sinon.stub().resolves();
  });

  afterEach(() => {
    sinon.restore();
    manager.reset();
    cacheManager.resetCaches();
  });

  describe('constructor', () => {
    it('should set all properties correctly', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      expect(peer.ws).to.equal(ws);
      expect(peer.direction).to.equal('outbound');
      expect(peer.ip).to.equal('10.0.0.1');
      expect(peer.port).to.equal('16127');
      expect(peer.key).to.equal('10.0.0.1:16127');
      expect(peer.manager).to.equal(manager);
      expect(peer.latency).to.equal(null);
      expect(peer.lastPingTime).to.equal(null);
      expect(peer.lastPongTime).to.equal(null);
      expect(peer.missedPongs).to.equal(0);
      expect(peer.connectedAt).to.be.a('number');
      expect(peer.nakCount).to.equal(0);
      expect(peer.nakWindowStart).to.be.a('number');
      expect(peer.msgMap).to.be.instanceOf(Map);
      expect(peer.msgMap.get('requestHash')).to.equal(0);
      expect(peer.msgMap.get('newHash')).to.equal(0);
    });

    it('should convert port to string', () => {
      const ws = createMockWs('10.0.0.1', 16127);
      const peer = new FluxPeerSocket(ws, '10.0.0.1', 16127, manager);
      peer.source = PEER_SOURCE.RANDOM;
      expect(peer.port).to.equal('16127');
    });

  });

  describe('closeCodes', () => {
    it('should return inbound close codes for inbound direction', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      expect(peer.closeCodes.invalidMsg).to.equal(CLOSE_CODES.INVALID_MSG_INBOUND);
      expect(peer.closeCodes.badOrigin).to.equal(CLOSE_CODES.BAD_ORIGIN_INBOUND);
      expect(peer.closeCodes.blockedOrigin).to.equal(CLOSE_CODES.BLOCKED_ORIGIN_INBOUND);
    });

    it('should return outbound close codes for outbound direction', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      expect(peer.closeCodes.invalidMsg).to.equal(CLOSE_CODES.INVALID_MSG_OUTBOUND);
      expect(peer.closeCodes.badOrigin).to.equal(CLOSE_CODES.BAD_ORIGIN_OUTBOUND);
      expect(peer.closeCodes.blockedOrigin).to.equal(CLOSE_CODES.BLOCKED_ORIGIN_OUTBOUND);
    });
  });

  describe('isAlive', () => {
    it('should return true when missedPongs < 3 and ws.readyState === OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.missedPongs = 0;
      expect(peer.isAlive).to.equal(true);

      peer.missedPongs = 2;
      expect(peer.isAlive).to.equal(true);
    });

    it('should return false when missedPongs >= 3', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.missedPongs = 3;
      expect(peer.isAlive).to.equal(false);

      peer.missedPongs = 5;
      expect(peer.isAlive).to.equal(false);
    });

    it('should return false when ws.readyState !== OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.CLOSED;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.missedPongs = 0;
      expect(peer.isAlive).to.equal(false);
    });
  });

  describe('onPingSent', () => {
    // A ping in flight is not a missed pong. This used to count at SEND, so a
    // peer answering every ping perfectly still read as having missed one for
    // the whole round trip - and everything that asks "has this peer missed a
    // pong" believed it. getEligibleSyncPeers did, and since pingAll() pings the
    // whole fleet in one loop, the pool of peers to sync from went EMPTY once
    // per ping interval however healthy the fleet was.
    it('does not count a ping that is still in flight', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      expect(peer.missedPongs).to.equal(0);
      expect(peer.lastPingTime).to.equal(null);

      peer.onPingSent();

      expect(peer.missedPongs, 'a ping in flight was counted as missed').to.equal(0);
      expect(peer.lastPingTime).to.be.a('number');
      expect(peer.lastPingTime).to.be.closeTo(Date.now(), 50);
    });

    it('counts the previous ping as missed once the next one goes out unanswered', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.onPingSent();
      expect(peer.missedPongs).to.equal(0);
      peer.onPingSent();
      expect(peer.missedPongs).to.equal(1);
      peer.onPingSent();
      expect(peer.missedPongs).to.equal(2);
    });

    it('never accrues a miss against a peer that answers every ping', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      for (let round = 0; round < 5; round += 1) {
        peer.onPingSent();
        peer.onPongReceived();
      }

      expect(peer.missedPongs, 'a peer answering every ping accrued a miss').to.equal(0);
    });

    // The drop takes maxMissedPongs whole intervals, which is the ~45s that
    // peerResponsiveness documents - not one interval early.
    it('takes maxMissedPongs unanswered intervals to give up on a silent peer', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      for (let round = 0; round < peer.maxMissedPongs; round += 1) {
        expect(peer.missedPongs).to.be.below(peer.maxMissedPongs);
        peer.onPingSent();
      }

      expect(peer.missedPongs).to.equal(peer.maxMissedPongs - 1);
      peer.onPingSent();
      expect(peer.missedPongs).to.equal(peer.maxMissedPongs);
    });
  });

  describe('liveness credited from any traffic', () => {
    // A pong is an ordinary frame and queues behind everything else that peer sent, so the busier
    // a peer is talking to us the later its pong is read. Crediting only pongs therefore fires the
    // heartbeat first on the connections we have the most evidence are alive. Measured in the peer
    // simulator at 3,000 nodes: 245,936 messages read in one minute, of which 13 were pings, and
    // 45s later every node terminated every peer — then rebuilt and did it again, indefinitely.

    it('should not terminate a peer that missed pongs but sent other traffic', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      const terminate = sinon.stub(peer, 'terminate');

      peer.ws.onmessage({ data: 'anything' });
      // One ping more than the threshold: the first is in flight, and each ping
      // after it is what makes the one before it overdue.
      for (let i = 0; i <= peer.maxMissedPongs; i += 1) peer.onPingSent();

      expect(peer.missedPongs).to.be.at.least(peer.maxMissedPongs);
      sinon.assert.notCalled(terminate);
      expect(peer.isAlive).to.equal(true);
    });

    it('should still terminate a peer that has sent nothing at all', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      const terminate = sinon.stub(peer, 'terminate');

      expect(peer.lastMessageMono).to.equal(null);
      expect(peer.heardFromRecently).to.equal(false);
      // One ping more than the threshold: the first is in flight, and each ping
      // after it is what makes the one before it overdue.
      for (let i = 0; i <= peer.maxMissedPongs; i += 1) peer.onPingSent();
      sinon.assert.called(terminate);
    });

    it('should stop crediting traffic older than the window the pong count allows', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.ws.onmessage({ data: 'anything' });
      expect(peer.heardFromRecently).to.equal(true);

      // Older than pingInterval * maxMissedPongs — the same window a silent peer already gets.
      peer.lastMessageMono -= peer.livenessWindowMs + 1;
      expect(peer.heardFromRecently).to.equal(false);
    });

    it('should measure the window on a clock the system cannot move', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.ws.onmessage({ data: 'anything' });

      // A wall clock jumping forward — NTP correction, a manual set — must not age a peer out.
      const realNow = Date.now;
      Date.now = () => realNow() + 3600000;
      try {
        expect(peer.heardFromRecently).to.equal(true);
      } finally {
        Date.now = realNow;
      }
    });
  });

  describe('onPongReceived', () => {
    it('should reset missedPongs, set lastPongTime, and compute latency', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      // Two pings with nothing back: the first is overdue, the second in flight.
      peer.onPingSent();
      peer.onPingSent();
      expect(peer.missedPongs).to.equal(1);

      const pingTime = peer.lastPingTime;
      peer.onPongReceived();

      expect(peer.missedPongs).to.equal(0);
      expect(peer.lastPongTime).to.be.a('number');
      expect(peer.lastPongTime).to.be.at.least(pingTime);
      expect(peer.latency).to.be.a('number');
      expect(peer.latency).to.be.at.least(0);
    });

    it('should not compute latency if lastPingTime is null', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.onPongReceived();
      expect(peer.latency).to.equal(null);
      expect(peer.missedPongs).to.equal(0);
    });
  });

  describe('send', () => {
    it('should return true on success when OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = peer.send('hello');
      expect(result).to.equal(true);
      sinon.assert.calledOnce(ws.send);
      sinon.assert.calledWith(ws.send, 'hello');
    });

    it('should return false when ws is not OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.CLOSED;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = peer.send('hello');
      expect(result).to.equal(false);
      sinon.assert.notCalled(ws.send);
    });

    it('should return false when ws.send throws', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send.throws(new Error('send error'));
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = peer.send('hello');
      expect(result).to.equal(false);
    });
  });

  describe('sendAsync', () => {
    it('should resolve true when ws.send callback succeeds', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send = sinon.stub().callsFake((data, cb) => cb());
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = await peer.sendAsync('hello');
      expect(result).to.equal(true);
      sinon.assert.calledOnce(ws.send);
    });

    it('should resolve false when ws is not OPEN', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.CLOSED;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = await peer.sendAsync('hello');
      expect(result).to.equal(false);
      sinon.assert.notCalled(ws.send);
    });

    it('should resolve false when ws.send callback has error', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send = sinon.stub().callsFake((data, cb) => cb(new Error('write failed')));
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = await peer.sendAsync('hello');
      expect(result).to.equal(false);
    });

    it('should resolve false when ws.send throws synchronously', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send = sinon.stub().throws(new Error('CONNECTING'));
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = await peer.sendAsync('hello');
      expect(result).to.equal(false);
    });

    it('should track messagesSent and bytesSent on success', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send = sinon.stub().callsFake((data, cb) => cb());
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      await peer.sendAsync('hello');
      expect(peer.messagesSent).to.equal(1);
      expect(peer.bytesSent).to.be.greaterThan(0);
    });
  });

  describe('ping', () => {
    it('should call ws.ping and onPingSent when OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      sinon.spy(peer, 'onPingSent');

      peer.ping();

      sinon.assert.calledOnce(ws.ping);
      sinon.assert.calledOnce(peer.onPingSent);
      expect(peer.pingOutstanding, 'the ping was not tracked as awaiting a pong').to.equal(true);
      expect(peer.missedPongs, 'a ping in flight was counted as a missed pong').to.equal(0);
    });

    it('should not call ws.ping when not OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.CLOSED;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.ping();

      sinon.assert.notCalled(ws.ping);
      expect(peer.missedPongs).to.equal(0);
    });
  });

  describe('close', () => {
    it('should call ws.close with code and reason', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.close(4011, 'dead connection');

      sinon.assert.calledOnce(ws.close);
      sinon.assert.calledWith(ws.close, 4011, 'dead connection');
    });

    it('should call ws.close without args when none provided', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.close();

      sinon.assert.calledOnce(ws.close);
    });
  });

  describe('sendNak', () => {


    it('should send JSON NAK message to legacy peer with reason name', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.sendNak('abc123', peerCodec.NAK_REASON.STALE);

      sinon.assert.calledOnce(ws.send);
      const sentData = JSON.parse(ws.send.firstCall.args[0]);
      expect(sentData.type).to.equal('nak');
      expect(sentData.hash).to.equal('abc123');
      expect(sentData.reason).to.equal('stale');
    });

    it('should send binary NAK to peer with binaryMessages capability', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.remoteCapabilities.add('binaryMessages');

      peer.sendNak('abcdef0123456789abcdef0123456789abcdef01', peerCodec.NAK_REASON.STALE);

      sinon.assert.calledOnce(ws.send);
      const sent = ws.send.firstCall.args[0];
      expect(Buffer.isBuffer(sent)).to.be.true;
      expect(sent[0]).to.equal(peerCodec.MSG_TYPE.NAK);
      const decoded = peerCodec.decodeNak(sent);
      expect(decoded.hash).to.equal('abcdef0123456789abcdef0123456789abcdef01');
      expect(decoded.reason).to.equal(peerCodec.NAK_REASON.STALE);
    });
  });

  describe('toPeerInfo', () => {
    it('should return correct shape for outbound (with latency and lastPingTime)', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.latency = 42;
      peer.lastPingTime = 1700000000000;

      const info = peer.toPeerInfo();
      expect(info).to.deep.equal({
        ip: '10.0.0.1',
        port: '16127',
        latency: 42,
        lastPingTime: 1700000000000,
      });
    });

    it('should return correct shape for inbound (ip and port only)', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.latency = 42;
      peer.lastPingTime = 1700000000000;

      const info = peer.toPeerInfo();
      expect(info).to.deep.equal({
        ip: '10.0.0.1',
        port: '16127',
      });
    });
  });

  describe('_bindHandlers', () => {
    it('should bind pong handler that calls onPongReceived', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      sinon.spy(peer, 'onPongReceived');

      // Emit pong event — handler was bound via ws.on('pong', ...) in _bindHandlers
      ws.emit('pong');

      sinon.assert.calledOnce(peer.onPongReceived);
    });

    it('should set onclose that calls manager.remove', () => {
      const ws = createMockWs();
      sinon.spy(manager, 'remove');
      // Add via manager so peer is in the map
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(ws.onclose).to.be.a('function');
      ws.onclose({ code: 1000 });

      sinon.assert.calledOnce(manager.remove);
      sinon.assert.calledWith(manager.remove, '10.0.0.1:16127');
    });

    it('should set onmessage that calls manager.messageDispatcher via setImmediate', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      expect(ws.onmessage).to.be.a('function');

      const msgData = JSON.stringify({ type: 'test', data: 'hello' });
      ws.onmessage({ data: msgData });
      // messageDispatcher is deferred via setImmediate
      sinon.assert.notCalled(manager.messageDispatcher);
      await new Promise(setImmediate);
      sinon.assert.calledOnce(manager.messageDispatcher);
    });

    describe('the per-message limit', () => {
      const limit = config.fluxapps.gossipMessageMaxBytes;
      // A frame of exactly `bytes` bytes.
      const frameOf = (type, bytes) => {
        const shell = JSON.stringify({ data: { type, messages: [], pad: '' } });
        return JSON.stringify({ data: { type, messages: [], pad: 'x'.repeat(bytes - shell.length) } });
      };
      const open = () => {
        const ws = createMockWs();
        const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
        peer.source = PEER_SOURCE.RANDOM;
        return ws;
      };

      beforeEach(() => {
        sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      });

      it('dispatches a broadcast of exactly the limit', async () => {
        open().onmessage({ data: frameOf('fluxappregister', limit) });
        await new Promise(setImmediate);
        sinon.assert.calledOnce(manager.messageDispatcher);
      });

      it('drops a broadcast one byte over the limit', async () => {
        open().onmessage({ data: frameOf('fluxappregister', limit + 1) });
        await new Promise(setImmediate);
        sinon.assert.notCalled(manager.messageDispatcher);
      });

      it('hands a wanted sync answer over the limit to the sync dispatcher', async () => {
        sinon.stub(manager, 'isSyncArrivalWanted').returns(true);
        open().onmessage({ data: frameOf('fluxapptempsync', limit + 1) });
        await new Promise(setImmediate);
        sinon.assert.calledOnce(manager.syncResponseDispatcher);
        sinon.assert.notCalled(manager.messageDispatcher);
      });
    });

    describe('the frame limit', () => {
      const open = () => {
        const ws = createMockWs();
        const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
        peer.source = PEER_SOURCE.RANDOM;
        return ws;
      };

      it('says a frame ws refused was over the limit', () => {
        const ws = open();
        const warned = sinon.stub(log, 'warn');

        ws.onerror({ error: { code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' } });

        sinon.assert.calledWithMatch(warned, /a frame over \d+ bytes/);
      });

      it('says nothing of the frame limit for any other error', () => {
        const ws = open();
        const warned = sinon.stub(log, 'warn');

        ws.onerror({ error: { code: 'ECONNRESET' } });

        sinon.assert.neverCalledWithMatch(warned, /a frame over/);
      });
    });

    // A frame is whatever the peer sent: whatever it holds, it is dropped, not left to end the process
    for (const frame of ['null', '[]', '5', '"text"', '{"type":"peerExchange","outbound":5}', '{"type":"peerUpdate","addOutbound":5,"rm":{"length":2}}']) {
      it(`should not throw for the frame ${frame}`, async () => {
        const ws = createMockWs();
        sinon.stub(rateLimit, 'lruRateLimit').returns(true);
        const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
        peer.source = PEER_SOURCE.RANDOM;
        peer.remoteCapabilities.add('peerExchange');

        expect(() => ws.onmessage({ data: frame })).to.not.throw();
        await new Promise(setImmediate);
      });
    }

    it('should log and drop a frame whose handling throws', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      manager.handlePeerExchange = sinon.stub().throws(new Error('boom'));
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.remoteCapabilities.add('peerExchange');

      expect(() => ws.onmessage({ data: JSON.stringify({ type: 'peerExchange' }) })).to.not.throw();
    });

    it('should route sync responses to syncResponseDispatcher', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      sinon.stub(manager, 'isSyncArrivalWanted').returns(true);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const syncMsg = JSON.stringify({
        pubKey: 'abc', timestamp: Date.now(), signature: 'sig', version: 1,
        data: { type: 'fluxapprunningsync', messages: [], done: true },
      });
      ws.onmessage({ data: syncMsg });
      await new Promise(setImmediate);

      sinon.assert.calledOnce(manager.syncResponseDispatcher);
      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should fall through to messageDispatcher when the response is not wanted', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      sinon.stub(manager, 'isSyncArrivalWanted').returns(false);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const syncMsg = JSON.stringify({
        pubKey: 'abc', timestamp: Date.now(), signature: 'sig', version: 1,
        data: { type: 'fluxappinstallingsync', messages: [], done: true },
      });
      ws.onmessage({ data: syncMsg });
      await new Promise(setImmediate);

      sinon.assert.notCalled(manager.syncResponseDispatcher);
      sinon.assert.calledOnce(manager.messageDispatcher);
    });

    it('should route all four sync response types to syncResponseDispatcher', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      sinon.stub(manager, 'isSyncArrivalWanted').returns(true);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const types = ['fluxapptempsync', 'fluxapprunningsync', 'fluxappinstallingsync', 'fluxappinstallingerrorssync'];
      for (const type of types) {
        manager.syncResponseDispatcher.resetHistory();
        manager.messageDispatcher.resetHistory();
        const msg = JSON.stringify({
          pubKey: 'abc', timestamp: Date.now(), signature: 'sig', version: 1,
          data: { type, messages: [], done: true },
        });
        ws.onmessage({ data: msg });
        // eslint-disable-next-line no-await-in-loop
        await new Promise(setImmediate);
        sinon.assert.calledOnce(manager.syncResponseDispatcher);
        sinon.assert.notCalled(manager.messageDispatcher);
      }
    });

    it('should handle NAK messages via onNakReceived', async () => {
      const ws = createMockWs();

      sinon.stub(rateLimit, 'lruRateLimit').returns(true);


      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);

      peer.source = PEER_SOURCE.RANDOM;
      sinon.spy(peer, 'onNakReceived');

      const nakMsg = JSON.stringify({ type: 'nak', hash: 'abc', reason: 'stale' });
      await ws.onmessage({ data: nakMsg });

      sinon.assert.calledOnce(peer.onNakReceived);
      sinon.assert.calledWithExactly(peer.onNakReceived, 'abc', peerCodec.NAK_REASON.STALE);
      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should not dispatch when rate limited', async () => {
      const ws = createMockWs();

      sinon.stub(rateLimit, 'lruRateLimit').returns(false);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);

      peer.source = PEER_SOURCE.RANDOM;

      await ws.onmessage({ data: '{"type":"test"}' });

      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should return early when evt is falsy', async () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      // Should not throw
      await ws.onmessage(null);
      await ws.onmessage(undefined);

      sinon.assert.notCalled(manager.messageDispatcher);
    });
  });

  describe('link MAC', () => {
    const keyAtoB = Buffer.alloc(32, 1);
    const keyBtoA = Buffer.alloc(32, 2);

    function linkedPair({ aAuthenticated = true, bAuthenticated = true } = {}) {
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      const a = new FluxPeerSocket(createMockWs('10.0.0.2'), '10.0.0.2', '16127', manager);
      const b = new FluxPeerSocket(createMockWs('10.0.0.1'), '10.0.0.1', '16127', manager);
      a.link = {
        authenticated: aAuthenticated, failed: null, sendKey: keyAtoB, recvKey: keyBtoA, sendNumber: 0, recvNumber: -1,
      };
      b.link = {
        authenticated: bAuthenticated, failed: null, sendKey: keyBtoA, recvKey: keyAtoB, sendNumber: 0, recvNumber: -1,
      };
      return { a, b };
    }

    async function deliver(socket, frame) {
      socket.ws.onmessage({ data: frame });
      await new Promise(setImmediate);
      return manager.messageDispatcher.lastCall?.args[0];
    }

    const frame = JSON.stringify({ version: 1, data: { type: 'fluxappregister' } });

    it('should MAC a text frame on an authenticated link and mark what arrives under it', async () => {
      const { a, b } = linkedPair();
      a.send(frame);
      const sent = a.ws.send.firstCall.args[0];
      expect(sent[0]).to.equal('M');

      const msgObj = await deliver(b, sent);

      expect(msgObj.data.type).to.equal('fluxappregister');
      expect(arrivedAuthenticated(msgObj)).to.equal(true);
    });

    it('should MAC the transmission timestamp with the frame', async () => {
      const { a, b } = linkedPair();
      a.remoteCapabilities = new Set(['transmissionTimestamps']);
      const sending = a.sendAsync(frame);
      a.ws.send.firstCall.args[1]();
      expect(await sending).to.equal(true);
      const sent = a.ws.send.firstCall.args[0];
      expect(sent.substring(66, 69)).to.equal('0|T');

      const msgObj = await deliver(b, sent);

      expect(arrivedAuthenticated(msgObj)).to.equal(true);
      expect(b.lastTransmissionDelay).to.be.a('number');
    });

    it('should drop a frame whose content was changed after the MAC', async () => {
      const { a, b } = linkedPair();
      a.send(frame);
      const sent = a.ws.send.firstCall.args[0].replace('fluxappregister', 'fluxappupdate');

      await deliver(b, sent);

      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should drop a frame it has already taken, and take the next', async () => {
      const { a, b } = linkedPair();
      a.send(frame);
      a.send(frame);
      const [first, second] = a.ws.send.getCalls().map((call) => call.args[0]);

      await deliver(b, first);
      await deliver(b, first);
      sinon.assert.calledOnce(manager.messageDispatcher);
      await deliver(b, second);
      sinon.assert.calledTwice(manager.messageDispatcher);
    });

    it('should drop a frame older than the last it took', async () => {
      const { a, b } = linkedPair();
      a.send(frame);
      a.send(frame);
      const [first, second] = a.ws.send.getCalls().map((call) => call.args[0]);

      await deliver(b, second);
      await deliver(b, first);

      sinon.assert.calledOnce(manager.messageDispatcher);
    });

    it('should take a frame numbered past a gap', async () => {
      const { a, b } = linkedPair();
      [0, 1, 2].forEach(() => a.send(frame));
      const sent = a.ws.send.getCalls().map((call) => call.args[0]);

      await deliver(b, sent[0]);
      await deliver(b, sent[2]);

      sinon.assert.calledTwice(manager.messageDispatcher);
    });

    it('should say why it dropped a frame', async () => {
      const { a, b } = linkedPair();
      const published = sinon.stub(fluxEventBus, 'publish');
      a.send(frame);
      const sent = a.ws.send.firstCall.args[0];

      await deliver(b, sent);
      await deliver(b, sent);

      sinon.assert.calledWith(published, 'peers:frameDropped', sinon.match({ ip: '10.0.0.1', reason: 'linkMac' }));
    });

    it('should check MAC\'d frames as they arrive during the handshake and take them in order at join', async () => {
      const { a, b } = linkedPair({ bAuthenticated: false });
      b.handshaking = true;
      a.send(JSON.stringify({ version: 1, data: { type: 'fluxappregister' } }));
      a.send(JSON.stringify({ version: 1, data: { type: 'fluxappupdate' } }));
      const [first, second] = a.ws.send.getCalls().map((call) => call.args[0]);

      await deliver(b, first);
      await deliver(b, first);
      await deliver(b, second);
      sinon.assert.notCalled(manager.messageDispatcher);

      b.handshaking = false;
      b.flushQueuedFrames();
      await new Promise(setImmediate);

      const taken = manager.messageDispatcher.getCalls().map((call) => call.args[0]);
      expect(taken.map((msgObj) => msgObj.data.type)).to.eql(['fluxappregister', 'fluxappupdate']);
      taken.forEach((msgObj) => expect(arrivedAuthenticated(msgObj)).to.equal(true));
    });

    it('should take frames that waited on the handshake when a later frame is handled before them', async () => {
      const { a, b } = linkedPair({ bAuthenticated: false });
      b.handshaking = true;
      [0, 1, 2].forEach(() => a.send(frame));
      const sent = a.ws.send.getCalls().map((call) => call.args[0]);

      await deliver(b, sent[0]);
      await deliver(b, sent[1]);
      b.handshaking = false;
      await deliver(b, sent[2]);
      b.flushQueuedFrames();
      await new Promise(setImmediate);

      sinon.assert.callCount(manager.messageDispatcher, 3);
    });

    it('should drop a frame sent back to the socket that made it', async () => {
      const { a } = linkedPair();
      a.send(frame);

      await deliver(a, a.ws.send.firstCall.args[0]);

      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should drop a MAC\'d frame on a link that has no keys, or whose handshake failed', async () => {
      const { a, b } = linkedPair();
      a.send(frame);
      const sent = a.ws.send.firstCall.args[0];
      const keyless = new FluxPeerSocket(createMockWs('10.0.0.1'), '10.0.0.1', '16127', manager);
      b.link.failed = 'confirm';

      await deliver(keyless, sent);
      await deliver(b, sent);

      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should take a valid MAC before this end has read the peer\'s confirm', async () => {
      const { a, b } = linkedPair({ bAuthenticated: false });
      a.send(frame);

      const msgObj = await deliver(b, a.ws.send.firstCall.args[0]);

      expect(arrivedAuthenticated(msgObj)).to.equal(true);
    });

    it('should send plain frames and leave them unmarked on a link that has not authenticated', async () => {
      const { a, b } = linkedPair({ aAuthenticated: false });
      a.send(frame);
      const sent = a.ws.send.firstCall.args[0];
      expect(sent).to.equal(frame);

      const msgObj = await deliver(b, sent);

      expect(arrivedAuthenticated(msgObj)).to.equal(false);
    });

    it('should hand the admission messages over only from a MAC\'d frame', async () => {
      const { a, b } = linkedPair({ aAuthenticated: false });
      manager.linkMessageDispatcher = sinon.stub();
      const receipt = JSON.stringify({ type: 'appreceipt', hash: 'h', state: 'held' });

      a.send(receipt);
      await deliver(b, a.ws.send.firstCall.args[0]);
      sinon.assert.notCalled(manager.linkMessageDispatcher);

      a.link.authenticated = true;
      a.send(receipt);
      await deliver(b, a.ws.send.secondCall.args[0]);
      sinon.assert.calledOnce(manager.linkMessageDispatcher);
      expect(manager.linkMessageDispatcher.firstCall.args[1]).to.equal(b);
      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should send a binary frame as it is', () => {
      const { a } = linkedPair();
      const buf = Buffer.from([1, 2, 3]);

      a.send(buf);

      expect(a.ws.send.firstCall.args[0]).to.equal(buf);
    });
  });

  describe('onNakReceived', () => {


    it('should increment nakCount with hash and reason', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      expect(peer.nakCount).to.equal(0);

      peer.onNakReceived('abc123', peerCodec.NAK_REASON.STALE);
      expect(peer.nakCount).to.equal(1);

      peer.onNakReceived('def456', peerCodec.NAK_REASON.STALE);
      expect(peer.nakCount).to.equal(2);
    });

    it('should reset nakCount when window expires', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.nakCount = 5;
      // Set window start to 6 minutes ago (beyond 5 min window)
      peer.nakWindowStart = Date.now() - (6 * 60 * 1000);

      peer.onNakReceived('abc123', peerCodec.NAK_REASON.STALE);
      expect(peer.nakCount).to.equal(1);
    });
  });
});

describe('FluxPeerManager tests', () => {
  let manager;

  beforeEach(() => {
    manager = new FluxPeerManager();
    manager.messageDispatcher = sinon.stub().resolves();
    manager.syncResponseDispatcher = sinon.stub().resolves();
    manager.allowConnections();
  });

  afterEach(() => {
    sinon.restore();
    manager.reset();
    cacheManager.resetCaches();
  });

  // A node that syncs from itself learns nothing it does not already hold, and
  // this asks for a fixed small number of peers - so drawing self spends one of
  // very few attempts on a guaranteed non-answer. On a small fleet that is the
  // difference between the spawner starting and never starting: observed, a
  // node asked its own address, timed out at zero completions, and never
  // published SPAWNER_READY.
  describe('getPolicyCapablePeers', () => {
    const withCapabilities = (m, ip, capabilities) => {
      const ws = createMockWs(ip, '16127');
      const peer = m.add(ws, ip, '16127', { source: PEER_SOURCE.RANDOM });
      capabilities.forEach((capability) => peer.remoteCapabilities.add(capability));
      return peer;
    };

    it('offers only the peers that speak the protocol', () => {
      // A peer without it has no handler for the ask, so including it buys a deadline's
      // wait for a reply that cannot come.
      withCapabilities(manager, '10.0.0.1', ['policyBundle']);
      withCapabilities(manager, '10.0.0.2', ['appStateSync']);
      withCapabilities(manager, '10.0.0.3', []);

      expect(manager.getPolicyCapablePeers().map((p) => p.key)).to.deep.equal(['10.0.0.1:16127']);
    });

    it('never offers this node its own address', () => {
      withCapabilities(manager, '10.0.0.1', ['policyBundle']);
      withCapabilities(manager, '10.0.0.2', ['policyBundle']);
      manager.setOwnSocketAddress('10.0.0.1:16127');

      expect(manager.getPolicyCapablePeers().map((p) => p.key)).to.deep.equal(['10.0.0.2:16127']);
    });

    it('answers empty rather than everything when nobody speaks it', () => {
      // The first node of a rollout. Empty means "nobody to ask", which the store treats
      // differently from "everybody was asked and had nothing".
      withCapabilities(manager, '10.0.0.1', ['appStateSync']);
      expect(manager.getPolicyCapablePeers()).to.deep.equal([]);
    });
  });

  describe('getEligibleSyncPeers', () => {
    // A current build: it can refuse, so it is asked whatever its uptime.
    const eligible = (m, ip) => {
      const ws = createMockWs(ip, '16127');
      const peer = m.add(ws, ip, '16127', { source: PEER_SOURCE.RANDOM });
      peer.remoteCapabilities.add('appStateSync');
      peer.remoteCapabilities.add('appStateSyncRefusal');
      return peer;
    };

    // A build that answers a request it cannot serve with an empty batch, which
    // reads as a completed survey of an empty network.
    const legacy = (m, ip, uptimeSeconds) => {
      const ws = createMockWs(ip, '16127');
      const peer = m.add(ws, ip, '16127', { source: PEER_SOURCE.RANDOM });
      peer.remoteCapabilities.add('appStateSync');
      peer.remoteFluxUptime = uptimeSeconds;
      return peer;
    };

    it('never offers this node its own address', () => {
      eligible(manager, '10.0.0.1');
      eligible(manager, '10.0.0.2');
      manager.setOwnSocketAddress('10.0.0.1:16127');

      const keys = manager.getEligibleSyncPeers().map((p) => p.key);

      expect(keys, 'a node was offered itself to sync from').to.not.include('10.0.0.1:16127');
      expect(keys).to.include('10.0.0.2:16127');
    });

    it('offers every peer when this node does not know its own address yet', () => {
      eligible(manager, '10.0.0.1');
      eligible(manager, '10.0.0.2');

      expect(manager.getEligibleSyncPeers()).to.have.lengthOf(2);
    });

    // There is no uptime bar any more. It was 7500 seconds - the same 125
    // minutes as the block fallback - so it only ever admitted peers that had
    // already become authoritative the slow way, and it was read from a header
    // the peer sets itself. A node that has just started is now asked like any
    // other, and answers for itself: it refuses if it has not caught up.
    it('offers a peer that has only just started but can refuse', () => {
      const peer = eligible(manager, '10.0.0.1');
      peer.remoteFluxUptime = 1;

      expect(manager.getEligibleSyncPeers().map((p) => p.key)).to.deep.equal(['10.0.0.1:16127']);
    });

    it('offers a peer that can refuse and never said how long it had been up', () => {
      const peer = eligible(manager, '10.0.0.1');
      peer.remoteFluxUptime = null;

      expect(manager.getEligibleSyncPeers().map((p) => p.key)).to.deep.equal(['10.0.0.1:16127']);
    });

    // THE MIXED FLEET. An older build cannot say it has nothing worth
    // surveying: it answers with an empty batch, and the asker counts that as
    // one of the three peers it needs. Asking young ones would put the original
    // defect back during exactly the window that makes it likely - a rolling
    // upgrade, when a great many nodes are young at once.
    it('does not offer a young peer that cannot refuse', () => {
      legacy(manager, '10.0.0.1', 60);

      expect(manager.getEligibleSyncPeers()).to.have.lengthOf(0);
    });

    it('offers an old peer that cannot refuse, because it has caught up by the slow road', () => {
      legacy(manager, '10.0.0.1', 8000);

      expect(manager.getEligibleSyncPeers().map((p) => p.key)).to.deep.equal(['10.0.0.1:16127']);
    });

    it('does not offer a peer that cannot refuse and never said how long it had been up', () => {
      legacy(manager, '10.0.0.1', null);

      expect(manager.getEligibleSyncPeers()).to.have.lengthOf(0);
    });

    // Which peers have been asked, and how they answered, belongs to whoever
    // issued the requests and holds their deadlines. The manager offers every
    // connected peer that could serve one and asks that owner whether an
    // arriving answer is still wanted.
    // THE WINDOW AFTER EVERY PING. pingAll() pings the whole fleet in one loop,
    // so when a ping in flight counted as a missed pong, EVERY peer failed this
    // bar at the same moment and the pool went empty once per ping interval
    // however healthy the fleet was. A sync reconcile landing in that window was
    // told there was nobody to ask, and left its slot empty with nothing to
    // re-examine it - which stranded a state sync outright (suite 83, test 9).
    it('still offers every peer immediately after pinging all of them', () => {
      eligible(manager, '10.0.0.1');
      eligible(manager, '10.0.0.2');

      manager.pingAll();

      const keys = manager.getEligibleSyncPeers().map((p) => p.key).sort();
      expect(keys, 'pinging the fleet emptied the pool of peers to sync from').to.deep.equal(['10.0.0.1:16127', '10.0.0.2:16127']);
    });

    // And the bar still bites when a pong is genuinely missed: the second ping
    // goes out with the first still unanswered, which is one real miss.
    it('does not offer a peer that left a ping unanswered for a whole interval', () => {
      const silent = eligible(manager, '10.0.0.1');
      const answering = eligible(manager, '10.0.0.2');

      manager.pingAll();
      answering.onPongReceived();
      manager.pingAll();

      expect(silent.missedPongs, 'a genuinely missed pong was not counted').to.equal(1);
      expect(manager.getEligibleSyncPeers().map((p) => p.key)).to.deep.equal(['10.0.0.2:16127']);
    });

    it('offers every capable peer, leaving who has been asked to the asker', () => {
      eligible(manager, '10.0.0.1');
      eligible(manager, '10.0.0.2');

      const keys = manager.getEligibleSyncPeers().map((p) => p.key).sort();
      expect(keys).to.deep.equal(['10.0.0.1:16127', '10.0.0.2:16127']);
    });
  });

  describe('the seam the sync response path reads', () => {
    // Closed by default. Nothing has issued a request before the orchestrator
    // exists, so nothing arriving then is an answer to one.
    it('wants no sync response while nobody owns the requests', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(manager.isSyncResponseWanted(peer)).to.equal(false);
    });

    it('puts the question to whoever owns the requests, socket and all', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const owner = sinon.stub().returns(true);
      manager.syncResponseWanted = owner;

      expect(manager.isSyncResponseWanted(peer)).to.equal(true);
      expect(owner.calledOnceWithExactly(peer), 'the socket is what was asked about').to.equal(true);
    });

    it('takes the owner\'s no for an answer', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.syncResponseWanted = () => false;

      expect(manager.isSyncResponseWanted(peer)).to.equal(false);
    });

    // ip:port names a node; the connection id names the connection, and the
    // announcements carry it. A request written into one socket is not answered
    // by whatever dials in next under the same key, and a listener holding that
    // request can only tell the two apart if it is told which one ended.
    it('names the connection in both halves of its announcement', () => {
      const opened = [];
      const closed = [];
      manager.on('peerConnected', (key, connectionId) => opened.push({ key, connectionId }));
      manager.on('peerDisconnected', (key, connectionId) => closed.push({ key, connectionId }));

      const first = manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.remove('10.0.0.1:16127', 1006);
      const second = manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(second.connectionId, 'a reconnecting peer reused its connection id').to.not.equal(first.connectionId);
      expect(opened).to.deep.equal([
        { key: '10.0.0.1:16127', connectionId: first.connectionId },
        { key: '10.0.0.1:16127', connectionId: second.connectionId },
      ]);
      expect(closed).to.deep.equal([{ key: '10.0.0.1:16127', connectionId: first.connectionId }]);
    });

    // THE SILENT ONE. A peer whose socket we are still holding dials back in,
    // we prove the old socket dead and swap the new one under the same key: the
    // address never leaves the map and the count does not move, so nothing that
    // watches membership sees anything happen at all. The connection that ended
    // is what a request lives in, so that is what is announced.
    it('announces the connection that ends when a dead socket is replaced', () => {
      const closed = [];
      const opened = [];
      const first = manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.on('peerDisconnected', (key, connectionId) => closed.push({ key, connectionId }));
      manager.on('peerConnected', (key, connectionId) => opened.push({ key, connectionId }));

      const second = manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(closed, 'a replaced connection ended in silence').to.deep.equal([
        { key: '10.0.0.1:16127', connectionId: first.connectionId },
      ]);
      expect(opened).to.deep.equal([{ key: '10.0.0.1:16127', connectionId: second.connectionId }]);
      expect([...manager.allValues()].length, 'a replacement changed the peer count').to.equal(1);
    });
  });

  describe('a connection whose link handshakes before it joins', () => {
    const KEY = '10.0.0.1:16127';
    let settle;

    beforeEach(() => {
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      manager.linkHandshake = () => new Promise((resolve) => { settle = resolve; });
      manager.handshakeFrameVerifier = sinon.stub().resolves(true);
      manager.handshakeFrameDispatcher = sinon.stub();
    });

    before(() => {
      messageRoutes.register(['fluxlinknonce', 'fluxlinkconfirm'], () => {}, messageRoutes.ROUTE.HANDSHAKE, INTENT.VARIES);
    });

    const addHandshaking = (ip = '10.0.0.1') => manager.add(createMockWs(ip), ip, '16127', { source: PEER_SOURCE.RANDOM });
    const frame = (type) => JSON.stringify({ version: 1, data: { type } });
    const linkFrame = (data, timestamp = 1) => peerCodec.encodeLinkFrame({
      timestamp, pubKey: '02'.repeat(33), signature: Buffer.alloc(65, 1).toString('base64'), data,
    });
    const nonceFrame = (timestamp) => linkFrame({ type: 'fluxlinknonce', version: 1, nonce: 'ab'.repeat(32) }, timestamp);
    const confirmFrame = () => linkFrame({ type: 'fluxlinkconfirm', version: 1, mac: 'cd'.repeat(32) });
    const flush = async () => {
      for (let i = 0; i < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise(setImmediate);
      }
    };

    it('should join at once when no handshake applies', () => {
      manager.linkHandshake = () => null;
      const connected = sinon.spy();
      manager.on('peerConnected', connected);

      addHandshaking();

      expect(manager.has(KEY)).to.equal(true);
      sinon.assert.calledOnce(connected);
    });

    it('should neither count nor announce a connection whose handshake has not settled, and hold it as the connection to its key', () => {
      const connected = sinon.spy();
      manager.on('peerConnected', connected);

      const peer = addHandshaking();

      expect(manager.has(KEY)).to.equal(false);
      expect(manager.outboundCount).to.equal(0);
      expect(manager.getNumberOfPeers()).to.equal(0);
      expect(manager.connectionTo(KEY)).to.equal(peer);
      expect(manager.isPending(KEY)).to.equal(true);
      sinon.assert.notCalled(connected);
    });

    it('should join it, announced once, when its handshake settles', async () => {
      const connected = sinon.spy();
      manager.on('peerConnected', connected);
      const peer = addHandshaking();

      settle();
      await flush();

      expect(manager.get(KEY)).to.equal(peer);
      expect(peer.handshaking).to.equal(false);
      expect(manager.outboundCount).to.equal(1);
      sinon.assert.calledOnceWithExactly(connected, KEY, peer.connectionId);
    });

    it('should join it unauthenticated at linkHandshakeDeadlineMs when the handshake never settles', () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const peer = addHandshaking();

      clock.tick(config.fluxapps.linkHandshakeDeadlineMs - 1);
      expect(manager.has(KEY)).to.equal(false);
      clock.tick(1);

      expect(manager.get(KEY)).to.equal(peer);
      clock.restore();
    });

    it('should handle the handshake\'s own frames at once and hand the rest over, in order, once it joins', async () => {
      const peer = addHandshaking();

      peer.ws.onmessage({ data: frame('fluxapprunning') });
      peer.ws.onmessage({ data: nonceFrame() });
      peer.ws.onmessage({ data: confirmFrame() });
      peer.ws.onmessage({ data: frame('fluxipchanged') });
      await flush();
      const handled = (stub) => stub.getCalls().map((c) => c.args[0].data.type);
      expect(handled(manager.handshakeFrameDispatcher)).to.eql(['fluxlinknonce', 'fluxlinkconfirm']);
      expect(handled(manager.messageDispatcher)).to.eql([]);

      settle();
      await flush();

      expect(handled(manager.handshakeFrameDispatcher)).to.eql(['fluxlinknonce', 'fluxlinkconfirm']);
      expect(handled(manager.messageDispatcher)).to.eql(['fluxapprunning', 'fluxipchanged']);
    });

    describe('its frames on a joined connection', () => {
      const addJoined = (ip = '10.0.0.2') => {
        const peer = addHandshaking(ip);
        settle();
        return peer;
      };
      const nonce = (id) => nonceFrame(id);
      const handledIds = () => manager.handshakeFrameDispatcher.getCalls().map((c) => c.args[0].timestamp);

      it('should handle them in arrival order whatever order their verifications finish in', async () => {
        const answers = [];
        manager.handshakeFrameVerifier = sinon.stub().callsFake(() => new Promise((resolve) => { answers.push(resolve); }));
        const peer = addJoined();
        await flush();
        [1, 2, 3].forEach((id) => peer.ws.onmessage({ data: nonce(id) }));
        await flush();
        expect(manager.handshakeFrameVerifier.callCount, 'every verification started on arrival').to.equal(3);

        answers[2](true);
        answers[1](true);
        await flush();
        expect(handledIds(), 'nothing is handled ahead of the first').to.eql([]);

        answers[0](true);
        await flush();
        expect(handledIds()).to.eql([1, 2, 3]);
      });

      it('should step over a frame that does not verify and handle the next', async () => {
        manager.handshakeFrameVerifier = sinon.stub().callsFake((msg) => Promise.resolve(msg.timestamp !== 2));
        const peer = addJoined();
        await flush();
        [1, 2, 3].forEach((id) => peer.ws.onmessage({ data: nonce(id) }));
        await flush();

        expect(handledIds()).to.eql([1, 3]);
      });

      it('should drop a frame past the most a connection holds, and take frames again once they are handled', async () => {
        const answers = [];
        manager.handshakeFrameVerifier = sinon.stub().callsFake(() => new Promise((resolve) => { answers.push(resolve); }));
        const peer = addJoined();
        await flush();
        const dropped = sinon.stub(fluxEventBus, 'publish');
        for (let id = 1; id <= 9; id += 1) peer.ws.onmessage({ data: nonce(id) });
        await flush();

        expect(manager.handshakeFrameVerifier.callCount).to.equal(8);
        sinon.assert.calledWith(dropped, 'peers:frameDropped', sinon.match({ reason: 'handshakeHeld', type: 'fluxlinknonce' }));

        answers.forEach((answer) => answer(true));
        await flush();
        expect(handledIds()).to.eql([1, 2, 3, 4, 5, 6, 7, 8]);

        peer.ws.onmessage({ data: nonce(10) });
        answers[8](true);
        await flush();
        expect(handledIds().at(-1)).to.equal(10);
      });

      it('should keep each connection\'s frames to itself', async () => {
        const answers = [];
        manager.handshakeFrameVerifier = sinon.stub().callsFake(() => new Promise((resolve) => { answers.push(resolve); }));
        const held = addJoined('10.0.0.3');
        const other = addJoined('10.0.0.4');
        await flush();
        held.ws.onmessage({ data: nonce(1) });
        other.ws.onmessage({ data: nonce(2) });
        answers[1](true);
        await flush();

        expect(handledIds(), 'another connection\'s held frame holds nothing back').to.eql([2]);
      });

      it('should close on one over the layout\'s size, unverified and unparsed', async () => {
        const peer = addJoined();
        await flush();
        const parsed = sinon.spy(JSON, 'parse');
        peer.ws.onmessage({ data: Buffer.alloc(peerCodec.LINK_FRAME_MAX_BYTES + 1, peerCodec.MSG_TYPE.LINK_NONCE) });
        await flush();

        expect(parsed.called).to.equal(false);
        sinon.assert.notCalled(manager.handshakeFrameVerifier);
        sinon.assert.calledOnce(peer.ws.close);
      });

      it('should take no part of the handshake from a text frame', async () => {
        const peer = addHandshaking();
        peer.ws.onmessage({ data: frame('fluxlinknonce') });
        settle();
        await flush();

        sinon.assert.notCalled(manager.handshakeFrameVerifier);
      });
    });

    it('should hold binary frames until it joins', async () => {
      const handled = sinon.stub(manager, 'handleBinaryMessage');
      const peer = addHandshaking();

      peer.ws.onmessage({ data: Buffer.from([1, 2, 3]) });
      expect(handled.called).to.equal(false);
      settle();
      await flush();

      sinon.assert.calledOnce(handled);
    });

    it('should close a connection that sends more than it may before its handshake settles', () => {
      const peer = addHandshaking();
      for (let i = 0; i < 256; i += 1) peer.ws.onmessage({ data: frame('fluxapprunning') });
      sinon.assert.notCalled(peer.ws.close);

      peer.ws.onmessage({ data: frame('fluxapprunning') });

      sinon.assert.calledOnce(peer.ws.close);
    });

    // Bytes, not only frames: four frames of a quarter MiB fill the queue, and one byte more closes it.
    it('should close a connection whose queued frames pass 1 MiB before its handshake settles', () => {
      const peer = addHandshaking();
      const quarter = (n) => {
        const shell = frame('fluxapprunning').length;
        return JSON.stringify({ version: 1, data: { type: 'fluxapprunning', pad: 'x'.repeat(n - shell - 10) } });
      };
      const sized = quarter(256 * 1024);
      const fill = sized + ' '.repeat(256 * 1024 - Buffer.byteLength(sized));
      for (let i = 0; i < 4; i += 1) peer.ws.onmessage({ data: fill });
      sinon.assert.notCalled(peer.ws.close);

      peer.ws.onmessage({ data: ' ' });

      sinon.assert.calledOnce(peer.ws.close);
    });

    it('should forget a connection that closes before its handshake settles, with no disconnect and no reconnect', async () => {
      const disconnected = sinon.spy();
      manager.on('peerDisconnected', disconnected);
      const peer = addHandshaking();

      peer.ws.onclose({ code: 1006 });
      settle();
      await flush();

      expect(manager.connectionTo(KEY)).to.equal(undefined);
      expect(manager.isPending(KEY)).to.equal(false);
      expect(manager.getReconnectQueue().size).to.equal(0);
      sinon.assert.notCalled(disconnected);
    });

    it('should close a handshaking connection that a new one to its key replaces', () => {
      const first = addHandshaking();

      const second = addHandshaking();

      sinon.assert.calledOnce(first.ws.close);
      expect(manager.connectionTo(KEY)).to.equal(second);
    });

    it('should refuse an inbound connection to a key whose handshake is still running', () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      manager.add(createMockWs('31.200.1.10'), '31.200.1.10', '16127', { source: PEER_SOURCE.INBOUND });
      const ws = createMockWs('31.200.1.10');

      manager.validateAndAddInbound(ws, '16127', createMockReq('31.200.1.10'));
      clock.tick(1000);

      sinon.assert.calledWith(ws.close, CLOSE_CODES.DUPLICATE_PEER);
      clock.restore();
    });
  });

  describe('a peer threshold of zero', () => {
    const managerAtZero = () => {
      const { FluxPeerManager: AtZero } = proxyquire('../../ZelBack/src/services/utils/FluxPeerManager', {
        config: { ...config, fluxapps: { ...config.fluxapps, appSyncPeerThreshold: 0, appSyncDegradedThreshold: 0 } },
      });
      return new AtZero();
    };

    it('is met before the first peer', () => {
      expect(managerAtZero().isAboveThreshold()).to.equal(true);
    });

    it('crosses no edge when a peer joins, as nothing was below it', () => {
      const atZero = managerAtZero();
      const crossings = [];
      atZero.on('peerThresholdReached', (count) => crossings.push(count));
      atZero.add(createMockWs('1.1.1.1'), '1.1.1.1', 16127, { source: PEER_SOURCE.RANDOM });
      expect(crossings).to.deep.equal([]);
      expect(atZero.isAboveThreshold()).to.equal(true);
    });
  });

  describe('peers gate', () => {
    // appSyncPeerThreshold 12 up, appSyncDegradedThreshold 4 down.
    const UP = config.fluxapps.appSyncPeerThreshold;
    const DOWN = config.fluxapps.appSyncDegradedThreshold;
    const ipOf = (n) => `10.0.${Math.floor(n / 250)}.${(n % 250) + 1}`;
    const addPeers = (from, to) => {
      for (let n = from; n < to; n += 1) manager.add(createMockWs(ipOf(n)), ipOf(n), '16127', { source: PEER_SOURCE.RANDOM });
    };
    const removePeers = (from, to) => {
      for (let n = from; n < to; n += 1) manager.remove(`${ipOf(n)}:16127`, 1006);
    };

    it('opens once the peers held reach the threshold, and closes only below the degraded level', () => {
      const seen = [];
      manager.peers.onChange((open) => seen.push(open));
      expect(manager.peers.ready).to.equal(false);

      addPeers(0, UP - 1);
      expect(manager.peers.ready, 'below the threshold').to.equal(false);
      addPeers(UP - 1, UP);
      expect(manager.peers.ready, 'at the threshold').to.equal(true);
      removePeers(DOWN, UP);
      expect(manager.peers.ready, 'at the degraded level').to.equal(true);
      removePeers(DOWN - 1, DOWN);
      expect(manager.peers.ready, 'below the degraded level').to.equal(false);
      addPeers(DOWN - 1, UP - 1);
      expect(manager.peers.ready, 'back, below the threshold').to.equal(false);
      addPeers(UP - 1, UP);

      expect(manager.peers.ready).to.equal(true);
      expect(seen).to.deep.equal([true, false, true]);
    });

    it('closes when every connection is dropped', () => {
      addPeers(0, UP);
      manager.dropAllConnections();
      expect(manager.peers.ready).to.equal(false);
    });

    it('holds the network from the degraded level, whatever the peers gate', () => {
      const seen = [];
      manager.network.onChange((open) => seen.push(open));
      expect(manager.network.ready).to.equal(false);

      addPeers(0, DOWN - 1);
      expect(manager.network.ready, 'below the degraded level').to.equal(false);
      addPeers(DOWN - 1, DOWN);
      expect(manager.network.ready, 'at the degraded level').to.equal(true);
      expect(manager.peers.ready, 'the peers gate, below its threshold').to.equal(false);
      addPeers(DOWN, UP);
      removePeers(DOWN - 1, UP);
      expect(manager.network.ready, 'below the degraded level again').to.equal(false);
      addPeers(DOWN - 1, DOWN);

      expect(manager.network.ready).to.equal(true);
      expect(manager.peers.ready, 'the peers gate, below its threshold since it fell').to.equal(false);
      expect(seen).to.deep.equal([true, false, true]);
    });

    it('has not lost the network through the grace holding fewer peers than sync needs, and has below the degraded level', async () => {
      const GRACE_MS = 420000;
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const listedHere = new AsyncGate(null, { open: true });
        manager.network.setGrace(GRACE_MS, { whileOpen: [listedHere] });
        addPeers(0, DOWN * 2);
        await clock.tickAsync(2 * GRACE_MS);

        expect(manager.peers.ready, 'fixture: too few peers to sync from').to.equal(false);
        expect(manager.network.lossConfirmed, `the network lost holding ${DOWN * 2} peers`).to.equal(false);

        removePeers(DOWN - 1, DOWN * 2);
        await clock.tickAsync(2 * GRACE_MS);

        expect(manager.network.lossConfirmed, 'the network lost below the degraded level').to.equal(true);
      } finally {
        clock.restore();
      }
    });

    it('loses the network when every connection is dropped', () => {
      addPeers(0, UP);
      manager.dropAllConnections();
      expect(manager.network.ready).to.equal(false);
    });

    describe('a peer reconnecting through a link handshake', () => {
      let settle;
      // One above the degraded level, so another peer leaving mid-handshake leaves
      // the node exactly at it only while the reconnect counts.
      beforeEach(() => {
        addPeers(0, UP);
        removePeers(DOWN + 1, UP);
        expect(manager.peers.ready, 'fixture: held above the degraded level').to.equal(true);
        manager.linkHandshake = () => new Promise((resolve) => { settle = resolve; });
      });
      const reconnectAndLoseAnother = () => {
        const ws = createMockWs(ipOf(0));
        manager.add(ws, ipOf(0), '16127', { source: PEER_SOURCE.RANDOM });
        removePeers(DOWN, DOWN + 1);
        return ws;
      };

      it('stays held while its handshake runs, and once it joins', async () => {
        const below = sinon.spy();
        manager.on('peersBelowThreshold', below);

        reconnectAndLoseAnother();
        expect(manager.peers.ready, 'handshaking').to.equal(true);
        settle();
        await new Promise(setImmediate);

        expect(manager.peers.ready).to.equal(true);
        sinon.assert.notCalled(below);
      });

      it('is gone when its connection closes before the handshake settles', () => {
        const below = sinon.spy();
        manager.on('peersBelowThreshold', below);

        const ws = reconnectAndLoseAnother();
        expect(manager.peers.ready, 'handshaking').to.equal(true);
        ws.onclose({ code: 1006 });

        expect(manager.peers.ready).to.equal(false);
        sinon.assert.calledOnce(below);
      });
    });
  });

  describe('add', () => {
    it('should create FluxPeerSocket, insert into map and correct direction set', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(peer).to.be.instanceOf(FluxPeerSocket);
      expect(manager.has('10.0.0.1:16127')).to.equal(true);
      expect(manager.get('10.0.0.1:16127')).to.equal(peer);
      expect(manager.outboundCount).to.equal(1);
      expect(manager.inboundCount).to.equal(0);
    });

    it('should add inbound peer to inbound set', () => {
      const ws = createMockWs('10.0.0.2', '16127');
      const peer = manager.add(ws, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      expect(peer).to.be.instanceOf(FluxPeerSocket);
      expect(manager.inboundCount).to.equal(1);
      expect(manager.outboundCount).to.equal(0);
    });

    it('should return the created FluxPeerSocket', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(peer).to.be.instanceOf(FluxPeerSocket);
      expect(peer.ip).to.equal('10.0.0.1');
      expect(peer.port).to.equal('16127');
      expect(peer.direction).to.equal('outbound');
    });

    it('should convert port to string', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', 16127, { source: PEER_SOURCE.RANDOM });
      expect(peer.port).to.equal('16127');
      expect(peer.key).to.equal('10.0.0.1:16127');
    });

    // `peerThresholdReached` is a latched edge, cleared only below the DEGRADED
    // level, so after it has fired it says nothing about a pool that has since
    // lost a member. A listener that has to top such a pool back up hears about
    // every join or it hears about none of the ones that matter.
    it('announces every connection, not only the one that crosses the threshold', () => {
      const joined = [];
      const crossings = [];
      manager.on('peerConnected', (key) => joined.push(key));
      manager.on('peerThresholdReached', (count) => crossings.push(count));

      // appSyncPeerThreshold is 12, so the edge fires on the twelfth and the
      // three after it are the ones a latched edge cannot report.
      const total = 15;
      for (let i = 1; i <= total; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }

      expect(joined.length, 'a connection went unannounced').to.equal(total);
      expect(crossings, 'the threshold is an edge and fires once').to.deep.equal([12]);
      expect(joined.slice(12), 'the connections after the edge were not announced').to.deep.equal([
        '10.0.0.13:16127', '10.0.0.14:16127', '10.0.0.15:16127',
      ]);
    });

    // ORDER IS PART OF THE CONTRACT, not an accident of where the emits sit.
    //
    // A listener that starts per-connection work on peerConnected and reads the result of
    // that work on peerThresholdReached needs the connection handled first. policyStore is
    // exactly that listener: it asks each arriving peer for policy, and when the set is full
    // and every ask has come back empty it seeds from the published source. With the edge
    // emitted first, the peer that CROSSED the threshold has not been asked at the moment
    // the set is declared full - so "nobody has policy" would be decided over a peer nobody
    // had spoken to yet.
    it('announces the connection before it announces that the set is full', () => {
      const order = [];
      manager.on('peerConnected', () => order.push('connected'));
      manager.on('peerThresholdReached', () => order.push('threshold'));

      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }

      expect(order.slice(-2), 'the crossing peer is announced, then the crossing')
        .to.deep.equal(['connected', 'threshold']);
    });

    // A FALL THIS NODE CAUSED IS NOT THE NETWORK FAILING. disconnectAll() drops
    // every peer when confirmation is lost, which crosses the degraded
    // threshold exactly as an outage does. A listener counting peer-set
    // collapses to decide whether this node is fit to serve must be able to
    // tell them apart, and it cannot infer it from acceptingConnections, which
    // is also false before the node has ever been confirmed.
    it('says whether a fall below the threshold was this node tearing its own set down', () => {
      const falls = [];
      manager.on('peersBelowThreshold', (count, info) => falls.push(info));
      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }

      // Peers going one at a time until the count crosses below four.
      for (let i = 12; i >= 4; i -= 1) manager.remove(`10.0.0.${i}:16127`, 1006);

      expect(falls.length, 'the fall edge did not fire').to.equal(1);
      expect(falls[0].deliberate, 'peers lost to the network were reported as our own teardown').to.equal(false);

      // And the other way: a full teardown from confirmation loss.
      manager.allowConnections();
      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.1.0.${i}`, '16127'), `10.1.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      manager.disconnectAll();

      expect(falls.length).to.equal(2);
      expect(falls[1].deliberate, 'our own teardown was reported as a network failure').to.equal(true);
    });

    // The flag is held for the WHOLE teardown loop, not around one eviction:
    // the edge fires from inside it, on whichever removal takes the count under
    // the threshold, and nothing outside the loop knows which one that is.
    it('clears the teardown mark once disconnectAll has finished', () => {
      const falls = [];
      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      manager.disconnectAll();
      manager.allowConnections();
      manager.on('peersBelowThreshold', (count, info) => falls.push(info));

      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.2.0.${i}`, '16127'), `10.2.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      for (let i = 12; i >= 4; i -= 1) manager.remove(`10.2.0.${i}:16127`, 1006);

      expect(falls.length).to.equal(1);
      expect(falls[0].deliberate, 'the mark outlived the teardown that set it').to.equal(false);
    });

    // THE BAND BETWEEN THE TWO THRESHOLDS IS LOAD-BEARING, and nothing said so.
    // The orchestrator's block fallback now only advances while the peer set is
    // up and is zeroed when it is lost, and it learns both from these two edges
    // alone. If a fall from 12 to 5 emitted peersBelowThreshold, a node
    // oscillating inside the band would reset its budget continuously and could
    // never reach readiness at all - which is the failure the hysteresis exists
    // to prevent and which no test here would have caught.
    it('emits neither edge while the count moves inside the hysteresis band', () => {
      const up = [];
      const down = [];
      manager.on('peerThresholdReached', (count) => up.push(count));
      manager.on('peersBelowThreshold', (count) => down.push(count));

      // appSyncPeerThreshold 12 up, appSyncDegradedThreshold 4 down.
      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      expect(up, 'the rise fires at the threshold').to.deep.equal([12]);

      // 12 -> 5: seven peers gone, every count in the band, no edge either way.
      for (let i = 12; i >= 6; i -= 1) {
        manager.remove(`10.0.0.${i}:16127`, 1006);
      }
      expect(manager.getNumberOfPeers()).to.equal(5);
      expect(down, 'a fall to 5 is inside the band and must announce nothing').to.deep.equal([]);

      // 5 -> 11 and back to 5: still no edge, because 11 is short of the rise.
      for (let i = 6; i <= 11; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      expect(manager.getNumberOfPeers()).to.equal(11);
      for (let i = 11; i >= 6; i -= 1) {
        manager.remove(`10.0.0.${i}:16127`, 1006);
      }
      expect(up, 'eleven peers is not the rise').to.deep.equal([12]);
      expect(down, 'churn inside the band announced a loss').to.deep.equal([]);

      // 5 -> 3 crosses the fall, and only then.
      manager.remove('10.0.0.5:16127', 1006);
      expect(down, 'four peers is the threshold, not below it').to.deep.equal([]);
      manager.remove('10.0.0.4:16127', 1006);
      expect(down, 'the fall fires below the degraded threshold').to.deep.equal([3]);
    });

    // The counterpart of peerConnected, and the reason a sync waiting on this
    // peer does not have to wait out a deadline to learn the answer is not
    // coming.
    it('announces the connection that ended when a peer goes', () => {
      const seen = [];
      const first = manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });
      manager.on('peerDisconnected', (key, connectionId) => seen.push({ key, connectionId }));

      manager.remove('10.0.0.1:16127', 1006);

      expect(seen).to.deep.equal([{ key: '10.0.0.1:16127', connectionId: first.connectionId }]);
    });

    it('announces nothing when the peer was not there', () => {
      const seen = [];
      manager.on('peerDisconnected', (key) => seen.push(key));

      manager.remove('203.0.113.9:16127', 1006);

      expect(seen).to.deep.equal([]);
    });
  });

  describe('noteAuthenticatedLinkGained', () => {
    it('announces the key whose joined link authenticated', () => {
      const gained = [];
      manager.on('authenticatedLinkGained', (key) => gained.push(key));

      manager.noteAuthenticatedLinkGained('10.0.0.1:16127');

      expect(gained).to.deep.equal(['10.0.0.1:16127']);
    });
  });

  describe('remove', () => {
    it('announces a lost authenticated link, and nothing for a link that was not authenticated', () => {
      const lost = [];
      manager.on('authenticatedLinkLost', (key) => lost.push(key));
      const authenticated = manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      authenticated.link = { authenticated: true };
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });

      manager.remove('10.0.0.1:16127', 1006);
      manager.remove('10.0.0.2:16127', 1006);

      expect(lost).to.deep.equal(['10.0.0.1:16127']);
    });

    it('neither counts toward instability nor redials a link closed for not being an Arcane one', () => {
      for (let i = 0; i < 10; i += 1) {
        manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.ARCANE });
        manager.remove('10.0.0.1:16127', CLOSE_CODES.NOT_ARCANE_LINK);
      }

      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(false);
      expect(manager.getReconnectCandidates().map((c) => c.key)).to.not.include('10.0.0.1:16127');
    });

    it('still counts another close toward instability', () => {
      for (let i = 0; i < 10; i += 1) {
        manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.remove('10.0.0.1:16127', 1006);
      }

      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(true);
    });

    it('should delete from map and correct direction set, return removed peer', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const removed = manager.remove('10.0.0.1:16127');

      expect(removed).to.equal(peer);
      expect(manager.has('10.0.0.1:16127')).to.equal(false);
      expect(manager.outboundCount).to.equal(0);
    });

    it('should return null for non-existent key', () => {
      const removed = manager.remove('1.2.3.4:16127');
      expect(removed).to.equal(null);
    });

    it('should not affect wrong direction set (no-op on other set)', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      manager.remove('10.0.0.1:16127');

      expect(manager.outboundCount).to.equal(0);
      expect(manager.inboundCount).to.equal(1);
    });

    it('should call trackDisconnect', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      sinon.spy(manager, 'trackDisconnect');

      manager.remove('10.0.0.1:16127');

      sinon.assert.calledOnce(manager.trackDisconnect);
      sinon.assert.calledWith(manager.trackDisconnect, '10.0.0.1', '16127');
    });
  });

  // The mock socket's close() is a stub: readyState never advances and onclose never
  // fires, which is a socket whose peer does not answer the close frame. Every
  // assertion below is made in that state, because it is the one where waiting on the
  // socket and acting on the decision give different answers.
  describe('evict', () => {
    it('should remove the peer without waiting for the socket to close', () => {
      const ws = createMockWs('10.0.0.1');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const evicted = manager.evict('10.0.0.1:16127', CLOSE_CODES.NODE_UNCONFIRMED, 'node unconfirmed');

      expect(evicted).to.equal(peer);
      expect(manager.has('10.0.0.1:16127')).to.equal(false);
      expect(manager.outboundCount).to.equal(0);
      expect(ws.onclose).to.equal(null);
    });

    it('should send the close frame, so the remote still decides on the code we sent', () => {
      const ws = createMockWs('10.0.0.1');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      manager.evict('10.0.0.1:16127', CLOSE_CODES.NODE_UNCONFIRMED, 'node unconfirmed');

      sinon.assert.calledOnceWithExactly(ws.close, CLOSE_CODES.NODE_UNCONFIRMED, 'node unconfirmed');
    });

    it('should leave a late close unable to remove a second time', () => {
      const ws = createMockWs('10.0.0.1');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.evict('10.0.0.1:16127', CLOSE_CODES.NODE_UNCONFIRMED);

      // The handshake completing later has no handler to run, and the key is gone.
      expect(ws.onclose).to.equal(null);
      expect(manager.remove('10.0.0.1:16127')).to.equal(null);
    });

    it('should return null for a peer it does not hold', () => {
      expect(manager.evict('1.2.3.4:16127', CLOSE_CODES.NODE_UNCONFIRMED)).to.equal(null);
    });
  });

  // A send fails only when the socket is not open, which is exactly when close()
  // can achieve nothing - so the path that reacts to a failed send has to remove
  // the peer itself, or the peer stays in the map holding a slot no reconnect is
  // dialled for and offering itself as a sync source.
  describe('broadcast to a peer that cannot receive', () => {
    it('drops the peer from the map, not just from the socket', async () => {
      const ws = createMockWs('10.0.0.1');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      ws.readyState = WebSocket.CLOSED; // send() refuses, which is how this path is reached

      await manager.broadcast('anything', { direction: DIRECTION.OUTBOUND, delayMs: 0 });

      expect(manager.has('10.0.0.1:16127'), 'peer survived a send it could not receive').to.equal(false);
      expect(manager.outboundCount).to.equal(0);
      expect(ws.onclose).to.equal(null);
    });

    it('keeps sending to the peers that can receive', async () => {
      const dead = createMockWs('10.0.0.1');
      const alive = createMockWs('10.1.0.1');
      manager.add(dead, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(alive, '10.1.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      dead.readyState = WebSocket.CLOSED;

      await manager.broadcast('anything', { direction: DIRECTION.OUTBOUND, delayMs: 0 });

      expect(manager.has('10.0.0.1:16127')).to.equal(false);
      expect(manager.has('10.1.0.1:16127')).to.equal(true);
      sinon.assert.called(alive.send);
    });
  });

  describe('disconnectAll', () => {
    /** Twelve peers in distinct /16 groups - the production sync threshold. */
    function addTwelvePeers(mgr) {
      const peers = [];
      for (let i = 0; i < 12; i += 1) {
        const ip = `10.${i}.0.1`;
        peers.push(mgr.add(createMockWs(ip), ip, '16127', { source: PEER_SOURCE.RANDOM }));
      }
      return peers;
    }

    it('should empty the peer map even though no socket reports closing', () => {
      addTwelvePeers(manager);
      expect(manager.outboundCount).to.equal(12);

      manager.disconnectAll();

      expect(manager.outboundCount).to.equal(0);
    });

    it('should drop below the degraded threshold as it goes', () => {
      const belowThreshold = sinon.stub();
      manager.on('peersBelowThreshold', belowThreshold);
      addTwelvePeers(manager);

      manager.disconnectAll();

      sinon.assert.calledOnce(belowThreshold);
      sinon.assert.calledWith(belowThreshold, sinon.match((n) => n < 4));
    });

    it('should stop accepting connections', () => {
      addTwelvePeers(manager);

      manager.disconnectAll();

      expect(manager.acceptingConnections).to.equal(false);
    });

    it('should send every peer the close frame', () => {
      const peers = addTwelvePeers(manager);

      manager.disconnectAll();

      peers.forEach((peer) => {
        sinon.assert.calledOnceWithExactly(peer.ws.close, CLOSE_CODES.NODE_UNCONFIRMED, 'node unconfirmed');
      });
    });
  });

  describe('dropAllConnections', () => {
    function addPeers(mgr, prefix, n = 12) {
      const peers = [];
      for (let i = 0; i < n; i += 1) {
        const ip = `${prefix}.${i}.0.1`;
        peers.push(mgr.add(createMockWs(ip), ip, '16127', { source: PEER_SOURCE.RANDOM }));
      }
      return peers;
    }

    beforeEach(() => {
      manager.allowConnections();
    });

    it('closes every connection as dead and keeps accepting new ones', () => {
      const peers = addPeers(manager, '10');

      expect(manager.dropAllConnections()).to.equal(12);

      expect(manager.getNumberOfPeers()).to.equal(0);
      expect(manager.acceptingConnections).to.equal(true);
      peers.forEach((peer) => {
        sinon.assert.calledOnceWithExactly(peer.ws.close, CLOSE_CODES.DEAD_CONNECTION, 'address moved');
      });
    });

    it('queues every dropped outbound peer to be dialled again', () => {
      addPeers(manager, '10');

      manager.dropAllConnections();

      expect(manager.getReconnectQueue().size).to.equal(12);
    });

    it('reports the fall as this node\'s own teardown', () => {
      const falls = [];
      manager.on('peersBelowThreshold', (count, info) => falls.push(info));
      addPeers(manager, '10');

      manager.dropAllConnections();

      expect(falls).to.have.lengthOf(1);
      expect(falls[0].deliberate).to.equal(true);
    });

    it('re-arms the threshold, so it fires again once the set is rebuilt', () => {
      const crossings = [];
      manager.on('peerThresholdReached', (count) => crossings.push(count));
      addPeers(manager, '10');

      manager.dropAllConnections();
      addPeers(manager, '11');

      expect(crossings).to.deep.equal([12, 12]);
    });
  });

  describe('has / get', () => {
    it('should return true/peer for existing key', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(manager.has('10.0.0.1:16127')).to.equal(true);
      expect(manager.get('10.0.0.1:16127')).to.equal(peer);
    });

    it('should return false/undefined for non-existent key', () => {
      expect(manager.has('1.2.3.4:16127')).to.equal(false);
      expect(manager.get('1.2.3.4:16127')).to.equal(undefined);
    });
  });

  describe('iteration', () => {
    beforeEach(() => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.3', '16127'), '10.0.0.3', '16127', { source: PEER_SOURCE.INBOUND });
    });

    it('outboundValues should yield only outbound peers', () => {
      const outbound = [...manager.outboundValues()];
      expect(outbound).to.have.lengthOf(2);
      outbound.forEach((p) => expect(p.direction).to.equal('outbound'));
    });

    it('inboundValues should yield only inbound peers', () => {
      const inbound = [...manager.inboundValues()];
      expect(inbound).to.have.lengthOf(1);
      inbound.forEach((p) => expect(p.direction).to.equal('inbound'));
    });

    it('allValues should yield all peers', () => {
      const all = [...manager.allValues()];
      expect(all).to.have.lengthOf(3);
    });
  });

  describe('counts', () => {
    it('should return correct outboundCount, inboundCount, getNumberOfPeers', () => {
      expect(manager.outboundCount).to.equal(0);
      expect(manager.inboundCount).to.equal(0);
      expect(manager.getNumberOfPeers()).to.equal(0);

      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.add(createMockWs('10.0.0.3', '16127'), '10.0.0.3', '16127', { source: PEER_SOURCE.RANDOM });

      expect(manager.outboundCount).to.equal(2);
      expect(manager.inboundCount).to.equal(1);
      expect(manager.getNumberOfPeers()).to.equal(3);
    });
  });

  describe('pingAll', () => {
    it('should call ping() on each peer', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = WebSocket.OPEN;
      ws2.readyState = WebSocket.OPEN;

      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      manager.pingAll();

      sinon.assert.calledOnce(ws1.ping);
      sinon.assert.calledOnce(ws2.ping);
    });
  });

  describe('onPingSent auto-close', () => {
    it('should close the connection when missedPongs reaches 3', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      peer.onPingSent(); // in flight, missedPongs = 0
      peer.onPingSent(); // missedPongs = 1
      peer.onPingSent(); // missedPongs = 2
      sinon.assert.notCalled(ws.close);

      peer.onPingSent(); // missedPongs = 3 — should terminate
      sinon.assert.calledOnce(ws.terminate);
    });

    it('should not close if pongs are received', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      peer.onPingSent(); // missedPongs = 1
      peer.onPingSent(); // missedPongs = 2
      peer.onPongReceived(); // missedPongs = 0
      peer.onPingSent(); // missedPongs = 1
      peer.onPingSent(); // missedPongs = 2
      sinon.assert.notCalled(ws.close);
    });
  });

  describe('trackDisconnect / isUnstable', () => {
    it('should mark node unstable after threshold disconnects', () => {
      for (let i = 0; i < 5; i += 1) {
        manager.trackDisconnect('10.0.0.1', '16127');
      }

      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(true);
    });

    it('should not be unstable below threshold', () => {
      for (let i = 0; i < 4; i += 1) {
        manager.trackDisconnect('10.0.0.1', '16127');
      }

      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(false);
    });

    it('should return false when no tracking data exists', () => {
      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(false);
    });

    it('should return false when window expired', () => {
      // Manually set entry with expired window
      manager.setUnstableEntry('10.0.0.1:16127', {
        disconnects: 10,
        firstDisconnect: Date.now() - (3 * 60 * 60 * 1000), // 3 hours ago (beyond 2h window)
      });

      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(false);
      // Should also clean up expired entry
      expect(manager.hasUnstableEntry('10.0.0.1:16127')).to.equal(false);
    });

    it('trackDisconnect should reset when window expires', () => {
      manager.setUnstableEntry('10.0.0.1:16127', {
        disconnects: 10,
        firstDisconnect: Date.now() - (3 * 60 * 60 * 1000),
      });

      manager.trackDisconnect('10.0.0.1', '16127');

      const entry = manager.getUnstableEntry('10.0.0.1:16127');
      expect(entry.disconnects).to.equal(1);
    });
  });

  describe('pruneUnstableList', () => {
    it('should remove expired entries', () => {
      manager.setUnstableEntry('10.0.0.1:16127', {
        disconnects: 5,
        firstDisconnect: Date.now() - (3 * 60 * 60 * 1000), // expired
      });
      manager.setUnstableEntry('10.0.0.2:16127', {
        disconnects: 3,
        firstDisconnect: Date.now(), // not expired
      });

      manager.pruneUnstableList();

      expect(manager.hasUnstableEntry('10.0.0.1:16127')).to.equal(false);
      expect(manager.hasUnstableEntry('10.0.0.2:16127')).to.equal(true);
    });
  });

  describe('getRandomPeer', () => {
    it('should return a peer from the correct direction', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.3', '16127'), '10.0.0.3', '16127', { source: PEER_SOURCE.INBOUND });

      const outPeer = manager.getRandomPeer('outbound');
      expect(outPeer).to.be.instanceOf(FluxPeerSocket);
      expect(outPeer.direction).to.equal('outbound');

      const inPeer = manager.getRandomPeer('inbound');
      expect(inPeer).to.be.instanceOf(FluxPeerSocket);
      expect(inPeer.direction).to.equal('inbound');
    });

    it('should return null when no peers of that direction exist', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const result = manager.getRandomPeer('inbound');
      expect(result).to.equal(null);
    });

    it('should return null when no peers at all', () => {
      expect(manager.getRandomPeer('outbound')).to.equal(null);
      expect(manager.getRandomPeer('inbound')).to.equal(null);
    });
  });

  describe('findByIp', () => {
    beforeEach(() => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.1', '16128'), '10.0.0.1', '16128', { source: PEER_SOURCE.INBOUND });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });
    });

    it('should find all peers matching IP when no direction filter', () => {
      const results = manager.findByIp('10.0.0.1');
      expect(results).to.have.lengthOf(2);
      results.forEach((p) => expect(p.ip).to.equal('10.0.0.1'));
    });

    it('should filter by direction when specified', () => {
      const outbound = manager.findByIp('10.0.0.1', 'outbound');
      expect(outbound).to.have.lengthOf(1);
      expect(outbound[0].direction).to.equal('outbound');

      const inbound = manager.findByIp('10.0.0.1', 'inbound');
      expect(inbound).to.have.lengthOf(1);
      expect(inbound[0].direction).to.equal('inbound');
    });

    it('should return empty array when no match', () => {
      const results = manager.findByIp('99.99.99.99');
      expect(results).to.deep.equal([]);
    });
  });

  describe('allPeersDown', () => {
    it('should return true when empty', () => {
      expect(manager.allPeersDown()).to.equal(true);
    });

    it('should return false when peers exist', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.allPeersDown()).to.equal(false);
    });
  });

  describe('getStats', () => {
    it('should return correct diagnostics', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      const ws3 = createMockWs('10.0.0.3', '16127');

      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const peer2 = manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.add(ws3, '10.0.0.3', '16127', { source: PEER_SOURCE.RANDOM });

      // Make one peer dead
      peer2.missedPongs = 5;

      // Add a reconnect entry and unstable entry
      manager.queueReconnect('10.0.0.4', '16127');
      manager.trackDisconnect('10.0.0.5', '16127');

      const stats = manager.getStats();
      expect(stats).to.deep.equal({
        inbound: 1,
        outbound: 2,
        total: 3,
        dead: 1,
        reconnectQueue: 1,
        unstable: 1,
        peerTopology: 0,
      });
    });

    it('should return zeroes when empty', () => {
      const stats = manager.getStats();
      expect(stats).to.deep.equal({
        inbound: 0,
        outbound: 0,
        total: 0,
        dead: 0,
        reconnectQueue: 0,
        unstable: 0,
        peerTopology: 0,
      });
    });
  });

  describe('reset', () => {
    it('should empty everything', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.queueReconnect('10.0.0.3', '16127');
      manager.trackDisconnect('10.0.0.4', '16127');

      manager.reset();

      expect(manager.getNumberOfPeers()).to.equal(0);
      expect(manager.outboundCount).to.equal(0);
      expect(manager.inboundCount).to.equal(0);
      expect(manager.getReconnectQueue().size).to.equal(0);
      expect(manager.unstableCount).to.equal(0);
    });
  });

  describe('broadcast', () => {
    it('should send data to all peers when no direction specified', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      const ws3 = createMockWs('10.0.0.3', '16127');
      ws1.readyState = 1; // WebSocket.OPEN
      ws2.readyState = 1;
      ws3.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.add(ws3, '10.0.0.3', '16127', { source: PEER_SOURCE.RANDOM });

      await manager.broadcast('hello');

      sinon.assert.calledOnce(ws1.send);
      sinon.assert.calledOnce(ws2.send);
      sinon.assert.calledOnce(ws3.send);
    });

    // The peers are taken once, both directions together, and sent to one after
    // another. A peer that links while the sends are under way learns the message
    // from the state sync its link starts.
    describe('to every peer', () => {
      let clock;
      beforeEach(() => { clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
      afterEach(() => clock.restore());

      it('sends to the inbound peers straight after the outbound ones', async () => {
        const out = createMockWs('10.0.0.1', '16127');
        const inb = createMockWs('10.0.0.2', '16127');
        out.readyState = 1;
        inb.readyState = 1;
        manager.add(out, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.add(inb, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

        const sending = manager.broadcast('hello', { delayMs: 1 });
        await clock.tickAsync(10);

        sinon.assert.calledOnce(out.send);
        sinon.assert.calledOnce(inb.send);
        await sending;
      });

      it('does not send to a peer that links while the sends are under way', async () => {
        const out = createMockWs('10.0.0.1', '16127');
        out.readyState = 1;
        manager.add(out, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

        const sending = manager.broadcast('hello', { delayMs: 1 });
        const late = createMockWs('10.0.0.2', '16127');
        late.readyState = 1;
        manager.add(late, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
        await clock.tickAsync(1000);
        await sending;

        sinon.assert.calledOnce(out.send);
        sinon.assert.notCalled(late.send);
      });
    });

    it('should send only to outbound when direction is outbound', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = 1;
      ws2.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      await manager.broadcast('hello', { direction: 'outbound' });

      sinon.assert.calledOnce(ws1.send);
      sinon.assert.notCalled(ws2.send);
    });

    it('should send only to inbound when direction is inbound', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = 1;
      ws2.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      await manager.broadcast('hello', { direction: 'inbound' });

      sinon.assert.notCalled(ws1.send);
      sinon.assert.calledOnce(ws2.send);
    });

    it('should skip excluded peer', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = 1;
      ws2.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });

      await manager.broadcast('hello', { exclude: '10.0.0.1:16127' });

      sinon.assert.notCalled(ws1.send);
      sinon.assert.calledOnce(ws2.send);
    });

    it('should close peer with correct code on send failure', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = WebSocket.CLOSED; // will fail to send
      ws2.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      await manager.broadcast('hello');

      // outbound peer closed with 4009
      sinon.assert.calledOnce(ws1.close);
      sinon.assert.calledWith(ws1.close, 4009, 'send failure');
      // inbound peer sent successfully
      sinon.assert.calledOnce(ws2.send);
    });

    it('should close inbound peer with 4010 on send failure', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      ws1.readyState = WebSocket.CLOSED;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.INBOUND });

      await manager.broadcast('hello');

      sinon.assert.calledOnce(ws1.close);
      sinon.assert.calledWith(ws1.close, 4010, 'send failure');
    });
  });

  describe('getIpGroup', () => {
    it('should return first two octets', () => {
      expect(FluxPeerManager.getIpGroup('192.168.1.1')).to.equal('192.168');
      expect(FluxPeerManager.getIpGroup('10.0.0.1')).to.equal('10.0');
      expect(FluxPeerManager.getIpGroup('172.16.5.200')).to.equal('172.16');
    });

    it('should return ip as-is for non-standard formats', () => {
      expect(FluxPeerManager.getIpGroup('localhost')).to.equal('localhost');
    });
  });

  describe('IP group tracking', () => {
    it('should track IP groups on add and remove', () => {
      const ws1 = createMockWs('192.168.1.1', '16127');
      const ws2 = createMockWs('192.168.1.2', '16128');
      manager.add(ws1, '192.168.1.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '192.168.1.2', '16128', { source: PEER_SOURCE.RANDOM });

      expect(manager.isIpGroupConnected('192.168', 'outbound')).to.equal(true);
      expect(manager.isIpGroupConnected('192.168', 'inbound')).to.equal(false);
      expect(manager.getUniqueIpCount('outbound')).to.equal(2);

      manager.remove('192.168.1.1:16127');

      expect(manager.isIpGroupConnected('192.168', 'outbound')).to.equal(true); // still have .1.2
      expect(manager.getUniqueIpCount('outbound')).to.equal(1);

      manager.remove('192.168.1.2:16128');

      expect(manager.isIpGroupConnected('192.168', 'outbound')).to.equal(false);
      expect(manager.getUniqueIpCount('outbound')).to.equal(0);
    });

    it('should track different directions independently', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      expect(manager.isIpGroupConnected('10.0', 'outbound')).to.equal(true);
      expect(manager.isIpGroupConnected('10.0', 'inbound')).to.equal(true);
      expect(manager.getUniqueIpCount('outbound')).to.equal(1);
      expect(manager.getUniqueIpCount('inbound')).to.equal(1);
    });

    it('getConnectedIpGroups should return set of groups', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('172.16.0.1', '16127'), '172.16.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('192.168.1.1', '16127'), '192.168.1.1', '16127', { source: PEER_SOURCE.INBOUND });

      const outGroups = manager.getConnectedIpGroups('outbound');
      expect(outGroups).to.deep.equal(new Set(['10.0', '172.16']));

      const inGroups = manager.getConnectedIpGroups('inbound');
      expect(inGroups).to.deep.equal(new Set(['192.168']));
    });
  });

  describe('needsMorePeers', () => {
    it('should return true when below max count', () => {
      expect(manager.needsMorePeers('outbound')).to.equal(true);
    });

    it('should return true when at max count but below unique IP threshold', () => {
      // Add 14 outbound peers all from same IP (different ports)
      for (let i = 0; i < 14; i += 1) {
        const port = String(16127 + i);
        manager.add(createMockWs('10.0.0.1', port), '10.0.0.1', port, { source: PEER_SOURCE.RANDOM });
      }
      expect(manager.outboundCount).to.equal(14);
      expect(manager.getUniqueIpCount('outbound')).to.equal(1);
      // Still needs more because uniqueIps (1) < minUniqueIps (9)
      expect(manager.needsMorePeers('outbound')).to.equal(true);
    });

    it('should return false when both thresholds met', () => {
      // Add 14 outbound peers with 9+ unique IPs
      for (let i = 0; i < 14; i += 1) {
        const ip = `10.${i}.0.1`;
        const port = '16127';
        manager.add(createMockWs(ip, port), ip, port, { source: PEER_SOURCE.RANDOM });
      }
      expect(manager.outboundCount).to.equal(14);
      expect(manager.getUniqueIpCount('outbound')).to.equal(14);
      expect(manager.needsMorePeers('outbound')).to.equal(false);
    });

    it('should use custom thresholds', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.1.0.1', '16127'), '10.1.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(manager.needsMorePeers('outbound', { maxCount: 2, minUniqueIps: 2 })).to.equal(false);
      expect(manager.needsMorePeers('outbound', { maxCount: 3, minUniqueIps: 2 })).to.equal(true);
    });
  });

  describe('canAcceptPeer', () => {
    it('should reject already connected peer', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.canAcceptPeer('10.0.0.1', '16127', 'outbound', '192.168')).to.equal(false);
    });

    it('should reject peer in same IP group as self', () => {
      expect(manager.canAcceptPeer('192.168.1.5', '16127', 'outbound', '192.168')).to.equal(false);
    });

    it('should reject peer whose IP group already has a connection in that direction', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      // Same /16 group (10.0), different IP
      expect(manager.canAcceptPeer('10.0.0.2', '16127', 'outbound', '192.168')).to.equal(false);
    });

    it('should accept peer in different IP group with no conflicts', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.canAcceptPeer('172.16.0.1', '16127', 'outbound', '192.168')).to.equal(true);
    });

    it('should allow same IP group in different direction', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      // Same group but inbound direction — allowed
      expect(manager.canAcceptPeer('10.0.0.2', '16127', 'inbound', '192.168')).to.equal(true);
    });
  });


  describe('validateAndAddInbound', () => {
    it('should add valid inbound peer', () => {
      manager.numberOfFluxNodes = 10000;
      const ws = createMockWs('8.8.8.8', '16127');
      ws.close = sinon.stub();

      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));

      expect(manager.inboundCount).to.equal(1);
      expect(manager.has('8.8.8.8:16127')).to.equal(true);
    });

    it('should use default port 16127 when not provided', () => {
      manager.numberOfFluxNodes = 10000;
      const ws = createMockWs('8.8.8.8', '16127');

      manager.validateAndAddInbound(ws, createMockReq('8.8.8.8'));

      expect(manager.has('8.8.8.8:16127')).to.equal(true);
    });

    it('should reject when max connections reached', (done) => {
      manager.numberOfFluxNodes = 0; // maxCon = max(4*minIncoming, 0) = 4*minIncoming
      // Fill up inbound to exceed max
      for (let i = 0; i < 200; i += 1) {
        const ip = `${100 + Math.floor(i / 256)}.${i % 256}.0.1`;
        manager.add(createMockWs(ip, '16127'), ip, '16127', { source: PEER_SOURCE.INBOUND });
      }

      const ws = createMockWs('8.8.8.8', '16127');
      ws.close = sinon.stub();

      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));

      // Close is called via setTimeout
      setTimeout(() => {
        sinon.assert.calledOnce(ws.close);
        sinon.assert.calledWith(ws.close, 4000, sinon.match(/Max number/));
        done();
      }, 1100);
    });

    // Valter's case: a caller claiming arcaneLink holds a socket in the handshake,
    // and the handshake never settles. Those sockets count toward maxCon.
    it('should refuse an inbound connection beyond maxCon while the earlier ones are still handshaking', () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      manager.numberOfFluxNodes = 0;
      manager.linkHandshake = () => new Promise(() => {});
      const maxCon = 4 * config.fluxapps.minIncoming;
      const arcane = (ip) => createMockReq(ip, { 'x-flux-capabilities': 'arcaneLink' });
      const sockets = [];
      for (let i = 0; i <= maxCon; i += 1) {
        const ip = `8.8.${Math.floor(i / 250)}.${(i % 250) + 1}`;
        const ws = createMockWs(ip);
        sockets.push(ws);
        manager.validateAndAddInbound(ws, '16127', arcane(ip));
      }
      expect(manager.inboundCount, 'none has joined').to.equal(0);
      expect(manager.connectionTo('8.8.0.1:16127'), 'the first is held, handshaking').to.not.equal(undefined);

      const extra = createMockWs('9.9.9.9');
      manager.validateAndAddInbound(extra, '16127', arcane('9.9.9.9'));
      clock.tick(1000);

      sinon.assert.calledWith(extra.close, CLOSE_CODES.MAX_CONNECTIONS, sinon.match(/Max number/));
      expect(manager.connectionTo('9.9.9.9:16127')).to.equal(undefined);
      sockets.forEach((ws) => sinon.assert.notCalled(ws.close));
      clock.restore();
    });

    it('should refuse a path port that is not one of allowedPorts, or not written as one', () => {
      manager.numberOfFluxNodes = 10000;
      ['16128', '016127', '16127 ', '+16127', '0'].forEach((port) => {
        const ws = createMockWs('8.8.8.8');
        manager.validateAndAddInbound(ws, port, createMockReq('8.8.8.8'));
        sinon.assert.calledWith(ws.close, CLOSE_CODES.PORT_NOT_ALLOWED, 'port not allowed');
      });
      expect(manager.inboundCount).to.equal(0);

      const allowed = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(allowed, '16197', createMockReq('8.8.8.8'));
      expect(manager.has('8.8.8.8:16197')).to.equal(true);
    });

    it('should reject private IPs', (done) => {
      manager.numberOfFluxNodes = 10000;
      const ws = createMockWs('10.0.0.1', '16127');
      ws.close = sinon.stub();

      manager.validateAndAddInbound(ws, '16127', createMockReq('10.0.0.1'));

      setTimeout(() => {
        sinon.assert.calledOnce(ws.close);
        sinon.assert.calledWith(ws.close, 4002, sinon.match(/internal IP/));
        expect(manager.inboundCount).to.equal(0);
        done();
      }, 1100);
    });

    it('should reject duplicate peers', (done) => {
      manager.numberOfFluxNodes = 10000;
      const ws1 = createMockWs('8.8.8.8', '16127');
      manager.add(ws1, '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });

      const ws2 = createMockWs('8.8.8.8', '16127');
      ws2.close = sinon.stub();

      manager.validateAndAddInbound(ws2, '16127', createMockReq('8.8.8.8'));

      setTimeout(() => {
        sinon.assert.calledOnce(ws2.close);
        sinon.assert.calledWith(ws2.close, CLOSE_CODES.DUPLICATE_PEER, sinon.match(/already connected/));
        expect(manager.inboundCount).to.equal(1);
        done();
      }, 1100);
    });

    it('should extract IPv4 from IPv6-mapped address', () => {
      manager.numberOfFluxNodes = 10000;
      const ws = createMockWs('8.8.8.8', '16127');

      manager.validateAndAddInbound(ws, '16127', createMockReq('::ffff:8.8.8.8'));

      expect(manager.has('8.8.8.8:16127')).to.equal(true);
    });

    // Both ends dialed at once: this node holds its own outbound dial to the peer
    // when the peer's dial arrives. The pair keeps the one the lower address dialed.
    describe('an inbound dial crossing a held outbound one', () => {
      let held;
      let crossing;

      beforeEach(() => {
        manager.numberOfFluxNodes = 10000;
        held = createMockWs('8.8.8.8', '16127');
        manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
        expect(manager.get('8.8.8.8:16127').direction, 'the held connection is this node\'s dial').to.equal(DIRECTION.OUTBOUND);
        crossing = createMockWs('8.8.8.8', '16127');
      });

      it('replaces the held outbound when the peer has the lower address', () => {
        manager.setOwnSocketAddress('9.9.9.9:16127');
        const resolve = sinon.spy(manager, 'resolveCrossing');

        manager.validateAndAddInbound(crossing, '16127', createMockReq('8.8.8.8'));

        sinon.assert.calledOnceWithExactly(resolve, sinon.match({ key: '8.8.8.8:16127' }), DIRECTION.INBOUND);

        expect(manager.get('8.8.8.8:16127').direction).to.equal(DIRECTION.INBOUND);
        expect(manager.outboundCount).to.equal(0);
        expect(manager.inboundCount).to.equal(1);
        sinon.assert.calledWith(held.close, CLOSE_CODES.DUPLICATE_PEER);
        sinon.assert.notCalled(crossing.close);
      });

      it('refuses the inbound when this node has the lower address', (done) => {
        manager.setOwnSocketAddress('1.1.1.1:16127');
        const resolve = sinon.spy(manager, 'resolveCrossing');

        manager.validateAndAddInbound(crossing, '16127', createMockReq('8.8.8.8'));

        sinon.assert.calledOnceWithExactly(resolve, sinon.match({ key: '8.8.8.8:16127' }), DIRECTION.INBOUND);

        setTimeout(() => {
          sinon.assert.calledWith(crossing.close, CLOSE_CODES.DUPLICATE_PEER, sinon.match(/already connected/));
          sinon.assert.notCalled(held.close);
          expect(manager.get('8.8.8.8:16127').direction).to.equal(DIRECTION.OUTBOUND);
          done();
        }, 1100);
      });

      it('keeps the held outbound while this node does not know its own address', (done) => {
        manager.setOwnSocketAddress(null);

        manager.validateAndAddInbound(crossing, '16127', createMockReq('8.8.8.8'));

        setTimeout(() => {
          sinon.assert.calledWith(crossing.close, CLOSE_CODES.DUPLICATE_PEER, sinon.match(/already connected/));
          sinon.assert.notCalled(held.close);
          expect(manager.get('8.8.8.8:16127').direction).to.equal(DIRECTION.OUTBOUND);
          done();
        }, 1100);
      });
    });
  });

  describe('the crossing tie-break', () => {
    const peer = (direction, alive = true) => ({ key: '8.8.8.8:16127', direction, isAlive: alive });

    it('keeps the connection this node dialed when this node has the lower address', () => {
      manager.setOwnSocketAddress('1.1.1.1:16127');
      expect(manager.crossingSurvivor('8.8.8.8:16127')).to.equal(DIRECTION.OUTBOUND);
    });

    it('keeps the connection the peer dialed when the peer has the lower address', () => {
      manager.setOwnSocketAddress('9.9.9.9:16127');
      expect(manager.crossingSurvivor('8.8.8.8:16127')).to.equal(DIRECTION.INBOUND);
    });

    it('orders two nodes on one IP by port', () => {
      manager.setOwnSocketAddress('8.8.8.8:16137');
      expect(manager.crossingSurvivor('8.8.8.8:16127')).to.equal(DIRECTION.INBOUND);
    });

    it('names no survivor while this node does not know its own address', () => {
      manager.setOwnSocketAddress(null);
      expect(manager.crossingSurvivor('8.8.8.8:16127')).to.equal(null);
    });

    it('lets a newcomer replace a held connection that is no longer alive', () => {
      manager.setOwnSocketAddress(null);
      expect(manager.newcomerReplaces(peer(DIRECTION.INBOUND, false), DIRECTION.INBOUND)).to.equal(true);
      expect(manager.newcomerReplaces(peer(DIRECTION.OUTBOUND, false), DIRECTION.INBOUND)).to.equal(true);
    });

    it('never lets a newcomer replace a live held connection in the same direction', () => {
      manager.setOwnSocketAddress('1.1.1.1:16127');
      expect(manager.newcomerReplaces(peer(DIRECTION.OUTBOUND), DIRECTION.OUTBOUND)).to.equal(false);
      expect(manager.newcomerReplaces(peer(DIRECTION.INBOUND), DIRECTION.INBOUND)).to.equal(false);
    });

    it('settles a crossing on the same connection at both ends', () => {
      // This node at 1.1.1.1 and the peer at 8.8.8.8 each hold one of the two
      // connections when the other arrives, in either order: both keep 1.1.1.1's dial.
      manager.setOwnSocketAddress('1.1.1.1:16127');
      expect(manager.newcomerReplaces(peer(DIRECTION.INBOUND), DIRECTION.OUTBOUND), 'here, own dial beats the held inbound').to.equal(true);
      expect(manager.newcomerReplaces(peer(DIRECTION.OUTBOUND), DIRECTION.INBOUND), 'here, the held own dial stays').to.equal(false);
      const far = new FluxPeerManager();
      far.setOwnSocketAddress('8.8.8.8:16127');
      const nearPeer = (direction) => ({ key: '1.1.1.1:16127', direction, isAlive: true });
      expect(far.newcomerReplaces(nearPeer(DIRECTION.OUTBOUND), DIRECTION.INBOUND), 'there, 1.1.1.1\'s dial beats the held own dial').to.equal(true);
      expect(far.newcomerReplaces(nearPeer(DIRECTION.INBOUND), DIRECTION.OUTBOUND), 'there, the held 1.1.1.1 dial stays').to.equal(false);
    });
  });

  describe('resolveCrossing: one report per crossing', () => {
    const held = (direction, alive = true) => ({ key: '8.8.8.8:16127', direction, isAlive: alive });

    afterEach(() => {
      sinon.restore();
    });

    // Every way a crossing settles: which path decides it, and which side of the
    // peer this node's address falls on.
    const outcomes = [
      { own: '1.1.1.1:16127', newcomer: DIRECTION.OUTBOUND, held: DIRECTION.INBOUND, replaces: true, kept: DIRECTION.OUTBOUND },
      { own: '1.1.1.1:16127', newcomer: DIRECTION.INBOUND, held: DIRECTION.OUTBOUND, replaces: false, kept: DIRECTION.OUTBOUND },
      { own: '9.9.9.9:16127', newcomer: DIRECTION.INBOUND, held: DIRECTION.OUTBOUND, replaces: true, kept: DIRECTION.INBOUND },
      { own: '9.9.9.9:16127', newcomer: DIRECTION.OUTBOUND, held: DIRECTION.INBOUND, replaces: false, kept: DIRECTION.INBOUND },
    ];
    outcomes.forEach((o) => {
      it(`reports once when the ${o.newcomer} path keeps the ${o.kept} connection`, () => {
        manager.setOwnSocketAddress(o.own);
        const info = sinon.stub(log, 'info');
        const count = sinon.stub(fluxEventBus, 'count');

        expect(manager.resolveCrossing(held(o.held), o.newcomer)).to.equal(o.replaces);

        sinon.assert.calledOnceWithExactly(info, `Crossing connections with 8.8.8.8:16127: keeping the ${o.kept} one, dialed by the lower address`);
        sinon.assert.calledOnceWithExactly(count, 'peers:crossing', o.kept);
      });
    });

    it('says why the held connection stays while this node does not know its own address', () => {
      manager.setOwnSocketAddress(null);
      const info = sinon.stub(log, 'info');
      const count = sinon.stub(fluxEventBus, 'count');

      expect(manager.resolveCrossing(held(DIRECTION.INBOUND), DIRECTION.OUTBOUND)).to.equal(false);

      sinon.assert.calledOnceWithExactly(info, 'Crossing connections with 8.8.8.8:16127: keeping the inbound one, held, as this node does not know its own address');
      sinon.assert.calledOnceWithExactly(count, 'peers:crossing', DIRECTION.INBOUND);
    });

    it('reports nothing when the two are not a crossing', () => {
      manager.setOwnSocketAddress('1.1.1.1:16127');
      const info = sinon.stub(log, 'info');
      const count = sinon.stub(fluxEventBus, 'count');

      expect(manager.resolveCrossing(held(DIRECTION.INBOUND, false), DIRECTION.OUTBOUND), 'a dead held connection is replaced').to.equal(true);
      expect(manager.resolveCrossing(held(DIRECTION.INBOUND), DIRECTION.INBOUND), 'a live one in the same direction stays').to.equal(false);

      sinon.assert.notCalled(info);
      sinon.assert.notCalled(count);
    });
  });

  describe('getReconnectCandidates', () => {
    it('should return queued entries with ≤3 attempts', () => {
      manager.queueReconnect('10.0.0.1', '16127');
      manager.queueReconnect('10.1.0.1', '16127');

      const candidates = manager.getReconnectCandidates();
      expect(candidates).to.have.lengthOf(2);
      expect(candidates[0].key).to.equal('10.0.0.1:16127');
      expect(candidates[1].key).to.equal('10.1.0.1:16127');
    });

    it('should exclude already connected peers and clean up', () => {
      manager.queueReconnect('10.0.0.1', '16127');
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const candidates = manager.getReconnectCandidates();
      expect(candidates).to.have.lengthOf(0);
      expect(manager.getReconnectQueue().has('10.0.0.1:16127')).to.equal(false);
    });

    it('should exclude unstable peers and clean up', () => {
      manager.queueReconnect('10.0.0.1', '16127');
      // Make unstable
      for (let i = 0; i < 5; i += 1) {
        manager.trackDisconnect('10.0.0.1', '16127');
      }

      const candidates = manager.getReconnectCandidates();
      expect(candidates).to.have.lengthOf(0);
      expect(manager.getReconnectQueue().has('10.0.0.1:16127')).to.equal(false);
    });

    it('should exclude entries with >3 attempts and clean up', () => {
      manager.queueReconnect('10.0.0.1', '16127');
      manager.queueReconnect('10.0.0.1', '16127');
      manager.queueReconnect('10.0.0.1', '16127');
      manager.queueReconnect('10.0.0.1', '16127'); // 4th attempt

      const candidates = manager.getReconnectCandidates();
      expect(candidates).to.have.lengthOf(0);
      expect(manager.getReconnectQueue().has('10.0.0.1:16127')).to.equal(false);
    });
  });

  describe('failed connection tracking', () => {
    it('should allow first connection attempt', () => {
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(true);
    });

    it('should block attempt during backoff window', () => {
      manager.recordFailedConnection('10.0.0.1', '16127');
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(false);
    });

    it('should allow attempt after backoff expires', () => {
      manager.recordFailedConnection('10.0.0.1', '16127');
      // Manually set lastAttempt to 3 minutes ago (beyond 2min first backoff)
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (3 * 60000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(true);
    });

    it('should increase backoff on subsequent failures', () => {
      manager.recordFailedConnection('10.0.0.1', '16127');
      manager.recordFailedConnection('10.0.0.1', '16127');
      // Second failure: 5min backoff. 3 minutes ago should still be blocked.
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (3 * 60000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(false);
      // 6 minutes ago should be allowed
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (6 * 60000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(true);
    });

    it('should cap backoff at 15 minutes', () => {
      for (let i = 0; i < 10; i += 1) {
        manager.recordFailedConnection('10.0.0.1', '16127');
      }
      // 14 minutes ago — should still be blocked (cap is 15min)
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (14 * 60000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(false);
      // 16 minutes ago — should be allowed
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (16 * 60000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(true);
    });

    it('should return false for already connected peers', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(false);
    });

    it('should clear failed connection on successful add', () => {
      manager.recordFailedConnection('10.0.0.1', '16127');
      expect(manager.hasFailedConnection('10.0.0.1:16127')).to.equal(true);

      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.hasFailedConnection('10.0.0.1:16127')).to.equal(false);
    });
  });

  describe('shouldReconnect (static)', () => {
    it('should return true for no close code (unexpected disconnect)', () => {
      expect(FluxPeerManager.shouldReconnect(undefined)).to.equal(true);
      expect(FluxPeerManager.shouldReconnect(null)).to.equal(true);
      expect(FluxPeerManager.shouldReconnect(0)).to.equal(true);
    });

    it('should return true for standard WebSocket close codes', () => {
      expect(FluxPeerManager.shouldReconnect(1000)).to.equal(true); // normal
      expect(FluxPeerManager.shouldReconnect(1001)).to.equal(true); // going away
      expect(FluxPeerManager.shouldReconnect(1006)).to.equal(true); // abnormal
    });

    it('should return true for DEAD_CONNECTION', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.DEAD_CONNECTION)).to.equal(true);
    });

    it('should return true for MAX_CONNECTIONS', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.MAX_CONNECTIONS)).to.equal(true);
    });

    // A statement about when, not about us: the remote's application gate has
    // not opened yet and is certain to. Dropping the peer for good on it left a
    // node that had dialled during someone else's boot never dialling again -
    // and on the fleet that same node dialled back 150ms later.
    it('should return true for NODE_UNCONFIRMED', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.NODE_UNCONFIRMED)).to.equal(true);
    });

    it('should return false for DUPLICATE_PEER', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.DUPLICATE_PEER)).to.equal(false);
    });

    it('should return false for policy violations', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.BAD_ORIGIN_INBOUND)).to.equal(false);
    });

    it('should return false for purposeful closes', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.CLOSED_OUTBOUND)).to.equal(false);
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.CLOSED_INBOUND)).to.equal(false);
    });

    it('should return false for auth failures', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.AUTH_FAILURE_1)).to.equal(false);
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.AUTH_FAILURE_4)).to.equal(false);
    });

    it('should return false for invalid messages', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.INVALID_MSG_INBOUND)).to.equal(false);
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.INVALID_MSG_OUTBOUND)).to.equal(false);
    });
  });

  describe('remove reconnect integration', () => {
    it('should queue reconnect for outbound dead connection', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      manager.remove('10.0.0.1:16127', CLOSE_CODES.DEAD_CONNECTION);

      expect(manager.getReconnectQueue().has('10.0.0.1:16127')).to.equal(true);
    });

    it('should NOT queue reconnect for outbound duplicate rejection', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      manager.remove('10.0.0.1:16127', CLOSE_CODES.DUPLICATE_PEER);

      expect(manager.getReconnectQueue().has('10.0.0.1:16127')).to.equal(false);
    });

    it('should NOT queue reconnect for inbound peers regardless of code', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.INBOUND });

      manager.remove('10.0.0.1:16127', CLOSE_CODES.DEAD_CONNECTION);

      expect(manager.getReconnectQueue().has('10.0.0.1:16127')).to.equal(false);
    });
  });

  describe('pending connections', () => {
    it('should track pending state', () => {
      expect(manager.isPending('10.0.0.1:16127')).to.equal(false);
      manager.markPending('10.0.0.1:16127');
      expect(manager.isPending('10.0.0.1:16127')).to.equal(true);
      manager.clearPending('10.0.0.1:16127');
      expect(manager.isPending('10.0.0.1:16127')).to.equal(false);
    });

    it('should clear pending on successful add', () => {
      manager.markPending('10.0.0.1:16127');
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.isPending('10.0.0.1:16127')).to.equal(false);
    });

    it('should be cleared by reset', () => {
      manager.markPending('10.0.0.1:16127');
      manager.reset();
      expect(manager.isPending('10.0.0.1:16127')).to.equal(false);
    });
  });

  describe('add with existing peer', () => {
    it('should replace existing peer and close old socket', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.1', '16127');
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const newPeer = manager.add(ws2, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(newPeer.ws).to.equal(ws2);
      expect(manager.getNumberOfPeers()).to.equal(1);
      sinon.assert.calledOnce(ws1.close);
    });

    it('should detach old handlers to prevent interference', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const ws2 = createMockWs('10.0.0.1', '16127');
      manager.add(ws2, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      // Old socket's handlers should be nulled
      expect(ws1.onclose).to.equal(null);
      expect(ws1.onerror).to.equal(null);
      expect(ws1.onmessage).to.equal(null);
    });
  });

  describe('validateAndAddInbound stale replacement', () => {
    it('should replace stale connection instead of rejecting', () => {
      manager.numberOfFluxNodes = 10000;
      const ws1 = createMockWs('8.8.8.8', '16127');
      const peer1 = manager.add(ws1, '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });
      // Make stale
      peer1.missedPongs = 5;
      ws1.readyState = 3; // CLOSED

      const ws2 = createMockWs('8.8.8.8', '16127');
      manager.validateAndAddInbound(ws2, '16127', createMockReq('8.8.8.8'));

      expect(manager.has('8.8.8.8:16127')).to.equal(true);
      const current = manager.get('8.8.8.8:16127');
      expect(current.ws).to.equal(ws2);
    });
  });

  describe('a reconnect dial settles on the peer\'s verdict', () => {
    const reconnectReq = () => createMockReq('8.8.8.8', { 'x-flux-reconnect': 'true', 'x-flux-capabilities': 'peerExchange' });
    const peerExchange = { data: JSON.stringify({ type: 'peerExchange', outbound: [], inbound: [] }) };
    let held;
    let dial;

    beforeEach(() => {
      manager.numberOfFluxNodes = 10000;
      held = createMockWs('8.8.8.8', '16127');
      manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });
      dial = createMockWs('8.8.8.8', '16127');
    });

    it('replaces the existing connection when the peer sends on its new one', () => {
      const exchange = sinon.stub(manager, 'handlePeerExchange');
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      dial.onmessage(peerExchange);

      const current = manager.get('8.8.8.8:16127');
      expect(current.ws).to.equal(dial);
      sinon.assert.calledWith(held.close, CLOSE_CODES.DUPLICATE_PEER);
      sinon.assert.calledOnceWithExactly(exchange, current, [], []);
      expect(dial.listenerCount('close'), 'the verdict is no longer awaited').to.equal(0);
    });

    it('keeps the existing connection when the peer closes its new one', () => {
      const original = manager.get('8.8.8.8:16127');
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      dial.emit('close', CLOSE_CODES.DUPLICATE_PEER);

      expect(manager.get('8.8.8.8:16127')).to.equal(original);
      sinon.assert.notCalled(held.close);
      expect(dial.onmessage, 'a later frame on the closed socket is not adopted').to.equal(null);
    });

    it('waits for the verdict however long it takes', () => {
      const clock = sinon.useFakeTimers();
      const original = manager.get('8.8.8.8:16127');
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      clock.tick(60000);

      expect(manager.get('8.8.8.8:16127')).to.equal(original);
      sinon.assert.notCalled(dial.close);
      sinon.assert.notCalled(held.close);
      sinon.assert.notCalled(held.ping);
      dial.onmessage(peerExchange);
      expect(manager.get('8.8.8.8:16127').ws).to.equal(dial);
    });

    it('closes a dial still awaiting its verdict when the peer dials again', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());
      const second = createMockWs('8.8.8.8', '16127');
      manager.validateAndAddInbound(second, '16127', reconnectReq());

      sinon.assert.calledOnceWithExactly(dial.close, CLOSE_CODES.DUPLICATE_PEER, 'Superseded by a newer reconnect');
      expect(dial.listenerCount('close'), 'the superseded dial is no longer awaited').to.equal(0);
      expect(dial.onmessage).to.equal(null);
      sinon.assert.notCalled(second.close);

      second.onmessage(peerExchange);
      expect(manager.get('8.8.8.8:16127').ws).to.equal(second);
    });

    it('leaves a dial it has adopted alone when the peer dials again', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());
      dial.onmessage(peerExchange);
      const adopted = manager.get('8.8.8.8:16127');

      manager.validateAndAddInbound(createMockWs('8.8.8.8', '16127'), '16127', reconnectReq());

      sinon.assert.notCalled(dial.close);
      expect(manager.get('8.8.8.8:16127')).to.equal(adopted);
      expect(dial.onmessage, 'the adopted connection keeps its handler').to.not.equal(null);
    });

    it('keeps one dial awaiting per peer however many arrive', () => {
      const dials = [dial, ...Array.from({ length: 4 }, () => createMockWs('8.8.8.8', '16127'))];
      dials.forEach((ws) => manager.validateAndAddInbound(ws, '16127', reconnectReq()));

      const open = dials.filter((ws) => ws.close.notCalled);
      expect(open).to.deep.equal([dials[4]]);
    });

    it('closes a dial awaiting its verdict when the node stops accepting peers', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      manager.disconnectAll();

      sinon.assert.calledOnceWithExactly(dial.close, CLOSE_CODES.NODE_UNCONFIRMED, 'node unconfirmed');
      expect(dial.onmessage, 'a late verdict adopts nothing').to.equal(null);
    });

    it('closes a dial awaiting its verdict when the existing connection ends', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      held.onclose({ code: 1006 });

      sinon.assert.calledOnceWithExactly(dial.close, CLOSE_CODES.DEAD_CONNECTION, 'The connection it contested is gone');
      expect(dial.onmessage, 'a late verdict adopts nothing').to.equal(null);
      expect(dial.listenerCount('close'), 'the dial is no longer awaited').to.equal(0);
    });

    it('closes a dial awaiting its verdict when the existing connection is replaced', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());
      const fresh = createMockWs('8.8.8.8', '16127');

      manager.add(fresh, '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });

      sinon.assert.calledOnceWithExactly(dial.close, CLOSE_CODES.DEAD_CONNECTION, 'The connection it contested is gone');
      expect(dial.onmessage, 'a late verdict cannot replace the newer connection').to.equal(null);
      expect(manager.get('8.8.8.8:16127').ws).to.equal(fresh);
    });

    it('sends on a connection the moment it is kept: the frame a reconnecting peer awaits', () => {
      const ws = createMockWs('9.9.9.9', '16127');
      manager.add(ws, '9.9.9.9', '16127', { source: PEER_SOURCE.DETERMINISTIC, remoteCapabilities: ['peerExchange'] });
      sinon.assert.calledOnce(ws.send);
    });

    it('refuses a duplicate that is not a reconnect', (done) => {
      manager.validateAndAddInbound(dial, '16127', createMockReq('8.8.8.8'));

      setTimeout(() => {
        sinon.assert.calledWith(dial.close, CLOSE_CODES.DUPLICATE_PEER, sinon.match(/already connected/));
        expect(manager.get('8.8.8.8:16127').ws).to.equal(held);
        done();
      }, 1100);
    });

    it('reports no crossing for a reconnect dial meeting a held inbound one', () => {
      const count = sinon.stub(fluxEventBus, 'count');
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      dial.emit('close', CLOSE_CODES.DUPLICATE_PEER);

      sinon.assert.neverCalledWith(count, 'peers:crossing');
    });

    // This node at 1.1.1.1 holds its own dial when the peer's reconnect dial
    // arrives. They crossed only if the peer holds that dial and closes its own.
    describe('meeting a held outbound one', () => {
      let count;

      beforeEach(() => {
        manager.reset();
        manager.allowConnections();
        manager.numberOfFluxNodes = 10000;
        manager.setOwnSocketAddress('1.1.1.1:16127');
        held = createMockWs('8.8.8.8', '16127');
        manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
        count = sinon.stub(fluxEventBus, 'count');
        manager.validateAndAddInbound(dial, '16127', reconnectReq());
      });

      it('reports nothing before the verdict', () => {
        sinon.assert.neverCalledWith(count, 'peers:crossing');
      });

      it('reports a crossing when the peer closes its dial', () => {
        dial.emit('close', CLOSE_CODES.DUPLICATE_PEER);
        sinon.assert.calledOnceWithExactly(count, 'peers:crossing', DIRECTION.OUTBOUND);
        expect(manager.get('8.8.8.8:16127').ws).to.equal(held);
      });

      it('reports no crossing when the peer keeps its dial', () => {
        dial.onmessage(peerExchange);
        sinon.assert.neverCalledWith(count, 'peers:crossing');
        expect(manager.get('8.8.8.8:16127').ws).to.equal(dial);
      });

      it('reports no crossing when the held one is gone by the verdict', () => {
        held.onclose({ code: 1006 });
        dial.emit('close', CLOSE_CODES.DUPLICATE_PEER);
        sinon.assert.neverCalledWith(count, 'peers:crossing');
      });
    });

    it('reports a crossing at once when the peer\'s reconnect dial is the one kept', () => {
      manager.reset();
      manager.allowConnections();
      manager.numberOfFluxNodes = 10000;
      manager.setOwnSocketAddress('9.9.9.9:16127');
      held = createMockWs('8.8.8.8', '16127');
      manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
      const count = sinon.stub(fluxEventBus, 'count');

      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      expect(manager.get('8.8.8.8:16127').ws).to.equal(dial);
      sinon.assert.calledOnceWithExactly(count, 'peers:crossing', DIRECTION.INBOUND);
    });
  });

  describe('peer history', () => {
    let manager;

    beforeEach(() => {
      manager = new FluxPeerManager();
    });

    afterEach(() => {
      manager.reset();
    });

    it('should record connected events on add', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const history = manager.getHistory();
      expect(history).to.have.lengthOf(1);
      expect(history[0].event).to.equal('connected');
      expect(history[0].ip).to.equal('10.0.0.1');
      expect(history[0].port).to.equal('16127');
      expect(history[0].direction).to.equal('outbound');
      expect(history[0].timestamp).to.be.a('number');
    });

    it('should record disconnected events on remove with close code details', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.remove('10.0.0.1:16127', 4004);

      const history = manager.getHistory();
      expect(history).to.have.lengthOf(2);
      const disc = history[1];
      expect(disc.event).to.equal('disconnected');
      expect(disc.closeCode).to.equal(4004);
      expect(disc.closeCodeName).to.equal('BAD_ORIGIN_INBOUND');
      expect(disc.duration).to.be.a('number');
      expect(disc.latency).to.equal(null);
      expect(disc.missedPongs).to.equal(0);
    });

    it('should wrap around when buffer is full', () => {
      // A socket of plain functions: nothing reads what these were sent, and a
      // thousand sockets of stubs are slow to make.
      const plainWs = (ip) => Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN,
        ping: () => {},
        send: () => {},
        close: () => {},
        terminate: () => {},
        _socket: { remoteAddress: ip, _peername: { address: ip } },
      });
      // Fill buffer beyond capacity
      for (let i = 0; i < 1005; i += 1) {
        const ip = `10.0.${Math.floor(i / 256)}.${i % 256}`;
        const ws = plainWs(ip);
        manager.add(ws, ip, '16127', { source: PEER_SOURCE.RANDOM });
      }

      const history = manager.getHistory();
      expect(history).to.have.lengthOf(1000);
      // Oldest should be event 6 (index 5), newest should be event 1005 (index 1004)
      expect(history[0].timestamp).to.be.lessThan(history[999].timestamp);
    });

    it('should return empty array when no events', () => {
      expect(manager.getHistory()).to.deep.equal([]);
    });

    it('should be cleared by reset', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.reset();
      expect(manager.getHistory()).to.deep.equal([]);
    });
  });

  describe('singleton export', () => {
    it('peerManager should be an instance of FluxPeerManager', () => {
      expect(peerManager).to.be.instanceOf(FluxPeerManager);
    });
  });

  describe('per-peer metrics', () => {
    describe('message and byte counters', () => {
      it('should initialize counters to zero', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        expect(peer.messagesReceived).to.equal(0);
        expect(peer.messagesSent).to.equal(0);
        expect(peer.bytesReceived).to.equal(0);
        expect(peer.bytesSent).to.equal(0);
      });

      it('should increment messagesReceived and bytesReceived on ws.onmessage', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const data = '{"type":"test"}';
        ws.onmessage({ data });
        expect(peer.messagesReceived).to.equal(1);
        expect(peer.bytesReceived).to.equal(Buffer.byteLength(data, 'utf8'));
      });

      it('should increment messagesSent and bytesSent on send()', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const payload = '{"type":"hello"}';
        peer.send(payload);
        expect(peer.messagesSent).to.equal(1);
        expect(peer.bytesSent).to.equal(Buffer.byteLength(payload, 'utf8'));
      });

      it('should track bytes including transmission timestamp prefix', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        peer.remoteCapabilities.add('transmissionTimestamps');
        const payload = '{"type":"hello"}';
        peer.send(payload);
        expect(peer.messagesSent).to.equal(1);
        // bytesSent should include the T{timestamp}| prefix
        expect(peer.bytesSent).to.be.greaterThan(Buffer.byteLength(payload, 'utf8'));
      });
    });

    describe('remoteVersion', () => {
      it('should default to null', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        expect(peer.remoteVersion).to.be.null;
      });

      it('should set remoteVersion from options', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM, remoteVersion: '8.8.0' });
        expect(peer.remoteVersion).to.equal('8.8.0');
      });

      it('should not set remoteVersion for empty string', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM, remoteVersion: '' });
        expect(peer.remoteVersion).to.be.null;
      });
    });

    describe('reconnect count', () => {
      it('should start at zero for new peers', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        expect(peer.reconnects).to.equal(0);
      });

      it('should increment on RECONNECT source', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RECONNECT });
        expect(peer.reconnects).to.equal(1);
      });

      it('should increment when replacing an existing peer', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

        const ws2 = createMockWs('44.0.0.1');
        const peer2 = manager.add(ws2, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        expect(peer2.reconnects).to.equal(1);
      });

      it('should accumulate across multiple reconnects', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RECONNECT });

        const ws2 = createMockWs('44.0.0.1');
        const peer2 = manager.add(ws2, '44.0.0.1', '16127', { source: PEER_SOURCE.RECONNECT });
        expect(peer2.reconnects).to.equal(2);
      });

      it('should be cleared by reset()', () => {
        const ws = createMockWs('44.0.0.1');
        manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RECONNECT });
        manager.reset();
        expect(manager.reconnectCountsSize).to.equal(0);
      });
    });

    describe('disconnect history includes counters', () => {
      it('should record message/byte counters in disconnect event', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const payload = '{"type":"test"}';
        peer.send(payload);
        manager.remove(peer.key, 1000);
        const history = manager.getHistory();
        const disconnectEvent = history.find((e) => e.event === 'disconnected' && e.ip === '44.0.0.1');
        expect(disconnectEvent).to.exist;
        expect(disconnectEvent.messagesSent).to.equal(1);
        expect(disconnectEvent.bytesSent).to.equal(Buffer.byteLength(payload, 'utf8'));
        expect(disconnectEvent.messagesReceived).to.equal(0);
        expect(disconnectEvent.bytesReceived).to.equal(0);
      });
    });
  });

  describe('peer exchange', () => {


    describe('sendPeerExchange', () => {
      it('should send peer list to capable peer (binary)', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const ws2 = createMockWs('45.0.0.1');
        const peer2 = manager.add(ws2, '45.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange', 'binaryMessages'],
        });
        // sendPeerExchange is called inside add(), check ws2 received a binary buffer
        const sendCalls = ws2.send.getCalls();
        const binaryCall = sendCalls.find((c) => Buffer.isBuffer(c.args[0]) && c.args[0][0] === peerCodec.MSG_TYPE.PEER_EXCHANGE);
        expect(binaryCall).to.exist;
        const decoded = peerCodec.decodePeerExchange(binaryCall.args[0]);
        // First peer was added as outbound (RANDOM source)
        expect(decoded.outbound).to.include('44.0.0.1:16127');
        expect(decoded.outbound).to.not.include(peer2.key);
        expect(decoded.inbound).to.not.include(peer2.key);
      });

      it('should send JSON to peer with peerExchange but without binaryMessages', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const ws2 = createMockWs('45.0.0.1');
        manager.add(ws2, '45.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange'],
        });
        const sendCalls = ws2.send.getCalls();
        const jsonCall = sendCalls.find((c) => typeof c.args[0] === 'string' && c.args[0].includes('peerExchange'));
        expect(jsonCall).to.exist;
        const parsed = JSON.parse(jsonCall.args[0]);
        expect(parsed.type).to.equal('peerExchange');
        expect(parsed.outbound).to.include('44.0.0.1:16127');
      });

      it('should not send to peer without peerExchange capability', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const ws2 = createMockWs('45.0.0.1');
        manager.add(ws2, '45.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        // ws2 should not have received any peerExchange
        const sendCalls = ws2.send.getCalls();
        const exchangeCall = sendCalls.find((c) => {
          if (Buffer.isBuffer(c.args[0])) return c.args[0][0] === peerCodec.MSG_TYPE.PEER_EXCHANGE;
          if (typeof c.args[0] === 'string') return c.args[0].includes('peerExchange');
          return false;
        });
        expect(exchangeCall).to.be.undefined;
      });
    });

    describe('handlePeerExchange', () => {
      it('should store topology from reporter', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange'],
        });
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], ['50.0.0.2:16127']);
        expect(manager.hasTopologyEntry(peer.key)).to.be.true;
        const entry = manager.getTopologyEntry(peer.key);
        expect(entry.outbound.size).to.equal(1);
        expect(entry.inbound.size).to.equal(1);
        expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
        expect(entry.inbound.has('50.0.0.2:16127')).to.be.true;
      });

      it('should enforce max peers cap per direction', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const bigOut = [];
        const bigIn = [];
        for (let i = 0; i < 100; i++) bigOut.push(`50.0.${i % 256}.${i}:16127`);
        for (let i = 0; i < 100; i++) bigIn.push(`20.0.${i % 256}.${i}:16127`);
        manager.handlePeerExchange(peer, bigOut, bigIn);
        const entry = manager.getTopologyEntry(peer.key);
        expect(entry.outbound.size).to.equal(60);
        expect(entry.inbound.size).to.equal(60);
      });

      it('should notify listeners', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const events = [];
        manager.onPeerTopologyChange((evt) => events.push(evt));
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
        expect(events).to.have.length(1);
        expect(events[0].type).to.equal('exchange');
        expect(events[0].reporter).to.equal(peer.key);
      });
    });

    describe('handlePeerUpdate', () => {
      it('should add and remove peers incrementally with direction', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], ['50.0.0.2:16127']);
        manager.handlePeerUpdate(peer, ['50.0.0.3:16127'], ['50.0.0.4:16127'], ['50.0.0.1:16127']);
        const entry = manager.getTopologyEntry(peer.key);
        expect(entry.outbound.has('50.0.0.3:16127')).to.be.true;
        expect(entry.inbound.has('50.0.0.4:16127')).to.be.true;
        expect(entry.outbound.has('50.0.0.1:16127')).to.be.false;
        expect(entry.inbound.has('50.0.0.2:16127')).to.be.true;
      });

      // A frame is whatever the peer sent: a field that is not a list is read as no entries
      for (const [name, args] of [
        ['numbers', [5, 5, 5]],
        ['objects', [{}, { length: 2 }, { length: 2 }]],
        ['strings', ['a', 'b', 'c']],
        ['nulls', [null, null, null]],
      ]) {
        it(`should not throw for ${name} where lists are expected`, () => {
          const ws = createMockWs('44.0.0.1');
          const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
          manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
          const events = [];
          manager.onPeerTopologyChange((event) => events.push(event));

          expect(() => manager.handlePeerUpdate(peer, ...args)).to.not.throw();
          expect(events).to.eql([]);
          expect(manager.getTopologyEntry(peer.key).outbound.has('50.0.0.1:16127')).to.be.true;
        });
      }

      it('should ignore update without prior exchange', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerUpdate(peer, ['50.0.0.1:16127'], [], []);
        expect(manager.hasTopologyEntry(peer.key)).to.be.false;
      });
    });

    describe('knownPeers', () => {
      it('should compute union across reporters', () => {
        const ws1 = createMockWs('44.0.0.1');
        const peer1 = manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const ws2 = createMockWs('45.0.0.1');
        const peer2 = manager.add(ws2, '45.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerExchange(peer1, ['50.0.0.1:16127'], ['50.0.0.2:16127']);
        manager.handlePeerExchange(peer2, ['50.0.0.2:16127'], ['50.0.0.3:16127']);
        const known = manager.knownPeers;
        expect(known.size).to.equal(3);
        expect(known.has('50.0.0.1:16127')).to.be.true;
        expect(known.has('50.0.0.2:16127')).to.be.true;
        expect(known.has('50.0.0.3:16127')).to.be.true;
      });
    });

    describe('onPeerTopologyChange', () => {
      it('should call listener and support unsubscribe', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const events = [];
        const unsub = manager.onPeerTopologyChange((evt) => events.push(evt));
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
        expect(events).to.have.length(1);
        unsub();
        manager.handlePeerExchange(peer, ['50.0.0.2:16127'], []);
        expect(events).to.have.length(1); // no new event after unsub
      });
    });

    describe('remove() topology cleanup', () => {
      it('should delete topology entry on peer disconnect', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
        expect(manager.hasTopologyEntry(peer.key)).to.be.true;
        manager.remove(peer.key, 1000);
        expect(manager.hasTopologyEntry(peer.key)).to.be.false;
      });
    });

    describe('schedulePeerUpdate debounce', () => {
      it('should batch add+remove that cancel out', function batchTest(done) {
        this.timeout(5000);
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange', 'binaryMessages'],
        });
        // Cancel the timer from add() and clear pending state
        manager.cancelPendingUpdate();
        ws1.send.resetHistory();
        // Simulate add then immediate remove of the same peer — should cancel out
        manager.injectPendingUpdate(['99.99.99.99:16127'], [], ['99.99.99.99:16127']);
        setTimeout(() => {
          const updateCalls = ws1.send.getCalls().filter((c) => {
            if (Buffer.isBuffer(c.args[0])) return c.args[0][0] === peerCodec.MSG_TYPE.PEER_UPDATE;
            return false;
          });
          expect(updateCalls).to.have.length(0);
          done();
        }, 2500);
      });
    });

    describe('reset() cleanup', () => {
      it('should reset all peer exchange structures', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
        manager.onPeerTopologyChange(() => {});
        manager.reset();
        expect(manager.peerTopologySize).to.equal(0);
        expect(manager.peerExchangeListenerCount).to.equal(0);
        const state = manager.getPendingUpdateState();
        expect(state.pendingAddsOutboundSize).to.equal(0);
        expect(state.pendingAddsInboundSize).to.equal(0);
        expect(state.pendingRemovesSize).to.equal(0);
        expect(state.hasPeerUpdateTimer).to.be.false;
      });
    });
  });

  describe('binary message handling', () => {


    describe('handleBinaryMessage', () => {
      it('should dispatch HASH_PRESENT to hashHandlers', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        let received = null;
        manager.hashHandlers = {
          handleHashPresent: (p, h) => { received = { peer: p, hash: h }; },
          handleHashRequest: () => {},
        };
        manager.handleBinaryMessage(peer, peerCodec.encodeHashPresent(hexHash));
        expect(received).to.not.be.null;
        expect(received.hash).to.equal(hexHash);
        expect(received.peer).to.equal(peer);
      });

      it('should dispatch HASH_REQUEST to hashHandlers', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        let received = null;
        manager.hashHandlers = {
          handleHashPresent: () => {},
          handleHashRequest: (p, h) => { received = { peer: p, hash: h }; },
        };
        manager.handleBinaryMessage(peer, peerCodec.encodeHashRequest(hexHash));
        expect(received).to.not.be.null;
        expect(received.hash).to.equal(hexHash);
      });

      it('should dispatch NAK to peer.onNakReceived with hash and reason', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const spy = sinon.spy(peer, 'onNakReceived');
        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        manager.handleBinaryMessage(peer, peerCodec.encodeNak(hexHash, peerCodec.NAK_REASON.STALE));
        expect(peer.nakCount).to.equal(1);
        sinon.assert.calledWithExactly(spy, hexHash, peerCodec.NAK_REASON.STALE);
      });

      it('should dispatch PEER_EXCHANGE to handlePeerExchange', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange', 'binaryMessages'],
        });
        manager.handleBinaryMessage(peer, peerCodec.encodePeerExchange(['50.0.0.1:16127'], ['50.0.0.2:16137']));
        expect(manager.hasTopologyEntry(peer.key)).to.be.true;
        const entry = manager.getTopologyEntry(peer.key);
        expect(entry.outbound.size).to.equal(1);
        expect(entry.inbound.size).to.equal(1);
      });

      it('should ignore unknown message types', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const buf = Buffer.from([0xFF, 0x00, 0x01]);
        // Should not throw
        manager.handleBinaryMessage(peer, buf);
      });
    });

    describe('broadcastHash', () => {
      it('should announce to nobody it is told to skip', () => {
        const told = createMockWs('44.0.0.1');
        manager.add(told, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const skipped = createMockWs('45.0.0.1');
        manager.add(skipped, '45.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        told.send.resetHistory();
        skipped.send.resetHistory();

        manager.broadcastHash('abcdef0123456789abcdef0123456789abcdef01', null, new Set(['45.0.0.1:16127']));

        sinon.assert.calledOnce(told.send);
        sinon.assert.notCalled(skipped.send);
      });

      it('should send binary to capable peers and JSON to others', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['binaryMessages'],
        });
        const ws2 = createMockWs('45.0.0.1');
        manager.add(ws2, '45.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

        ws1.send.resetHistory();
        ws2.send.resetHistory();

        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        manager.broadcastHash(hexHash);

        // ws1 should get binary
        const bin = ws1.send.getCalls().find((c) => Buffer.isBuffer(c.args[0]));
        expect(bin).to.exist;
        expect(bin.args[0][0]).to.equal(peerCodec.MSG_TYPE.HASH_PRESENT);

        // ws2 should get JSON
        const json = ws2.send.getCalls().find((c) => typeof c.args[0] === 'string');
        expect(json).to.exist;
        const parsed = JSON.parse(json.args[0]);
        expect(parsed.messageHashPresent).to.equal(hexHash);
      });

      it('should exclude specified peer', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['binaryMessages'],
        });
        ws1.send.resetHistory();
        manager.broadcastHash('abcdef0123456789abcdef0123456789abcdef01', '44.0.0.1:16127');
        expect(ws1.send.called).to.be.false;
      });
    });

    describe('sendHashRequest', () => {
      it('should send binary to capable peer', () => {
        const ws = createMockWs('44.0.0.1');
        manager.add(ws, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['binaryMessages'],
        });
        ws.send.resetHistory();
        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        manager.sendHashRequest('44.0.0.1:16127', hexHash);
        const call = ws.send.getCall(0);
        expect(Buffer.isBuffer(call.args[0])).to.be.true;
        expect(call.args[0][0]).to.equal(peerCodec.MSG_TYPE.HASH_REQUEST);
      });

      it('should send JSON to legacy peer', () => {
        const ws = createMockWs('44.0.0.1');
        manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        ws.send.resetHistory();
        manager.sendHashRequest('44.0.0.1:16127', 'abcdef0123456789abcdef0123456789abcdef01');
        const call = ws.send.getCall(0);
        expect(typeof call.args[0]).to.equal('string');
        const parsed = JSON.parse(call.args[0]);
        expect(parsed.requestMessageHash).to.equal('abcdef0123456789abcdef0123456789abcdef01');
      });
    });
  });

  describe('binary frame interception in _bindHandlers', () => {


    it('should route binary Buffer to handleBinaryMessage', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange', 'binaryMessages'],
      });
      const spy = sinon.spy(manager, 'handleBinaryMessage');
      const buf = peerCodec.encodePeerExchange(['50.0.0.1:16127'], ['50.0.0.2:16127']);
      ws.onmessage({ data: buf });
      expect(spy.calledOnce).to.be.true;
      expect(spy.firstCall.args[0]).to.equal(peer);
      expect(Buffer.isBuffer(spy.firstCall.args[1])).to.be.true;
    });

    it('should count binary message in messagesReceived and bytesReceived', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange', 'binaryMessages'],
      });
      const buf = peerCodec.encodeHashPresent('abcdef0123456789abcdef0123456789abcdef01');
      manager.hashHandlers = { handleHashPresent: sinon.stub(), handleHashRequest: sinon.stub() };
      ws.onmessage({ data: buf });
      expect(peer.messagesReceived).to.equal(1);
      expect(peer.bytesReceived).to.equal(buf.length);
    });
  });

  describe('JSON peerExchange/peerUpdate receive in _bindHandlers', () => {
    it('should handle JSON peerExchange from capable peer', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      const msg = JSON.stringify({ type: 'peerExchange', outbound: ['50.0.0.1:16127'], inbound: ['50.0.0.2:16127'] });
      ws.onmessage({ data: msg });
      expect(manager.hasTopologyEntry(peer.key)).to.be.true;
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
      expect(entry.inbound.has('50.0.0.2:16127')).to.be.true;
    });

    it('should handle JSON peerUpdate from capable peer', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      // First send a full exchange
      manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
      // Then a JSON update
      const msg = JSON.stringify({ type: 'peerUpdate', addOutbound: ['50.0.0.3:16127'], addInbound: [], rm: ['50.0.0.1:16127'] });
      ws.onmessage({ data: msg });
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('50.0.0.3:16127')).to.be.true;
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.false;
    });

    it('should ignore peerExchange from peer without capability', () => {
      const ws = createMockWs('44.0.0.1');
      manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const msg = JSON.stringify({ type: 'peerExchange', outbound: ['50.0.0.1:16127'], inbound: [] });
      ws.onmessage({ data: msg });
      expect(manager.peerTopologySize).to.equal(0);
    });
  });

  describe('isValidPeerKey (private IP rejection)', () => {
    it('should reject 10.x.x.x private IPs in peer exchange', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['10.0.0.1:16127', '50.0.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.size).to.equal(1);
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
      expect(entry.outbound.has('10.0.0.1:16127')).to.be.false;
    });

    it('should reject 172.16-31.x.x private IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['172.16.0.1:16127', '172.31.255.1:16127', '172.15.0.1:16127', '172.32.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('172.16.0.1:16127')).to.be.false;
      expect(entry.outbound.has('172.31.255.1:16127')).to.be.false;
      expect(entry.outbound.has('172.15.0.1:16127')).to.be.true;
      expect(entry.outbound.has('172.32.0.1:16127')).to.be.true;
    });

    it('should reject 192.168.x.x private IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['192.168.1.1:16127', '192.169.1.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('192.168.1.1:16127')).to.be.false;
      expect(entry.outbound.has('192.169.1.1:16127')).to.be.true;
    });

    it('should reject loopback 127.x.x.x IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['127.0.0.1:16127', '50.0.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('127.0.0.1:16127')).to.be.false;
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
    });

    it('should reject link-local 169.254.x.x IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['169.254.1.1:16127', '50.0.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('169.254.1.1:16127')).to.be.false;
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
    });

    it('should reject CGN 100.64-127.x.x IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['100.64.0.1:16127', '100.127.0.1:16127', '100.63.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('100.64.0.1:16127')).to.be.false;
      expect(entry.outbound.has('100.127.0.1:16127')).to.be.false;
      expect(entry.outbound.has('100.63.0.1:16127')).to.be.true;
    });

    it('should reject invalid port', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['50.0.0.1:9999', '50.0.0.2:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('50.0.0.1:9999')).to.be.false;
      expect(entry.outbound.has('50.0.0.2:16127')).to.be.true;
    });
  });

  describe('handlePeerUpdate size limit enforcement', () => {
    it('should not exceed PEER_EXCHANGE_MAX_PEERS * 2 during a single update', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      // Seed with 118 peers (close to 120 limit)
      const initialOut = [];
      const initialIn = [];
      for (let i = 0; i < 59; i++) initialOut.push(`50.${Math.floor(i / 256)}.${i % 256}.1:16127`);
      for (let i = 0; i < 59; i++) initialIn.push(`51.${Math.floor(i / 256)}.${i % 256}.1:16127`);
      manager.handlePeerExchange(peer, initialOut, initialIn);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.size + entry.inbound.size).to.equal(118);

      // Try to add 50 more outbound — should only allow 2 before hitting 120
      const extraOut = [];
      for (let i = 0; i < 50; i++) extraOut.push(`52.${Math.floor(i / 256)}.${i % 256}.1:16127`);
      manager.handlePeerUpdate(peer, extraOut, [], []);
      expect(entry.outbound.size + entry.inbound.size).to.be.at.most(120);
    });
  });

  describe('binary frame rate limiting', () => {
    it('should rate limit binary frames', () => {

      sinon.stub(rateLimit, 'lruRateLimit').returns(false);

      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange', 'binaryMessages'],
      });
      const spy = sinon.spy(manager, 'handleBinaryMessage');

      const buf = peerCodec.encodeHashPresent('abcdef0123456789abcdef0123456789abcdef01');
      ws.onmessage({ data: buf });

      expect(spy.called).to.be.false;
      expect(peer.messagesReceived).to.equal(0);
    });
  });

  describe('network health monitor integration', () => {


    it('should call recordConnect on add()', () => {
      const monitor = new NetworkHealthMonitor();
      monitor.setPeerManager(manager);
      manager.networkHealthMonitor = monitor;
      const spy = sinon.spy(monitor, 'recordConnect');

      const ws = createMockWs('44.0.0.1');
      manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(spy.calledOnce).to.be.true;
    });

    it('should call recordDisconnect on remove() with connectedAt and closeCode', () => {
      const monitor = new NetworkHealthMonitor();
      monitor.setPeerManager(manager);
      manager.networkHealthMonitor = monitor;
      const spy = sinon.spy(monitor, 'recordDisconnect');

      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.remove(peer.key, 1006);

      expect(spy.calledOnce).to.be.true;
      expect(spy.firstCall.args[0]).to.equal(peer.connectedAt);
      expect(spy.firstCall.args[1]).to.equal(1006);
    });

    it('should not crash if no monitor is set', () => {
      manager.networkHealthMonitor = null;
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      // Should not throw
      manager.remove(peer.key, 1006);
    });
  });

  describe('ephemeral peers', () => {
    it('should add an ephemeral peer with EPHEMERAL source', () => {
      const ws = createMockWs('50.0.0.1');
      const peer = manager.addEphemeral(ws, '50.0.0.1', '16127');
      expect(peer.source).to.equal(PEER_SOURCE.EPHEMERAL);
      expect(peer.key).to.equal('50.0.0.1:16127');
    });

    it('should not include ephemeral peers in allValues', () => {
      const ws = createMockWs('50.0.0.1');
      manager.addEphemeral(ws, '50.0.0.1', '16127');
      const keys = [...manager.allValues()].map((p) => p.key);
      expect(keys).to.not.include('50.0.0.1:16127');
    });

    it('should not include ephemeral peers in outbound or inbound iterators', () => {
      const ws = createMockWs('50.0.0.1');
      manager.addEphemeral(ws, '50.0.0.1', '16127');
      const outbound = [...manager.outboundValues()].map((p) => p.key);
      const inbound = [...manager.inboundValues()].map((p) => p.key);
      expect(outbound).to.not.include('50.0.0.1:16127');
      expect(inbound).to.not.include('50.0.0.1:16127');
    });

    it('should not affect peer count thresholds', () => {
      const spy = sinon.spy();
      manager.on('peerThresholdReached', spy);
      for (let i = 0; i < 15; i += 1) {
        const ws = createMockWs(`50.0.${i}.1`);
        manager.addEphemeral(ws, `50.0.${i}.1`, '16127');
      }
      expect(spy.called).to.be.false;
    });

    it('should remove ephemeral peer without triggering reconnection', () => {
      const ws = createMockWs('50.0.0.1');
      const peer = manager.addEphemeral(ws, '50.0.0.1', '16127');
      const removed = manager.removeEphemeral(peer);
      expect(removed).to.not.be.null;
      expect(removed.key).to.equal('50.0.0.1:16127');
      // Should not be in reconnect queue
      const candidates = manager.getReconnectCandidates();
      expect(candidates.map((c) => `${c.ip}:${c.port}`)).to.not.include('50.0.0.1:16127');
    });

    it('should coexist with a regular peer on the same IP:port', () => {
      const ws1 = createMockWs('50.0.0.1');
      const ws2 = createMockWs('50.0.0.1');
      const regular = manager.add(ws1, '50.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const ephemeral = manager.addEphemeral(ws2, '50.0.0.1', '16127');
      expect(regular.key).to.equal(ephemeral.key);
      // Regular peer in allValues, ephemeral not
      const keys = [...manager.allValues()].map((p) => p.key);
      expect(keys).to.include('50.0.0.1:16127');
      // Remove ephemeral — regular should still exist
      manager.removeEphemeral(ephemeral);
      expect(manager.has('50.0.0.1:16127')).to.be.true;
      // Remove regular — should be gone
      manager.remove('50.0.0.1:16127');
      expect(manager.has('50.0.0.1:16127')).to.be.false;
    });

    it('should set remote capabilities on ephemeral peer', () => {
      const ws = createMockWs('50.0.0.1');
      const peer = manager.addEphemeral(ws, '50.0.0.1', '16127', {
        remoteCapabilities: ['transmissionTimestamps', 'appStateSync'],
      });
      expect(peer.remoteCapabilities.has('appStateSync')).to.be.true;
    });
  });

  describe('temporary connections another node opens', () => {
    const ephemeralReq = (ip, headers = {}) => createMockReq(ip, { 'x-flux-ephemeral': '1', ...headers });
    const turn = () => new Promise((resolve) => { setImmediate(resolve); });
    const sent = (ws) => ws.send.args.map(([frame]) => JSON.parse(frame));
    const challengeOf = (ws) => sent(ws).find((frame) => frame.type === 'ephemeralChallenge').challenge;
    const keyProof = (key, challenge) => ({
      purpose: 'fluxnodeTemporaryQuestion', challenge, pubKey: key, signature: 'signed',
    });
    const collateralProof = (from, challenge) => ({
      purpose: 'fluxnodeTemporaryQuestion', challenge, version: 2, from, cert: 'cert', to: 'this node', signature: 'signed',
    });
    const reach = (ip, { headers, port = '16127' } = {}) => {
      const ws = createMockWs(ip);
      manager.validateAndAddInbound(ws, port, ephemeralReq(ip, headers));
      return ws;
    };
    const prove = async (ws, proofOf) => {
      ws.onmessage({ data: JSON.stringify({ type: 'ephemeralProof', proof: proofOf(challengeOf(ws)) }) });
      await turn();
      await turn();
    };
    // Reached, and proven by `key` (by default a key of its own).
    const openFrom = async (ip, { key = `key-${ip}`, headers, port } = {}) => {
      const ws = reach(ip, { headers, port });
      await prove(ws, (challenge) => keyProof(key, challenge));
      return ws;
    };
    const closedWith = (ws, code) => ws.close.args.some(([closeCode]) => closeCode === code);

    beforeEach(() => {
      manager.numberOfFluxNodes = 10000;
      manager.ephemeralProofVerifier = sinon.stub().resolves(true);
    });

    describe('before its opener proves itself', () => {
      it('is sent a challenge and holds nothing yet', () => {
        const ws = reach('8.8.8.8');

        expect(challengeOf(ws)).to.match(/^[0-9a-f]{32}$/);
        expect(manager.ephemeralInboundCount).to.equal(0);
        expect(manager.ephemeralAwaitingProofCount).to.equal(1);
      });

      it('takes no question before the proof, and answers it once proven', async () => {
        const ws = reach('8.8.8.8');
        ws.onmessage({ data: JSON.stringify({ data: { type: 'fluxapprequest' } }) });
        await turn();
        sinon.assert.notCalled(manager.messageDispatcher);

        await prove(ws, (challenge) => keyProof('k', challenge));
        await turn();

        sinon.assert.calledOnce(manager.messageDispatcher);
        expect(manager.messageDispatcher.firstCall.args[1].ws).to.equal(ws);
        expect(sent(ws).map((frame) => frame.type)).to.deep.equal(['ephemeralChallenge', 'ephemeralAccepted']);
      });

      it('closes one that sends more than its question before the proof', () => {
        const ws = reach('8.8.8.8');
        for (let i = 0; i < 5; i += 1) ws.onmessage({ data: JSON.stringify({ i }) });

        sinon.assert.calledWith(ws.close, CLOSE_CODES.INVALID_MSG_INBOUND);
        expect(manager.ephemeralAwaitingProofCount).to.equal(0);
      });

      it('closes one that sends more bytes than a question before the proof', () => {
        const ws = reach('8.8.8.8');
        ws.onmessage({ data: Buffer.alloc(64 * 1024 + 1) });

        sinon.assert.calledWith(ws.close, CLOSE_CODES.INVALID_MSG_INBOUND);
      });

      it('holds at most the limit waiting for proof', () => {
        const max = config.fluxapps.hashSyncEphemeralInboundMax;
        const waiting = Array.from({ length: max }, (_, i) => reach(`9.9.${i}.1`));
        const over = reach('7.7.7.7');

        waiting.forEach((ws) => sinon.assert.notCalled(ws.close));
        sinon.assert.calledWith(over.close, CLOSE_CODES.MAX_CONNECTIONS);
        expect(manager.ephemeralAwaitingProofCount).to.equal(max);
      });

      it('closes every one waiting when the node drops its peers', () => {
        const ws = reach('8.8.8.8');
        manager.disconnectAll();

        sinon.assert.calledWith(ws.close, CLOSE_CODES.NODE_UNCONFIRMED);
        expect(manager.ephemeralAwaitingProofCount).to.equal(0);
      });
    });

    describe('a proof it refuses', () => {
      const refused = async (proofOf) => {
        const ws = reach('8.8.8.8');
        await prove(ws, proofOf);
        expect(closedWith(ws, CLOSE_CODES.EPHEMERAL_UNPROVEN), 'closed as unproven').to.equal(true);
        expect(manager.ephemeralInboundCount).to.equal(0);
        expect(manager.ephemeralAwaitingProofCount).to.equal(0);
      };

      it('over another challenge', async () => {
        await refused(() => keyProof('k', 'a'.repeat(32)));
      });

      it('for another purpose', async () => {
        await refused((challenge) => ({ ...keyProof('k', challenge), purpose: 'fluxnodeIdentity' }));
      });

      it('not signed by a listed node', async () => {
        manager.ephemeralProofVerifier.resolves(false);
        await refused((challenge) => keyProof('k', challenge));
      });

      it('that cannot be checked', async () => {
        manager.ephemeralProofVerifier.rejects(new Error('list unreadable'));
        await refused((challenge) => keyProof('k', challenge));
      });
    });

    describe('once proven', () => {
      it('holds it apart from the peer set and sends it no peer exchange', async () => {
        const spy = sinon.spy();
        manager.on('peerThresholdReached', spy);
        const ws = await openFrom('8.8.8.8');

        expect(manager.ephemeralInboundCount).to.equal(1);
        expect(manager.has('8.8.8.8:16127')).to.equal(false);
        expect(manager.inboundCount).to.equal(0);
        expect(sent(ws).map((frame) => frame.type)).to.deep.equal(['ephemeralChallenge', 'ephemeralAccepted']);
        sinon.assert.notCalled(ws.close);
        expect(spy.called).to.equal(false);
      });

      it('keeps it when a peer connection to the same node opens beside it', async () => {
        const ws = await openFrom('8.8.8.8');
        manager.add(createMockWs('8.8.8.8'), '8.8.8.8', '16127', { source: PEER_SOURCE.RANDOM });
        manager.validateAndAddInbound(createMockWs('8.8.8.8'), '16127', createMockReq('8.8.8.8'));

        sinon.assert.notCalled(ws.close);
        expect(manager.ephemeralInboundCount).to.equal(1);
        expect(manager.has('8.8.8.8:16127')).to.equal(true);
      });

      it('takes one while a peer connection to the same node is held', async function () {
        this.timeout(5000);
        const peerWs = createMockWs('8.8.8.8');
        manager.add(peerWs, '8.8.8.8', '16127', { source: PEER_SOURCE.RANDOM });
        const ws = await openFrom('8.8.8.8');

        // A duplicate peer connection is closed a second after it arrives.
        await new Promise((resolve) => { setTimeout(resolve, 1100); });
        sinon.assert.notCalled(ws.close);
        sinon.assert.notCalled(peerWs.close);
        expect(manager.ephemeralInboundCount).to.equal(1);
        expect(manager.get('8.8.8.8:16127').ws).to.equal(peerWs);
      });

      it('takes one when the inbound peer slots are full', async () => {
        manager.numberOfFluxNodes = 0;
        for (let i = 0; i < 200; i += 1) {
          const ip = `${100 + Math.floor(i / 256)}.${i % 256}.0.1`;
          manager.add(createMockWs(ip), ip, '16127', { source: PEER_SOURCE.INBOUND });
        }
        const ws = await openFrom('8.8.8.8');

        expect(manager.ephemeralInboundCount).to.equal(1);
        sinon.assert.notCalled(ws.close);
      });

      it('replaces the older one from the same address', async () => {
        const older = await openFrom('8.8.8.8');
        const newer = await openFrom('8.8.8.8');

        sinon.assert.calledWith(older.close, CLOSE_CODES.DUPLICATE_PEER);
        sinon.assert.notCalled(newer.close);
        expect(manager.ephemeralInboundCount).to.equal(1);
      });

      it('holds one per address for a key that signs for many nodes, at most four', async () => {
        const opened = [];
        for (let i = 0; i < 5; i += 1) opened.push(await openFrom(`9.9.${i}.1`, { key: 'operator' })); // eslint-disable-line no-await-in-loop
        const other = await openFrom('7.7.7.7', { key: 'another operator' });

        sinon.assert.calledWith(opened[0].close, CLOSE_CODES.MAX_CONNECTIONS);
        opened.slice(1).forEach((ws) => sinon.assert.notCalled(ws.close));
        sinon.assert.notCalled(other.close);
        expect(manager.ephemeralInboundCount).to.equal(5);
      });

      it('holds one per node for a node that signs with its collateral', async () => {
        const older = reach('9.9.0.1');
        await prove(older, (challenge) => collateralProof('txid:0', challenge));
        const newer = reach('9.9.0.2');
        await prove(newer, (challenge) => collateralProof('txid:0', challenge));

        sinon.assert.calledWith(older.close, CLOSE_CODES.DUPLICATE_PEER);
        sinon.assert.notCalled(newer.close);
        expect(manager.ephemeralInboundCount).to.equal(1);
      });

      it('closes the oldest to make room past the limit', async () => {
        const max = config.fluxapps.hashSyncEphemeralInboundMax;
        const sockets = [];
        for (let i = 0; i <= max; i += 1) sockets.push(await openFrom(`9.9.${i}.1`)); // eslint-disable-line no-await-in-loop

        expect(manager.ephemeralInboundCount).to.equal(max);
        sinon.assert.calledWith(sockets[0].close, CLOSE_CODES.MAX_CONNECTIONS);
        sockets.slice(1).forEach((ws) => sinon.assert.notCalled(ws.close));
      });

      it('closes one that stops answering pings, as a peer is', async () => {
        const ws = await openFrom('8.8.8.8');
        for (let i = 0; i <= config.peers.wsMaxMissedPongs; i += 1) manager.pingAll();

        sinon.assert.calledOnce(ws.terminate);
      });

      it('keeps one that answers its pings', async () => {
        const ws = await openFrom('8.8.8.8');
        for (let i = 0; i <= config.peers.wsMaxMissedPongs; i += 1) {
          manager.pingAll();
          ws.emit('pong');
        }

        sinon.assert.callCount(ws.ping, config.peers.wsMaxMissedPongs + 1);
        sinon.assert.notCalled(ws.terminate);
      });

      it('stops holding one that closes', async () => {
        const ws = await openFrom('7.7.7.7');
        ws.onclose({ code: CLOSE_CODES.EPHEMERAL_DONE });
        expect(manager.ephemeralInboundCount).to.equal(0);
      });

      it('closes every one when the node drops its peers', async () => {
        const ws = await openFrom('8.8.8.8');
        manager.disconnectAll();

        sinon.assert.calledWith(ws.close, CLOSE_CODES.NODE_UNCONFIRMED);
        expect(manager.ephemeralInboundCount).to.equal(0);
      });

      it('takes no binary peer exchange or update over it', async () => {
        manager.add(createMockWs('8.8.8.8'), '8.8.8.8', '16127', { source: PEER_SOURCE.RANDOM, remoteCapabilities: ['peerExchange'] });
        manager.handlePeerExchange(manager.get('8.8.8.8:16127'), ['60.0.0.1:16127'], []);
        const ws = await openFrom('8.8.8.8', { headers: { 'x-flux-capabilities': 'peerExchange,binaryMessages' } });
        ws.onmessage({ data: peerCodec.encodePeerExchange(['50.0.0.1:16127'], []) });
        ws.onmessage({ data: peerCodec.encodePeerUpdate(['50.0.0.2:16127'], [], ['60.0.0.1:16127']) });

        const entry = manager.getTopologyEntry('8.8.8.8:16127');
        expect([...entry.outbound]).to.deep.equal(['60.0.0.1:16127']);
      });

      it('takes no peer exchange over it', async () => {
        manager.add(createMockWs('8.8.8.8'), '8.8.8.8', '16127', { source: PEER_SOURCE.RANDOM, remoteCapabilities: ['peerExchange'] });
        const ws = await openFrom('8.8.8.8', { headers: { 'x-flux-capabilities': 'peerExchange' } });
        ws.onmessage({ data: JSON.stringify({ type: 'peerExchange', outbound: ['50.0.0.1:16127'], inbound: [] }) });

        expect(manager.hasTopologyEntry('8.8.8.8:16127')).to.equal(false);
      });
    });
  });

  describe('incomingCap', () => {
    it('grows with the network within four and nine times the inbound minimum', () => {
      expect(FluxPeerManager.incomingCap(0)).to.equal(16);
      expect(FluxPeerManager.incomingCap(3200)).to.equal(20);
      expect(FluxPeerManager.incomingCap(16000)).to.equal(36);
    });

    it('never falls below the network\'s floor', () => {
      const { FluxPeerManager: Floored } = proxyquire('../../ZelBack/src/services/utils/FluxPeerManager', {
        config: { ...config, fluxapps: { ...config.fluxapps, minIncoming: 2, incomingCapFloor: 32 } },
      });
      expect(Floored.incomingCap(100)).to.equal(32);
    });
  });
});
