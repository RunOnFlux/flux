const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('daemonNodeKey', () => {
  const KEY = '02aa';
  const COLLATERAL = `COutPoint(${'ab'.repeat(32)}, 1)`;
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  let daemonNodeKey;

  beforeEach(() => {
    daemonNodeKey = proxyquire('../../ZelBack/src/services/daemonService/daemonNodeKey', { '../../lib/log': log });
  });

  it('is unknown until fluxd\'s status is read', () => {
    expect(daemonNodeKey.get()).to.equal(null);
  });

  it('is the key fluxd reports, where fluxd holds it', () => {
    daemonNodeKey.take({ status: 'CONFIRMED', collateral: COLLATERAL, identity_state: 'Signing', node_pubkey: KEY });
    expect(daemonNodeKey.get()).to.eql({ heldByFluxd: true, pubKey: KEY });
  });

  it('is fluxd\'s and unusable where fluxd keeps the node\'s keys and reports none', () => {
    daemonNodeKey.take({ status: 'CONFIRMED', collateral: COLLATERAL, identity_state: 'Signing' });
    expect(daemonNodeKey.get()).to.eql({ heldByFluxd: true, pubKey: null });
  });

  it('is flux.conf\'s beside a fluxd without node identity', () => {
    daemonNodeKey.take({ status: 'CONFIRMED', collateral: COLLATERAL });
    expect(daemonNodeKey.get()).to.eql({ heldByFluxd: false, pubKey: null });
  });

  it('is unchanged by an answer that is not a status of this node', () => {
    daemonNodeKey.take({ status: 'CONFIRMED', collateral: COLLATERAL, node_pubkey: KEY });
    daemonNodeKey.take(null);
    daemonNodeKey.take({ status: 'CONFIRMED' });
    expect(daemonNodeKey.get()).to.eql({ heldByFluxd: true, pubKey: KEY });
  });

  it('tells its change listeners when fluxd reports another key, and not as it first becomes known', () => {
    const changed = sinon.spy();
    daemonNodeKey.onChange(changed);

    daemonNodeKey.take({ collateral: COLLATERAL });
    daemonNodeKey.take({ collateral: COLLATERAL });
    sinon.assert.notCalled(changed);

    daemonNodeKey.take({ collateral: COLLATERAL, identity_state: 'Signing', node_pubkey: KEY });
    sinon.assert.calledOnce(changed);
    daemonNodeKey.take({ collateral: COLLATERAL, identity_state: 'Signing', node_pubkey: KEY });
    sinon.assert.calledOnce(changed);

    daemonNodeKey.take({ collateral: COLLATERAL, identity_state: 'Signing', node_pubkey: '02bb' });
    sinon.assert.calledTwice(changed);
  });

  it('calls a known listener once, when fluxd\'s status is first read', () => {
    const known = sinon.spy();
    daemonNodeKey.onKnown(known);

    daemonNodeKey.take({ status: 'CONFIRMED' });
    sinon.assert.notCalled(known);

    daemonNodeKey.take({ collateral: COLLATERAL, identity_state: 'Signing', node_pubkey: KEY });
    sinon.assert.calledOnce(known);
    daemonNodeKey.take({ collateral: COLLATERAL, identity_state: 'Signing', node_pubkey: '02bb' });
    sinon.assert.calledOnce(known);
  });

  it('calls a known listener at once where fluxd\'s status is already read', () => {
    daemonNodeKey.take({ collateral: COLLATERAL });
    const known = sinon.spy();
    daemonNodeKey.onKnown(known);
    sinon.assert.calledOnce(known);
  });
});
