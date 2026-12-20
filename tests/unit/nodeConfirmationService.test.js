const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('events');
const proxyquire = require('proxyquire').noCallThru();
const config = require('config');
const { AsyncGate } = require('../../ZelBack/src/services/utils/asyncGate');

// The service polls on this interval and the staleness helpers below advance the clock
// by exactly one of them, so reading it keeps the two from drifting apart.
const POLL_INTERVAL_MS = config.confirmation.pollIntervalMs;

describe('nodeConfirmationService', () => {
  // getzelnodestatus names the collateral as fluxd prints an outpoint.
  const TXID = 'ab'.repeat(32);
  const COLLATERAL_STATUS = `COutPoint(${TXID}, 1)`;
  const COLLATERAL = `${TXID}:1`;
  let service;
  let ownCollateral;
  let daemonNodeKey;
  let clock;
  let getFluxNodeStatusStub;
  let getLocalSocketAddressStub;
  let getKnownLocalSocketAddressStub;
  let getFluxNodePublicKeyStub;
  let getFluxnodeBySocketAddressStub;
  let logStub;
  let ownAddressKnown;
  let ownAddressChanged;
  let ownAddressUnresolved;
  let ownMoveChanged;
  let addressGate;
  let settledGate;
  let listUpdated;
  let peerManager;
  let ownMoveUnderwayStub;
  let chainHeightStub;
  // The chain's height in these tests, and a node fluxd last confirmed at it.
  const TIP = 2000000;
  // A confirmation's longest life past fluxd's answer: 640 blocks and the 10-block margin.
  const EXPIRY_MS = 650 * 30000;

  beforeEach(() => {
    chainHeightStub = sinon.stub().returns(TIP);
    clock = sinon.useFakeTimers({ shouldAdvanceTime: false });
    getFluxNodeStatusStub = sinon.stub();
    getLocalSocketAddressStub = sinon.stub();
    getKnownLocalSocketAddressStub = sinon.stub().returns('1.2.3.4:16127');
    getFluxNodePublicKeyStub = sinon.stub();
    getFluxnodeBySocketAddressStub = sinon.stub();
    logStub = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    peerManager = new EventEmitter();
    peerManager.network = new AsyncGate(null, { open: true });
    ownMoveUnderwayStub = sinon.stub().returns(false);
    addressGate = new AsyncGate();
    settledGate = new AsyncGate(null, { open: true });
    ownAddressKnown = (address) => addressGate.open(address);
    ownAddressUnresolved = () => addressGate.close('no address');
    ownMoveChanged = (underway) => (underway ? settledGate.close('moving') : settledGate.open('moved'));

    ownCollateral = proxyquire('../../ZelBack/src/services/utils/ownCollateral', {});
    daemonNodeKey = proxyquire('../../ZelBack/src/services/daemonService/daemonNodeKey', { '../../lib/log': logStub });
    service = proxyquire('../../ZelBack/src/services/nodeConfirmationService', {
      './utils/ownCollateral': ownCollateral,
      './daemonService/daemonNodeKey': daemonNodeKey,
      './daemonService/daemonServiceFluxnodeRpcs': { getFluxNodeStatus: getFluxNodeStatusStub },
      './daemonService/daemonServiceMiscRpcs': { chainHeight: chainHeightStub },
      './fluxNetworkHelper': {
        getLocalSocketAddress: getLocalSocketAddressStub,
        getKnownLocalSocketAddress: getKnownLocalSocketAddressStub,
        waitForLocalSocketAddress: async () => getKnownLocalSocketAddressStub(),
        getFluxNodePublicKey: getFluxNodePublicKeyStub,
        address: addressGate,
        addressSettled: settledGate,
        onLocalSocketAddressChange: (listener) => { ownAddressChanged = listener; },
        ownMoveUnderway: ownMoveUnderwayStub,
      },
      './networkStateService': {
        getFluxnodeBySocketAddress: getFluxnodeBySocketAddressStub,
        onUpdated: (listener) => { listUpdated = listener; },
      },
      './utils/FluxPeerManager': { peerManager },
      '../lib/log': logStub,
    });
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  function setupConfirmed() {
    addressGate.open('1.2.3.4:16127');
    getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'CONFIRMED', collateral: COLLATERAL_STATUS, last_confirmed_height: TIP } });
    getFluxNodePublicKeyStub.resolves('04abcdef1234567890');
    getLocalSocketAddressStub.resolves('1.2.3.4:16127');
    getFluxnodeBySocketAddressStub.resolves({ pubkey: '04abcdef1234567890' });
  }

  function confirmedAt(height) {
    getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'CONFIRMED', collateral: COLLATERAL_STATUS, last_confirmed_height: height } });
  }

  function setupNotConfirmed() {
    getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'STARTED' } });
  }

  function setupConfirmedButIpMissing() {
    addressGate.open('1.2.3.4:16127');
    getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'CONFIRMED' } });
    getFluxNodePublicKeyStub.resolves('04abcdef1234567890');
    getLocalSocketAddressStub.resolves('1.2.3.4:16127');
    getFluxnodeBySocketAddressStub.resolves(null);
  }

  async function advancePoll() {
    await clock.tickAsync(POLL_INTERVAL_MS);
  }

  describe('isConfirmed', () => {
    it('should return null before start', () => {
      expect(service.isConfirmed()).to.be.null;
    });

    it('should return true when daemon reports CONFIRMED', async () => {
      setupConfirmed();
      await service.start();
      expect(service.isConfirmed()).to.be.true;
    });

    it('should return false when daemon reports non-CONFIRMED status', async () => {
      setupNotConfirmed();
      await service.start();
      expect(service.isConfirmed()).to.be.false;
    });

    it('should preserve previous state when daemon RPC fails', async () => {
      setupConfirmed();
      await service.start();
      expect(service.isConfirmed()).to.be.true;

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advancePoll();
      expect(service.isConfirmed()).to.be.true;
    });

    it('should preserve previous state when daemon returns error status', async () => {
      setupConfirmed();
      await service.start();
      expect(service.isConfirmed()).to.be.true;

      getFluxNodeStatusStub.resolves({ status: 'error', data: 'daemon loading' });
      await advancePoll();
      expect(service.isConfirmed()).to.be.true;
    });

    it('keeps a confirmation through a fluxd that is loading its chain', async () => {
      setupConfirmed();
      await service.start();
      const changes = [];
      service.confirmed.onChange((confirmed) => changes.push(confirmed));

      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'LOADING_CHAIN', collateral: 'COutPoint(aaaa, 0)' } });
      await advancePoll();

      expect(service.isConfirmed()).to.be.true;
      expect(changes).to.deep.equal([]);
    });

    it('takes the collateral a fluxd loading its chain names, and no verdict from it', async () => {
      const txid = 'b'.repeat(64);
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'LOADING_CHAIN', collateral: `COutPoint(${txid}, 1)` } });
      await service.start();

      expect(ownCollateral.get()).to.equal(`${txid}:1`);
      expect(service.isConfirmed()).to.be.null;
    });

    it('should remain null on first poll when RPC fails', async () => {
      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await service.start();
      expect(service.isConfirmed()).to.be.null;
    });
  });

  describe('canSendMessages', () => {
    it('should return false before start', () => {
      expect(service.canSendMessages()).to.be.false;
    });

    it('should return true when all four checks pass', async () => {
      setupConfirmed();
      await service.start();
      expect(service.canSendMessages()).to.be.true;
    });

    it('should return false when confirmed but IP not in deterministic list', async () => {
      setupConfirmedButIpMissing();
      await service.start();
      expect(service.isConfirmed()).to.be.true;
      expect(service.canSendMessages()).to.be.false;
    });

    it('should return false when confirmed but pubkey mismatch', async () => {
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'CONFIRMED' } });
      getFluxNodePublicKeyStub.resolves('04abcdef1234567890');
      getLocalSocketAddressStub.resolves('1.2.3.4:16127');
      getFluxnodeBySocketAddressStub.resolves({ pubkey: '04different9876543210' });

      await service.start();

      expect(service.isConfirmed()).to.be.true;
      expect(service.canSendMessages()).to.be.false;
    });

    // An owner binds or renews the node's keys: the chain records another node
    // key for it, fluxd reports that key, and the list comes to show it.
    it('can be heard again once the list shows the node key the chain changed this node to', async () => {
      setupConfirmed();
      await service.start();
      expect(service.canSendMessages()).to.be.true;

      getFluxnodeBySocketAddressStub.resolves({ pubkey: '02thenewnodekey' });
      listUpdated();
      await clock.tickAsync(0);
      expect(service.canSendMessages(), 'heard under a key the list no longer shows').to.be.false;

      getFluxNodePublicKeyStub.resolves('02thenewnodekey');
      listUpdated();
      await clock.tickAsync(0);
      expect(service.canSendMessages(), 'held to the key it had at start').to.be.true;
    });

    it('should return false when confirmed but IP detection fails', async () => {
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'CONFIRMED' } });
      getFluxNodePublicKeyStub.resolves('04abcdef1234567890');
      getLocalSocketAddressStub.resolves(null);

      await service.start();

      expect(service.isConfirmed()).to.be.true;
      expect(service.canSendMessages()).to.be.false;
    });

    it('should return false when not confirmed', async () => {
      setupNotConfirmed();
      await service.start();
      expect(service.canSendMessages()).to.be.false;
    });
  });

  describe('heard', () => {
    it('is heard the moment the node learns its address', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));
      setupConfirmed();
      getLocalSocketAddressStub.resolves(null);
      addressGate.close('no address');
      await service.start();
      expect(service.canSendMessages()).to.be.false;

      getLocalSocketAddressStub.resolves('1.2.3.4:16127');
      ownAddressKnown('1.2.3.4:16127');
      await clock.tickAsync(0);

      expect(service.canSendMessages()).to.be.true;
      sinon.assert.calledOnceWithExactly(callback, true);
    });

    it('reports one change when two checks start together', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));
      setupConfirmed();
      getLocalSocketAddressStub.resolves(null);
      addressGate.close('no address');
      await service.start();

      let answerFirstCheck;
      getLocalSocketAddressStub.onCall(1).returns(new Promise((resolve) => { answerFirstCheck = resolve; }));
      getLocalSocketAddressStub.resolves('1.2.3.4:16127');
      ownAddressKnown('1.2.3.4:16127');
      listUpdated();
      await clock.tickAsync(0);
      answerFirstCheck('1.2.3.4:16127');
      await clock.tickAsync(0);

      sinon.assert.calledOnceWithExactly(callback, true);
    });

    it('should fire callback on false→true transition', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));

      setupConfirmed();
      await service.start();

      expect(callback.calledOnce).to.be.true;
      expect(callback.calledWith(true)).to.be.true;
    });

    it('should fire callback on true→false transition', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));

      setupConfirmed();
      await service.start();
      expect(callback.calledOnce).to.be.true;
      expect(callback.firstCall.calledWith(true)).to.be.true;

      setupNotConfirmed();
      await advancePoll();

      expect(callback.calledTwice).to.be.true;
      expect(callback.secondCall.calledWith(false)).to.be.true;
    });

    it('should not fire callback when state unchanged', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));

      setupNotConfirmed();
      await service.start();
      await advancePoll();

      expect(callback.called).to.be.false;
    });

    it('should not fire when confirmed changes but canSendMessages stays false', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));

      setupNotConfirmed();
      await service.start();

      setupConfirmedButIpMissing();
      await advancePoll();

      expect(callback.called).to.be.false;
    });

    it('should fire when IP appears in deterministic list after delay', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));

      setupConfirmedButIpMissing();
      await service.start();
      expect(callback.called).to.be.false;

      setupConfirmed();
      listUpdated();
      await clock.tickAsync(0);

      expect(callback.calledOnce).to.be.true;
      expect(callback.calledWith(true)).to.be.true;
    });

    it('no capability check runs on the poll once the daemon says nothing new', async () => {
      setupConfirmed();
      await service.start();
      const reads = getLocalSocketAddressStub.callCount;

      await advancePoll();
      await advancePoll();

      expect(getLocalSocketAddressStub.callCount).to.equal(reads);
    });

    it('asks again when the daemon starts confirming the node', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));
      setupNotConfirmed();
      await service.start();

      setupConfirmed();
      await advancePoll();

      sinon.assert.calledOnceWithExactly(callback, true);
    });

    it('a node that does not hold the network cannot be heard, however well listed', async () => {
      setupConfirmed();
      peerManager.network.close('0 peers held, below 4');
      await service.start();

      expect(service.canSendMessages()).to.be.false;
    });

    it('loses capability when it stops holding the network, and regains it once it holds it again', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));
      setupConfirmed();
      await service.start();

      peerManager.network.close('3 peers held, below 4');
      await clock.tickAsync(0);
      expect(service.canSendMessages()).to.be.false;

      peerManager.network.open('4 peers held, at least 4');
      await clock.tickAsync(0);
      expect(service.canSendMessages()).to.be.true;

      expect(callback.args).to.deep.equal([[true], [false], [true]]);
    });

    it('stays lost through its peers returning while a move is under way', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));
      setupConfirmed();
      await service.start();

      ownMoveUnderwayStub.returns(true);
      ownMoveChanged(true);
      await clock.tickAsync(0);
      peerManager.network.close('3 peers held, below 4');
      peerManager.network.open('4 peers held, at least 4');
      listUpdated();
      ownAddressChanged('5.6.7.8:16127');
      await clock.tickAsync(0);

      expect(service.canSendMessages()).to.be.false;
      expect(callback.args).to.deep.equal([[true], [false]]);
    });

    it('regains capability once when a move ends with the node listed and its peers held', async () => {
      const callback = sinon.spy();
      service.heard.onChange((capable) => callback(capable));
      setupConfirmed();
      await service.start();
      ownMoveUnderwayStub.returns(true);
      ownMoveChanged(true);
      await clock.tickAsync(0);

      ownMoveUnderwayStub.returns(false);
      ownMoveChanged(false);
      await clock.tickAsync(0);

      expect(callback.args).to.deep.equal([[true], [false], [true]]);
    });

    it('takes the node key from each status, and is capable once fluxd reports the key the list shows', async () => {
      setupConfirmed();
      getFluxNodePublicKeyStub.callsFake(async () => daemonNodeKey.get()?.pubKey ?? null);
      getFluxnodeBySocketAddressStub.resolves({ pubkey: '02bb' });
      getFluxNodeStatusStub.resolves({
        status: 'success',
        data: {
          status: 'CONFIRMED', collateral: COLLATERAL_STATUS, identity_state: 'Signing', node_pubkey: '02aa',
        },
      });
      await service.start();
      expect(service.canSendMessages()).to.be.false;

      getFluxNodeStatusStub.resolves({
        status: 'success',
        data: {
          status: 'CONFIRMED', collateral: COLLATERAL_STATUS, identity_state: 'Signing', node_pubkey: '02bb',
        },
      });
      await advancePoll();

      expect(daemonNodeKey.get()).to.eql({ heldByFluxd: true, pubKey: '02bb' });
      expect(service.canSendMessages()).to.be.true;
    });

    it('loses capability when the node list stops holding it', async () => {
      setupConfirmed();
      await service.start();

      getFluxnodeBySocketAddressStub.resolves(null);
      listUpdated();
      await clock.tickAsync(0);

      expect(service.canSendMessages()).to.be.false;
    });

    it('loses capability when a read finds the node has no address', async () => {
      setupConfirmed();
      await service.start();

      getLocalSocketAddressStub.resolves(null);
      ownAddressUnresolved();
      await clock.tickAsync(0);

      expect(service.canSendMessages()).to.be.false;
    });

    it('a node with no address does not check itself in a loop', async () => {
      setupConfirmed();
      getLocalSocketAddressStub.resolves(null);
      addressGate.close('no address');
      await service.start();
      const reads = getLocalSocketAddressStub.callCount;

      ownAddressUnresolved();
      await clock.tickAsync(0);

      expect(getLocalSocketAddressStub.callCount).to.equal(reads);
    });

    it('asks nothing of a node the daemon does not confirm', async () => {
      setupNotConfirmed();
      await service.start();
      const reads = getLocalSocketAddressStub.callCount;

      peerManager.network.close('3 peers held, below 4');
      peerManager.network.open('4 peers held, at least 4');
      listUpdated();
      await clock.tickAsync(0);

      expect(getLocalSocketAddressStub.callCount).to.equal(reads);
    });
  });

  describe('whenNotListedHere', () => {
    const HELD = '1.2.3.4:16127';
    const settled = async (promise) => {
      let done = false;
      promise.then(() => { done = true; });
      await clock.tickAsync(0);
      return done;
    };
    const listedAt = (ip) => getFluxNodeStatusStub.resolves({
      status: 'success', data: { status: 'CONFIRMED', collateral: COLLATERAL_STATUS, ip },
    });

    it('resolves when fluxd first reports the node not confirmed', async () => {
      const notListed = service.whenNotListedHere();
      expect(await settled(notListed), 'resolved before fluxd reported').to.equal(false);
      setupNotConfirmed();
      await service.start();
      expect(await settled(notListed)).to.equal(true);
    });

    it('waits through fluxd unanswered', async () => {
      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await service.start();
      const notListed = service.whenNotListedHere();
      expect(await settled(notListed)).to.equal(false);

      setupNotConfirmed();
      await advancePoll();
      expect(await settled(notListed), 'fluxd then reported the node not confirmed').to.equal(true);
    });

    it('waits through fluxd loading its chain', async () => {
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'LOADING_CHAIN', collateral: COLLATERAL_STATUS } });
      await service.start();
      const notListed = service.whenNotListedHere();
      expect(await settled(notListed)).to.equal(false);

      setupNotConfirmed();
      await advancePoll();
      expect(await settled(notListed), 'fluxd then reported the node not confirmed').to.equal(true);
    });

    it('resolves at once where fluxd confirms the node at another address', async () => {
      setupConfirmed();
      listedAt('1.2.3.9:16127');
      await service.start();
      expect(await settled(service.whenNotListedHere())).to.equal(true);
    });

    it('waits through a node listed where it is, and resolves when fluxd stops confirming it', async () => {
      setupConfirmed();
      listedAt(HELD);
      await service.start();
      const notListed = service.whenNotListedHere();
      expect(await settled(notListed), 'resolved for a node listed where it is').to.equal(false);
      setupNotConfirmed();
      await advancePoll();
      expect(await settled(notListed)).to.equal(true);
    });
  });

  describe('confirmed', () => {
    it('closes on fluxd\'s first answer that it does not confirm the node', async () => {
      const callback = sinon.spy();
      service.confirmed.onChange((confirmed) => callback(confirmed));

      setupNotConfirmed();
      await service.start();

      sinon.assert.calledOnceWithExactly(callback, false);
    });

    it('reports nothing while fluxd is unanswered or loading its chain', async () => {
      const callback = sinon.spy();
      service.confirmed.onChange((confirmed) => callback(confirmed));

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await service.start();
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'LOADING_CHAIN', collateral: COLLATERAL_STATUS } });
      await advancePoll();

      sinon.assert.notCalled(callback);
      expect(service.confirmed.known).to.equal(false);
      expect(service.listedHere.known).to.equal(false);
    });

    it('should fire on false→true transition', async () => {
      const callback = sinon.spy();
      service.confirmed.onChange((confirmed) => callback(confirmed));

      setupConfirmed();
      await service.start();

      expect(callback.calledOnce).to.be.true;
      expect(callback.calledWith(true)).to.be.true;
    });

    it('should fire on true→false transition', async () => {
      const callback = sinon.spy();
      service.confirmed.onChange((confirmed) => callback(confirmed));

      setupConfirmed();
      await service.start();

      setupNotConfirmed();
      await advancePoll();

      expect(callback.calledTwice).to.be.true;
      expect(callback.secondCall.calledWith(false)).to.be.true;
    });

    it('should not fire when RPC is unreachable', async () => {
      const callback = sinon.spy();
      service.confirmed.onChange((confirmed) => callback(confirmed));

      setupConfirmed();
      await service.start();
      expect(callback.calledOnce).to.be.true;

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advancePoll();

      expect(callback.calledOnce).to.be.true;
    });

    it('should not fire when daemon returns error status', async () => {
      const callback = sinon.spy();
      service.confirmed.onChange((confirmed) => callback(confirmed));

      setupConfirmed();
      await service.start();
      expect(callback.calledOnce).to.be.true;

      getFluxNodeStatusStub.resolves({ status: 'error', data: 'daemon loading' });
      await advancePoll();

      expect(callback.calledOnce).to.be.true;
    });

    it('should fire independently from message capability', async () => {
      const confirmCb = sinon.spy();
      const messageCb = sinon.spy();
      service.confirmed.onChange((confirmed) => confirmCb(confirmed));
      service.heard.onChange((capable) => messageCb(capable));

      setupConfirmedButIpMissing();
      await service.start();

      expect(confirmCb.calledOnce).to.be.true;
      expect(confirmCb.calledWith(true)).to.be.true;
      expect(messageCb.called).to.be.false;
    });
  });

  describe('listedHere', () => {
    const HELD = '1.2.3.4:16127';
    const MOVED = '1.2.3.9:16127';
    const listedAt = (ip, status = 'CONFIRMED') => getFluxNodeStatusStub.resolves({
      status: 'success', data: { status, collateral: COLLATERAL_STATUS, ip },
    });

    beforeEach(() => {
      setupConfirmed();
    });

    it('opens once fluxd confirms the node at the address it holds', async () => {
      listedAt(HELD);

      await service.start();

      expect(service.listedHere.ready).to.equal(true);
    });

    it('stays closed while the chain lists the node at another address', async () => {
      listedAt(HELD);
      getKnownLocalSocketAddressStub.returns(MOVED);

      await service.start();

      expect(service.listedHere.ready).to.equal(false);
    });

    it('closes when the node\'s own address changes, and opens once the chain lists it there', async () => {
      listedAt(HELD);
      await service.start();
      expect(service.listedHere.ready, 'fixture: listed where it is').to.equal(true);

      getKnownLocalSocketAddressStub.returns(MOVED);
      ownAddressChanged(MOVED);
      await clock.tickAsync(0);
      expect(service.listedHere.ready, 'moved, listed at the old address').to.equal(false);

      listedAt(MOVED);
      await advancePoll();
      expect(service.listedHere.ready).to.equal(true);
    });

    it('closes when fluxd no longer confirms the node', async () => {
      listedAt(HELD);
      await service.start();

      listedAt(HELD, 'EXPIRED');
      await advancePoll();

      expect(service.listedHere.ready).to.equal(false);
    });

    describe('a grace that runs while it is open', () => {
      const GRACE_MS = 10 * POLL_INTERVAL_MS;
      let peers;
      let lossConfirmed;

      beforeEach(() => {
        peers = new AsyncGate();
        peers.setGrace(GRACE_MS, { whileOpen: [service.listedHere] });
        lossConfirmed = false;
        peers.onEdge((edge) => { if (edge === 'lossConfirmed') lossConfirmed = true; });
      });

      it('confirms no loss while the node is listed elsewhere, however long it has no peer', async () => {
        listedAt(HELD);
        getKnownLocalSocketAddressStub.returns(MOVED);
        await service.start();
        peers.close('no peer');

        await clock.tickAsync(3 * GRACE_MS);

        expect(lossConfirmed).to.equal(false);
      });

      it('confirms the loss once the node, listed where it is, has had no peer for the grace', async () => {
        listedAt(HELD);
        await service.start();
        peers.close('no peer');

        await clock.tickAsync(GRACE_MS + POLL_INTERVAL_MS);

        expect(lossConfirmed).to.equal(true);
      });
    });
  });

  describe('onNodeExpired', () => {
    function setupExpired() {
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'expired', collateral: COLLATERAL_STATUS } });
    }

    it('stops calling a listener once it is removed, and calls the others', async () => {
      const removed = sinon.spy();
      const kept = sinon.spy();
      const remove = service.onNodeExpired(removed);
      service.onNodeExpired(kept);
      remove();
      setupConfirmed();
      await service.start();

      setupExpired();
      await advancePoll();

      expect(kept.calledOnce, 'the listener kept was not told').to.equal(true);
      expect(removed.called).to.equal(false);
    });

    it('fires when fluxd starts reporting the node expired', async () => {
      const callback = sinon.spy();
      service.onNodeExpired(callback);
      setupConfirmed();
      await service.start();
      expect(callback.called).to.equal(false);

      setupExpired();
      await advancePoll();

      expect(callback.calledOnce).to.equal(true);
    });

    it('fires once for one expiry, however many polls report it', async () => {
      const callback = sinon.spy();
      service.onNodeExpired(callback);
      setupConfirmed();
      await service.start();

      setupExpired();
      await advancePoll();
      await advancePoll();
      await advancePoll();

      expect(callback.calledOnce).to.equal(true);
    });

    it('fires once for one expiry that fluxd reports again after loading its chain', async () => {
      const callback = sinon.spy();
      service.onNodeExpired(callback);
      setupConfirmed();
      await service.start();

      setupExpired();
      await advancePoll();
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'LOADING_CHAIN', collateral: COLLATERAL_STATUS } });
      await advancePoll();
      setupExpired();
      await advancePoll();

      expect(callback.calledOnce).to.equal(true);
    });

    it('fires again when a node started after expiring expires again', async () => {
      const callback = sinon.spy();
      service.onNodeExpired(callback);
      setupConfirmed();
      await service.start();
      setupExpired();
      await advancePoll();

      setupConfirmed();
      await advancePoll();
      setupExpired();
      await advancePoll();

      expect(callback.calledTwice).to.equal(true);
    });

    it('does not fire on a status that keeps the node on a list', async () => {
      const callback = sinon.spy();
      service.onNodeExpired(callback);
      setupConfirmed();
      await service.start();

      for (const status of ['STARTED', 'DOS', 'LOADING_CHAIN']) {
        getFluxNodeStatusStub.resolves({ status: 'success', data: { status, collateral: COLLATERAL_STATUS } });
        // eslint-disable-next-line no-await-in-loop
        await advancePoll();
      }

      expect(callback.called).to.equal(false);
    });

    // Confirmation lost to an unreachable fluxd is an inference; expiry is what
    // fluxd says.
    it('does not fire while fluxd does not answer, however long', async () => {
      const callback = sinon.spy();
      service.onNodeExpired(callback);
      setupConfirmed();
      await service.start();

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      clock.setSystemTime(Date.now() + EXPIRY_MS + 60 * 1000);
      await advancePoll();

      expect(service.isConfirmed(), 'the unreachable window did not pass').to.equal(false);
      expect(callback.called).to.equal(false);
    });
  });

  describe('this node\'s collateral', () => {
    it('is unknown before fluxd names it', () => {
      expect(ownCollateral.get()).to.equal(null);
    });

    it('is the one fluxd reports with the node\'s confirmation', async () => {
      setupConfirmed();
      await service.start();
      expect(ownCollateral.get()).to.equal(COLLATERAL);
      expect(ownCollateral.isFor(COLLATERAL)).to.equal(true);
      expect(ownCollateral.isFor(null)).to.equal(false);
    });

    it('is unknown where fluxd\'s status names none, and the confirmation is fluxd\'s alone', async () => {
      setupConfirmed();
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'CONFIRMED' } });
      await service.start();
      expect(service.isConfirmed()).to.equal(true);
      expect(ownCollateral.get()).to.equal(null);
      expect(ownCollateral.isFor(null)).to.equal(false);
    });

    it('is known from a status that does not confirm the node', async () => {
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'expired', collateral: COLLATERAL_STATUS } });
      await service.start();
      expect(service.isConfirmed()).to.equal(false);
      expect(ownCollateral.get()).to.equal(COLLATERAL);
    });

    it('is kept when fluxd stops confirming the node', async () => {
      setupConfirmed();
      await service.start();
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'expired', collateral: COLLATERAL_STATUS } });
      await advancePoll();
      expect(service.isConfirmed()).to.equal(false);
      expect(ownCollateral.get()).to.equal(COLLATERAL);
    });

    it('is kept when fluxd\'s status names none', async () => {
      setupConfirmed();
      await service.start();
      setupNotConfirmed();
      await advancePoll();
      expect(ownCollateral.get()).to.equal(COLLATERAL);
    });

    it('is kept while fluxd does not answer', async () => {
      setupConfirmed();
      await service.start();
      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advancePoll();
      expect(ownCollateral.get()).to.equal(COLLATERAL);
    });

    it('is told to its change listeners, and not as a lost confirmation, when fluxd reports another', async () => {
      const renamed = sinon.spy();
      const confirmation = sinon.spy();
      ownCollateral.onChange(renamed);
      service.confirmed.onChange((confirmed) => confirmation(confirmed));
      setupConfirmed();
      await service.start();

      const other = `COutPoint(${'cd'.repeat(32)}, 0)`;
      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'CONFIRMED', collateral: other } });
      await advancePoll();

      sinon.assert.calledOnceWithExactly(renamed, `${'cd'.repeat(32)}:0`, COLLATERAL);
      sinon.assert.calledOnceWithExactly(confirmation, true);
      expect(ownCollateral.get()).to.equal(`${'cd'.repeat(32)}:0`);
    });

    it('tells its change listeners nothing while it stays the same, or as it first becomes known', async () => {
      const renamed = sinon.spy();
      ownCollateral.onChange(renamed);
      setupConfirmed();
      await service.start();
      await advancePoll();
      sinon.assert.notCalled(renamed);
    });
  });

  describe('waitForConfirmed', () => {
    it('should resolve immediately when already confirmed', async () => {
      setupConfirmed();
      await service.start();

      let resolved = false;
      service.waitForConfirmed().then(() => { resolved = true; });
      await Promise.resolve();
      expect(resolved).to.be.true;
    });

    it('should wait until confirmed', async () => {
      setupNotConfirmed();
      await service.start();

      let resolved = false;
      service.waitForConfirmed().then(() => { resolved = true; });
      await Promise.resolve();
      expect(resolved).to.be.false;

      setupConfirmed();
      await advancePoll();
      expect(resolved).to.be.true;
    });

    it('should resolve multiple waiters on confirmation', async () => {
      setupNotConfirmed();
      await service.start();

      let resolved1 = false;
      let resolved2 = false;
      service.waitForConfirmed().then(() => { resolved1 = true; });
      service.waitForConfirmed().then(() => { resolved2 = true; });
      await Promise.resolve();
      expect(resolved1).to.be.false;
      expect(resolved2).to.be.false;

      setupConfirmed();
      await advancePoll();
      expect(resolved1).to.be.true;
      expect(resolved2).to.be.true;
    });
  });

  describe('daemon staleness', () => {
    // Staleness is derived from Date.now() when a poll runs, so only the poll landing
    // after the threshold decides the outcome. Move the clock, then run that one poll.
    async function advanceByMinutes(minutes) {
      clock.setSystemTime(Date.now() + minutes * 60 * 1000 - POLL_INTERVAL_MS);
      await clock.tickAsync(POLL_INTERVAL_MS);
    }

    it('should not be stale initially', async () => {
      setupConfirmed();
      await service.start();
      expect(service.isDaemonStale()).to.be.false;
    });

    it('should become stale after 125 minutes of RPC failure', async () => {
      setupConfirmed();
      await service.start();

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advanceByMinutes(126);

      expect(service.isDaemonStale()).to.be.true;
      expect(service.isConfirmed()).to.be.true;
    });

    it('should not be stale after brief RPC failure', async () => {
      setupConfirmed();
      await service.start();

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advanceByMinutes(10);

      expect(service.isDaemonStale()).to.be.false;
      expect(service.isConfirmed()).to.be.true;
    });

    it('closes daemonAnswering at 125 minutes', async () => {
      const callback = sinon.spy();
      service.daemonAnswering.onChange((answering) => { if (!answering) callback(); });

      setupConfirmed();
      await service.start();

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advanceByMinutes(124);
      expect(callback.called).to.be.false;

      await advanceByMinutes(2);
      expect(callback.calledOnce).to.be.true;
    });

    // Staleness latches: the transition is announced once, not on every poll for the
    // hours the daemon stays unreachable. Each of these polls again past the threshold,
    // which is the only way to exercise the latch.
    it('closes daemonAnswering once however long the daemon stays unreachable', async () => {
      const callback = sinon.spy();
      service.daemonAnswering.onChange((answering) => { if (!answering) callback(); });

      setupConfirmed();
      await service.start();

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advanceByMinutes(126);
      expect(callback.calledOnce).to.be.true;

      await advancePoll();
      await advancePoll();

      expect(callback.calledOnce).to.be.true;
    });

    it('should report lost confirmation once however long the daemon stays unreachable', async () => {
      const confirmCb = sinon.spy();
      service.confirmed.onChange((confirmed) => confirmCb(confirmed));

      setupConfirmed();
      await service.start();
      expect(confirmCb.calledOnce).to.be.true;

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advanceByMinutes(326);
      expect(confirmCb.calledTwice).to.be.true;

      await advancePoll();
      await advancePoll();

      expect(confirmCb.calledTwice).to.be.true;
    });

    describe('while fluxd does not answer, the network\'s expiry of the node', () => {
      it('is counted from the block that last confirmed the node, with the margin for slow blocks', async () => {
        setupConfirmed();
        confirmedAt(TIP - 600);
        await service.start();
        getFluxNodeStatusStub.rejects(new Error('connection refused'));

        clock.setSystemTime(Date.now() + 50 * 30000 - POLL_INTERVAL_MS - 1);
        await advancePoll();
        expect(service.isConfirmed(), 'lost before the expiry').to.equal(true);
        await advancePoll();
        expect(service.isConfirmed(), 'kept past the expiry').to.equal(false);
        expect(service.confirmationKnown.ready).to.equal(true);
      });

      it('moves on with a later confirmation fluxd reports', async () => {
        setupConfirmed();
        confirmedAt(TIP - 600);
        await service.start();
        confirmedAt(TIP);
        await advancePoll();
        getFluxNodeStatusStub.rejects(new Error('connection refused'));

        clock.setSystemTime(Date.now() + 41 * 30000);
        await advancePoll();
        expect(service.isConfirmed(), 'lost at the expiry of the earlier confirmation').to.equal(true);
      });

      it('ends nothing while fluxd answers that it confirms the node', async () => {
        setupConfirmed();
        confirmedAt(TIP - 639);
        await service.start();

        clock.setSystemTime(Date.now() + 10 * 30000);
        await advancePoll();
        expect(service.isConfirmed()).to.equal(true);
      });

      it('is kept while fluxd reports the same confirmation and the chain\'s height is unknown', async () => {
        setupConfirmed();
        confirmedAt(TIP - 600);
        await service.start();
        chainHeightStub.returns(0);
        await advancePoll();
        getFluxNodeStatusStub.rejects(new Error('connection refused'));

        clock.setSystemTime(Date.now() + 51 * 30000);
        await advancePoll();
        expect(service.isConfirmed(), 'the moment from the chain\'s height was dropped').to.equal(false);
      });

      it('counts 650 blocks from an answer that reports a later confirmation while the chain\'s height is unknown', async () => {
        setupConfirmed();
        confirmedAt(TIP - 600);
        await service.start();
        chainHeightStub.returns(0);
        confirmedAt(TIP);
        await advancePoll();
        getFluxNodeStatusStub.rejects(new Error('connection refused'));

        clock.setSystemTime(Date.now() + 51 * 30000);
        await advancePoll();
        expect(service.isConfirmed(), 'ended at the earlier confirmation\'s moment').to.equal(true);
        clock.setSystemTime(Date.now() + EXPIRY_MS);
        await advancePoll();
        expect(service.isConfirmed(), 'kept past 650 blocks from the answer').to.equal(false);
      });

      it('ends 650 blocks after fluxd\'s last answer when the chain\'s height was never known', async () => {
        chainHeightStub.returns(0);
        setupConfirmed();
        await service.start();
        getFluxNodeStatusStub.rejects(new Error('connection refused'));

        clock.setSystemTime(Date.now() + EXPIRY_MS - POLL_INTERVAL_MS - 1);
        await advancePoll();
        expect(service.isConfirmed(), 'lost before 650 blocks').to.equal(true);
        await advancePoll();
        expect(service.isConfirmed(), 'kept past 650 blocks with no height ever known').to.equal(false);
      });

      it('counts 650 blocks from the last answer while the chain\'s height is unknown', async () => {
        chainHeightStub.returns(0);
        setupConfirmed();
        await service.start();
        clock.setSystemTime(Date.now() + 300 * 30000);
        await advancePoll();
        getFluxNodeStatusStub.rejects(new Error('connection refused'));

        clock.setSystemTime(Date.now() + 349 * 30000);
        await advancePoll();
        expect(service.isConfirmed(), 'counted from the first answer, not the last').to.equal(true);
      });
    });

    it('does not close daemonAnswering on brief RPC failures', async () => {
      const callback = sinon.spy();
      service.daemonAnswering.onChange((answering) => { if (!answering) callback(); });

      setupConfirmed();
      await service.start();

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advanceByMinutes(10);

      expect(callback.called).to.be.false;
    });

    it('should preserve messageCapable during staleness', async () => {
      setupConfirmed();
      await service.start();
      expect(service.canSendMessages()).to.be.true;

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advanceByMinutes(126);

      expect(service.isDaemonStale()).to.be.true;
      expect(service.canSendMessages()).to.be.true;
    });

    it('should set daemonConfirmed false after 325 minutes', async () => {
      const confirmCb = sinon.spy();
      service.confirmed.onChange((confirmed) => confirmCb(confirmed));

      setupConfirmed();
      await service.start();
      expect(confirmCb.calledOnce).to.be.true;

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advanceByMinutes(326);

      expect(service.isConfirmed()).to.be.false;
      expect(service.canSendMessages()).to.be.false;
      expect(confirmCb.calledTwice).to.be.true;
      expect(confirmCb.secondCall.calledWith(false)).to.be.true;
    });

    it('should recover when daemon comes back after staleness', async () => {
      const staleCb = sinon.spy();
      service.daemonAnswering.onChange((answering) => { if (!answering) staleCb(); });

      setupConfirmed();
      await service.start();

      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await advanceByMinutes(126);
      expect(service.isDaemonStale()).to.be.true;
      expect(staleCb.calledOnce).to.be.true;

      setupConfirmed();
      await advancePoll();
      expect(service.isDaemonStale()).to.be.false;
      expect(service.isConfirmed()).to.be.true;
      expect(service.canSendMessages()).to.be.true;
    });
  });

  describe('waitForConfirmationStatus', () => {
    const settled = async (promise) => {
      let done = false;
      promise.then(() => { done = true; });
      await clock.tickAsync(0);
      return done;
    };

    it('waits through fluxd unanswered and loading its chain, and resolves on its status', async () => {
      getFluxNodeStatusStub.rejects(new Error('connection refused'));
      await service.start();
      const known = service.waitForConfirmationStatus();
      expect(await settled(known), 'fluxd unanswered').to.equal(false);

      getFluxNodeStatusStub.resolves({ status: 'success', data: { status: 'LOADING_CHAIN', collateral: COLLATERAL_STATUS } });
      await advancePoll();
      expect(await settled(known), 'fluxd loading its chain').to.equal(false);

      setupConfirmed();
      await advancePoll();
      expect(await settled(known)).to.equal(true);
    });
  });

  describe('start', () => {
    it('should not start twice', async () => {
      setupNotConfirmed();
      await service.start();
      await service.start();
      expect(getFluxNodeStatusStub.calledOnce).to.be.true;
    });
  });
});
