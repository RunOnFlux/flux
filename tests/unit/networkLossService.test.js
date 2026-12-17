const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('events');
const proxyquire = require('proxyquire').noCallThru();

const { makeStickyDosDouble } = require('./stickyDosTestDouble');
const { StickyDosOwner } = require('../../ZelBack/src/services/nodeDosState');

describe('networkLossService', () => {
  const OWNER = StickyDosOwner.NETWORK_LOSS;
  const OTHER = StickyDosOwner.RESIDENTIAL_DOS;
  let service;
  let monitor;
  let expiredEmitter;
  let dosState;
  let forgetLoss;

  const heldByUs = () => dosState.isStickyDosHeldBy(OWNER);
  const networkLost = () => monitor.emit('lost');
  const networkBack = () => monitor.emit('back');
  const expire = () => expiredEmitter.emit('expired');

  beforeEach(() => {
    monitor = new EventEmitter();
    expiredEmitter = new EventEmitter();
    dosState = makeStickyDosDouble();
    forgetLoss = sinon.stub();
    service = proxyquire('../../ZelBack/src/services/networkLossService', {
      '../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      './nodeDosState': dosState,
      './utils/fluxEventBus': { publish: sinon.stub() },
    });
    service.start({
      onNetworkLost: (cb) => { monitor.on('lost', cb); return () => monitor.off('lost', cb); },
      onNetworkBack: (cb) => { monitor.on('back', cb); return () => monitor.off('back', cb); },
      onNodeExpired: (cb) => expiredEmitter.on('expired', cb),
      forgetLoss,
    });
  });

  afterEach(() => {
    service.stop();
  });

  it('holds the node out of service when its network is lost', () => {
    networkLost();

    expect(heldByUs()).to.equal(true);
    expect(dosState.getStickyDosMessage()).to.contain(service.DOS_MESSAGE_PREFIX);
  });

  it('releases the hold when its network is back', () => {
    networkLost();

    networkBack();

    expect(heldByUs()).to.equal(false);
  });

  it('releases the hold, and the loss is forgotten, when fluxd reports the node expired', () => {
    networkLost();

    expire();

    expect(heldByUs()).to.equal(false);
    sinon.assert.calledOnce(forgetLoss);
  });

  it('holds it again when its network is lost again', () => {
    networkLost();
    networkBack();

    networkLost();

    expect(heldByUs()).to.equal(true);
  });

  it('releases its own verdict and leaves another owner\'s standing', () => {
    networkLost();
    dosState.holds.set(OTHER, 'Residential');

    networkBack();

    expect(heldByUs()).to.equal(false);
    expect(dosState.getStickyDosMessage()).to.equal('Residential');
  });

  it('stops listening when stopped, and leaves a hold it set', () => {
    networkLost();
    service.stop();

    networkBack();
    expire();

    expect(heldByUs()).to.equal(true);
    sinon.assert.notCalled(forgetLoss);
  });
});
