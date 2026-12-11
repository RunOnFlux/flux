const chai = require('chai');
const sinon = require('sinon');
const chaiAsPromised = require('chai-as-promised').default;
const generalService = require('../../ZelBack/src/services/generalService');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const daemonServiceFluxnodeRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceFluxnodeRpcs');
const daemonServiceTransactionRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceTransactionRpcs');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

chai.use(chaiAsPromised);
const { expect } = chai;

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => `Response: ${param}`);
  return res;
};

describe('generalService tests', () => {
  after(releaseMongo);

  before(requireMongo);

  describe('getCollateralInfo tests', () => {
    it('should split and return the values properly', () => {
      const collateralOutpoint = 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)';

      const result = generalService.getCollateralInfo(collateralOutpoint);

      expect(result).to.eql({ txhash: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d', txindex: 0 });
    });
  });

  describe('nodeTier tests', () => {
    let getFluxNodeStatusStub;
    let getRawTransactionStub;

    beforeEach(() => {
      getFluxNodeStatusStub = sinon.stub(daemonServiceFluxnodeRpcs, 'getFluxNodeStatus');
      getRawTransactionStub = sinon.stub(daemonServiceTransactionRpcs, 'getRawTransaction');
      generalService.setStoredCollateral(null);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return the held tier without asking the daemon', async () => {
      generalService.setStoredCollateral(100000);

      const result = await generalService.nodeTier();

      expect(result).to.equal('bamf');
      sinon.assert.notCalled(getFluxNodeStatusStub);
    });

    it('should throw if getFluxnodeStatus returns error', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'error',
          data: {
            message: 'This is some error!',
          },
        },
      );
      await expect(generalService.nodeTier()).to.eventually.be.rejectedWith({
        data: {
          message: 'This is some error!',
        },
      });
    });

    it('should throw error if getRawTransaction returns error', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'error',
        data: {
          message: 'This is some error2!',
        },
      });

      await expect(generalService.nodeTier()).to.eventually.be.rejectedWith({
        data: {
          message: 'This is some error2!',
        },
      });
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper tier for 10000 - basic', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 10000 }],
        },
      });

      const result = await generalService.nodeTier();

      expect(result).to.equal('basic');
      expect(generalService.getStoredCollateral()).to.eql(10000);
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper tier for 1000 - basic', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 1000 }],
        },
      });

      const result = await generalService.nodeTier();

      expect(result).to.equal('basic');
      expect(generalService.getStoredCollateral()).to.eql(1000);
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper tier for 25000 - super', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 25000 }],
        },
      });

      const result = await generalService.nodeTier();

      expect(result).to.equal('super');
      expect(generalService.getStoredCollateral()).to.eql(25000);
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper tier for 12500 - super', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 12500 }],
        },
      });

      const result = await generalService.nodeTier();

      expect(result).to.equal('super');
      expect(generalService.getStoredCollateral()).to.eql(12500);
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper tier for 100000 - bamf', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 100000 }],
        },
      });

      const result = await generalService.nodeTier();

      expect(result).to.equal('bamf');
      expect(generalService.getStoredCollateral()).to.eql(100000);
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper tier for 40000 - bamf', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 40000 }],
        },
      });

      const result = await generalService.nodeTier();

      expect(result).to.equal('bamf');
      expect(generalService.getStoredCollateral()).to.eql(40000);
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should throw errror for improper collateral', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 12345 }],
        },
      });

      await expect(generalService.nodeTier()).to.eventually.be.rejectedWith('Unrecognised Flux Node tier');
      expect(generalService.getStoredCollateral()).to.eql(null);
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });
  });

  describe('nodeCollateralTier tests', () => {
    const outpoint = 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)';
    let getFluxNodeStatusStub;
    let getRawTransactionStub;

    beforeEach(() => {
      getFluxNodeStatusStub = sinon.stub(daemonServiceFluxnodeRpcs, 'getFluxNodeStatus');
      getRawTransactionStub = sinon.stub(daemonServiceTransactionRpcs, 'getRawTransaction');
      generalService.setStoredCollateral(null);
    });

    afterEach(() => {
      sinon.restore();
      generalService.setStoredCollateral(null);
    });

    function holds(value) {
      getFluxNodeStatusStub.resolves({ status: 'success', data: { collateral: outpoint } });
      getRawTransactionStub.resolves({ status: 'success', data: { vout: [{ value }] } });
    }

    it('answers every collateral amount with its tier', async () => {
      const amounts = Object.keys(generalService.COLLATERAL_TIERS).map(Number);
      expect(amounts).to.have.members([10000, 25000, 100000, 1000, 12500, 40000]);

      // eslint-disable-next-line no-restricted-syntax
      for (const amount of amounts) {
        generalService.setStoredCollateral(null);
        holds(amount);
        // eslint-disable-next-line no-await-in-loop
        const { collateral, tier } = await generalService.nodeCollateralTier();
        expect(collateral).to.equal(amount);
        expect(tier).to.equal(generalService.COLLATERAL_TIERS[amount]);
      }
    });

    it('holds a recognised tier, so the daemon is asked once', async () => {
      holds(25000);

      await generalService.nodeCollateralTier();
      const second = await generalService.nodeCollateralTier();

      expect(second.tier.tier).to.equal('super');
      sinon.assert.calledOnce(getFluxNodeStatusStub);
    });

    it('answers a collateral that is no tier amount with a null tier, and asks again next time', async () => {
      holds(12345);

      expect(await generalService.nodeCollateralTier()).to.eql({ collateral: 12345, tier: null });
      await generalService.nodeCollateralTier();
      sinon.assert.calledTwice(getFluxNodeStatusStub);
    });

    it('answers a node with no collateral with nulls', async () => {
      getFluxNodeStatusStub.resolves({ status: 'success', data: {} });

      expect(await generalService.nodeCollateralTier()).to.eql({ collateral: null, tier: null });
      sinon.assert.notCalled(getRawTransactionStub);
    });

    it('answers a collateral output the transaction does not have by naming it, and asks again next time', async () => {
      getFluxNodeStatusStub.resolves({ status: 'success', data: { collateral: outpoint.replace(', 0)', ', 3)') } });
      getRawTransactionStub.resolves({ status: 'success', data: { vout: [{ value: 1000 }] } });

      expect(await generalService.nodeCollateralTier()).to.eql({
        collateral: null, tier: null, missingOutput: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d:3',
      });
      await generalService.nodeCollateralTier();
      sinon.assert.calledTwice(getFluxNodeStatusStub);
    });

    it('answers an index one past the last output as missing, and the last output as held', async () => {
      getRawTransactionStub.resolves({ status: 'success', data: { vout: [{ value: 0.5 }, { value: 1000 }] } });

      getFluxNodeStatusStub.resolves({ status: 'success', data: { collateral: outpoint.replace(', 0)', ', 2)') } });
      expect((await generalService.nodeCollateralTier()).missingOutput).to.equal('6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d:2');

      getFluxNodeStatusStub.resolves({ status: 'success', data: { collateral: outpoint.replace(', 0)', ', 1)') } });
      expect(await generalService.nodeCollateralTier()).to.eql({ collateral: 1000, tier: generalService.COLLATERAL_TIERS[1000] });
    });

    it('throws when the daemon cannot say', async () => {
      const warming = { code: -28, name: 'Error', message: 'Loading block index...' };
      getFluxNodeStatusStub.resolves({ status: 'error', data: warming });

      await expect(generalService.nodeCollateralTier()).to.eventually.be.rejectedWith(warming);
    });
  });

  describe('getNewNodeTier tests', () => {
    beforeEach(() => {
      generalService.setStoredCollateral(null);
    });

    it('should return stratus if node is bamf', async () => {
      generalService.setStoredCollateral(100000);

      const result = await generalService.getNewNodeTier();

      expect(result).to.equal('stratus');
    });

    it('should return nimbus if node is super', async () => {
      generalService.setStoredCollateral(25000);

      const result = await generalService.getNewNodeTier();

      expect(result).to.equal('nimbus');
    });

    it('should return cumulus if node is basic', async () => {
      generalService.setStoredCollateral(10000);

      const result = await generalService.getNewNodeTier();

      expect(result).to.equal('cumulus');
    });
  });

  describe('nodeCollateral tests', () => {
    let getFluxNodeStatusStub;
    let getRawTransactionStub;

    beforeEach(() => {
      getFluxNodeStatusStub = sinon.stub(daemonServiceFluxnodeRpcs, 'getFluxNodeStatus');
      getRawTransactionStub = sinon.stub(daemonServiceTransactionRpcs, 'getRawTransaction');
      generalService.setStoredCollateral(null);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return storedCollateral if it is set', async () => {
      generalService.setStoredCollateral(10000);

      const result = await generalService.nodeCollateral();

      expect(result).to.equal(10000);
    });

    it('should throw if getFluxnodeStatus returns error', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'error',
          data: {
            message: 'This is some error!',
          },
        },
      );
      await expect(generalService.nodeCollateral()).to.eventually.be.rejectedWith({
        data: {
          message: 'This is some error!',
        },
      });
    });

    it('should throw error if getRawTransaction returns error', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'error',
        data: {
          message: 'This is some error2!',
        },
      });

      await expect(generalService.nodeCollateral()).to.eventually.be.rejectedWith({
        data: {
          message: 'This is some error2!',
        },
      });
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper collateral of 10000 - basic', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 10000 }],
        },
      });

      const result = await generalService.nodeCollateral();

      expect(result).to.equal(10000);
      expect(generalService.getStoredTier()).to.eql('basic');
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper collateral of 1000 - basic', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 1000 }],
        },
      });

      const result = await generalService.nodeCollateral();

      expect(result).to.equal(1000);
      expect(generalService.getStoredTier()).to.eql('basic');
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper collateral of 25000 - super', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 25000 }],
        },
      });

      const result = await generalService.nodeCollateral();

      expect(result).to.equal(25000);
      expect(generalService.getStoredTier()).to.eql('super');
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper collateral of 12500 - super', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 12500 }],
        },
      });

      const result = await generalService.nodeCollateral();

      expect(result).to.equal(12500);
      expect(generalService.getStoredTier()).to.eql('super');
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper collateral of 100000 - bamf', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 100000 }],
        },
      });

      const result = await generalService.nodeCollateral();

      expect(result).to.equal(100000);
      expect(generalService.getStoredTier()).to.eql('bamf');
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should return proper collateral of 40000 - bamf', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 40000 }],
        },
      });

      const result = await generalService.nodeCollateral();

      expect(result).to.equal(40000);
      expect(generalService.getStoredTier()).to.eql('bamf');
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });

    it('should throw errror for improper collateral', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            collateral: 'COutPoint(6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d, 0)',
          },
        },
      );
      getRawTransactionStub.returns({
        status: 'success',
        data: {
          vout: [{ value: 12345 }],
        },
      });

      await expect(generalService.nodeCollateral()).to.eventually.be.rejectedWith('Unrecognised Flux Node Collateral');
      expect(generalService.getStoredTier()).to.eql(null);
      sinon.assert.calledOnceWithExactly(getRawTransactionStub, {
        params: {
          txid: '6b2f0b581698337758cd045ead702f4cf6d9c96e8a0288bed526146a005ddd0d',
          verbose: 1,
        },
      });
    });
  });

  describe('isNodeStatusConfirmed tests', () => {
    let getFluxNodeStatusStub;

    beforeEach(() => {
      getFluxNodeStatusStub = sinon.stub(daemonServiceFluxnodeRpcs, 'getFluxNodeStatus');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return error if getFluxnodeStatus returns error', async () => {
      const error = {
        status: 'error',
        data: {
          message: 'This is some error!',
        },
      };
      getFluxNodeStatusStub.returns(error);
      await expect(generalService.isNodeStatusConfirmed()).to.eventually.be.rejectedWith('This is some error');
    });

    it('should return true if getFluxnodeStatus returns succcess and confirmed status', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            status: 'CONFIRMED',
          },
        },
      );

      const result = await generalService.isNodeStatusConfirmed();

      expect(result).to.eql(true);
    });

    it('should return false if getFluxnodeStatus returns succcess and any other status', async () => {
      getFluxNodeStatusStub.returns(
        {
          status: 'success',
          data: {
            status: 'NOT CONFIRMED',
          },
        },
      );

      const result = await generalService.isNodeStatusConfirmed();

      expect(result).to.eql(false);
    });
  });

  describe('checkSynced tests', () => {
    let isDaemonSyncedStub;
    let dbStub;

    beforeEach(async () => {
      isDaemonSyncedStub = sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced');
      dbStub = sinon.stub(dbHelper, 'findOneInDatabase');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return false if isDaemonSynced returns false', async () => {
      isDaemonSyncedStub.returns(
        {
          data: {
            synced: false,
          },
        },
      );

      const result = await generalService.checkSynced();

      expect(result).to.eql(false);
    });

    it('should return false if db returns no data', async () => {
      isDaemonSyncedStub.returns(
        {
          data: {
            synced: true,
            height: '12345667',
          },
        },
      );
      dbStub.returns({});

      const result = await generalService.checkSynced();

      expect(result).to.eql(false);
    });

    it('should return true if explorerHeight == daemonHeight', async () => {
      isDaemonSyncedStub.returns(
        {
          data: {
            synced: true,
            height: 10,
          },
        },
      );
      dbStub.returns({
        generalScannedHeight: 10,
      });

      const result = await generalService.checkSynced();

      expect(result).to.eql(true);
    });

    it('should return true if explorerHeight + 1 == daemonHeight', async () => {
      isDaemonSyncedStub.returns(
        {
          data: {
            synced: true,
            height: 10,
          },
        },
      );
      dbStub.returns({
        generalScannedHeight: 9,
      });

      const result = await generalService.checkSynced();

      expect(result).to.eql(true);
    });

    it('should return true if explorerHeight - 1 == daemonHeight', async () => {
      isDaemonSyncedStub.returns(
        {
          data: {
            synced: true,
            height: 10,
          },
        },
      );
      dbStub.returns({
        generalScannedHeight: 11,
      });

      const result = await generalService.checkSynced();

      expect(result).to.eql(true);
    });

    it('should return false if explorerHeight + 6 == daemonHeight', async () => {
      isDaemonSyncedStub.returns(
        {
          data: {
            synced: true,
            height: 10,
          },
        },
      );
      dbStub.returns({
        generalScannedHeight: 4,
      });

      const result = await generalService.checkSynced();

      expect(result).to.eql(false);
    });

    it('should return false if explorerHeight - 6 == daemonHeight', async () => {
      isDaemonSyncedStub.returns(
        {
          data: {
            synced: true,
            height: 10,
          },
        },
      );
      dbStub.returns({
        generalScannedHeight: 16,
      });

      const result = await generalService.checkSynced();

      expect(result).to.eql(false);
    });
  });

  describe('whitelistedRepositories tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should answer the deprecated endpoint with an empty list and no fetch', async () => {
      const axiosStub = sinon.stub(serviceHelper, 'axiosGet');
      const res = generateResponse();

      await generalService.whitelistedRepositories(undefined, res);

      sinon.assert.notCalled(axiosStub);
      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: [],
      });
    });
  });

  describe('messageHash tests', () => {
    it('should return an error if message is not of type string', async () => {
      const message = 1234;

      const result = await generalService.messageHash(message);

      expect(result).to.be.an('Error');
    });

    it('should return a messagehash if message is not of type string', async () => {
      const message = 'this is test message';

      const result = await generalService.messageHash(message);

      expect(result).to.eql('157e8f3c4022fbc2c54bd60f6f3d6c1c05a5d0118707dcf2b7b1a752d267cb54');
    });
  });
});
