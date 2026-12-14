const { expect } = require('chai');
const sinon = require('sinon');

const daemonServiceFluxnodeRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceFluxnodeRpcs');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const daemonServiceNetworkRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceNetworkRpcs');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const ownListing = require('../../ZelBack/src/services/ownListing');

describe('ownListing tests', () => {
  const A = '203.0.113.1:16127';
  const B = '203.0.113.1:16197';
  let record;
  let store;
  let status;
  let create;
  let mempool;
  let networkInfo;
  let height;

  const listedAt = (ip, lastConfirmed) => status.resolves({ status: 'success', data: { ip, last_confirmed_height: lastConfirmed } });

  beforeEach(() => {
    record = {};
    store = {
      read: async () => ({ ...record }),
      write: async (fields) => { Object.assign(record, fields); },
    };
    status = sinon.stub(daemonServiceFluxnodeRpcs, 'getFluxNodeStatus');
    create = sinon.stub(daemonServiceFluxnodeRpcs, 'createConfirmationTransaction')
      .resolves({ status: 'success', data: { status: 'Successfully Sent', txid: 'tx1' } });
    mempool = sinon.stub(daemonServiceUtils, 'executeCall').withArgs('getRawMemPool', [false], { useCache: false }).resolves({ status: 'success', data: [] });
    networkInfo = sinon.stub(daemonServiceNetworkRpcs, 'getNetworkInfo').resolves({ status: 'success', data: {} });
    height = sinon.stub(daemonServiceMiscRpcs, 'chainHeight').returns(1000);
  });

  afterEach(() => {
    sinon.restore();
  });

  it('is settled, asking nothing, while the chain lists the node where it is', async () => {
    listedAt(A, 990);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(true);
    sinon.assert.notCalled(create);
  });

  it('asks for a confirmation of where it is, tracked from before it is sent, when listed elsewhere', async () => {
    listedAt(B, 990);
    let written;
    create.callsFake(async () => { written = { ...record.confirmation }; return { status: 'success', data: { status: 'Successfully Sent', txid: 'tx1' } }; });

    expect(await ownListing.settleOwnListing(A, store)).to.equal(false);

    expect(written).to.deep.equal({
      address: A, txid: null, askedAtHeight: 1000, recordHeightBefore: 990,
    });
    expect(record.confirmation).to.deep.equal({
      address: A, txid: 'tx1', askedAtHeight: 1000, recordHeightBefore: 990,
    });
  });

  it('asks only five blocks after the node\'s last confirmation', async () => {
    listedAt(B, 996);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(false);
    sinon.assert.notCalled(create);

    listedAt(B, 995);
    await ownListing.settleOwnListing(A, store);
    sinon.assert.calledOnce(create);
  });

  it('is not settled at the address the chain lists while a confirmation of its own for another is in flight', async () => {
    record.confirmation = {
      address: B, txid: 'tx1', askedAtHeight: 995, recordHeightBefore: 990,
    };
    mempool.resolves({ status: 'success', data: ['tx1'] });
    listedAt(A, 990);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(false);
    sinon.assert.notCalled(create);
    expect(record.confirmation.txid).to.equal('tx1');
  });

  it('asks again where it is once a confirmation for where it was is mined', async () => {
    record.confirmation = {
      address: B, txid: 'tx1', askedAtHeight: 995, recordHeightBefore: 990,
    };
    listedAt(B, 994);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(false);

    sinon.assert.calledOnce(create);
    expect(record.confirmation.address).to.equal(A);
  });

  it('takes a confirmation mined between its two reads as mined, not as dropped', async () => {
    record.confirmation = {
      address: B, txid: 'tx1', askedAtHeight: 995, recordHeightBefore: 990,
    };
    // fluxd as each read finds it: the confirmation is pooled until the first answer is
    // given, and mined from then on.
    let mined = false;
    const answered = (value) => { mined = true; return value; };
    mempool.callsFake(async () => answered({ status: 'success', data: mined ? [] : ['tx1'] }));
    status.callsFake(async () => answered({ status: 'success', data: mined ? { ip: B, last_confirmed_height: 1000 } : { ip: A, last_confirmed_height: 990 } }));
    height.returns(1005);

    expect(await ownListing.settleOwnListing(A, store), 'settled at the address it is no longer listed at').to.equal(false);

    sinon.assert.calledOnce(create);
    expect(record.confirmation.address).to.equal(A);
  });

  it('asks fluxd for its mempool only while a confirmation is tracked', async () => {
    listedAt(A, 990);

    await ownListing.settleOwnListing(A, store);

    sinon.assert.notCalled(daemonServiceUtils.executeCall);
  });

  it('clears a confirmation neither mined nor in the mempool, and asks again', async () => {
    record.confirmation = {
      address: A, txid: 'tx0', askedAtHeight: 995, recordHeightBefore: 990,
    };
    listedAt(B, 990);

    await ownListing.settleOwnListing(A, store);

    sinon.assert.calledOnce(create);
    expect(record.confirmation.txid).to.equal('tx1');
  });

  it('takes a confirmation that was being asked for when the node stopped as dropped unless mined', async () => {
    record.confirmation = {
      address: A, txid: null, askedAtHeight: 995, recordHeightBefore: 990,
    };
    listedAt(A, 996);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(true);
    expect(record.confirmation).to.equal(null);
  });

  it('settles nothing while fluxd does not say what its mempool holds', async () => {
    record.confirmation = {
      address: A, txid: 'tx1', askedAtHeight: 995, recordHeightBefore: 990,
    };
    mempool.resolves({ status: 'error', data: { message: 'busy' } });
    listedAt(A, 990);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(false);
    expect(record.confirmation.txid).to.equal('tx1');
  });

  it('clears a confirmation fluxd refuses, to ask again later', async () => {
    listedAt(B, 990);
    create.resolves({ status: 'success', data: { status: 'Fail to send', txid: 'tx1' } });

    await ownListing.settleOwnListing(A, store);

    expect(record.confirmation).to.equal(null);
  });

  it('backs off, doubling, when its confirmation is mined at an address it does not hold', async () => {
    record.confirmation = {
      address: A, txid: 'tx1', askedAtHeight: 995, recordHeightBefore: 990,
    };
    listedAt(B, 996);

    await ownListing.settleOwnListing(A, store);
    expect(record).to.include({ minedElsewhere: 1, askAfterHeight: 1001 });
    sinon.assert.notCalled(create);

    record.confirmation = {
      address: A, txid: 'tx2', askedAtHeight: 1001, recordHeightBefore: 996,
    };
    listedAt(B, 1002);
    await ownListing.settleOwnListing(A, store);
    expect(record).to.include({ minedElsewhere: 2, askAfterHeight: 1012 });
  });

  it('ends the back-off once listed where it is', async () => {
    Object.assign(record, { minedElsewhere: 3, askAfterHeight: 2000 });
    listedAt(A, 990);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(true);
    expect(record).to.include({ minedElsewhere: 0, askAfterHeight: null });
  });

  it('asks for nothing on a node whose fluxd decides its address: fluxd confirms', async () => {
    networkInfo.resolves({ status: 'success', data: { decided_address: { address: '203.0.113.1' } } });
    listedAt(B, 900);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(false);
    sinon.assert.notCalled(create);
  });

  it('asks for nothing while fluxd does not say whether it decides addresses', async () => {
    networkInfo.resolves({ status: 'error', data: {} });
    listedAt(B, 900);

    await ownListing.settleOwnListing(A, store);

    sinon.assert.notCalled(create);
  });

  it('asks for nothing while the chain height is not known', async () => {
    height.returns(0);
    listedAt(B, 900);

    await ownListing.settleOwnListing(A, store);

    sinon.assert.notCalled(create);
  });
});
