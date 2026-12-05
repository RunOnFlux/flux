const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('ownCollateral', () => {
  const A = `${'ab'.repeat(32)}:1`;
  const B = `${'cd'.repeat(32)}:0`;
  let ownCollateral;
  let publish;

  beforeEach(() => {
    publish = sinon.stub();
    ownCollateral = proxyquire('../../ZelBack/src/services/utils/ownCollateral', {
      '../../lib/log': { info: sinon.stub(), error: sinon.stub() },
      './fluxEventBus': { publish },
    });
  });

  it('is unknown until fluxd names it, and then is that collateral', () => {
    expect(ownCollateral.get()).to.equal(null);
    ownCollateral.set(A);
    expect(ownCollateral.get()).to.equal(A);
    expect(ownCollateral.isFor(A)).to.equal(true);
    expect(ownCollateral.isFor(B)).to.equal(false);
  });

  it('names no request while unknown, null included', () => {
    expect(ownCollateral.isFor(null)).to.equal(false);
    expect(ownCollateral.isFor(undefined)).to.equal(false);
  });

  it('is kept when a status names none', () => {
    ownCollateral.set(A);
    ownCollateral.set(null);
    expect(ownCollateral.get()).to.equal(A);
  });

  it('reads the collateral fluxd\'s status names, whatever the status', () => {
    expect(ownCollateral.fromStatus({ status: 'expired', collateral: `COutPoint(${'ab'.repeat(32)}, 1)` })).to.equal(A);
    expect(ownCollateral.fromStatus({ status: 'CONFIRMED' })).to.equal(null);
    expect(ownCollateral.fromStatus(null)).to.equal(null);
  });

  it('tells its known listeners once, as it first becomes known', () => {
    const known = sinon.spy();
    ownCollateral.onKnown(known);
    ownCollateral.set(A);
    ownCollateral.set(B);
    sinon.assert.calledOnceWithExactly(known, A);
  });

  it('tells its change listeners when fluxd names another, and not as it first becomes known', () => {
    const changed = sinon.spy();
    ownCollateral.onChange(changed);

    ownCollateral.set(A);
    ownCollateral.set(A);
    sinon.assert.notCalled(changed);

    ownCollateral.set(B);
    sinon.assert.calledOnceWithExactly(changed, B, A);
    sinon.assert.calledOnceWithExactly(publish, 'identity:changed', { collateral: B, was: A });
  });
});
