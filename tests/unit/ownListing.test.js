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
  let tip;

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
    const call = sinon.stub(daemonServiceUtils, 'executeCall');
    mempool = call.withArgs('getRawMemPool', [false], { useCache: false }).resolves({ status: 'success', data: [] });
    tip = call.withArgs('getBlockCount', [], { useCache: false }).resolves({ status: 'success', data: 1000 });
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

  it('is not settled by a confirmation a block mines between its two reads', async () => {
    record.confirmation = {
      address: B, txid: 'tx1', askedAtHeight: 995, recordHeightBefore: 990,
    };
    // fluxd as each read finds it: pooled until the first answer is given, mined after it.
    let mined = false;
    const answered = (value) => { mined = true; return value; };
    mempool.callsFake(async () => answered({ status: 'success', data: mined ? [] : ['tx1'] }));
    status.callsFake(async () => answered({ status: 'success', data: mined ? { ip: B, last_confirmed_height: 1000 } : { ip: A, last_confirmed_height: 990 } }));
    height.returns(1005);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(false);
    await ownListing.settleOwnListing(A, store);

    sinon.assert.calledOnce(create);
    expect(record.confirmation.address).to.equal(A);
  });

  it('asks fluxd for its mempool only while a confirmation is tracked', async () => {
    listedAt(A, 990);

    await ownListing.settleOwnListing(A, store);

    sinon.assert.notCalled(daemonServiceUtils.executeCall);
  });

  it('asks again, five blocks on, for a confirmation neither mined nor in the mempool', async () => {
    record.confirmation = {
      address: A, txid: 'tx0', askedAtHeight: 996, recordHeightBefore: 990,
    };
    listedAt(B, 990);

    await ownListing.settleOwnListing(A, store);
    sinon.assert.notCalled(create);

    height.returns(1001);
    await ownListing.settleOwnListing(A, store);
    sinon.assert.calledOnce(create);
    expect(record.confirmation.txid).to.equal('tx1');
  });

  // The node is back at A, where the chain lists it, with a confirmation of B sent.
  describe('a confirmation for another address that fluxd\'s mempool does not hold', () => {
    [
      ['with its txid known, as after a fluxd restart', 'tx1'],
      ['whose answer never came', null],
    ].forEach(([which, txid]) => {
      beforeEach(() => {
        record.confirmation = {
          address: B, txid, askedAtHeight: 1000, recordHeightBefore: 990,
        };
        listedAt(A, 990);
      });

      it(`${which}, leaves the node unsettled until it can no longer be mined`, async () => {
        height.returns(1000 + ownListing.CONFIRMATION_LIFE_BLOCKS - 1);
        expect(await ownListing.settleOwnListing(A, store)).to.equal(false);
        expect(record.confirmation?.address).to.equal(B);

        height.returns(1000 + ownListing.CONFIRMATION_LIFE_BLOCKS);
        expect(await ownListing.settleOwnListing(A, store)).to.equal(true);
        expect(record.confirmation).to.equal(null);
        sinon.assert.notCalled(create);
      });

      it(`${which}, is answered by a confirmation of where the node is once it is mined`, async () => {
        expect(await ownListing.settleOwnListing(A, store)).to.equal(false);

        listedAt(B, 1003);
        height.returns(1003);
        expect(await ownListing.settleOwnListing(A, store)).to.equal(false);
        sinon.assert.notCalled(create);

        height.returns(1008);
        await ownListing.settleOwnListing(A, store);
        sinon.assert.calledOnce(create);
        expect(record.confirmation.address).to.equal(A);
      });
    });

    it('stays tracked while the chain height is not known', async () => {
      record.confirmation = {
        address: B, txid: 'tx1', askedAtHeight: 1000, recordHeightBefore: 990,
      };
      listedAt(A, 990);
      height.returns(0);

      expect(await ownListing.settleOwnListing(A, store)).to.equal(false);
      expect(record.confirmation?.address).to.equal(B);
    });
  });

  it('is settled where it is listed though a confirmation of the same address is still about', async () => {
    record.confirmation = {
      address: A, txid: 'tx1', askedAtHeight: 998, recordHeightBefore: 990,
    };
    listedAt(A, 990);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(true);
    expect(record.confirmation).to.equal(null);
  });

  it('keeps a confirmation asked for when fluxd does not answer', async () => {
    listedAt(B, 990);
    create.resolves({ status: 'error', data: { code: 'ECONNABORTED', message: 'timeout of 60000ms exceeded' } });

    await ownListing.settleOwnListing(A, store);

    expect(record.confirmation).to.deep.equal({
      address: A, txid: null, askedAtHeight: 1000, recordHeightBefore: 990,
    });
  });

  it('goes on tracking the confirmation before one fluxd refuses', async () => {
    const C = '203.0.113.1:16137';
    const sent = {
      address: B, txid: 'tx0', askedAtHeight: 994, recordHeightBefore: 989,
    };
    record.confirmation = { ...sent };
    listedAt(A, 989);
    create.resolves({ status: 'error', data: { code: -25, message: 'Benchmark failed to sign new confirmation transaction' } });

    await ownListing.settleOwnListing(C, store);

    sinon.assert.calledOnce(create);
    expect(record.confirmation).to.deep.equal(sent);
  });

  it('takes a confirmation that was being asked for when the node stopped as mined once the listing shows it', async () => {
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

  it('reads a fluxd as deciding addresses by decided_address alone, decided yet or not', () => {
    expect(ownListing.fluxdDecidesAddresses({ connections: 8 })).to.equal(false);
    expect(ownListing.fluxdDecidesAddresses({ decided_address: { address: '203.0.113.1', votes: 5 } })).to.equal(true);
    expect(ownListing.fluxdDecidesAddresses({ decided_address: { address: '', votes: 0 } })).to.equal(true);
  });

  it('asks for nothing on a node whose fluxd has not decided its address yet: fluxd confirms once it has', async () => {
    networkInfo.resolves({ status: 'success', data: { decided_address: { address: '', votes: 0 } } });
    listedAt(B, 900);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(false);
    sinon.assert.notCalled(create);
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

  it('starts the count of confirmations mined elsewhere again in the pass that one is mined and the chain lists the node where it is', async () => {
    const C = '203.0.113.1:16137';
    Object.assign(record, {
      confirmation: {
        address: C, txid: 'tx1', askedAtHeight: 980, recordHeightBefore: 900,
      },
      minedElsewhere: 0,
    });
    listedAt(A, 995);

    expect(await ownListing.settleOwnListing(A, store)).to.equal(true);
    expect(record).to.include({ confirmation: null, minedElsewhere: 0, askAfterHeight: null });
  });

  it('writes nothing in a pass that changes nothing', async () => {
    listedAt(A, 990);
    const write = sinon.spy(store, 'write');

    await ownListing.settleOwnListing(A, store);

    sinon.assert.notCalled(write);
  });

  describe('a pass decided from the record and what fluxd says', () => {
    const fluxd = (fields) => ({
      listed: B, lastConfirmed: 900, height: 1000, pooled: false, decidesAddresses: false, ...fields,
    });

    it('waits, changing nothing, while the confirmation followed may still be mined', () => {
      const confirmation = {
        address: A, txid: 'tx1', askedAtHeight: 990, recordHeightBefore: 900,
      };
      expect(ownListing.settleStep(A, { confirmation }, fluxd({ pooled: true }))).to.deep.equal({
        record: { confirmation, minedElsewhere: 0, askAfterHeight: null }, settled: false, ask: false,
      });
    });

    it('asks once fluxd would take a change of address, where fluxd decides none', () => {
      expect(ownListing.settleStep(A, {}, fluxd({ lastConfirmed: 996 })).ask, 'inside the blocks fluxd waits').to.equal(false);
      expect(ownListing.settleStep(A, {}, fluxd({ lastConfirmed: 995 })).ask).to.equal(true);
    });

    it('asks nothing where fluxd decides the address, or does not say', () => {
      expect(ownListing.settleStep(A, {}, fluxd({ decidesAddresses: true })).ask).to.equal(false);
      expect(ownListing.settleStep(A, {}, fluxd({ decidesAddresses: null })).ask).to.equal(false);
    });
  });

  describe('a confirmation that waits in fluxd\'s mempool', () => {
    let resend;
    const raw = '0500deadbeef';
    const pooledAt = (offerTip) => {
      record.confirmation = {
        address: A, txid: 'tx1', askedAtHeight: 996, recordHeightBefore: 900,
      };
      record.offer = { txid: 'tx1', raw, atTip: offerTip };
      mempool.resolves({ status: 'success', data: ['tx1'] });
      listedAt(B, 900);
    };

    beforeEach(() => {
      resend = daemonServiceUtils.executeCall.withArgs('sendRawTransaction', [raw], { useCache: false }).resolves({ status: 'success', data: 'tx1' });
    });

    it('is kept as fluxd made it, with the tip it was made at', async () => {
      create.resolves({ status: 'success', data: { status: 'Successfully Sent', txid: 'tx1', raw } });
      listedAt(B, 900);

      await ownListing.settleOwnListing(A, store);

      expect(record.offer).to.deep.equal({ txid: 'tx1', raw, atTip: 1000 });
    });

    it('is not handed to fluxd again while fluxd\'s tip stands', async () => {
      pooledAt(1000);

      await ownListing.settleOwnListing(A, store);
      await ownListing.settleOwnListing(A, store);

      sinon.assert.notCalled(resend);
    });

    it('is handed to fluxd again once for each tip fluxd reaches, and no other is asked for', async () => {
      pooledAt(1000);
      tip.resolves({ status: 'success', data: 1001 });

      await ownListing.settleOwnListing(A, store);
      await ownListing.settleOwnListing(A, store);
      sinon.assert.calledOnce(resend);
      expect(record.offer.atTip).to.equal(1001);

      tip.resolves({ status: 'success', data: 1002 });
      await ownListing.settleOwnListing(A, store);
      sinon.assert.calledTwice(resend);
      sinon.assert.notCalled(create);
    });

    it('is not handed to fluxd again once it is gone from the mempool', async () => {
      pooledAt(1000);
      tip.resolves({ status: 'success', data: 1001 });
      mempool.resolves({ status: 'success', data: [] });

      await ownListing.settleOwnListing(A, store);

      sinon.assert.notCalled(resend);
    });

    it('is not handed to fluxd again once it is mined', async () => {
      pooledAt(1000);
      tip.resolves({ status: 'success', data: 1001 });
      listedAt(A, 1001);

      await ownListing.settleOwnListing(A, store);

      sinon.assert.notCalled(resend);
    });

    it('is no longer kept once the confirmation is mined', async () => {
      pooledAt(1000);
      listedAt(A, 1001);

      await ownListing.settleOwnListing(A, store);

      expect(record.confirmation).to.equal(null);
      expect(record.offer).to.equal(null);
    });

    it('is not handed to fluxd in place of the confirmation that replaced it', async () => {
      pooledAt(1000);
      record.offer.txid = 'tx0';
      tip.resolves({ status: 'success', data: 1001 });

      await ownListing.settleOwnListing(A, store);

      sinon.assert.notCalled(resend);
    });

    it('is not handed to fluxd while fluxd does not say where its tip is', async () => {
      pooledAt(1000);
      tip.resolves({ status: 'error', data: { code: -28 } });

      await ownListing.settleOwnListing(A, store);

      sinon.assert.notCalled(resend);
    });
  });

  it('asks for nothing while the chain height is not known', async () => {
    height.returns(0);
    listedAt(B, 900);

    await ownListing.settleOwnListing(A, store);

    sinon.assert.notCalled(create);
  });
});
