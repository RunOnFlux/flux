const sinon = require('sinon');
const config = require('config');
const explorerService = require('../../ZelBack/src/services/explorerService');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const advancedWorkflows = require('../../ZelBack/src/services/appLifecycle/advancedWorkflows');
const portManager = require('../../ZelBack/src/services/appNetwork/portManager');
const daemonServiceBlockchainRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceBlockchainRpcs');
const daemonServiceAddressRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceAddressRpcs');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const { Privilege } = require('../../ZelBack/src/services/utils/privileges');
const { MongoNetworkTimeoutError } = require('mongodb');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const log = require('../../ZelBack/src/lib/log');
const { requireMongo, releaseMongo } = require('./dbTestHelper');
const messageVerifier = require('../../ZelBack/src/services/appMessaging/messageVerifier');
const benchmarkService = require('../../ZelBack/src/services/benchmarkService');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const fluxnodeAddressRecord = require('../../ZelBack/src/services/fluxnodeAddressRecord');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const { UNTIL_WOKEN } = require('../../ZelBack/src/services/utils/fluxController');
const proxyquire = require('proxyquire');
const { networks, configWith } = require('./fixtures/networkConfig');

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const pendingStoreChanges = require('../../ZelBack/src/services/appMessaging/pendingStoreChanges');

chai.use(chaiAsPromised);
const { expect } = chai;

describe('explorerService tests', () => {
  after(releaseMongo);

  beforeEach(() => {
    explorerService.resetBlockCadenceForTests();
    explorerService.forgetScannedBlockForTests();
    explorerService.forgetBootstrapRetryForTests();
    explorerService.forgetRequestedPaymentsForTests();
  });

  before(requireMongo);

  describe('getVerboseBlock tests', () => {
    let daemonServiceBlockchainRpcsStub;
    const hash = '12345';

    beforeEach(() => {
      daemonServiceBlockchainRpcsStub = sinon.stub(daemonServiceBlockchainRpcs, 'getBlock');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if daemonService returns error', async () => {
      daemonServiceBlockchainRpcsStub.returns({
        status: 'error',
        data: 'there was an error',
      });

      await expect(explorerService.getVerboseBlock(hash)).to.eventually.be.rejectedWith('there was an error');
      sinon.assert.calledOnceWithExactly(daemonServiceBlockchainRpcsStub, { params: { hashheight: '12345', verbosity: 2 } });
    });

    it('should return data if daemonService returns data', async () => {
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: 'test data',
      });

      const result = await explorerService.getVerboseBlock(hash);
      expect(result).to.eql('test data');
      sinon.assert.calledOnceWithExactly(daemonServiceBlockchainRpcsStub, { params: { hashheight: '12345', verbosity: 2 } });
    });
  });

  describe('decodeMessage tests', () => {
    it('Should return a proper decoded message', () => {
      const encodedMessage = 'OP_RETURN 74657374';
      const expectedResult = 'test';
      const result = explorerService.decodeMessage(encodedMessage);

      expect(result).to.equal(expectedResult);
    });

    it('Should return a proper decoded message with only 2 words if there are 3', () => {
      const encodedMessage = 'OP_RETURN 74657374 74657374 74657374';
      const expectedResult = 'test\u0007FW7\u0004test';
      const result = explorerService.decodeMessage(encodedMessage);

      expect(result).to.eql(expectedResult);
    });

    it('Should return empty string if message is not in a proper format', () => {
      const encodedMessage = 'test123';
      const expectedResult = '';
      const result = explorerService.decodeMessage(encodedMessage);

      expect(result).to.equal(expectedResult);
    });
  });

  describe('appPaymentDecision tests', () => {
    const hash = 'a'.repeat(64);
    const paid = (overrides) => explorerService.appPaymentDecision({
      txid: 'tx1', height: config.fluxapps.epochstart + 10, message: hash, valueSat: 2e8, minPrice: 1, ...overrides,
    });

    it('takes a transaction carrying a hash, paying the floor, after epochstart as a payment', () => {
      expect(paid()).to.deep.equal({
        txid: 'tx1', height: config.fluxapps.epochstart + 10, hash, valueSat: 2e8, minPriceSat: 1e8, reason: 'payment',
      });
      expect(paid({ valueSat: 1e8 }).reason, 'the floor itself').to.equal('payment');
    });

    it('declines one paying under the floor of its height', () => {
      expect(paid({ valueSat: 1e8 - 1 }).reason).to.equal('belowMinPrice');
    });

    it('declines one whose message is not a hash', () => {
      expect(paid({ message: 'short' }).reason).to.equal('notAMessage');
    });

    it('declines one before epochstart', () => {
      expect(paid({ height: config.fluxapps.epochstart - 1 }).reason).to.equal('beforeEpoch');
    });
  });

  describe('processInsight tests', () => {
    let dbStubFind;
    let dbStubInsert;
    const database = {};

    beforeEach(async () => {
      dbStubFind = sinon.stub(dbHelper, 'findOneInDatabase');
      dbStubInsert = sinon.stub(dbHelper, 'insertManyToDatabase');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should do nothing if version is >5', async () => {
      const blockVerbose = {
        tx: [
          {
            version: 6,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
          },
        ],
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });

    it('should do nothing if version is 0', async () => {
      const blockVerbose = {
        tx: [
          {
            version: 0,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
          },
        ],
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });

    it('log error and not call db if version is >0 and <5 and data is correct, but tx exists in db', async () => {
      dbStubFind.returns(true);
      const blockVerbose = {
        tx: [
          {
            version: 3,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
            vin: [],
            vout: [{
              n: 444,
              scriptPubKey:
              {
                addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
              },
              valueSat: 20000000,
            }],
          },
        ],
        height: 983000,
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });

    it('log error and not call db if version is >0 and <5 and data is correct, but message value < priceSpecifications.minPrice', async () => {
      dbStubFind.returns(false);
      const blockVerbose = {
        tx: [
          {
            version: 3,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
            vin: [],
            vout: [{
              n: 444,
              scriptPubKey:
              {
                addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
              },
              valueSat: 1000,
            }],
          },
        ],
        height: 983000,
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });

    it('log error and not call db if version is >0 and <5 and data is correct, but height < epoch start', async () => {
      dbStubFind.returns(false);
      const blockVerbose = {
        tx: [
          {
            version: 3,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
            vin: [],
            vout: [{
              n: 444,
              scriptPubKey:
              {
                addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
              },
              valueSat: 20000000,
            }],
          },
        ],
        height: 1,
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });
  });

  describe('scheduleUpnpBench tests', () => {
    const PERIOD = 6480;
    const DUE = PERIOD * 470;
    const DUE_TIME = 1793000000;
    const IP = '203.0.113.7';
    const ROLL = serviceHelper.randomDelayMs(4 * 3_600_000, { initializer: IP + DUE });
    const BENCH_AT = DUE_TIME * 1000 + ROLL;
    let clock;
    let bench;
    // The delay the bench was started with, read off its timer rather than by running fake time
    // forward: the unit suite's mongo client keeps its pool with a 100ms timer, and a fake clock
    // ticked over hours runs that timer for every 100ms of them.
    let startIn;

    beforeEach(() => {
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(`${IP}:16137`);
      startIn = null;
      bench = sinon.stub(benchmarkService, 'executeUpnpBench');
      const realSetTimeout = global.setTimeout;
      sinon.stub(global, 'setTimeout').callsFake((fn, ms, ...args) => {
        if (fn !== bench) return realSetTimeout(fn, ms, ...args);
        startIn = ms;
        return null;
      });
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlock')
        .withArgs(sinon.match({ params: { hashheight: DUE } }))
        .resolves({ status: 'success', data: { height: DUE, time: DUE_TIME } });
    });

    afterEach(() => {
      clock?.restore();
      sinon.restore();
    });

    function at(nowMs) {
      clock = sinon.useFakeTimers({ now: nowMs, toFake: ['Date'] });
    }

    it('starts a node that processed the due block and one that caught up past it at the same instant', async () => {
      // The roll this ip gets is past the late node's catch-up, so both are still waiting for it.
      expect(ROLL).to.be.above(200000);

      at(DUE_TIME * 1000 + 1400);
      await explorerService.scheduleUpnpBench({ height: DUE, time: DUE_TIME }, PERIOD);
      const onTime = Date.now() + startIn;
      clock.restore();

      at(DUE_TIME * 1000 + 120000);
      await explorerService.scheduleUpnpBench({ height: DUE + 4, time: DUE_TIME + 118 }, PERIOD);

      expect(onTime).to.equal(BENCH_AT);
      expect(Date.now() + startIn).to.equal(BENCH_AT);
    });

    it('skips the bench on a node that caught up after its start had passed', async () => {
      at(BENCH_AT + 60000);
      await explorerService.scheduleUpnpBench({ height: DUE + 300, time: DUE_TIME + 9000 }, PERIOD);

      expect(startIn, 'the bench was started').to.equal(null);
      sinon.assert.notCalled(bench);
    });

    it('starts the bench at once on a node that processed the due block after its start', async () => {
      // A roll shorter than the block took to arrive: the node is on the due block, so it is
      // not running alone, and starts now.
      at(BENCH_AT + 5000);
      await explorerService.scheduleUpnpBench({ height: DUE, time: DUE_TIME }, PERIOD);

      expect(startIn).to.equal(0);
    });
  });

  describe('processBlock tests', () => {
    let dbStubUpdate;
    let logInfoSpy;
    let expireGlobalApplicationsStub;
    let checkAndRemoveApplicationInstanceStub;
    let restorePortsSupportStub;
    let daemonServiceBlockchainRpcsStub;
    let daemonServiceMiscRpcsStub;

    beforeEach(async () => {
      sinon.stub(dbHelper, 'findOneInDatabase');
      sinon.stub(dbHelper, 'insertManyToDatabase');
      sinon.stub(dbHelper, 'replaceOneInDatabase').resolves();
      dbStubUpdate = sinon.stub(dbHelper, 'updateOneInDatabase');
      expireGlobalApplicationsStub = sinon.stub(registryManager, 'expireGlobalApplications');
      checkAndRemoveApplicationInstanceStub = sinon.stub(advancedWorkflows, 'checkAndRemoveApplicationInstance');
      restorePortsSupportStub = sinon.stub(portManager, 'restorePortsSupport');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      daemonServiceMiscRpcsStub = sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced');
      daemonServiceBlockchainRpcsStub = sinon.stub(daemonServiceBlockchainRpcs, 'getBlock');
      logInfoSpy = sinon.spy(log, 'info');
      globalState.appDatabase.open('test');
    });

    afterEach(() => {
      globalState.appDatabase.close('test');
      sinon.restore();
    });

    it('asks for the same block again in two minutes when fluxd is not synced', async () => {
      const blockHeight = 100000;
      daemonServiceMiscRpcsStub.returns({
        data:
        {
          synced: false,
        },
      });

      const result = await explorerService.processBlock(blockHeight);

      expect(result).to.deep.equal({ next: explorerService.Step.block(blockHeight), waitMs: UNTIL_WOKEN });
    });

    it('should update db if all parameters are passed correctly, block height == 695000', async () => {
      const blockHeight = 695000;
      dbStubUpdate.returns(true);
      expireGlobalApplicationsStub.returns(true);
      daemonServiceMiscRpcsStub.returns({
        data:
        {
          synced: true,
        },
      });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [
            {
              version: 3,
              txid: '12345',
              type: 'send',
              update_type: 'someType',
              ip: '192.168.1.1',
              benchmark_tier: 'stratus',
              txhash: 'hash1234',
              outidx: '1111',
              vin: [],
              vout: [{
                n: 444,
                scriptPubKey:
                {
                  addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                  asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
                },
                valueSat: 20000000,
              }],
            },
          ],
          height: 695000,
          confirmations: 1,
        },
      });

      await explorerService.processBlock(blockHeight);

      sinon.assert.calledOnce(expireGlobalApplicationsStub);
      sinon.assert.notCalled(checkAndRemoveApplicationInstanceStub);
      sinon.assert.notCalled(restorePortsSupportStub);
      sinon.assert.calledOnceWithMatch(
        dbStubUpdate,
        sinon.match.object,
        'scannedheight',
        { generalScannedHeight: { $gte: 0 } },
        { $set: { generalScannedHeight: 695000 } },
        { upsert: true },
      );
      sinon.assert.calledWith(logInfoSpy, 'Processing Explorer Block Height: 695000');
    });

    // A payment record carries its transaction's position in the block, on both
    // scan paths: here the app payment is the block's second transaction.
    it('records an app payment\'s position in its block', async () => {
      daemonServiceMiscRpcsStub.returns({ data: { synced: true } });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [
            {
              version: 3,
              txid: 'unrelated',
              vin: [],
              vout: [{ n: 0, scriptPubKey: { addresses: ['t1SomeoneElse'], asm: '' }, valueSat: 100000000 }],
            },
            {
              version: 3,
              txid: 'payment',
              vin: [],
              vout: [{
                n: 0,
                scriptPubKey: {
                  addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                  asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
                },
                valueSat: 200000000,
              }],
            },
          ],
          height: 695000,
          confirmations: 2,
        },
      });

      await explorerService.processBlock(695000);

      sinon.assert.calledOnce(dbHelper.replaceOneInDatabase);
      const [, collection, , record] = dbHelper.replaceOneInDatabase.firstCall.args;
      expect(collection).to.equal('zelappshashes');
      expect([record.txid, record.txIndex]).to.deep.equal(['payment', 1]);
    });

    it('should update db, and run only the work whose period this block passes, height == 900009', async () => {
      const blockHeight = 900009;
      dbStubUpdate.returns(true);
      checkAndRemoveApplicationInstanceStub.returns(true);
      daemonServiceMiscRpcsStub.returns({
        data:
        {
          synced: true,
        },
      });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [
            {
              version: 3,
              txid: '12345',
              type: 'send',
              update_type: 'someType',
              ip: '192.168.1.1',
              benchmark_tier: 'stratus',
              txhash: 'hash1234',
              outidx: '1111',
              vin: [],
              vout: [{
                n: 444,
                scriptPubKey:
                {
                  addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                  asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
                },
                valueSat: 20000000,
              }],
            },
          ],
          height: 900009,
          confirmations: 1,
          time: 1700000000,
        },
      });
      await explorerService.processBlock(blockHeight);

      sinon.assert.notCalled(expireGlobalApplicationsStub);
      // Every height answers with this block here, so the pass before reads the same time.
      sinon.assert.calledOnceWithExactly(checkAndRemoveApplicationInstanceStub, {
        height: blockHeight, period: config.fluxapps.removeFluxAppsPeriod, time: 1700000000, previousTime: 1700000000,
      });
      sinon.assert.notCalled(restorePortsSupportStub);
      sinon.assert.calledOnceWithMatch(
        dbStubUpdate,
        sinon.match.object,
        'scannedheight',
        { generalScannedHeight: { $gte: 0 } },
        { $set: { generalScannedHeight: 900009 } },
        { upsert: true },
      );
    });

    it('should update db, and run only the work whose period this block passes, height == 900025', async () => {
      const blockHeight = 900025;
      dbStubUpdate.returns(true);
      checkAndRemoveApplicationInstanceStub.returns(true);
      daemonServiceMiscRpcsStub.returns({
        data:
        {
          synced: true,
        },
      });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [
            {
              version: 3,
              txid: '12345',
              type: 'send',
              update_type: 'someType',
              ip: '192.168.1.1',
              benchmark_tier: 'stratus',
              txhash: 'hash1234',
              outidx: '1111',
              vin: [],
              vout: [{
                n: 444,
                scriptPubKey:
                {
                  addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                  asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
                },
                valueSat: 20000000,
              }],
            },
          ],
          height: 900025,
          confirmations: 1,
        },
      });
      await explorerService.processBlock(blockHeight);

      sinon.assert.notCalled(expireGlobalApplicationsStub);
      sinon.assert.notCalled(checkAndRemoveApplicationInstanceStub);
      sinon.assert.calledOnceWithMatch(
        dbStubUpdate,
        sinon.match.object,
        'scannedheight',
        { generalScannedHeight: { $gte: 0 } },
        { $set: { generalScannedHeight: 900025 } },
        { upsert: true },
      );
    });
    it('runs the work whose period a burst of blocks passed once, on the block that reaches the tip', async () => {
      dbStubUpdate.returns(true);
      checkAndRemoveApplicationInstanceStub.returns(true);
      daemonServiceMiscRpcsStub.returns({ data: { synced: true } });
      async function processAt(height, confirmations) {
        daemonServiceBlockchainRpcsStub.returns({ status: 'success', data: { tx: [], height, confirmations } });
        await explorerService.processBlock(height);
      }

      // A multiple of the give-up pass's period, passed during a burst and landed on by no tip block.
      const period = config.fluxapps.removeFluxAppsPeriod;
      const multiple = Math.ceil(900000 / period) * period;
      await processAt(multiple - 3, 1);
      checkAndRemoveApplicationInstanceStub.resetHistory();
      for (let height = multiple - 2; height <= multiple + 2; height += 1) {
        // eslint-disable-next-line no-await-in-loop
        await processAt(height, 2);
      }
      sinon.assert.notCalled(checkAndRemoveApplicationInstanceStub);

      await processAt(multiple + 3, 1);
      sinon.assert.calledOnce(checkAndRemoveApplicationInstanceStub);
      await processAt(multiple + 4, 1);
      sinon.assert.calledOnce(checkAndRemoveApplicationInstanceStub);
    });

    it('judges a give-up pass run late at the times of the blocks it and the pass before fell due on', async () => {
      daemonServiceMiscRpcsStub.returns({ data: { synced: true } });
      const period = config.fluxapps.removeFluxAppsPeriod;
      const multiple = Math.ceil(900100 / period) * period;
      const tip = multiple + 3;
      const timeOf = (height) => 1700000000 + (height * 30);
      daemonServiceBlockchainRpcsStub.callsFake(async (req) => {
        const height = Number(req.params.hashheight);
        return {
          status: 'success', data: { tx: [], height, confirmations: height === tip ? 1 : 2, time: timeOf(height) },
        };
      });
      await explorerService.processBlock(multiple - 3);
      checkAndRemoveApplicationInstanceStub.resetHistory();

      await explorerService.processBlock(tip);

      sinon.assert.calledOnceWithExactly(checkAndRemoveApplicationInstanceStub, {
        height: tip, period, time: timeOf(multiple), previousTime: timeOf(multiple - period),
      });
    });

    describe('the network\'s skip ranges', () => {
      const block = {
        tx: [], height: 700000, hash: 'h700000', previousblockhash: 'h699999', confirmations: 2, time: 1700000000,
      };

      beforeEach(() => {
        daemonServiceMiscRpcsStub.returns({ data: { synced: true } });
        daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: block });
      });

      it('skips the heights a range names', async () => {
        const step = await explorerService.processBlock(700000);

        expect(step).to.deep.equal({ next: explorerService.Step.block(862002), waitMs: 0 });
        sinon.assert.neverCalledWithMatch(dbStubUpdate, sinon.match.object, 'scannedheight', sinon.match.object, { $set: { generalScannedHeight: 700000 } });
      });

      it('scans every height on a network with no range', async () => {
        const labExplorer = proxyquire('../../ZelBack/src/services/explorerService', {
          config: configWith({ fluxapps: { explorerInsightSkipRanges: networks.labnet.fluxapps.explorerInsightSkipRanges } }),
        });

        const step = await labExplorer.processBlock(700000);

        expect(step).to.deep.equal({ next: labExplorer.Step.block(700001), waitMs: 0 });
        sinon.assert.calledWithMatch(dbStubUpdate, sinon.match.object, 'scannedheight', sinon.match.object, { $set: { generalScannedHeight: 700000 } });
      });
    });

    describe('a chain reorganisation', () => {
      // Heights past the insight explorer's skip, processed behind the tip so no
      // tip work runs.
      const base = 900100;
      let chain;
      let getBlockHashStub;
      let getBlockHeaderStub;
      let removeDocumentsStub;

      const blockAt = (height, hash, previousblockhash) => ({
        tx: [], height, hash, previousblockhash, confirmations: 2, time: 1700000000 + (height * 30),
      });

      beforeEach(() => {
        daemonServiceMiscRpcsStub.returns({ data: { synced: true } });
        chain = {};
        daemonServiceBlockchainRpcsStub.callsFake(async (req) => ({ status: 'success', data: chain[Number(req.params.hashheight)] }));
        getBlockHashStub = sinon.stub(daemonServiceBlockchainRpcs, 'getBlockHash');
        getBlockHeaderStub = sinon.stub(daemonServiceBlockchainRpcs, 'getBlockHeader');
        removeDocumentsStub = sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
        sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
        sinon.stub(fluxnodeAddressRecord, 'restoreToHeight').resolves();
      });

      // Processes `base` and `base + 1` on the a-branch.
      async function processBranchA() {
        chain[base] = blockAt(base, 'a100', 'a099');
        chain[base + 1] = blockAt(base + 1, 'a101', 'a100');
        await explorerService.processBlock(base, true);
        await explorerService.processBlock(base + 1, true);
      }

      it('processes a block that names the last processed block as its parent without asking fluxd about the chain', async () => {
        await processBranchA();
        chain[base + 2] = blockAt(base + 2, 'a102', 'a101');

        await explorerService.processBlock(base + 2, true);

        sinon.assert.calledWithMatch(daemonServiceBlockchainRpcsStub, { params: { hashheight: base + 2 } });
        sinon.assert.notCalled(getBlockHashStub);
        sinon.assert.notCalled(getBlockHeaderStub);
        sinon.assert.notCalled(removeDocumentsStub);
      });

      it('searches no deeper than fluxd reorganises, and restores below that', async () => {
        await processBranchA();
        chain[base + 2] = blockAt(base + 2, 'b102', 'b101');
        getBlockHashStub.resolves({ status: 'success', data: 'other' });
        getBlockHeaderStub.resolves({ status: 'success', data: { previousblockhash: 'older' } });

        await explorerService.processBlock(base + 2, true);

        sinon.assert.callCount(getBlockHashStub, 41);
        sinon.assert.calledWithMatch(removeDocumentsStub, sinon.match.object, 'zelappshashes', { height: { $gt: base + 1 - 100 } });
      });

      it('keeps a paid record above the fork as replaced, naming the tip it was replaced at', async () => {
        await processBranchA();
        chain[base + 2] = blockAt(base + 2, 'b102', 'b101');
        getBlockHashStub.callsFake(async ({ params }) => ({ status: 'success', data: { [base]: 'a100', [base + 1]: 'b101' }[params.index] }));
        getBlockHeaderStub.resolves({ status: 'success', data: { previousblockhash: 'a100' } });

        await explorerService.processBlock(base + 2, true);

        sinon.assert.calledWith(dbHelper.updateInDatabase, sinon.match.object, 'zelappshashes',
          { height: { $gt: base }, notOnChain: { $ne: true }, replaced: { $exists: false } }, { $set: { replaced: base + 1 } });
        sinon.assert.calledWithMatch(removeDocumentsStub, sinon.match.object, 'zelappshashes', { replaced: { $exists: false } });
      });

      describe('a payment found behind the tip', () => {
        const paymentBlock = (height, hash, previousblockhash, txid) => ({
          ...blockAt(height, hash, previousblockhash),
          tx: [{
            version: 3,
            txid,
            vin: [],
            vout: [{
              n: 0,
              scriptPubKey: {
                addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
              },
              valueSat: 200000000,
            }],
          }],
        });

        it('is written by the block that finds it, whether or not the block is flushed', async () => {
          chain[base + 1] = paymentBlock(base + 1, 'a101', 'a100', 'paymentA');

          await explorerService.processBlock(base + 1, true);

          sinon.assert.calledOnceWithMatch(dbHelper.replaceOneInDatabase, sinon.match.object, 'zelappshashes',
            sinon.match.object, sinon.match({ txid: 'paymentA', height: base + 1, message: false }), { upsert: true });
          sinon.assert.notCalled(dbHelper.insertManyToDatabase);
        });

        it('counts the payment it writes as a change to what an unpaid allowance counts', async () => {
          const changed = sinon.spy(pendingStoreChanges, 'changed');
          chain[base + 1] = paymentBlock(base + 1, 'a101', 'a100', 'paymentA');

          await explorerService.processBlock(base + 1, true);

          sinon.assert.calledOnce(changed);
          sinon.assert.callOrder(dbHelper.replaceOneInDatabase, changed);
        });

        it('is not written again after a reorganisation replaces its block', async () => {
          chain[base] = blockAt(base, 'a100', 'a099');
          chain[base + 1] = paymentBlock(base + 1, 'a101', 'a100', 'paymentA');
          await explorerService.processBlock(base, true);
          await explorerService.processBlock(base + 1, true);
          chain[base + 2] = blockAt(base + 2, 'b102', 'b101');
          getBlockHashStub.callsFake(async ({ params }) => ({ status: 'success', data: { [base]: 'a100', [base + 1]: 'b101' }[params.index] }));
          getBlockHeaderStub.resolves({ status: 'success', data: { previousblockhash: 'a100' } });
          await explorerService.processBlock(base + 2, true);
          chain[900500] = blockAt(900500, 'a500', 'a499');

          await explorerService.processBlock(900500, true);

          sinon.assert.calledOnce(dbHelper.replaceOneInDatabase);
          sinon.assert.notCalled(dbHelper.insertManyToDatabase);
        });

        it('overwrites a replaced record in one write', async () => {
          dbHelper.findOneInDatabase.withArgs(sinon.match.any, 'zelappshashes').resolves({ txid: 'old', height: 5, replaced: 9 });
          chain[base + 1] = paymentBlock(base + 1, 'a101', 'a100', 'paymentB');

          await explorerService.processBlock(base + 1, true);

          sinon.assert.calledOnce(dbHelper.replaceOneInDatabase);
          sinon.assert.notCalled(removeDocumentsStub);
          const written = dbHelper.replaceOneInDatabase.firstCall.args.find((arg) => arg?.hash && arg.txid === 'paymentB');
          expect(written.nextRetryHeight, 'hash sync looks for it beside the block\'s own request').to.equal(base + 2);
        });

        it('overwrites a record the chain does not hold', async () => {
          dbHelper.findOneInDatabase.withArgs(sinon.match.any, 'zelappshashes').resolves({ txid: 'old', height: 5, notOnChain: true });
          chain[base + 1] = paymentBlock(base + 1, 'a101', 'a100', 'paymentB');

          await explorerService.processBlock(base + 1, true);

          sinon.assert.calledOnce(dbHelper.replaceOneInDatabase);
        });

        // The query a block at the tip makes for the payments recorded since the last one.
        const unresolvedQuery = sinon.match({ message: false, replaced: { $exists: false }, notOnChain: { $ne: true } });
        const tipBlock = (height, hash, previousblockhash) => ({ ...blockAt(height, hash, previousblockhash), confirmations: 1 });
        // The ranges the requests read, in order; `until(n)` resolves once n have been read.
        function requestedRanges(records = []) {
          const ranges = [];
          sinon.stub(dbHelper, 'findInDatabase').callsFake(async (db, collection, query) => {
            if (collection === 'zelappshashes' && unresolvedQuery.test(query)) {
              ranges.push(query.height);
              return records;
            }
            return [];
          });
          const until = async (n) => {
            while (ranges.length < n) {
              // eslint-disable-next-line no-await-in-loop
              await new Promise((resolve) => { setTimeout(resolve, 2); });
            }
            return ranges;
          };
          return { ranges, until };
        }
        it('is requested by the next block at the tip, from the payment record', async () => {
          const request = sinon.stub(messageVerifier, 'checkAndRequestApp').resolves(true);
          const requests = requestedRanges([{ txid: 'paymentA', hash: 'hashA', height: base, value: 200000000 }]);
          const requested = new Promise((resolve) => { request.callsFake(async () => { resolve(); return true; }); });
          chain[base] = paymentBlock(base, 'a100', 'a099', 'paymentA');
          chain[base + 1] = tipBlock(base + 1, 'a101', 'a100');
          await explorerService.processBlock(base, true);
          await explorerService.processBlock(base + 1, true);

          expect(await requests.until(1)).to.deep.equal([{ $gt: base - 1, $lte: base + 1 }]);
          await requested;
          sinon.assert.calledOnceWithExactly(request, 'hashA', 'paymentA', base, 200000000, 2);
        });

        it('is requested when its block is a multiple of 500 processed behind the tip', async () => {
          const requests = requestedRanges();
          chain[900500] = paymentBlock(900500, 'a500', 'a499', 'paymentA');
          chain[900501] = tipBlock(900501, 'a501', 'a500');
          await explorerService.processBlock(900500, true);
          await explorerService.processBlock(900501, true);

          expect(await requests.until(1)).to.deep.equal([{ $gt: 900499, $lte: 900501 }]);
        });

        it('is requested from the next block at the tip after the last, each block once', async () => {
          const requests = requestedRanges();
          chain[base] = tipBlock(base, 'a100', 'a099');
          chain[base + 1] = blockAt(base + 1, 'a101', 'a100');
          chain[base + 2] = tipBlock(base + 2, 'a102', 'a101');
          await explorerService.processBlock(base, true);
          await requests.until(1);
          await explorerService.processBlock(base + 1, true);
          await explorerService.processBlock(base + 2, true);

          expect(await requests.until(2)).to.deep.equal([{ $gt: base - 1, $lte: base }, { $gt: base, $lte: base + 2 }]);
        });

        it('is requested again after a reorganisation replaces its block', async () => {
          const requests = requestedRanges();
          chain[base] = tipBlock(base, 'a100', 'a099');
          chain[base + 1] = { ...paymentBlock(base + 1, 'a101', 'a100', 'paymentA'), confirmations: 1 };
          await explorerService.processBlock(base, true);
          await requests.until(1);
          await explorerService.processBlock(base + 1, true);
          await requests.until(2);
          chain[base + 2] = blockAt(base + 2, 'b102', 'b101');
          getBlockHashStub.callsFake(async ({ params }) => ({ status: 'success', data: { [base]: 'a100', [base + 1]: 'b101' }[params.index] }));
          getBlockHeaderStub.resolves({ status: 'success', data: { previousblockhash: 'a100' } });
          await explorerService.processBlock(base + 2, true);
          chain[base + 1] = tipBlock(base + 1, 'b101', 'a100');

          await explorerService.processBlock(base + 1, true);

          expect(await requests.until(3)).to.deep.equal([
            { $gt: base - 1, $lte: base }, { $gt: base, $lte: base + 1 }, { $gt: base, $lte: base + 1 }]);
        });

        it('is left to hash sync when more than 500 blocks reach the tip at once', async () => {
          const read = sinon.stub(dbHelper, 'findInDatabase').resolves([]);
          chain[base] = blockAt(base, 'a100', 'a099');
          chain[base + 501] = tipBlock(base + 501, 'a601', 'a600');
          await explorerService.processBlock(base, true);
          explorerService.forgetScannedBlockForTests();

          await explorerService.processBlock(base + 501, true);
          // Past the timer the requests are made from.
          await new Promise((resolve) => { setTimeout(resolve, 20); });

          sinon.assert.neverCalledWithMatch(read, sinon.match.any, 'zelappshashes', unresolvedQuery);
        });

        it('is left to hash sync when the request fails', async () => {
          const request = sinon.stub(messageVerifier, 'checkAndRequestApp').rejects(new Error('mongo went away'));
          const requests = requestedRanges([{ txid: 'paymentA', hash: 'hashA', height: base, value: 200000000 }]);
          chain[base] = tipBlock(base, 'a100', 'a099');
          chain[base + 1] = tipBlock(base + 1, 'a101', 'a100');

          await explorerService.processBlock(base, true);
          await requests.until(1);
          await explorerService.processBlock(base + 1, true);

          // The failure ends that block's request alone; the payment is not asked for by the next.
          expect(await requests.until(2)).to.deep.equal([{ $gt: base - 1, $lte: base }, { $gt: base, $lte: base + 1 }]);
          sinon.assert.called(request);
        });

        it('is left to hash sync when the payment record cannot be read', async () => {
          let read;
          const firstRead = new Promise((resolve) => { read = resolve; });
          sinon.stub(dbHelper, 'findInDatabase').callsFake(async (db, collection, query) => {
            if (collection === 'zelappshashes' && unresolvedQuery.test(query)) {
              read(query.height);
              throw new Error('mongo went away');
            }
            return [];
          });
          chain[base] = tipBlock(base, 'a100', 'a099');

          await explorerService.processBlock(base, true);

          expect(await firstRead).to.deep.equal({ $gt: base - 1, $lte: base });
        });

        it('leaves a payment this node holds', async () => {
          dbHelper.findOneInDatabase.withArgs(sinon.match.any, 'zelappshashes').resolves({ txid: 'old', height: 5 });
          chain[base + 1] = paymentBlock(base + 1, 'a101', 'a100', 'paymentB');

          await explorerService.processBlock(base + 1, true);

          sinon.assert.notCalled(dbHelper.replaceOneInDatabase);
        });
      });

      it('writes a processed block\'s hash with its height', async () => {
        const height = 900500;
        chain[height] = blockAt(height, 'a500', 'a499');

        await explorerService.processBlock(height, true);

        sinon.assert.calledWithMatch(dbStubUpdate, sinon.match.object, 'scannedheight', { generalScannedHeight: { $gte: 0 } },
          { $set: { generalScannedHeight: height, generalScannedHash: 'a500' } });
      });

      it('restores to the last processed block still on the active chain', async () => {
        await processBranchA();
        // fluxd now has b101 at base + 1 on top of a100.
        chain[base + 2] = blockAt(base + 2, 'b102', 'b101');
        getBlockHashStub.callsFake(async ({ params }) => ({ status: 'success', data: { [base]: 'a100', [base + 1]: 'b101' }[params.index] }));
        getBlockHeaderStub.callsFake(async ({ params }) => ({ status: 'success', data: { a101: { previousblockhash: 'a100' } }[params.hash] }));

        const step = await explorerService.processBlock(base + 2, true);

        sinon.assert.calledWithMatch(removeDocumentsStub, sinon.match.object, 'zelappshashes', { height: { $gt: base } });
        sinon.assert.calledWithMatch(dbStubUpdate, sinon.match.object, 'scannedheight', { generalScannedHeight: { $gte: 0 } },
          { $set: { generalScannedHeight: base, generalScannedHash: 'a100' } });
        expect(step).to.deep.equal({ next: explorerService.Step.block(base + 1), waitMs: 0 });
      });

      it('publishes the reorganisation once the restored height is stored', async () => {
        await processBranchA();
        chain[base + 2] = blockAt(base + 2, 'b102', 'b101');
        getBlockHashStub.callsFake(async ({ params }) => ({ status: 'success', data: { [base]: 'a100', [base + 1]: 'b101' }[params.index] }));
        getBlockHeaderStub.callsFake(async ({ params }) => ({ status: 'success', data: { a101: { previousblockhash: 'a100' } }[params.hash] }));
        const storedWhenPublished = [];
        sinon.stub(fluxEventBus, 'publish').callsFake((event) => {
          if (event !== 'explorer:reorganised') return;
          storedWhenPublished.push(dbStubUpdate.calledWithMatch(sinon.match.object, 'scannedheight', { generalScannedHeight: { $gte: 0 } },
            { $set: { generalScannedHeight: base, generalScannedHash: 'a100' } }));
        });

        await explorerService.processBlock(base + 2, true);

        expect(storedWhenPublished).to.deep.equal([true]);
      });

      it('restores explorerDeepRestoreBlocks when fluxd does not know the branch the last block was on', async () => {
        await processBranchA();
        chain[base + 2] = blockAt(base + 2, 'b102', 'b101');
        getBlockHashStub.resolves({ status: 'success', data: 'b101' });
        getBlockHeaderStub.resolves({ status: 'error', data: { code: -5, message: 'Block not found' } });
        const deep = config.fluxapps.explorerDeepRestoreBlocks ?? 100;

        await explorerService.processBlock(base + 2, true);

        sinon.assert.calledWithMatch(removeDocumentsStub, sinon.match.object, 'zelappshashes', { height: { $gt: base + 1 - deep } });
        sinon.assert.calledWithMatch(dbStubUpdate, sinon.match.object, 'scannedheight', { generalScannedHeight: { $gte: 0 } },
          { $set: { generalScannedHeight: base + 1 - deep }, $unset: { generalScannedHash: '' } });
      });

      it('checks the first block after a restart against the stored scanned block', async () => {
        dbHelper.findOneInDatabase.resolves({ generalScannedHeight: base + 1, generalScannedHash: 'a101' });
        chain[base + 2] = blockAt(base + 2, 'b102', 'b101');
        getBlockHashStub.callsFake(async ({ params }) => ({ status: 'success', data: { [base]: 'a100', [base + 1]: 'b101' }[params.index] }));
        getBlockHeaderStub.callsFake(async ({ params }) => ({ status: 'success', data: { a101: { previousblockhash: 'a100' } }[params.hash] }));

        await explorerService.processBlock(base + 2, true);

        sinon.assert.calledWithMatch(removeDocumentsStub, sinon.match.object, 'zelappshashes', { height: { $gt: base } });
      });

      it('processes the first block after a restart unchecked when the stored scanned height has no hash', async () => {
        dbHelper.findOneInDatabase.resolves({ generalScannedHeight: base + 1 });
        chain[base + 2] = blockAt(base + 2, 'b102', 'b101');

        await explorerService.processBlock(base + 2, true);

        sinon.assert.calledWithMatch(daemonServiceBlockchainRpcsStub, { params: { hashheight: base + 2 } });
        sinon.assert.notCalled(getBlockHashStub);
        sinon.assert.notCalled(removeDocumentsStub);
      });
    });

    describe('a block fluxd does not give', () => {
      const pollIntervalMs = config.fluxapps.explorerPollIntervalMs;
      const blockHeight = 100000;

      beforeEach(() => {
        daemonServiceMiscRpcsStub.returns({ data: { synced: true, height: blockHeight } });
      });

      it('is asked for again when fluxd\'s height is next read, with nothing written, while fluxd\'s chain does not reach it', async () => {
        daemonServiceBlockchainRpcsStub.resolves({ status: 'error', data: { code: -8, name: 'RPCError', message: 'Block height out of range' } });

        const step = await explorerService.processBlock(blockHeight);

        expect(step).to.deep.equal({ next: explorerService.Step.poll(), waitMs: UNTIL_WOKEN });
        sinon.assert.notCalled(dbStubUpdate);
      });

      it('is recovered from one poll interval later when fluxd refuses it for another reason', async () => {
        daemonServiceBlockchainRpcsStub.resolves({ status: 'error', data: { code: -28, name: 'RPCError', message: 'Loading block index...' } });

        const step = await explorerService.processBlock(blockHeight);

        expect(step).to.deep.equal({ next: explorerService.Step.recover(true, false), waitMs: pollIntervalMs });
      });

      it('is recovered from when out of range is raised after the block was fetched', async () => {
        daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { tx: [], height: blockHeight, confirmations: 1 } });
        sinon.stub(fluxnodeAddressRecord, 'recordBlock').rejects(Object.assign(new Error('Block height out of range'), { code: -8 }));

        const step = await explorerService.processBlock(blockHeight);

        expect(step).to.deep.equal({ next: explorerService.Step.recover(true, false), waitMs: pollIntervalMs });
      });
    });
  });

  describe('the fluxnode address record', () => {
    beforeEach(async () => {
      await dbHelper.initiateDB();
      globalState.appDatabase.open('test');
    });

    afterEach(() => {
      globalState.appDatabase.close('test');
      sinon.restore();
    });

    // The node list refreshes on blocksProcessed, so the list never shows a move
    // its block has not been recorded for.
    it('records each block before announcing it processed', async () => {
      const order = [];
      const block = {
        tx: [{ version: 5, txhash: 'ff'.repeat(32), outidx: '0', ip: '203.0.113.1:16127' }],
        height: 3_000_000,
        confirmations: 1,
      };
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true } });
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlock').returns({ status: 'success', data: block });
      sinon.stub(dbHelper, 'updateOneInDatabase').resolves(true);
      sinon.stub(registryManager, 'expireGlobalApplications').resolves();
      sinon.stub(advancedWorkflows, 'checkAndRemoveApplicationInstance');
      const recorded = sinon.stub(fluxnodeAddressRecord, 'recordBlock').callsFake(async () => { order.push('recorded'); });
      const announced = () => order.push('announced');
      explorerService.getBlockEmitter().once('blocksProcessed', announced);

      try {
        await explorerService.processBlock(block.height);
      } finally {
        explorerService.getBlockEmitter().off('blocksProcessed', announced);
      }

      sinon.assert.calledOnceWithExactly(recorded, sinon.match({ height: block.height }));
      expect(order).to.deep.equal(['recorded', 'announced']);
    });

    it('is returned to the height a reorg restores, on the maintenance client', async () => {
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
      sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
      const restored = sinon.stub(fluxnodeAddressRecord, 'restoreToHeight').resolves();

      await explorerService.restoreDatabaseToBlockheightState(100000);

      sinon.assert.calledOnceWithExactly(restored, 100000, sinon.match.object);
      expect(restored.firstCall.args[1].client).to.equal(dbHelper.maintenanceConnection());
    });

    it('is emptied for a scan from the start of the chain', async () => {
      sinon.stub(dbHelper, 'dropCollection').resolves(true);
      sinon.stub(dbHelper, 'ensureIndexes').resolves();
      const emptied = sinon.stub(fluxnodeAddressRecord, 'clear').resolves();

      const changed = sinon.spy(pendingStoreChanges, 'changed');

      await explorerService.resetExplorerCollections();

      sinon.assert.calledOnce(emptied);
      sinon.assert.calledOnce(changed);
      sinon.assert.callOrder(dbHelper.dropCollection.withArgs(sinon.match.object, 'zelappshashes'), changed);
    });
  });

  describe('settleReplacedPayments', () => {
    const database = {};
    let find; let mempool; let update; let reindex; let storedMessage;

    beforeEach(() => {
      find = sinon.stub(dbHelper, 'findInDatabase').resolves([{ hash: 'h1', txid: 't1' }]);
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      storedMessage = sinon.stub(dbHelper, 'findOneInDatabase').resolves({ hash: 'h1' });
      mempool = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: [] });
      update = sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
      reindex = sinon.stub(registryManager, 'reindexGlobalAppsInformation').resolves(true);
    });

    afterEach(() => sinon.restore());

    it('reads only records whose replaced branch the scan has passed', async () => {
      await explorerService.settleReplacedPayments(database, 500);
      sinon.assert.calledWithMatch(find, database, 'zelappshashes', { replaced: { $lt: 500 } });
    });

    it('asks nothing of fluxd with nothing replaced', async () => {
      find.resolves([]);
      await explorerService.settleReplacedPayments(database, 500);
      sinon.assert.notCalled(mempool);
    });

    it('asks the mempool past the cache', async () => {
      await explorerService.settleReplacedPayments(database, 500);
      sinon.assert.calledOnceWithExactly(mempool, 'getRawMemPool', [false], { useCache: false });
    });

    it('marks a payment the mempool does not hold as not on the chain, and rebuilds the registry', async () => {
      await explorerService.settleReplacedPayments(database, 500);
      sinon.assert.calledWithMatch(update, database, 'zelappshashes', { hash: { $in: ['h1'] } },
        { $set: { notOnChain: true }, $unset: { replaced: '' } });
      sinon.assert.calledOnce(reindex);
    });

    it('rebuilds nothing for a payment whose message this node does not store', async () => {
      storedMessage.resolves(null);
      await explorerService.settleReplacedPayments(database, 500);
      sinon.assert.calledWithMatch(update, database, 'zelappshashes', { hash: { $in: ['h1'] } },
        { $set: { notOnChain: true }, $unset: { replaced: '' } });
      sinon.assert.notCalled(reindex);
    });

    it('settles nothing when the message store cannot be read, so the next block settles it', async () => {
      storedMessage.rejects(new Error('connection timed out'));
      await explorerService.settleReplacedPayments(database, 500);
      sinon.assert.notCalled(update);
    });

    it('leaves a payment fluxd may still mine counted as paid', async () => {
      mempool.resolves({ status: 'success', data: ['t1'] });
      await explorerService.settleReplacedPayments(database, 500);
      sinon.assert.notCalled(update);
      sinon.assert.notCalled(reindex);
    });

    it('decides nothing when fluxd does not answer, and does not stop the block', async () => {
      mempool.resolves({ status: 'error', data: { message: 'busy' } });
      await explorerService.settleReplacedPayments(database, 500);
      sinon.assert.notCalled(update);
    });
  });

  describe('restoreDatabaseToBlockheightState tests', () => {
    let removeDocumentsFromCollectionStub;
    let updateInDatabaseStub;
    let logInfoSpy;

    beforeEach(async () => {
      removeDocumentsFromCollectionStub = sinon.stub(dbHelper, 'removeDocumentsFromCollection');
      updateInDatabaseStub = sinon.stub(dbHelper, 'updateInDatabase');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      logInfoSpy = sinon.spy(log, 'info');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw if height was not passed', async () => {
      await expect(explorerService.restoreDatabaseToBlockheightState(undefined)).to.eventually.be.rejectedWith('No valid blockheight for restoring provided');
    });

    it('counts the payments it removes as a change to what an unpaid allowance counts', async () => {
      removeDocumentsFromCollectionStub.returns(true);
      const changed = sinon.spy(pendingStoreChanges, 'changed');

      await explorerService.restoreDatabaseToBlockheightState(100000);

      sinon.assert.calledOnce(changed);
      sinon.assert.callOrder(removeDocumentsFromCollectionStub.withArgs(sinon.match.object, 'zelappshashes'), changed);
    });

    it('takes height 0 as a height', async () => {
      removeDocumentsFromCollectionStub.returns(true);
      await explorerService.restoreDatabaseToBlockheightState(0);
      sinon.assert.calledWithMatch(removeDocumentsFromCollectionStub, sinon.match.object, 'zelappshashes', { height: { $gt: 0 } });
    });

    it('should remove and update db properly, no rescan parameter passed', async () => {
      removeDocumentsFromCollectionStub.returns(true);
      updateInDatabaseStub.returns(true);
      const height = 100000;

      const result = await explorerService.restoreDatabaseToBlockheightState(height);

      expect(result).to.equal(true);
      sinon.assert.calledWith(logInfoSpy, 'Rescanning Blockchain Parameters!');
      sinon.assert.calledWith(logInfoSpy, 'Rescan completed');
      sinon.assert.calledWithMatch(removeDocumentsFromCollectionStub, sinon.match.object, 'zelappshashes', { height: { $gt: height } });
    });

    it('runs its deletes and updates on the maintenance client', async () => {
      removeDocumentsFromCollectionStub.returns(true);
      updateInDatabaseStub.returns(true);

      await explorerService.restoreDatabaseToBlockheightState(100000);

      const clients = [...removeDocumentsFromCollectionStub.getCalls(), ...updateInDatabaseStub.getCalls()].map((call) => call.args[0].client);
      expect(clients).to.have.length.above(0);
      clients.forEach((client) => expect(client).to.equal(dbHelper.maintenanceConnection()));
    });

    it('should leave the app messages and the registry alone', async () => {
      removeDocumentsFromCollectionStub.returns(true);
      updateInDatabaseStub.returns(true);
      const height = 100000;

      await explorerService.restoreDatabaseToBlockheightState(height);

      sinon.assert.calledWithMatch(removeDocumentsFromCollectionStub, sinon.match.object, 'chainmessages', { height: { $gt: height } });
      const collections = removeDocumentsFromCollectionStub.getCalls().map((call) => call.args[1]);
      expect(collections).to.not.include('zelappsmessages');
      expect(collections).to.not.include('zelappsinformation');
    });
  });

  describe('endpoints whose data the address index does not hold', () => {
    afterEach(() => {
      sinon.restore();
    });

    ['getAllUtxos', 'getAllFusionCoinbase', 'getAllAddressesWithTransactions', 'getAllAddresses', 'getAddressFusionCoinbase'].forEach((endpoint) => {
      it(`${endpoint} answers that the data is unavailable`, async () => {
        const res = { json: sinon.stub() };

        await explorerService[endpoint]({ params: { address: 't1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6' }, query: {} }, res);

        sinon.assert.calledOnceWithExactly(res.json, {
          status: 'error',
          data: {
            code: undefined,
            name: 'Error',
            message: 'Data unavailable. Deprecated',
          },
        });
      });
    });
  });

  describe('getAddressTransactions tests', () => {
    let distinctDatabaseStub;
    let logErrorSpy;

    const generateResponse = () => {
      const res = { test: 'testing' };
      res.status = sinon.stub().returns(res);
      res.json = sinon.stub().returns(res);
      return res;
    };

    beforeEach(async () => {
      distinctDatabaseStub = sinon.stub(dbHelper, 'distinctDatabase');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      logErrorSpy = sinon.spy(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if no params are passed', async () => {
      const res = generateResponse();

      await explorerService.getAddressTransactions(undefined, res);

      sinon.assert.calledOnce(logErrorSpy);
      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'error',
        data: {
          code: undefined,
          name: 'TypeError',
          message: "Cannot read properties of undefined (reading 'params')",
        },
      });
    });

    it('should throw error if no address param is passed', async () => {
      const res = generateResponse();
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test: 'test',
        },
      };

      await explorerService.getAddressTransactions(req, res);

      sinon.assert.calledOnce(logErrorSpy);
      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'error',
        data: {
          code: undefined,
          name: 'Error',
          message: 'No address provided',
        },
      });
    });

    it('should return txids from the daemon, address provided in params', async () => {
      sinon.stub(daemonServiceAddressRpcs, 'getSingleAddresssTxids').returns({
        data: {
          reverse: sinon.fake(() => ['txid1', 'txid2', 'txid3']),
        },
      });
      const res = generateResponse();
      const req = {
        params: {
          address: '1Z123456ACED',
        },
        query: {
          test2: 'test2',
        },
      };
      await explorerService.getAddressTransactions(req, res);

      sinon.assert.notCalled(logErrorSpy);
      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: [{ txid: 'txid1' }, { txid: 'txid2' }, { txid: 'txid3' }] });
      sinon.assert.notCalled(distinctDatabaseStub);
    });
  });

  describe('getScannedHeight tests', () => {
    let findOneInDatabaseStub;
    let logErrorSpy;

    const generateResponse = () => {
      const res = { test: 'testing' };
      res.status = sinon.stub().returns(res);
      res.json = sinon.stub().returns(res);
      return res;
    };

    beforeEach(async () => {
      findOneInDatabaseStub = sinon.stub(dbHelper, 'findOneInDatabase');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      logErrorSpy = sinon.spy(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should pass error if nothing was found in db', async () => {
      findOneInDatabaseStub.returns(null);
      const res = generateResponse();

      await explorerService.getScannedHeight(undefined, res);

      sinon.assert.calledOnce(logErrorSpy);
      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'error',
        data: {
          code: undefined,
          name: 'Error',
          message: 'Scanning not initiated',
        },
      });
    });

    it('should return result, response passed', async () => {
      findOneInDatabaseStub.returns(10000000);
      const res = generateResponse();

      await explorerService.getScannedHeight(undefined, res);

      sinon.assert.notCalled(logErrorSpy);
      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 10000000 });
      sinon.assert.calledOnceWithMatch(findOneInDatabaseStub, sinon.match.object, 'scannedheight', { generalScannedHeight: { $gte: 0 } }, { projection: { _id: 0, generalScannedHeight: 1 } });
    });

    it('should return result, no response passed', async () => {
      findOneInDatabaseStub.returns(10000000);

      const result = await explorerService.getScannedHeight(undefined, undefined);

      sinon.assert.notCalled(logErrorSpy);
      expect(result).to.eql({ status: 'success', data: 10000000 });
      sinon.assert.calledOnceWithMatch(findOneInDatabaseStub, sinon.match.object, 'scannedheight', { generalScannedHeight: { $gte: 0 } }, { projection: { _id: 0, generalScannedHeight: 1 } });
    });
  });

  describe('getAddressBalance tests', () => {
    let findInDatabaseStub;
    let logErrorSpy;

    const generateResponse = () => {
      const res = { test: 'testing' };
      res.status = sinon.stub().returns(res);
      res.json = sinon.stub().returns(res);
      return res;
    };

    beforeEach(async () => {
      findInDatabaseStub = sinon.stub(dbHelper, 'findInDatabase');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      logErrorSpy = sinon.spy(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if no address is provided', async () => {
      const res = generateResponse();
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test: 'test',
        },
      };

      await explorerService.getAddressBalance(req, res);

      sinon.assert.calledOnce(logErrorSpy);
      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'error',
        data: {
          code: undefined,
          name: 'Error',
          message: 'No address provided',
        },
      });
    });

    it('should return the balance from the daemon, address provided in params', async () => {
      sinon.stub(daemonServiceAddressRpcs, 'getSingleAddressBalance').returns({
        data: { balance: 100000 },
      });
      const res = generateResponse();
      findInDatabaseStub.returns([{ satoshis: 1000 }, { satoshis: 2000 }]);
      const req = {
        params: {
          address: '1Z123456ACED',
        },
        query: {
          test2: 'test2',
        },
      };
      await explorerService.getAddressBalance(req, res);

      sinon.assert.notCalled(logErrorSpy);
      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 100000 });
      sinon.assert.notCalled(findInDatabaseStub);
    });
  });

  describe('initiateBlockProcessor tests', () => {
    let findInDatabaseStub;
    let isBuiltStub;
    let rebuildStub;
    let getBlockCountStub;
    let dropCollectionStub;
    let logErrorSpy;
    let logInfoSpy;

    // The explorer's collections are prepared on the maintenance client, which
    // initiateDB connects to the real mongo; a test that fakes the database keeps
    // that work on the fake too.
    const fakeDatabase = (dbFake) => {
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: dbFake });
      sinon.stub(dbHelper, 'onMaintenanceClient').callsFake((database) => database);
    };

    beforeEach(async () => {
      findInDatabaseStub = sinon.stub(dbHelper, 'findOneInDatabase');
      dropCollectionStub = sinon.stub(dbHelper, 'dropCollection');
      isBuiltStub = sinon.stub(fluxnodeAddressRecord, 'isBuilt').resolves(true);
      rebuildStub = sinon.stub(fluxnodeAddressRecord, 'rebuild').resolves();
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true } });
      getBlockCountStub = sinon.stub(daemonServiceBlockchainRpcs, 'getBlockCount');
      sinon.stub(daemonServiceUtils, 'getConfigValue').returns('5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ'); // Valid WIF private key
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      logErrorSpy = sinon.spy(log, 'error');
      logInfoSpy = sinon.spy(log, 'info');
      sinon.stub(dbHelper, 'insertManyToDatabase').returns(true);
      sinon.stub(dbHelper, 'updateOneInDatabase').returns(true);
      sinon.stub(registryManager, 'expireGlobalApplications').returns(true);
      sinon.stub(advancedWorkflows, 'checkAndRemoveApplicationInstance').returns(true);
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlock').returns({
        status: 'success',
        data: {
          tx: [
            {
              version: 3,
              txid: '12345',
              type: 'send',
              update_type: 'someType',
              ip: '192.168.1.1',
              benchmark_tier: 'stratus',
              txhash: 'hash1234',
              outidx: '1111',
              vin: [],
              vout: [{
                n: 444,
                scriptPubKey:
                {
                  addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                  asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
                },
                valueSat: 20000000,
              }],
            },
          ],
          height: 695000,
          confirmations: 1,
        },
      });
    });

    afterEach(async () => {
      await explorerService.stopBlockProcessor();
      explorerService.setZelAppSpecsMigrationDone(false);
      sinon.restore();
    });

    const { Step } = explorerService;
    const runStep = (step) => explorerService.runStep(step);
    // fluxd's height read, as fluxd answers it, and its listeners told.
    async function heightRead(blocks) {
      const asked = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: { blocks, headers: blocks } });
      await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();
      asked.restore();
    }

    it('refuses a second start while one runs, and starts again once stopped', async () => {
      // fluxd not synced: the first step only waits
      daemonServiceMiscRpcs.isDaemonSynced.returns({ data: { synced: false } });

      expect(explorerService.initiateBlockProcessor(true, true)).to.equal(true);
      expect(explorerService.initiateBlockProcessor(true, true)).to.equal(false);
      await explorerService.stopBlockProcessor();
      expect(explorerService.isBlockProcessorRunning()).to.equal(false);
      expect(explorerService.initiateBlockProcessor(true, true)).to.equal(true);

      sinon.assert.notCalled(findInDatabaseStub);
    });

    it('a refused start leaves the running processor on the step it was on', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
        sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
        sinon.stub(dbHelper, 'findInDatabase').resolves([]);
        sinon.stub(dbHelper, 'countInDatabase').resolves(1);
        findInDatabaseStub.returns({ generalScannedHeight: 1000 });
        fakeDatabase(sinon.fake.returns({
          collection: sinon.fake.returns({
            createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
            find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
          }),
        }));
        getBlockCountStub.returns({ status: 'success', data: 200000 });
        daemonServiceMiscRpcs.isDaemonSynced.returns({ data: { synced: false } });

        explorerService.initiateBlockProcessor(true, true);
        await clock.tickAsync(1);
        expect(explorerService.initiateBlockProcessor(false, false)).to.equal(false);
        daemonServiceMiscRpcs.isDaemonSynced.returns({ data: { synced: true } });
        await heightRead(200000);
        await clock.tickAsync(1);

        sinon.assert.calledWithMatch(logInfoSpy, 'Deep restoring of database...');
      } finally {
        await explorerService.stopBlockProcessor();
        clock.restore();
      }
    });

    it('a height read while a failed recovery waits leaves the wait to run out', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        getBlockCountStub.returns({ status: 'error', data: { message: 'message' } });
        explorerService.setZelAppSpecsMigrationDone(true);
        sinon.stub(dbHelper, 'countInDatabase').resolves(1);
        findInDatabaseStub.returns({ generalScannedHeight: 1000 });
        const restores = sinon.stub(dbHelper, 'removeDocumentsFromCollection').rejects(new Error('restore failed'));

        explorerService.initiateBlockProcessor(false, false);
        for (let tick = 0; tick < 50 && !restores.called; tick += 1) {
          // eslint-disable-next-line no-await-in-loop
          await clock.tickAsync(1);
        }
        sinon.assert.calledOnce(restores);

        for (let block = 1; block <= 20; block += 1) {
          // eslint-disable-next-line no-await-in-loop
          await heightRead(1000 + block);
          // eslint-disable-next-line no-await-in-loop
          await clock.tickAsync(30000);
        }
        sinon.assert.calledOnce(restores);

        await clock.tickAsync(config.fluxapps.explorerRecoveryRetryMs - 20 * 30000);
        sinon.assert.calledTwice(restores);
      } finally {
        await explorerService.stopBlockProcessor();
        clock.restore();
      }
    });

    it('a height read wakes the explorer waiting at the tip, which looks for nothing between reads', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        getBlockCountStub.returns({ status: 'success', data: 1000 });
        explorerService.setZelAppSpecsMigrationDone(true);
        sinon.stub(dbHelper, 'countInDatabase').resolves(1);
        sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
        findInDatabaseStub.returns({ generalScannedHeight: 1000 });
        daemonServiceMiscRpcs.isDaemonSynced.returns({ data: { synced: true, height: 1000 } });

        explorerService.initiateBlockProcessor(false, false);
        await clock.tickAsync(1000);
        const looks = daemonServiceMiscRpcs.isDaemonSynced.callCount;
        await clock.tickAsync(60 * 60 * 1000);
        expect(daemonServiceMiscRpcs.isDaemonSynced.callCount, 'the explorer looked for a block by itself').to.equal(looks);

        await heightRead(1000);
        await clock.tickAsync(1);
        expect(daemonServiceMiscRpcs.isDaemonSynced.callCount).to.equal(looks + 1);
      } finally {
        await explorerService.stopBlockProcessor();
        clock.restore();
      }
    });

    it('should throw and log error if getBlockCount does not return success', async () => {
      explorerService.setZelAppSpecsMigrationDone(true);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      getBlockCountStub.returns({
        status: 'error',
        data: {
          message: 'message',
        },
      });

      const step = await runStep(Step.init(false, false));

      sinon.assert.calledOnce(logErrorSpy);
      sinon.assert.calledWithMatch(findInDatabaseStub, sinon.match.object, 'scannedheight', { generalScannedHeight: { $gte: 0 } }, { projection: { _id: 0, generalScannedHeight: 1 } });
      expect(step).to.deep.equal({ next: Step.recover(true, true), waitMs: 0 });
    });

    it('should run the block processor, all params false', async () => {
      findInDatabaseStub.returns({ generalScannedHeight: 0 });
      dropCollectionStub.resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      const createIndexFake = sinon.fake.resolves(true);
      const collectionFake = sinon.fake.returns({
        createIndex: createIndexFake, updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
        find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
      });
      const dbFake = sinon.fake.returns({ collection: collectionFake });
      fakeDatabase(dbFake);
      getBlockCountStub.returns({
        status: 'success',
        data: 2000000,
      });
      sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: [] });
      sinon.stub(daemonServiceUtils, 'executeBatchCall').resolves({ status: 'success', data: [] });

      const step = await runStep(Step.init(false, false));

      sinon.assert.notCalled(logErrorSpy);
      sinon.assert.calledWithMatch(logInfoSpy, 'Bootstrap: Using address-index fast path');
      sinon.assert.calledWithMatch(logInfoSpy, 'Bootstrap complete');
      sinon.assert.calledWithMatch(logInfoSpy, 'Preparation done');
      sinon.assert.called(createIndexFake);
      sinon.assert.calledWithMatch(dbHelper.updateOneInDatabase, sinon.match.object, 'scannedheight', sinon.match.object, { $set: { generalScannedHeight: 2000000 - fluxnodeAddressRecord.RECORD_BLOCKS } });
      expect(step).to.deep.equal({ next: Step.block(2000000 - fluxnodeAddressRecord.RECORD_BLOCKS + 1), waitMs: 0 });
      sinon.assert.notCalled(rebuildStub);
    });

    it('bootstraps from the block after its scanned height when it is further behind than the record\'s blocks, and starts the record again', async () => {
      findInDatabaseStub.returns({ generalScannedHeight: 1000000 });
      dropCollectionStub.resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      const collectionFake = sinon.fake.returns({
        createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
        find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
      });
      fakeDatabase(sinon.fake.returns({ collection: collectionFake }));
      getBlockCountStub.returns({ status: 'success', data: 2000000 });
      const executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: [] });
      sinon.stub(daemonServiceUtils, 'executeBatchCall').resolves({ status: 'success', data: [] });
      const dropStub = sinon.stub(fluxnodeAddressRecord, 'clear').resolves();

      const step = await runStep(Step.init(false, false));

      const bootstrapHeight = 2000000 - fluxnodeAddressRecord.RECORD_BLOCKS;
      const asked = executeCallStub.getCalls().filter((call) => call.args[0] === 'getaddressdeltas').map((call) => call.args[1][0]);
      expect(asked.length, 'the address index was not asked').to.be.greaterThan(0);
      asked.forEach(({ start, end }) => expect([start, end]).to.deep.equal([1000001, bootstrapHeight]));
      sinon.assert.calledOnce(dropStub);
      expect(step).to.deep.equal({ next: Step.block(bootstrapHeight + 1), waitMs: 0 });
    });

    it('scans block by block an explorer within the record\'s blocks of the tip', async () => {
      const scanned = 2000000 - fluxnodeAddressRecord.RECORD_BLOCKS;
      findInDatabaseStub.returns({ generalScannedHeight: scanned });
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      fakeDatabase(sinon.fake.returns({
        collection: sinon.fake.returns({
          createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
          find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
        }),
      }));
      getBlockCountStub.returns({ status: 'success', data: 2000000 });
      const executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: [] });

      const step = await runStep(Step.init(false, false));

      sinon.assert.neverCalledWith(executeCallStub, 'getaddressdeltas');
      expect(step.next).to.deep.equal(Step.block(scanned + 1));
    });

    it('scans from epochstart a chain too short to bootstrap below the record\'s blocks', async () => {
      findInDatabaseStub.returns({ generalScannedHeight: 0 });
      dropCollectionStub.resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      const collectionFake = sinon.fake.returns({
        createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
        find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
      });
      fakeDatabase(sinon.fake.returns({ collection: collectionFake }));
      getBlockCountStub.returns({ status: 'success', data: config.fluxapps.epochstart + fluxnodeAddressRecord.RECORD_BLOCKS - 1 });
      const executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: [] });

      const step = await runStep(Step.init(false, false));

      sinon.assert.notCalled(executeCallStub);
      expect(step.next).to.deep.equal(Step.block(config.fluxapps.epochstart));
    });

    // What waits for the explorer (the app database's readiness) learns it is at the tip
    // from blocksProcessed, so an explorer that starts there says so without a new block.
    it('says once that it is at the tip when it starts there with no block to process', async () => {
      findInDatabaseStub.returns({ generalScannedHeight: 200000 });
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      fakeDatabase(sinon.fake.returns({
        collection: sinon.fake.returns({
          createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
          find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
        }),
      }));
      getBlockCountStub.returns({ status: 'success', data: 200000 });
      daemonServiceMiscRpcs.isDaemonSynced.returns({ data: { synced: true, height: 200000 } });
      const processed = sinon.spy();
      explorerService.getBlockEmitter().on('blocksProcessed', processed);
      try {
        const started = await runStep(Step.init(false, false));
        expect(started.next).to.deep.equal(Step.poll());
        sinon.assert.notCalled(processed);

        const polled = await runStep(Step.poll());
        await runStep(Step.poll());

        expect(polled.next).to.deep.equal(Step.poll());
        sinon.assert.calledOnceWithExactly(processed, 200000);
      } finally {
        explorerService.getBlockEmitter().off('blocksProcessed', processed);
      }
    });

    describe('the fluxnode address record', () => {
      const atHeight = (scanned) => {
        findInDatabaseStub.returns({ generalScannedHeight: scanned });
        sinon.stub(dbHelper, 'findInDatabase').resolves([]);
        sinon.stub(dbHelper, 'countInDatabase').resolves(1);
        const collectionFake = sinon.fake.returns({
          createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
          find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
        });
        fakeDatabase(sinon.fake.returns({ collection: collectionFake }));
        getBlockCountStub.returns({ status: 'success', data: 200000 });
      };

      it('is built from the blocks up to the scanned height when it holds nothing and the explorer is near the tip', async () => {
        atHeight(199500);
        isBuiltStub.resolves(false);

        await runStep(Step.init(false, false));

        sinon.assert.calledOnceWithMatch(rebuildStub, 199500, sinon.match.func);
      });

      it('is emptied, and left to the catch-up, when the explorer is further behind than the blocks it holds', async () => {
        atHeight(199000);
        isBuiltStub.resolves(false);
        const clearStub = sinon.stub(fluxnodeAddressRecord, 'clear').resolves();

        await runStep(Step.init(false, false));

        sinon.assert.notCalled(rebuildStub);
        sinon.assert.calledOnce(clearStub);
      });

      it('is not emptied when the explorer is near the tip, where it is built', async () => {
        atHeight(199500);
        isBuiltStub.resolves(false);
        const clearStub = sinon.stub(fluxnodeAddressRecord, 'clear').resolves();

        await runStep(Step.init(false, false));

        sinon.assert.notCalled(clearStub);
        sinon.assert.calledOnce(rebuildStub);
      });

      it('is not built again once it holds the blocks', async () => {
        atHeight(199500);

        await runStep(Step.init(false, false));

        sinon.assert.notCalled(rebuildStub);
      });

      it('is read as holding every block up to the scanned height once it holds the blocks', async () => {
        const resumeAtStub = sinon.stub(fluxnodeAddressRecord, 'resumeAt');
        atHeight(199500);

        await runStep(Step.init(false, false));

        sinon.assert.calledOnceWithExactly(resumeAtStub, 199500);
      });

      it('is left to the blocks the explorer processes when it cannot be built, and the explorer carries on from the scanned height', async () => {
        atHeight(1999500);
        getBlockCountStub.returns({ status: 'success', data: 2000000 });
        isBuiltStub.resolves(false);
        rebuildStub.rejects(new Error('daemon gone'));

        const step = await runStep(Step.init(false, false));

        sinon.assert.calledWithMatch(logErrorSpy, 'The fluxnode address record was not built: daemon gone');
        expect(step.next).to.deep.equal(Step.block(1999501));
      });

      it('is built from blocks asked for again while fluxd refuses them, up to five times', async () => {
        atHeight(199500);
        isBuiltStub.resolves(false);
        const delayStub = sinon.stub(serviceHelper, 'delay').resolves();

        await runStep(Step.init(false, false));
        const fetchBlock = rebuildStub.firstCall.args[1];
        const getBlockStub = daemonServiceBlockchainRpcs.getBlock;
        const asked = () => getBlockStub.getCalls().filter((call) => call.args[0].params.hashheight === 199000).length;
        let refusals = 2;
        getBlockStub.callsFake((req) => {
          if (req.params.hashheight !== 199000) return { status: 'success', data: { height: req.params.hashheight, confirmations: 1, tx: [] } };
          if (refusals > 0) {
            refusals -= 1;
            return { status: 'error', data: { message: 'Work queue depth exceeded' } };
          }
          return { status: 'success', data: { height: 199000, confirmations: 501, tx: [] } };
        });

        expect((await fetchBlock(199000)).height).to.equal(199000);
        expect(asked()).to.equal(3);
        sinon.assert.calledWith(delayStub, 2000);

        refusals = Infinity;
        await expect(fetchBlock(199000)).to.be.rejected;
        expect(asked()).to.equal(3 + 5);
      });

      it('is not read as holding any block while it holds nothing', async () => {
        const resumeAtStub = sinon.stub(fluxnodeAddressRecord, 'resumeAt');
        atHeight(199000);
        isBuiltStub.resolves(false);

        await runStep(Step.init(false, false));

        sinon.assert.notCalled(resumeAtStub);
      });
    });

    it('starts the bootstrap again, never a scan from epochstart, when the bootstrap fails', async () => {
      findInDatabaseStub.returns({ generalScannedHeight: 0 });
      dropCollectionStub.resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      const collectionFake = sinon.fake.returns({
        createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
        find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
      });
      fakeDatabase(sinon.fake.returns({ collection: collectionFake }));
      getBlockCountStub.returns({ status: 'success', data: 2000000 });
      const executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'error', data: { message: 'RPC unavailable' } });
      // the retries between calls pass at once
      sinon.stub(serviceHelper, 'delay').resolves();

      const failed = await runStep(Step.init(false, false));
      expect(failed).to.deep.equal({ next: Step.recover(true, true), waitMs: 0 });
      const recovery = await runStep(failed.next);
      expect(recovery).to.deep.equal({ next: Step.init(false, false), waitMs: 60000 });
      const again = await runStep(recovery.next);
      expect(again.next).to.deep.equal(Step.recover(true, true));

      // Five asks of the address index per bootstrap, and two bootstraps.
      sinon.assert.callCount(executeCallStub.withArgs('getaddressdeltas'), 10);
      sinon.assert.calledWithMatch(logInfoSpy, 'Explorer has scanned nothing, bootstrapping again in 60s');
      sinon.assert.notCalled(daemonServiceBlockchainRpcs.getBlock);
    });

    describe('a bootstrap that fails on an explorer that has scanned blocks', () => {
      const SCANNED = 1000000;
      const TIP = 2000000;
      let clock;
      let executeCallStub;
      let getBlockHashStub;
      let published;

      const scannedAt = (height) => findInDatabaseStub.returns({ generalScannedHeight: height });
      const fluxdAnswers = (answers) => executeCallStub.resolves(answers
        ? { status: 'success', data: [] }
        : { status: 'error', data: { message: 'RPC unavailable' } });
      const bootstrap = () => runStep(Step.init(false, false));
      const block = (height) => {
        daemonServiceBlockchainRpcs.getBlock.returns({
          status: 'success', data: { tx: [], height, hash: `h${height}`, previousblockhash: `h${height - 1}`, confirmations: TIP - height + 1, time: 1700000000 },
        });
        return runStep(Step.block(height));
      };
      const retries = () => published.withArgs('explorer:bootstrapFailed').args.map(([, { retryMs }]) => retryMs);

      beforeEach(() => {
        clock = sinon.useFakeTimers({ toFake: ['performance'] });
        sinon.stub(dbHelper, 'findInDatabase').resolves([]);
        sinon.stub(dbHelper, 'countInDatabase').resolves(1);
        sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
        sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
        sinon.stub(fluxnodeAddressRecord, 'clear').resolves();
        sinon.stub(fluxnodeAddressRecord, 'resumeAt');
        sinon.stub(fluxnodeAddressRecord, 'recordBlock').resolves();
        sinon.stub(serviceHelper, 'delay').resolves();
        published = sinon.spy(fluxEventBus, 'publish');
        fakeDatabase(sinon.fake.returns({
          collection: sinon.fake.returns({
            createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
            find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
          }),
        }));
        getBlockCountStub.returns({ status: 'success', data: TIP });
        executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall');
        sinon.stub(daemonServiceUtils, 'executeBatchCall').resolves({ status: 'success', data: [] });
        getBlockHashStub = sinon.stub(daemonServiceBlockchainRpcs, 'getBlockHash').callsFake(async ({ params }) => ({ status: 'success', data: `h${params.index}` }));
        fluxdAnswers(false);
        scannedAt(SCANNED);
      });

      afterEach(() => clock.restore());

      it('reads on at once from the block after its scanned height, restoring nothing', async () => {
        expect(await bootstrap()).to.deep.equal({ next: Step.block(SCANNED + 1), waitMs: 0 });

        sinon.assert.notCalled(dbHelper.removeDocumentsFromCollection);
        sinon.assert.neverCalledWithMatch(dbHelper.updateOneInDatabase, sinon.match.object, 'scannedheight');
        sinon.assert.calledWithMatch(published, 'explorer:bootstrapFailed', { scannedHeight: SCANNED, retryMs: 30000 });
      });

      it('is tried again at the first block that stores the scanned height once its wait is over', async () => {
        await bootstrap();

        clock.tick(29999);
        expect((await block(SCANNED + 500)).next, 'before its wait is over').to.deep.equal(Step.block(SCANNED + 501));
        clock.tick(1);
        expect((await block(SCANNED + 501)).next, 'at a block that stores no height').to.deep.equal(Step.block(SCANNED + 502));
        expect(await block(SCANNED + 1000)).to.deep.equal({ next: Step.init(false, false), waitMs: 0 });
      });

      it('goes on from the height the explorer has read to', async () => {
        await bootstrap();
        scannedAt(SCANNED + 1000);
        fluxdAnswers(true);
        executeCallStub.resetHistory();

        const step = await bootstrap();

        const bootstrapHeight = TIP - fluxnodeAddressRecord.RECORD_BLOCKS;
        const asked = executeCallStub.args.filter(([rpc]) => rpc === 'getaddressdeltas').map(([, [{ start, end }]]) => [start, end]);
        expect(asked.length, 'the address index was not asked').to.be.greaterThan(0);
        asked.forEach((range) => expect(range).to.deep.equal([SCANNED + 1001, bootstrapHeight]));
        expect(step).to.deep.equal({ next: Step.block(bootstrapHeight + 1), waitMs: 0 });
        clock.tick(60 * 60 * 1000);
        expect((await block(TIP - 500)).next, 'tried again after it succeeded').to.deep.equal(Step.block(TIP - 499));
      });

      it('waits twice as long after each failure, up to its limit', async () => {
        for (let failure = 0; failure < 8; failure += 1) {
          // eslint-disable-next-line no-await-in-loop
          await bootstrap();
        }

        expect(retries()).to.deep.equal([30000, 60000, 120000, 240000, 480000, 960000, 1800000, 1800000]);
      });

      it('starts again from its first wait once a bootstrap has succeeded', async () => {
        await bootstrap();
        await bootstrap();
        fluxdAnswers(true);
        await bootstrap();
        fluxdAnswers(false);
        await bootstrap();

        expect(retries()).to.deep.equal([30000, 60000, 30000]);
      });

      describe('and the last block it processed', () => {
        const scannedBlock = (hash) => findInDatabaseStub.returns({ generalScannedHeight: SCANNED, generalScannedHash: hash });
        const asksOfTheIndex = () => executeCallStub.args.filter(([rpc]) => rpc === 'getaddressdeltas').length;

        beforeEach(() => fluxdAnswers(true));

        it('is on the chain: it catches up, restoring nothing', async () => {
          scannedBlock(`h${SCANNED}`);

          const step = await bootstrap();

          expect(step.next).to.deep.equal(Step.block(TIP - fluxnodeAddressRecord.RECORD_BLOCKS + 1));
          sinon.assert.neverCalledWithMatch(published, 'explorer:reorganised');
        });

        it('was replaced: it restores to the fork before it asks the index for anything', async () => {
          scannedBlock('stale');
          sinon.stub(fluxnodeAddressRecord, 'restoreToHeight').resolves();
          sinon.stub(daemonServiceBlockchainRpcs, 'getBlockHeader').resolves({ status: 'success', data: { previousblockhash: `h${SCANNED - 1}` } });

          expect(await bootstrap()).to.deep.equal({ next: Step.init(false, false), waitMs: 0 });

          sinon.assert.calledWithMatch(published, 'explorer:reorganised', { parentHeight: SCANNED, restoredTo: SCANNED - 1, forkFound: true });
          expect(asksOfTheIndex()).to.equal(0);
          sinon.assert.notCalled(fluxnodeAddressRecord.clear);
        });

        it('cannot be asked about: it reads on block by block and tries again later', async () => {
          scannedBlock('stale');
          getBlockHashStub.resolves({ status: 'error', data: { message: 'RPC unavailable' } });

          expect(await bootstrap()).to.deep.equal({ next: Step.block(SCANNED + 1), waitMs: 0 });

          expect(asksOfTheIndex()).to.equal(0);
          expect(retries()).to.deep.equal([30000]);
        });
      });

      it('is not tried again by an explorer that has read to within the record\'s blocks of the tip', async () => {
        await bootstrap();
        clock.tick(30000);
        scannedAt(TIP - 500);
        executeCallStub.resetHistory();

        expect((await bootstrap()).next).to.deep.equal(Step.block(TIP - 499));
        sinon.assert.neverCalledWith(executeCallStub, 'getaddressdeltas');
        clock.tick(60 * 60 * 1000);
        expect((await block(TIP - 500)).next).to.deep.equal(Step.block(TIP - 499));
      });
    });

    describe('the recovery when fluxd fails', () => {
      let restoreToHeightStub;

      const scannedHeightWrites = () => dbHelper.updateOneInDatabase.args
        .filter(([, , , update]) => update?.$set?.generalScannedHeight !== undefined)
        .map(([, , , update]) => update.$set.generalScannedHeight);

      beforeEach(() => {
        sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
        sinon.stub(dbHelper, 'findInDatabase').resolves([]);
        sinon.stub(dbHelper, 'countInDatabase').resolves(1);
        restoreToHeightStub = sinon.stub(fluxnodeAddressRecord, 'restoreToHeight').resolves();
        sinon.stub(fluxnodeAddressRecord, 'resumeAt');
        const collectionFake = sinon.fake.returns({
          createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
          find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
        });
        fakeDatabase(sinon.fake.returns({ collection: collectionFake }));
      });

      it('restores the 100 blocks below the scanned height, records it, and resumes at the block after it', async () => {
        findInDatabaseStub.returns({ generalScannedHeight: 1000000 });
        getBlockCountStub.returns({ status: 'error', data: { message: 'fluxd is down' } });

        const failed = await runStep(Step.init(false, false));
        expect(failed.next).to.deep.equal(Step.recover(true, true));
        const recovery = await runStep(failed.next);

        sinon.assert.calledOnceWithMatch(restoreToHeightStub, 999900);
        expect(scannedHeightWrites(), 'the scanned height written').to.deep.equal([999900]);
        expect(recovery).to.deep.equal({ next: Step.block(999901), waitMs: 0 });
      });

      it('restores to the scanned height when a block fails, and asks for that block again', async () => {
        findInDatabaseStub.returns({ generalScannedHeight: 1000000 });
        getBlockCountStub.returns({ status: 'success', data: 1000010 });
        daemonServiceBlockchainRpcs.getBlock.returns({ status: 'error', data: { message: 'fluxd refused the call' } });

        const init = await runStep(Step.init(false, false));
        expect(init.next).to.deep.equal(Step.block(1000001));
        const failed = await runStep(init.next);
        expect(failed.next).to.deep.equal(Step.recover(true, false));
        const recovery = await runStep(failed.next);

        sinon.assert.calledOnceWithMatch(restoreToHeightStub, 1000000);
        expect(scannedHeightWrites(), 'the scanned height written').to.deep.equal([]);
        expect(recovery.next).to.deep.equal(Step.block(1000001));
      });

      // An explorer on a chain too short to bootstrap scans from epochstart, and
      // fluxd fails within its first 100 blocks.
      it('resumes at epochstart when the restore goes below it', async () => {
        const { epochstart } = config.fluxapps;
        findInDatabaseStub.returns({ generalScannedHeight: epochstart + 50 });
        getBlockCountStub.returns({ status: 'error', data: { message: 'fluxd is down' } });

        const failed = await runStep(Step.init(false, false));
        const recovery = await runStep(failed.next);

        sinon.assert.calledOnceWithMatch(restoreToHeightStub, epochstart - 50);
        expect(recovery.next).to.deep.equal(Step.block(epochstart));
      });
    });

    it('should run the block processor, restoreDatabase set to true, height > 0', async () => {
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
      sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      findInDatabaseStub.returns({ generalScannedHeight: 1000 });
      dropCollectionStub.resolves(true);
      const createIndexFake = sinon.fake.resolves(true);
      const collectionFake = sinon.fake.returns({
        createIndex: createIndexFake, updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
        find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
      });
      const dbFake = sinon.fake.returns({ collection: collectionFake });
      fakeDatabase(dbFake);
      getBlockCountStub.returns({
        status: 'success',
        data: 200000,
      });
      const init = await runStep(Step.init(true, false));
      await runStep(init.next);

      sinon.assert.notCalled(logErrorSpy);
      sinon.assert.calledWithMatch(logInfoSpy, 'Processing Explorer Block Height: 695000');
      sinon.assert.calledWithMatch(logInfoSpy, 'Restoring database...');
      sinon.assert.calledWithMatch(logInfoSpy, 'Rescan completed');
      sinon.assert.calledWithMatch(logInfoSpy, 'Rescan completed');
      sinon.assert.calledWithMatch(logInfoSpy, 'Database restored OK');
    });

    it('should run the block processor, deepRestore, restoreDatabase set to true, height > 0', async () => {
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
      sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      findInDatabaseStub.returns({ generalScannedHeight: 1000 });
      dropCollectionStub.resolves(true);
      const createIndexFake = sinon.fake.resolves(true);
      const collectionFake = sinon.fake.returns({
        createIndex: createIndexFake, updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
        find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
      });
      const dbFake = sinon.fake.returns({ collection: collectionFake });
      fakeDatabase(dbFake);
      getBlockCountStub.returns({
        status: 'success',
        data: 200000,
      });
      const init = await runStep(Step.init(true, true));
      await runStep(init.next);

      sinon.assert.notCalled(logErrorSpy);
      sinon.assert.calledWithMatch(logInfoSpy, 'Processing Explorer Block Height: 695000');
      sinon.assert.calledWithMatch(logInfoSpy, 'Deep restoring of database...');
      sinon.assert.calledWithMatch(logInfoSpy, 'Rescan completed');
      sinon.assert.calledWithMatch(logInfoSpy, 'Rescan completed');
      sinon.assert.calledWithMatch(logInfoSpy, 'Database restored OK');
    });

    it('should run the block processor from height 0 dropping chain data, never the app messages or locations', async () => {
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
      sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      findInDatabaseStub.returns({ generalScannedHeight: 0 });
      dropCollectionStub.resolves(true);
      const createIndexFake = sinon.fake.resolves(true);
      const collectionFake = sinon.fake.returns({
        createIndex: createIndexFake, updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]), deleteMany: sinon.fake.resolves({ deletedCount: 0 }),
        find: sinon.fake.returns({ toArray: sinon.fake.resolves([]) }),
      });
      const dbFake = sinon.fake.returns({ collection: collectionFake });
      fakeDatabase(dbFake);
      getBlockCountStub.returns({
        status: 'success',
        data: 2000000,
      });
      sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: [] });
      sinon.stub(daemonServiceUtils, 'executeBatchCall').resolves({ status: 'success', data: [] });
      await runStep(Step.init(false, false));

      sinon.assert.notCalled(logErrorSpy);
      sinon.assert.calledWithMatch(logInfoSpy, 'Bootstrap: Using address-index fast path');
      sinon.assert.calledWithMatch(logInfoSpy, 'Preparation done');
      const dropped = dropCollectionStub.getCalls().map((call) => call.args[1]);
      expect(dropped).to.not.include('zelappslocation');
      expect(dropped).to.not.include('zelappsmessages');
      expect(dropped).to.not.include('zelappsinformation');
      sinon.assert.calledWithMatch(dropCollectionStub, sinon.match.object, 'zelappshashes');
    });
  });

  describe('the explorer\'s collections', () => {
    const { appsHashes } = config.database.daemon.collections;
    let hashes;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      hashes = dbHelper.databaseConnection().db(config.database.daemon.database).collection(appsHashes);
      await hashes.drop().catch(() => {});
    });

    afterEach(async () => {
      sinon.restore();
      await hashes.drop().catch(() => {});
    });

    it('keeps, of each hash\'s payment records, the earliest whose transaction is on the chain', async () => {
      await hashes.insertMany([
        { hash: 'paid', txid: 'stale', height: 200, notOnChain: true },
        { hash: 'paid', txid: 'later', height: 400, txIndex: 1 },
        { hash: 'paid', txid: 'first', height: 300, txIndex: 5 },
        { hash: 'paid', txid: 'sameblock', height: 300, txIndex: 7 },
        { hash: 'single', txid: 'only', height: 500 },
      ]);

      const removed = await explorerService.keepEarliestPayment(hashes);

      expect(removed).to.equal(3);
      expect((await hashes.find({}, { projection: { _id: 0, txid: 1 } }).sort({ txid: 1 }).toArray()).map((r) => r.txid)).to.deep.equal(['first', 'only']);
    });

    it('keeps every duplicate when the stored message cannot be moved, so the next index build recovers them again', async () => {
      await hashes.insertMany([
        { hash: 'paid', txid: 'first', height: 300 },
        { hash: 'paid', txid: 'later', height: 400 },
      ]);
      sinon.stub(messageVerifier, 'moveStoredMessagesToPayments').rejects(new Error('connection timed out'));

      await expect(explorerService.keepEarliestPayment(hashes)).to.be.rejectedWith('connection timed out');

      expect(await hashes.countDocuments({ hash: 'paid' })).to.equal(2);
    });

    it('moves the stored message of each hash it kept the earliest payment of onto that payment, then removes the rest', async () => {
      // The grouping and its order are the aggregate's; what is done with the groups is this.
      const collection = {
        aggregate: sinon.stub().returns({
          toArray: sinon.stub().resolves([{
            _id: 'paid',
            rows: [
              { id: 'id-first', txid: 'first', height: 300, value: 5 },
              { id: 'id-later', txid: 'later', height: 400, value: 7 },
            ],
          }]),
        }),
        deleteMany: sinon.stub().resolves({ deletedCount: 1 }),
      };
      const move = sinon.stub(messageVerifier, 'moveStoredMessagesToPayments').resolves();

      const removed = await explorerService.keepEarliestPayment(collection);

      expect(removed).to.equal(1);
      sinon.assert.calledOnceWithExactly(move, [{
        hash: 'paid', txid: 'first', height: 300, value: 5,
      }]);
      sinon.assert.calledOnceWithExactly(collection.deleteMany, { _id: { $in: ['id-later'] } });
      sinon.assert.callOrder(move, collection.deleteMany);
    });

    it('moves and removes nothing when no hash has more than one payment record', async () => {
      const collection = {
        aggregate: sinon.stub().returns({ toArray: sinon.stub().resolves([]) }),
        deleteMany: sinon.stub().resolves({ deletedCount: 0 }),
      };
      const move = sinon.stub(messageVerifier, 'moveStoredMessagesToPayments').resolves();

      expect(await explorerService.keepEarliestPayment(collection)).to.equal(0);
      sinon.assert.notCalled(move);
      sinon.assert.notCalled(collection.deleteMany);
    });

    it('asserts every index on the maintenance client', async () => {
      const ensureIndexes = sinon.stub(dbHelper, 'ensureIndexes').resolves();

      await explorerService.prepareCollections();

      expect(dbHelper.maintenanceConnection(), 'no maintenance client, so this proves nothing').to.not.equal(null);
      expect(ensureIndexes.callCount).to.equal(3);
      ensureIndexes.getCalls().forEach((call) => expect(call.args[0].client).to.equal(dbHelper.maintenanceConnection()));
    });

    it('builds the unique hash index on the payment records, recovering duplicates by keeping the earliest payment', async () => {
      const ensureIndexes = sinon.stub(dbHelper, 'ensureIndexes').resolves();

      await explorerService.prepareCollections();

      const call = ensureIndexes.getCalls().find((c) => c.args[0].collectionName === appsHashes);
      const unique = call.args[1].find((spec) => spec.name === 'query for getting app hash');
      expect(unique).to.include({ unique: true, recover: explorerService.keepEarliestPayment });
      expect(unique.key).to.deep.equal({ hash: 1 });
    });

    it('indexes the payment records by position, which the boot backfill reads the ones without through', async () => {
      const ensureIndexes = sinon.stub(dbHelper, 'ensureIndexes').resolves();

      await explorerService.prepareCollections();

      const call = ensureIndexes.getCalls().find((c) => c.args[0].collectionName === appsHashes);
      expect(call.args[1].map((spec) => spec.key)).to.deep.include({ txIndex: 1 });
    });

    it('starts no scan from zero until its collections hold their indexes', async () => {
      sinon.stub(dbHelper, 'findOneInDatabase').resolves({ generalScannedHeight: 0 });
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true } });
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlockCount').returns({ status: 'success', data: 200000 });
      const scan = sinon.stub(daemonServiceBlockchainRpcs, 'getBlock').resolves({ status: 'error', data: {} });
      sinon.stub(dbHelper, 'ensureIndexes').rejects(new MongoNetworkTimeoutError('timed out'));
      explorerService.setZelAppSpecsMigrationDone(true);
      try {
        const step = await explorerService.runStep(explorerService.Step.init(false, false));

        expect(step.next).to.deep.equal(explorerService.Step.recover(true, true));
        sinon.assert.notCalled(scan);
      } finally {
        explorerService.setZelAppSpecsMigrationDone(false);
      }
    });
  });

  describe('getAddressUtxos tests', () => {
    let findInDatabaseStub;
    let logErrorSpy;

    const generateResponse = () => {
      const res = { test: 'testing' };
      res.status = sinon.stub().returns(res);
      res.json = sinon.stub().returns(res);
      return res;
    };

    beforeEach(async () => {
      findInDatabaseStub = sinon.stub(dbHelper, 'findInDatabase');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      logErrorSpy = sinon.spy(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if no address param is passed', async () => {
      const res = generateResponse();
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test1: 'test1',
        },
      };

      await explorerService.getAddressUtxos(req, res);

      sinon.assert.calledOnce(logErrorSpy);
      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'error',
        data: {
          code: undefined,
          name: 'Error',
          message: 'No address provided',
        },
      });
    });

    it('should return utxos from the daemon', async () => {
      const res = generateResponse();
      findInDatabaseStub.returns(['tx1', 'tx2']);
      const req = {
        params: {
          address: '1Z123123123123123AAAACCC',
        },
        query: {
          test1: 'test1',
        },
      };
      sinon.stub(daemonServiceAddressRpcs, 'getSingleAddressUtxos').returns({
        data: [
          {
            address: '1ZADD',
            txid: 1,
            outputIndex: 11,
            height: 10000,
            satoshis: 123456,
            script: '1231244aaasdff',
          },
        ],
      });
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { height: 10000 } });

      await explorerService.getAddressUtxos(req, res);

      sinon.assert.notCalled(logErrorSpy);
      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: [
          {
            address: '1ZADD',
            txid: 1,
            vout: 11,
            height: 10000,
            satoshis: 123456,
            scriptPubKey: '1231244aaasdff',
            confirmations: 0,
          },
        ],
      });
      sinon.assert.notCalled(findInDatabaseStub);
    });
  });

  describe('getPriceSpecForHeight tests', () => {
    it('should return correct price spec via binary search', () => {
      const specs = [
        { height: -1, minPrice: 1 },
        { height: 983000, minPrice: 0.1 },
        { height: 1004000, minPrice: 0.01 },
      ];
      expect(explorerService.getPriceSpecForHeight(specs, 500000).minPrice).to.equal(1);
      expect(explorerService.getPriceSpecForHeight(specs, 983001).minPrice).to.equal(0.1);
      expect(explorerService.getPriceSpecForHeight(specs, 2000000).minPrice).to.equal(0.01);
    });
  });

  describe('processBootstrapTx tests', () => {
    const config = require('config');

    function makeTx(overrides = {}) {
      return {
        txid: 'abc123',
        version: 1,
        height: 700000,
        vin: [{ address: 't1SenderAddr' }],
        vout: [{
          valueSat: 500000000,
          scriptPubKey: {
            addresses: [config.fluxapps.address],
            asm: 'OP_RETURN 6162636465666768696a6b6c6d6e6f707172737475767778797a303132333435363738394142434445464748494a4b4c4d4e4f505152535455565758595a3031',
          },
        }],
        ...overrides,
      };
    }

    it('should extract valid app hash', () => {
      const priceSpecs = [{ height: -1, minPrice: 0.01 }];
      const seenHashes = new Set();
      const hashBatch = [];
      explorerService.processBootstrapTx(makeTx(), priceSpecs, seenHashes, hashBatch);
      expect(hashBatch).to.have.length(1);
      expect(hashBatch[0].txid).to.equal('abc123');
      expect(hashBatch[0].hash).to.have.length(64);
      expect(hashBatch[0].message).to.equal(false);
    });

    it('should skip tx with version >= 5', () => {
      const hashBatch = [];
      explorerService.processBootstrapTx(makeTx({ version: 5 }), [{ height: -1, minPrice: 0.01 }], new Set(), hashBatch);
      expect(hashBatch).to.have.length(0);
    });

    it('should skip tx below minPrice', () => {
      const hashBatch = [];
      explorerService.processBootstrapTx(
        makeTx({
          vout: [{
            valueSat: 100,
            scriptPubKey: {
              addresses: [config.fluxapps.address],
              asm: 'OP_RETURN 6162636465666768696a6b6c6d6e6f707172737475767778797a303132333435363738394142434445464748494a4b4c4d4e4f505152535455565758595a3031',
            },
          }],
        }),
        [{ height: -1, minPrice: 1 }],
        new Set(),
        hashBatch,
      );
      expect(hashBatch).to.have.length(0);
    });

    it('should deduplicate by hash', () => {
      const priceSpecs = [{ height: -1, minPrice: 0.01 }];
      const seenHashes = new Set();
      const hashBatch = [];
      explorerService.processBootstrapTx(makeTx(), priceSpecs, seenHashes, hashBatch);
      explorerService.processBootstrapTx(makeTx({ txid: 'def456' }), priceSpecs, seenHashes, hashBatch);
      expect(hashBatch).to.have.length(1);
    });

    it('should not collect soft forks (handled by bootstrapSoftForks pre-pass)', () => {
      const hashBatch = [];
      const tx = makeTx({
        vin: [{ address: config.fluxapps.addressMultisig }],
        vout: [{
          valueSat: 0,
          scriptPubKey: {
            addresses: [config.fluxapps.addressMultisig],
            asm: 'OP_RETURN 705f302e30315f302e30315f302e3030345f302e30315f302e345f302e385f302e34',
          },
        }],
      });
      explorerService.processBootstrapTx(tx, [{ height: -1, minPrice: 0.01 }], new Set(), hashBatch);
      expect(hashBatch).to.have.length(0);
    });

    it('should not count multisig payment before enforcement height', () => {
      const hashBatch = [];
      const tx = makeTx({
        height: 1200000,
        vout: [{
          valueSat: 500000000,
          scriptPubKey: {
            addresses: [config.fluxapps.addressMultisig],
            asm: 'OP_RETURN 6162636465666768696a6b6c6d6e6f707172737475767778797a303132333435363738394142434445464748494a4b4c4d4e4f505152535455565758595a3031',
          },
        }],
      });
      explorerService.processBootstrapTx(tx, [{ height: -1, minPrice: 0.01 }], new Set(), hashBatch);
      expect(hashBatch).to.have.length(0);
    });
  });

  describe('bootstrapAppHashes tests', () => {
    const config = require('config');
    let executeCallStub;
    let executeBatchCallStub;
    let insertManyStub;
    let updateOneStub;

    const hashHex1 = '6162636465666768696a6b6c6d6e6f707172737475767778797a303132333435363738394142434445464748494a4b4c4d4e4f505152535455565758595a3031';
    const hashHex2 = '30313233343536373839616263646566303132333435363738396162636465663031323334353637383961626364656630313233343536373839616263646566';

    function makeRpcTx(txid, height, address, valueSat, hashHex) {
      return {
        txid,
        version: 1,
        height,
        vin: [{ address: 't1Sender' }],
        vout: [{
          valueSat,
          scriptPubKey: { addresses: [address], asm: `OP_RETURN ${hashHex || hashHex1}` },
        }],
      };
    }

    beforeEach(async () => {
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall');
      executeBatchCallStub = sinon.stub(daemonServiceUtils, 'executeBatchCall');
      insertManyStub = sinon.stub(dbHelper, 'insertManyToDatabase').resolves();
      updateOneStub = sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
      sinon.stub(serviceHelper, 'delay').resolves();
    });

    afterEach(() => {
      sinon.restore();
    });

    // The app payments the address index reports, as deltas carrying each
    // transaction's position in its block. The soft-fork bootstrap's own query
    // (the multisig addresses only) is answered with none.
    function stubPayments(payments) {
      executeCallStub.callsFake(async (rpc, params) => {
        if (rpc === 'getaddressdeltas' && params[0].addresses.includes(config.fluxapps.address)) {
          return {
            status: 'success',
            data: payments.map(({ txid, height, txIndex }) => ({
              txid, height, blockindex: txIndex, satoshis: 500000000, index: 0, address: config.fluxapps.address,
            })),
          };
        }
        return { status: 'success', data: [] };
      });
    }

    // Answers each requested transaction from `txs`, in the order requested.
    function stubTransactions(txs) {
      executeBatchCallStub.callsFake(async (calls) => ({
        status: 'success',
        data: calls.map((call, id) => {
          const tx = txs.find((t) => t.txid === call.params[0]);
          return tx ? { id, result: tx, error: null } : { id, result: null, error: { code: -5, message: 'Not found' } };
        }),
      }));
    }

    it('should extract hashes, record each payment\'s position, and update scannedHeight', async () => {
      stubPayments([{ txid: 'tx1', height: 700000, txIndex: 3 }, { txid: 'tx2', height: 700001, txIndex: 1 }]);
      stubTransactions([
        makeRpcTx('tx1', 700000, config.fluxapps.address, 500000000, hashHex1),
        makeRpcTx('tx2', 700001, config.fluxapps.address, 500000000, hashHex2),
      ]);

      await explorerService.bootstrapAppHashes(2579000);

      sinon.assert.calledOnce(insertManyStub);
      const inserted = insertManyStub.getCall(0).args[2];
      expect(inserted.map((r) => [r.txid, r.txIndex])).to.deep.equal([['tx1', 3], ['tx2', 1]]);
      expect(inserted[0].hash).to.have.length(64);

      sinon.assert.called(updateOneStub);
      const updateCall = updateOneStub.getCalls().find((c) => c.args[1] === config.database.daemon.collections.scannedHeight);
      expect(updateCall.args[3].$set.generalScannedHeight).to.equal(2579000);
    });

    it('should record a hash paid twice in one block by its first payment in the block', async () => {
      stubPayments([{ txid: 'later', height: 700000, txIndex: 5 }, { txid: 'earlier', height: 700000, txIndex: 2 }]);
      stubTransactions([
        makeRpcTx('later', 700000, config.fluxapps.address, 500000000, hashHex1),
        makeRpcTx('earlier', 700000, config.fluxapps.address, 500000000, hashHex1),
      ]);

      await explorerService.bootstrapAppHashes(2579000);

      const inserted = insertManyStub.getCall(0).args[2];
      expect(inserted.map((r) => [r.txid, r.txIndex])).to.deep.equal([['earlier', 2]]);
    });

    it('asks for the app payments again, and fails once getaddressdeltas has failed five times', async () => {
      executeCallStub.resolves({ status: 'error', data: { message: 'RPC failed' } });
      await expect(explorerService.bootstrapAppHashes(2579000)).to.be.rejectedWith('getaddressdeltas failed: RPC failed');
      sinon.assert.callCount(executeCallStub, 5);
      sinon.assert.notCalled(updateOneStub);
    });

    it('asks for a batch again, and fails once it has failed five times', async () => {
      stubPayments([{ txid: 'tx1', height: 700000, txIndex: 0 }]);
      executeBatchCallStub.resolves({ status: 'error', data: { message: 'Batch failed' } });
      await expect(explorerService.bootstrapAppHashes(2579000)).to.be.rejectedWith('getrawtransaction failed for 1 transactions, tx1 first: Batch failed');
      sinon.assert.callCount(executeBatchCallStub, 5);
      sinon.assert.notCalled(updateOneStub);
    });

    it('asks again for only the transactions fluxd did not return, and records every payment', async () => {
      stubPayments([{ txid: 'tx1', height: 700000, txIndex: 0 }, { txid: 'tx2', height: 700001, txIndex: 0 }]);
      const tx1 = makeRpcTx('tx1', 700000, config.fluxapps.address, 500000000, hashHex1);
      const tx2 = makeRpcTx('tx2', 700001, config.fluxapps.address, 500000000, hashHex2);
      executeBatchCallStub.onFirstCall().resolves({
        status: 'success',
        data: [{ id: 0, result: tx1, error: null }, { id: 1, result: null, error: { code: -32603, message: 'Work queue depth exceeded' } }],
      });
      executeBatchCallStub.onSecondCall().resolves({ status: 'success', data: [{ id: 0, result: tx2, error: null }] });

      await explorerService.bootstrapAppHashes(2579000);

      expect(executeBatchCallStub.secondCall.args[0].map((call) => call.params[0])).to.deep.equal(['tx2']);
      expect(insertManyStub.getCall(0).args[2].map((r) => r.txid)).to.deep.equal(['tx1', 'tx2']);
    });

    it('fails, recording no scanned height, when a transaction fails every time it is asked for', async () => {
      stubPayments([{ txid: 'tx1', height: 700000, txIndex: 0 }, { txid: 'tx2', height: 700001, txIndex: 0 }]);
      stubTransactions([makeRpcTx('tx1', 700000, config.fluxapps.address, 500000000)]);

      await expect(explorerService.bootstrapAppHashes(2579000)).to.be.rejectedWith('getrawtransaction failed for 1 transactions, tx2 first: Not found');
      sinon.assert.callCount(executeBatchCallStub, 5);
      const scanned = updateOneStub.getCalls().filter((call) => call.args[1] === config.database.daemon.collections.scannedHeight);
      expect(scanned).to.have.length(0);
    });

    it('should fetch a transaction once when it pays more than one app address', async () => {
      stubPayments([
        { txid: 'tx1', height: 700000, txIndex: 0 },
        { txid: 'tx1', height: 700000, txIndex: 0 },
        { txid: 'tx2', height: 700001, txIndex: 0 },
      ]);
      stubTransactions([
        makeRpcTx('tx1', 700000, config.fluxapps.address, 500000000),
        makeRpcTx('tx2', 700001, config.fluxapps.address, 500000000),
      ]);

      await explorerService.bootstrapAppHashes(2579000);
      const batchCalls = executeBatchCallStub.getCall(0).args[0];
      expect(batchCalls).to.have.length(2);
    });

    describe('from above epochstart', () => {
      const from = 1000001;
      let findOneStub;
      let replaceOneStub;

      beforeEach(() => {
        findOneStub = sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);
        replaceOneStub = sinon.stub(dbHelper, 'replaceOneInDatabase').resolves();
      });

      it('asks the address index for the payments and soft forks from that height only', async () => {
        stubPayments([]);

        await explorerService.bootstrapAppHashes(2579000, from);

        const asked = executeCallStub.getCalls().filter((call) => call.args[0] === 'getaddressdeltas').map((call) => call.args[1][0]);
        expect(asked.map(({ start, end }) => [start, end])).to.deep.equal([[from, 2579000], [from, 2579000]]);
      });

      it('records each payment as a scanned block does, a payment the node already holds standing', async () => {
        stubPayments([{ txid: 'held', height: 1500000, txIndex: 1 }, { txid: 'new', height: 1500001, txIndex: 2 }]);
        stubTransactions([
          makeRpcTx('held', 1500000, config.fluxapps.address, 500000000, hashHex1),
          makeRpcTx('new', 1500001, config.fluxapps.address, 500000000, hashHex2),
        ]);
        const heldHash = Buffer.from(hashHex1, 'hex').toString();
        findOneStub.callsFake(async (_db, _collection, { hash }) => (hash === heldHash ? { txid: 'earlier', height: 900000 } : null));

        await explorerService.bootstrapAppHashes(2579000, from);

        sinon.assert.notCalled(insertManyStub);
        expect(replaceOneStub.getCalls().map((call) => [call.args[3].txid, call.args[3].txIndex])).to.deep.equal([['new', 2]]);
        const scanned = updateOneStub.getCalls().find((call) => call.args[1] === config.database.daemon.collections.scannedHeight);
        expect(scanned.args[3].$set.generalScannedHeight).to.equal(2579000);
      });
    });

    it('should insert in chunks when exceeding threshold', async () => {
      const txs = Array.from({ length: 6000 }, (_, i) => {
        const hexHash = Buffer.from(`hash${String(i).padStart(60, '0')}`).toString('hex');
        return {
          txid: `tx${i}`, version: 1, height: 700000 + i,
          vin: [{ address: 't1Sender' }],
          vout: [{ valueSat: 500000000, scriptPubKey: { addresses: [config.fluxapps.address], asm: `OP_RETURN ${hexHash}` } }],
        };
      });
      stubPayments(txs.map((tx) => ({ txid: tx.txid, height: tx.height, txIndex: 0 })));
      stubTransactions(txs);

      await explorerService.bootstrapAppHashes(2579000);
      expect(insertManyStub.callCount).to.be.greaterThan(1);
    });
  });

  describe('bootstrapSoftForks tests', () => {
    const config = require('config');
    const multisigA = config.fluxapps.addressMultisig;
    const multisigB = config.fluxapps.addressMultisigB;
    let executeCallStub;
    let executeBatchCallStub;
    let updateOneStub;

    // "p1_100000_200000_0.5_300_20_0.01_1_0" encoded as hex
    const priceForkMsg = 'p1_100000_200000_0.5_300_20_0.01_1_0';
    const priceForkHex = Buffer.from(priceForkMsg).toString('hex');

    function makeDelta(txid, address, satoshis) {
      return { txid, address, satoshis, index: 0, height: 1594832 };
    }

    function makeSoftForkTx(txid, height, msgHex) {
      return {
        txid,
        height,
        vin: [{ address: multisigA }],
        vout: [
          { valueSat: 100000, scriptPubKey: { addresses: [multisigA], asm: '' } },
          { valueSat: 0, scriptPubKey: { addresses: [], asm: `OP_RETURN ${msgHex}` } },
        ],
      };
    }

    beforeEach(async () => {
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall');
      executeBatchCallStub = sinon.stub(daemonServiceUtils, 'executeBatchCall');
      updateOneStub = sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
      sinon.stub(serviceHelper, 'delay').resolves();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call getaddressdeltas for both multisig addresses', async () => {
      executeCallStub.resolves({ status: 'success', data: [] });

      await explorerService.bootstrapSoftForks(2579000);

      sinon.assert.calledOnce(executeCallStub);
      const { args } = executeCallStub.firstCall;
      expect(args[0]).to.equal('getaddressdeltas');
      expect(args[1][0].addresses).to.include(multisigA);
      expect(args[1][0].addresses).to.include(multisigB);
      expect(args[1][0].end).to.equal(2579000);
    });

    it('should identify self-send transactions and fetch them', async () => {
      executeCallStub.resolves({
        status: 'success',
        data: [
          makeDelta('selfTx1', multisigA, -500000),
          makeDelta('selfTx1', multisigA, 500000),
          makeDelta('onlySpend', multisigA, -100000),
          makeDelta('onlyReceive', multisigB, 200000),
        ],
      });
      executeBatchCallStub.resolves({
        status: 'success',
        data: [{ id: 0, result: makeSoftForkTx('selfTx1', 1594832, priceForkHex), error: null }],
      });

      await explorerService.bootstrapSoftForks(2579000);

      sinon.assert.calledOnce(executeBatchCallStub);
      const batch = executeBatchCallStub.firstCall.args[0];
      expect(batch).to.have.lengthOf(1);
      expect(batch[0].params[0]).to.equal('selfTx1');
    });

    it('should call processSoftFork for foundation-to-foundation tx with OP_RETURN', async () => {
      executeCallStub.resolves({
        status: 'success',
        data: [
          makeDelta('forkTx', multisigA, -500000),
          makeDelta('forkTx', multisigA, 500000),
        ],
      });
      executeBatchCallStub.resolves({
        status: 'success',
        data: [{ id: 0, result: makeSoftForkTx('forkTx', 1594832, priceForkHex), error: null }],
      });

      await explorerService.bootstrapSoftForks(2579000);

      const forkWrite = updateOneStub.getCalls().find(
        (c) => c.args[2]?.txid === 'forkTx',
      );
      expect(forkWrite).to.not.be.undefined;
      expect(forkWrite.args[3].$set.height).to.equal(1594832);
      expect(forkWrite.args[3].$set.message).to.equal(priceForkMsg);
    });

    it('should batch-fetch in chunks of 500', async () => {
      const deltas = [];
      for (let i = 0; i < 600; i++) {
        deltas.push(makeDelta(`tx${i}`, multisigA, -100));
        deltas.push(makeDelta(`tx${i}`, multisigA, 100));
      }
      executeCallStub.resolves({ status: 'success', data: deltas });
      executeBatchCallStub.callsFake(async (calls) => ({
        status: 'success',
        data: calls.map((call, id) => ({ id, result: { txid: call.params[0], vin: [], vout: [] }, error: null })),
      }));

      await explorerService.bootstrapSoftForks(2579000);

      expect(executeBatchCallStub.callCount).to.equal(2);
      expect(executeBatchCallStub.firstCall.args[0]).to.have.lengthOf(500);
      expect(executeBatchCallStub.secondCall.args[0]).to.have.lengthOf(100);
    });

    it('fails once getaddressdeltas has failed five times, fetching no transaction', async () => {
      executeCallStub.resolves({ status: 'error', data: { message: 'RPC unavailable' } });

      await expect(explorerService.bootstrapSoftForks(2579000)).to.be.rejectedWith('getaddressdeltas failed: RPC unavailable');

      sinon.assert.callCount(executeCallStub, 5);
      sinon.assert.notCalled(executeBatchCallStub);
    });

    it('fails once a foundation transaction has failed five times, storing no soft fork', async () => {
      executeCallStub.resolves({ status: 'success', data: [makeDelta('tx1', multisigA, -100000), makeDelta('tx1', multisigB, 100000)] });
      executeBatchCallStub.resolves({ status: 'error', data: { message: 'Batch failed' } });

      await expect(explorerService.bootstrapSoftForks(2579000)).to.be.rejectedWith('getrawtransaction failed for 1 transactions, tx1 first: Batch failed');

      sinon.assert.callCount(executeBatchCallStub, 5);
      sinon.assert.notCalled(updateOneStub);
    });

    it('should skip transactions without OP_RETURN message', async () => {
      executeCallStub.resolves({
        status: 'success',
        data: [
          makeDelta('noOpReturn', multisigA, -500000),
          makeDelta('noOpReturn', multisigA, 500000),
        ],
      });
      const txWithoutOpReturn = {
        txid: 'noOpReturn',
        height: 1594832,
        vin: [{ address: multisigA }],
        vout: [{ valueSat: 500000, scriptPubKey: { addresses: [multisigA], asm: '' } }],
      };
      executeBatchCallStub.resolves({
        status: 'success',
        data: [{ id: 0, result: txWithoutOpReturn, error: null }],
      });

      await explorerService.bootstrapSoftForks(2579000);

      sinon.assert.notCalled(updateOneStub);
    });
  });

  describe('a chain write that fails', () => {
    // A soft fork the foundation sent to itself: a price fork every node applies.
    const softForkBlock = () => ({
      height: 1000,
      tx: [{
        version: 4,
        txid: 'softforktx',
        vin: [{ address: config.fluxapps.addressMultisig }],
        vout: [{
          valueSat: 0,
          scriptPubKey: {
            addresses: [config.fluxapps.addressMultisig],
            asm: `OP_RETURN ${Buffer.from('p_1_2_3_4').toString('hex')}`,
          },
        }],
      }],
    });

    beforeEach(() => {
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('fails the block when its soft fork cannot be written', async () => {
      sinon.stub(dbHelper, 'updateOneInDatabase').rejects(new MongoNetworkTimeoutError('connection timed out'));

      const outcome = await explorerService.processInsight(softForkBlock(), {}).catch((err) => err);

      expect(outcome, 'the block moved on without its price fork').to.be.instanceOf(MongoNetworkTimeoutError);
    });

    it('a canary: a soft fork that fails for another reason is skipped', async () => {
      const updateOne = sinon.stub(dbHelper, 'updateOneInDatabase').rejects(new Error('unreadable message'));

      await explorerService.processInsight(softForkBlock(), {});

      sinon.assert.called(updateOne);
    });

    it('fails the block when one of its app payments cannot be recorded', async () => {
      sinon.stub(dbHelper, 'insertManyToDatabase').rejects(new Error('batch failed'));
      const upsert = sinon.stub(dbHelper, 'updateOneInDatabase');
      upsert.onFirstCall().resolves();
      upsert.onSecondCall().rejects(new MongoNetworkTimeoutError('connection timed out'));

      const outcome = await explorerService.insertTransactions([{ hash: 'a', height: 1 }, { hash: 'b', height: 1 }], {}).catch((err) => err);

      expect(outcome, 'the block moved on with a payment unrecorded').to.be.instanceOf(MongoNetworkTimeoutError);
      sinon.assert.calledTwice(upsert);
    });

    it('counts the payments it records as a change to what an unpaid allowance counts', async () => {
      const insert = sinon.stub(dbHelper, 'insertManyToDatabase').resolves();
      const changed = sinon.spy(pendingStoreChanges, 'changed');

      await explorerService.insertTransactions([{ hash: 'a', height: 1 }], {});

      sinon.assert.calledOnce(changed);
      sinon.assert.callOrder(insert, changed);
    });
  });

  describe('explorer reset requests', () => {
    let res;
    let clock;

    beforeEach(() => {
      res = { json: sinon.spy(), status: sinon.stub().returnsThis() };
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: sinon.fake.returns({}) });
      sinon.stub(log, 'error');
    });

    afterEach(async () => {
      await explorerService.stopBlockProcessor();
      clock?.restore();
      clock = undefined;
      sinon.restore();
    });

    async function settle() {
      for (let k = 0; k < 5; k += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    }

    it('reindex answers once with the error and releases the operation when the drop fails', async () => {
      const dropCollection = sinon.stub(dbHelper, 'dropCollection').rejects(new Error('connection timed out'));

      await explorerService.reindexExplorer({ params: {} }, res);
      await settle();

      sinon.assert.calledOnce(res.json);
      sinon.assert.calledWithMatch(res.json, { status: 'error', data: { message: 'connection timed out' } });

      dropCollection.rejects(new Error('connection timed out again'));
      res.json.resetHistory();
      await explorerService.reindexExplorer({ params: {} }, res);
      await settle();
      sinon.assert.calledWithMatch(res.json, { data: { message: 'connection timed out again' } });
    });

    it('rescan answers once with the error and releases the operation when the height write fails', async () => {
      sinon.stub(dbHelper, 'findOneInDatabase').resolves({ generalScannedHeight: 2000 });
      const updateOne = sinon.stub(dbHelper, 'updateOneInDatabase').rejects(new Error('connection timed out'));

      await explorerService.rescanExplorer({ params: { blockheight: 1000 } }, res);
      await settle();

      sinon.assert.calledOnce(res.json);
      sinon.assert.calledWithMatch(res.json, { status: 'error', data: { message: 'connection timed out' } });

      updateOne.rejects(new Error('connection timed out again'));
      res.json.resetHistory();
      await explorerService.rescanExplorer({ params: { blockheight: 1000 } }, res);
      await settle();
      sinon.assert.calledWithMatch(res.json, { data: { message: 'connection timed out again' } });
    });

    it('rescan without a block height answers once', async () => {
      const findOne = sinon.stub(dbHelper, 'findOneInDatabase');

      await explorerService.rescanExplorer({ params: {} }, res);

      sinon.assert.calledOnce(res.json);
      sinon.assert.calledWithMatch(res.json, { status: 'error', data: { message: 'No blockheight provided' } });
      sinon.assert.notCalled(findOne);
    });

    ['stopBlockProcessing', 'startBlockProcessing', 'restartBlockProcessing'].forEach((handler) => {
      it(`${handler} asks for the Flux team and nothing wider, and refuses anyone else`, async () => {
        const asked = [];
        verificationHelper.verifyPrivilege.callsFake(async (privilege) => {
          asked.push(privilege);
          return false;
        });

        await explorerService[handler]({ headers: { zelidauth: 'operator' } }, res);

        expect(asked).to.deep.equal([Privilege.FLUX_TEAM]);
        sinon.assert.calledOnceWithMatch(res.json, { status: 'error' });
        expect(explorerService.isBlockProcessorRunning()).to.equal(false);
      });
    });

    it('start answers that block processing is already running while it runs', async () => {
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: false } });

      await explorerService.startBlockProcessing({}, res);
      await explorerService.startBlockProcessing({}, res);

      sinon.assert.calledWithMatch(res.json.firstCall, { status: 'success', data: { message: 'Block processing initiated' } });
      sinon.assert.calledWithMatch(res.json.secondCall, { status: 'error', data: { message: 'Block processing is already running' } });
    });

    // The recovery waits BOOTSTRAP_RETRY_MS before the next bootstrap when the
    // explorer has scanned nothing.
    it('a stop during the wait before the next bootstrap leaves nothing to run after it', async () => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const synced = sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true } });
      sinon.stub(dbHelper, 'findOneInDatabase').resolves({ generalScannedHeight: 0 });
      const waiting = sinon.spy(log, 'info').withArgs(sinon.match('bootstrapping again in 60s'));

      explorerService.initiateBlockProcessor(false, false);
      // The recovery reaches its wait through real database reads, which the fake
      // clock does not move: the clock moves a millisecond at a time, and the reads
      // between, until it has.
      while (!waiting.called) {
        // eslint-disable-next-line no-await-in-loop
        await clock.tickAsync(1);
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }

      await explorerService.stopBlockProcessing({}, res);
      const stepsBeforeStop = synced.callCount;
      await clock.tickAsync(120000);

      sinon.assert.calledOnceWithMatch(res.json, { status: 'success', data: { message: 'Block processing is stopped' } });
      expect(synced.callCount, 'a step ran after the stop').to.equal(stepsBeforeStop);
      expect(explorerService.isBlockProcessorRunning()).to.equal(false);
    });
  });
});
