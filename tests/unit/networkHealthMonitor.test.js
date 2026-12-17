const chai = require('chai');
const sinon = require('sinon');
const EventEmitter = require('events');
const WebSocket = require('ws');

const { expect } = chai;

const {
  NetworkHealthMonitor,
  HEALTH_STATUS,
  isUnexpectedDisconnect,
  VELOCITY_THRESHOLD_COUNT,
  STEADY_STATE_DELAY_MS,
} = require('../../ZelBack/src/services/utils/NetworkHealthMonitor');
const { CLOSE_CODES } = require('../../ZelBack/src/services/utils/FluxPeerSocket');
const { FluxPeerManager } = require('../../ZelBack/src/services/utils/FluxPeerManager');
const networkStateService = require('../../ZelBack/src/services/networkStateService');

function createMockWs() {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.ping = sinon.stub();
  ws.send = sinon.stub();
  ws.close = sinon.stub();
  ws.onclose = null;
  ws.onerror = null;
  ws.onmessage = null;
  ws._socket = { remoteAddress: '10.0.0.1', _peername: { address: '10.0.0.1' } };
  return ws;
}

/**
 * Drive the monitor into steady state via its public API.
 * Only fakes Date.now so setTimeout/setImmediate still work normally.
 */
function enterSteadyState(monitor, clock) {
  monitor.recordConnect();
  clock.tick(STEADY_STATE_DELAY_MS + 1);
  monitor.recordConnect();
}

describe('NetworkHealthMonitor', () => {
  let monitor;
  let manager;
  let clock;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    monitor = new NetworkHealthMonitor();
    manager = new FluxPeerManager();
    manager.messageDispatcher = sinon.stub();
    monitor.setPeerManager(manager);
  });

  afterEach(() => {
    sinon.restore();
    monitor.reset();
    manager.reset();
    clock.restore();
  });

  describe('isUnexpectedDisconnect', () => {
    it('should return true for no close code', () => {
      expect(isUnexpectedDisconnect(undefined)).to.be.true;
    });

    it('should return true for standard WebSocket codes', () => {
      expect(isUnexpectedDisconnect(1000)).to.be.true;
      expect(isUnexpectedDisconnect(1006)).to.be.true;
    });

    it('should return true for DEAD_CONNECTION', () => {
      expect(isUnexpectedDisconnect(CLOSE_CODES.DEAD_CONNECTION)).to.be.true;
    });

    it('should return true for MAX_CONNECTIONS', () => {
      expect(isUnexpectedDisconnect(CLOSE_CODES.MAX_CONNECTIONS)).to.be.true;
    });

    it('should return false for policy codes', () => {
      expect(isUnexpectedDisconnect(CLOSE_CODES.BAD_ORIGIN_INBOUND)).to.be.false;
      expect(isUnexpectedDisconnect(CLOSE_CODES.BAD_ORIGIN_OUTBOUND)).to.be.false;
      expect(isUnexpectedDisconnect(CLOSE_CODES.DUPLICATE_PEER)).to.be.false;
    });
  });

  describe('recordConnect / steady state', () => {
    it('should not be in steady state initially', () => {
      expect(monitor.isInSteadyState()).to.be.false;
    });

    it('should track first peer connection time', () => {
      monitor.recordConnect();
      clock.tick(STEADY_STATE_DELAY_MS + 1);
      monitor.recordConnect();
      expect(monitor.isInSteadyState()).to.be.true;
    });

    it('should not enter steady state before delay', () => {
      monitor.recordConnect();
      clock.tick(1000); // 1s — well below STEADY_STATE_DELAY_MS
      monitor.recordConnect();
      expect(monitor.isInSteadyState()).to.be.false;
    });

    it('should enter steady state after delay', () => {
      enterSteadyState(monitor, clock);
      expect(monitor.isInSteadyState()).to.be.true;
    });

    it('should reset to HEALTHY when peers recover after network loss', async () => {
      // Drive monitor to NETWORK_LOSS via diagnosis
      const ws = createMockWs();
      ws.ping = sinon.stub(); // no pong — triggers NETWORK_LOSS path
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });
      sinon.stub(networkStateService, 'getRandomSocketAddress').resolves(null);

      await monitor.diagnose(5);
      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.NETWORK_LOSS);

      // Now simulate 5 peers connecting — should recover
      for (let i = 1; i <= 5; i++) {
        const peerWs = createMockWs();
        manager.add(peerWs, `45.0.0.${i}`, '16127', { source: 'random' });
      }
      monitor.recordConnect();
      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.HEALTHY);
    }).timeout(10000);

    it('should not reset to HEALTHY with too few peers', async () => {
      // Drive monitor to NETWORK_LOSS via diagnosis
      const ws = createMockWs();
      ws.ping = sinon.stub(); // no pong
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });
      sinon.stub(networkStateService, 'getRandomSocketAddress').resolves(null);

      await monitor.diagnose(5);
      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.NETWORK_LOSS);

      // Only 1 peer — not enough to recover
      const peerWs = createMockWs();
      manager.add(peerWs, '45.0.0.1', '16127', { source: 'random' });
      monitor.recordConnect();
      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.NETWORK_LOSS);
    }).timeout(10000);
  });

  describe('recordDisconnect / velocity filtering', () => {
    it('should ignore short-lived connections', () => {
      const recentConnect = Date.now() - 5000; // 5s ago — below MIN_CONNECTION_AGE_MS
      monitor.recordDisconnect(recentConnect, undefined);
      expect(monitor.velocityCount).to.equal(0);
    });

    it('should ignore policy close codes', () => {
      const oldConnect = Date.now() - 60000; // 60s ago
      monitor.recordDisconnect(oldConnect, CLOSE_CODES.BAD_ORIGIN_INBOUND);
      expect(monitor.velocityCount).to.equal(0);
    });

    it('should record established unexpected disconnects', () => {
      const oldConnect = Date.now() - 60000;
      monitor.recordDisconnect(oldConnect, undefined);
      expect(monitor.velocityCount).to.equal(1);
    });

    it('should record DEAD_CONNECTION disconnects', () => {
      const oldConnect = Date.now() - 60000;
      monitor.recordDisconnect(oldConnect, CLOSE_CODES.DEAD_CONNECTION);
      expect(monitor.velocityCount).to.equal(1);
    });
  });

  describe('velocity calculation', () => {
    it('should count disconnects within window', () => {
      const oldConnect = Date.now() - 60000;
      for (let i = 0; i < 3; i++) {
        monitor.recordDisconnect(oldConnect, undefined);
      }
      expect(monitor.velocityCount).to.equal(3);
    });
  });

  describe('diagnosis gating', () => {
    it('should not trigger before steady state', () => {
      const oldConnect = Date.now() - 60000;
      for (let i = 0; i < VELOCITY_THRESHOLD_COUNT + 1; i++) {
        monitor.recordDisconnect(oldConnect, undefined);
      }
      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.HEALTHY);
      expect(monitor.isDiagnosing).to.be.false;
    });

    it('should not trigger during cooldown', async () => {
      enterSteadyState(monitor, clock);

      // Run a diagnosis to set lastDiagnosisAt
      const ws = createMockWs();
      ws.ping = () => { setImmediate(() => ws.emit('pong')); };
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });
      await monitor.diagnose(5);

      // Now try to trigger via velocity — should be blocked by cooldown
      const statusBefore = monitor.getStatus();
      const oldConnect = Date.now() - 60000;
      for (let i = 0; i < VELOCITY_THRESHOLD_COUNT + 1; i++) {
        monitor.recordDisconnect(oldConnect, undefined);
      }
      expect(monitor.getStatus()).to.equal(statusBefore);
    });

    it('should not trigger while already diagnosing', async () => {
      enterSteadyState(monitor, clock);

      // Add a peer that never responds to ping — diagnosis will hang
      const ws = createMockWs();
      ws.ping = sinon.stub(); // no pong, diagnosis stays in-flight
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });
      sinon.stub(networkStateService, 'getRandomSocketAddress').resolves(null);

      // Start diagnosis (don't await — it will hang on ping timeout)
      const diagPromise = monitor.diagnose(5);

      // While diagnosing, try to trigger via velocity
      const oldConnect = Date.now() - 60000;
      for (let i = 0; i < VELOCITY_THRESHOLD_COUNT + 1; i++) {
        monitor.recordDisconnect(oldConnect, undefined);
      }
      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.HEALTHY);

      // Let diagnosis complete
      await diagPromise;
    }).timeout(10000);

    it('should trigger when velocity exceeds threshold in steady state', async () => {
      enterSteadyState(monitor, clock);

      // Add a peer that responds to ping so diagnosis completes
      const ws = createMockWs();
      ws.ping = () => { setImmediate(() => ws.emit('pong')); };
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });

      const oldConnect = Date.now() - 60000;
      for (let i = 0; i < VELOCITY_THRESHOLD_COUNT; i++) {
        monitor.recordDisconnect(oldConnect, undefined);
      }
      // Wait for async diagnosis to complete
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(monitor.getStatus()).to.not.equal(HEALTH_STATUS.HEALTHY);
    });
  });

  describe('diagnose — NOT_AFFECTED', () => {
    it('should diagnose NOT_AFFECTED when all peers respond', async () => {
      const ws = createMockWs();
      ws.ping = () => { setImmediate(() => ws.emit('pong')); };
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });

      const events = [];
      monitor.onHealthEvent((evt) => events.push(evt));

      await monitor.diagnose(5);

      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.NOT_AFFECTED);
      expect(events).to.have.length(1);
      expect(events[0].status).to.equal(HEALTH_STATUS.NOT_AFFECTED);
      expect(events[0].evidence.pingResults.responded).to.equal(1);
    });
  });

  describe('diagnose — NETWORK_LOSS', () => {
    it('should diagnose NETWORK_LOSS when no peers respond and probe fails', async () => {
      const ws = createMockWs();
      ws.ping = sinon.stub(); // no pong
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });
      sinon.stub(networkStateService, 'getRandomSocketAddress').resolves(null);

      await monitor.diagnose(5);

      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.NETWORK_LOSS);
    }).timeout(10000);
  });

  describe('diagnose — IP_CHANGE', () => {
    it('probes a node listed by its IP alone at the default port, and diagnoses an IP change when it answers', async () => {
      const dialled = [];
      // A connection that opens at once, as a node answering a fresh connection does.
      class OpeningWebSocket {
        constructor(url) {
          dialled.push(url);
          queueMicrotask(() => this.onopen?.());
        }

        close() {} // eslint-disable-line class-methods-use-this
      }
      // eslint-disable-next-line global-require
      const { NetworkHealthMonitor: Monitor } = require('proxyquire')('../../ZelBack/src/services/utils/NetworkHealthMonitor', { ws: Object.assign(OpeningWebSocket, { '@noCallThru': true }) });
      const probing = new Monitor();
      probing.setPeerManager(manager);
      const ws = createMockWs();
      ws.ping = sinon.stub(); // no pong
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });
      sinon.stub(networkStateService, 'getRandomSocketAddress').resolves('45.0.0.9');
      const events = [];
      probing.onHealthEvent((event) => events.push(event));

      await probing.diagnose(5);

      expect(dialled).to.deep.equal(['ws://45.0.0.9:16127/ws/flux']);
      expect(events.map((event) => event.status)).to.deep.equal([HEALTH_STATUS.IP_CHANGE]);
      probing.reset();
    }).timeout(10000);
  });

  describe('network loss', () => {
    const CONFIRM_MS = require('config').fluxapps.networkLossConfirmMs; // eslint-disable-line global-require
    let changed;
    let stopListening;

    beforeEach(() => {
      clock.restore();
      clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      monitor.setNodeConfirmed(() => true);
      changed = sinon.stub();
      stopListening = monitor.onLossChanged(changed);
    });

    afterEach(() => {
      stopListening();
      monitor.forgetLoss();
    });

    it('is lost when a discovery pass ends with no peer and none connects within networkLossConfirmMs', async () => {
      monitor.discoveryPassEnded();

      await clock.tickAsync(CONFIRM_MS - 1);
      expect(monitor.isNetworkLost()).to.equal(false);
      await clock.tickAsync(1);

      expect(monitor.isNetworkLost()).to.equal(true);
      sinon.assert.calledOnce(changed);
    });

    it('is not lost when a peer connects within networkLossConfirmMs', async () => {
      monitor.discoveryPassEnded();
      await clock.tickAsync(CONFIRM_MS / 2);

      monitor.recordConnect();
      await clock.tickAsync(CONFIRM_MS);

      expect(monitor.isNetworkLost()).to.equal(false);
      sinon.assert.notCalled(changed);
    });

    it('is back when a peer connects once it was lost', async () => {
      monitor.discoveryPassEnded();
      await clock.tickAsync(CONFIRM_MS);

      monitor.recordConnect();

      expect(monitor.isNetworkLost()).to.equal(false);
      sinon.assert.calledTwice(changed);
    });

    it('is not suspected when a discovery pass ends with a peer connected', async () => {
      manager.add(createMockWs(), '44.0.0.2', '16127', { source: 'random' });

      monitor.discoveryPassEnded();
      await clock.tickAsync(2 * CONFIRM_MS);

      expect(monitor.isNetworkLost()).to.equal(false);
    });

    it('is not suspected when the last peer goes, as when the node drops its own peers', async () => {
      monitor.recordDisconnect(Date.now() - 60000, 1006);
      await clock.tickAsync(2 * CONFIRM_MS);

      expect(monitor.isNetworkLost()).to.equal(false);
    });

    // An address move (dropAllConnections) and a collateral change or lost
    // confirmation (disconnectAll) drop every peer as the node's own teardown.
    ['dropAllConnections', 'disconnectAll'].forEach((teardown) => {
      it(`is not suspected when the node drops its own peers (${teardown})`, async () => {
        manager.networkHealthMonitor = monitor;
        manager.add(createMockWs(), '44.0.0.2', '16127', { source: 'random' });

        manager[teardown]();
        await clock.tickAsync(2 * CONFIRM_MS);

        expect(manager.getNumberOfPeers(), 'fixture: every peer dropped').to.equal(0);
        expect(monitor.isNetworkLost()).to.equal(false);
      });
    });

    it('is not suspected when no connected peer answers a diagnosis', async () => {
      const ws = createMockWs();
      ws.ping = sinon.stub(); // no pong
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });
      sinon.stub(networkStateService, 'getRandomSocketAddress').resolves(null);

      const diagnosing = monitor.diagnose(5);
      await clock.tickAsync(10000);
      await diagnosing;
      expect(monitor.getStatus(), 'fixture: diagnosed').to.equal(HEALTH_STATUS.NETWORK_LOSS);
      await clock.tickAsync(2 * CONFIRM_MS);

      expect(monitor.isNetworkLost()).to.equal(false);
    });

    it('is never suspected for a node fluxd does not confirm, which has no peers by design', async () => {
      monitor.setNodeConfirmed(() => false);

      monitor.discoveryPassEnded();
      await clock.tickAsync(2 * CONFIRM_MS);

      expect(monitor.isNetworkLost()).to.equal(false);
    });

    it('is lost networkLossConfirmMs after the first pass of a loss, whatever passes follow', async () => {
      monitor.discoveryPassEnded();
      await clock.tickAsync(CONFIRM_MS / 2);
      monitor.discoveryPassEnded();

      await clock.tickAsync(CONFIRM_MS / 2);

      expect(monitor.isNetworkLost()).to.equal(true);
    });

    it('forgets a suspected loss, and judges the next one afresh', async () => {
      monitor.discoveryPassEnded();
      await clock.tickAsync(CONFIRM_MS / 2);

      monitor.forgetLoss();
      await clock.tickAsync(CONFIRM_MS);
      expect(monitor.isNetworkLost(), 'forgotten').to.equal(false);

      monitor.discoveryPassEnded();
      await clock.tickAsync(CONFIRM_MS);
      expect(monitor.isNetworkLost(), 'judged afresh').to.equal(true);
    });

    it('forgets a declared loss, and says the node has its network', async () => {
      monitor.discoveryPassEnded();
      await clock.tickAsync(CONFIRM_MS);

      monitor.forgetLoss();

      expect(monitor.isNetworkLost()).to.equal(false);
      sinon.assert.calledTwice(changed);
    });
  });

  describe('diagnose — DEGRADED', () => {
    it('should diagnose DEGRADED when some peers respond', async () => {
      // Peer 1 responds
      const ws1 = createMockWs();
      ws1.ping = () => { setImmediate(() => ws1.emit('pong')); };
      manager.add(ws1, '44.0.0.1', '16127', { source: 'random' });

      // Peer 2 does not respond
      const ws2 = createMockWs();
      ws2.ping = sinon.stub();
      manager.add(ws2, '45.0.0.1', '16127', { source: 'random' });

      await monitor.diagnose(5);

      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.DEGRADED);
    }).timeout(5000);
  });

  describe('observer', () => {
    it('should notify listeners and support unsubscribe', async () => {
      const ws = createMockWs();
      ws.ping = () => { setImmediate(() => ws.emit('pong')); };
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });

      const events = [];
      const unsub = monitor.onHealthEvent((evt) => events.push(evt));

      await monitor.diagnose(5);
      expect(events).to.have.length(1);

      unsub();
      await monitor.diagnose(5);
      expect(events).to.have.length(1); // no new event
    });
  });

  describe('diagnosis history', () => {
    it('should record events in ring buffer', async () => {
      const ws = createMockWs();
      ws.ping = () => { setImmediate(() => ws.emit('pong')); };
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });

      await monitor.diagnose(5);
      await monitor.diagnose(6);

      const history = monitor.getDiagnosisHistory();
      expect(history).to.have.length(2);
      expect(history[0].triggerReason.disconnectsInWindow).to.equal(5);
      expect(history[1].triggerReason.disconnectsInWindow).to.equal(6);
    });
  });

  describe('reset', () => {
    it('should reset all state', async () => {
      enterSteadyState(monitor, clock);

      const ws = createMockWs();
      ws.ping = sinon.stub(); // no pong
      manager.add(ws, '44.0.0.1', '16127', { source: 'random' });
      sinon.stub(networkStateService, 'getRandomSocketAddress').resolves(null);

      await monitor.diagnose(5);
      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.NETWORK_LOSS);

      monitor.onHealthEvent(() => {});
      monitor.reset();

      expect(monitor.isInSteadyState()).to.be.false;
      expect(monitor.getStatus()).to.equal(HEALTH_STATUS.HEALTHY);
      expect(monitor.getDiagnosisHistory()).to.have.length(0);
    }).timeout(10000);
  });
});
