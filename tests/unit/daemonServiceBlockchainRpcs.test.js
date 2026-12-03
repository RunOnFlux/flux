const sinon = require('sinon');
const { requestWithBody } = require('./requestTestHelper');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const daemonServiceBlockchainRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceBlockchainRpcs');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => `Response: ${param}`);
  return res;
};

describe('daemonServiceBlockchainRpcs tests', () => {
  describe('getBestBlockHash tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBestBlockHash();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBestBlockHash');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBestBlockHash(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBestBlockHash');
    });
  });

  describe('getBlock tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no parameters, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlock(req);

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', [undefined, 2]);
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlock(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', [undefined, 2]);
    });

    it('should trigger rpc, data passed in params, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          hashheight: 'testing',
          verbosity: '1',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlock(req);

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', [req.params.hashheight, +req.params.verbosity]);
    });

    it('should trigger rpc, data passed in params, no verbosity provided, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          hashheight: 'testing',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlock(req);

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', [req.params.hashheight, 2]);
    });

    it('should trigger rpc, data passed in query, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          hashheight: 'testing',
          verbosity: '1',
        },
      };
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlock(req);

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', [req.query.hashheight, +req.query.verbosity]);
    });
  });

  describe('getBlockchainInfo tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockchainInfo();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockchainInfo');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockchainInfo(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockchainInfo');
    });
  });

  describe('getBlockCount tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockCount();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockCount');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockCount(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockCount');
    });
  });

  describe('getBlockHash tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockHash(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHash', []);
    });

    it('should trigger rpc, data passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          index: '1234',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHash(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHash', [+req.params.index]);
    });

    it('should trigger rpc, data passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          index: '12345',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHash(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHash', [+req.query.index]);
    });
  });

  describe('getBlockDeltas tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockDeltas(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockdeltas', []);
    });

    it('should trigger rpc, data passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          hash: '1234',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockDeltas(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockdeltas', [req.params.hash]);
    });

    it('should trigger rpc, data passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          hash: '12345',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockDeltas(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockdeltas', [req.query.hash]);
    });
  });

  describe('getBlockHeader tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockHeader(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHeader', []);
    });

    it('should trigger rpc, data passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          hash: '180457923ACDF99',
          verbose: false,
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHeader(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHeader', [req.params.hash, req.params.verbose]);
    });

    it('should trigger rpc, data passed in params, no hash param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          verbose: true,
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHeader(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHeader', []);
    });

    it('should trigger rpc, data passed in params, no verbose param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          hash: '180457923ACDF99',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHeader(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHeader', [req.params.hash, true]);
    });

    it('should trigger rpc, data passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          hash: '180457923ACDF99',
          verbose: true,
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHeader(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHeader', [req.query.hash, req.query.verbose]);
    });
  });

  describe('getDifficulty tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getDifficulty();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getDifficulty');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getDifficulty(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getDifficulty');
    });
  });

  describe('getMempoolInfo tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getMempoolInfo();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getMempoolInfo');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getMempoolInfo(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getMempoolInfo');
    });
  });

  describe('getRawMemPool tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc,no params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getRawMemPool(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getRawMemPool', [false]);
    });

    it('should trigger rpc, data passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          verbose: true,
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getRawMemPool(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getRawMemPool', [req.params.verbose]);
    });

    it('should trigger rpc, data passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          verbose: true,
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getRawMemPool(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getRawMemPool', [req.query.verbose]);
    });
  });

  describe('getTxOut tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getTxOut(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', []);
    });

    it('should trigger rpc, data passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txid: '123490856ACFE',
          n: 3,
          includemempool: false,
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOut(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', [req.params.txid, req.params.n, req.params.includemempool]);
    });

    it('should trigger rpc, data passed in params, no includemempool param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txid: '123490856ACFE',
          n: 3,
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOut(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', [req.params.txid, req.params.n, true]);
    });

    it('should trigger rpc, data passed in params, no n parameter, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txid: '123490856ACFE',
          includemempool: false,
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOut(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', []);
    });

    it('should trigger rpc, data passed in params, no txid, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          n: 3,
          includemempool: false,
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOut(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', []);
    });

    it('should trigger rpc, data passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          txid: '123490856ACFE',
          n: 3,
          includemempool: false,
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOut(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', [req.query.txid, req.query.n, req.query.includemempool]);
    });
  });

  describe('getTxOutProof tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getTxOutProof(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutProof', []);
    });

    it('should trigger rpc, data passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txids: '123490856ACFE, AA3490856ACFE, BB3490856ACFE',
          blockhash: '809123477801234178902343',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOutProof(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutProof', [req.params.txids.split(','), req.params.blockhash]);
    });

    it('should trigger rpc, data passed in params, no blockhash param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txids: '123490856ACFE, AA3490856ACFE, BB3490856ACFE',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOutProof(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutProof', [req.params.txids.split(',')]);
    });

    it('should trigger rpc, data passed in params, no txids parameter, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          blockhash: '809123477801234178902343',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOutProof(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutProof', []);
    });

    it('should trigger rpc, data passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          txids: '123490856ACFE, AA3490856ACFE, BB3490856ACFE',
          blockhash: '809123477801234178902343',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOutProof(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutProof', [req.query.txids.split(','), req.query.blockhash]);
    });
  });

  // A scan of the UTXO set is kept for the block it describes. The kept answer outlives a test, so
  // each test reports a block height of its own.
  describe('getTxOutSetInfo tests', () => {
    let daemonServiceUtilsStub;
    let heightStub;

    const scanAt = (height) => ({ status: 'success', data: { height, transactions: height * 2 } });

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      heightStub = sinon.stub(daemonServiceMiscRpcs, 'getCurrentDaemonHeight');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('scans once for a block and answers every later caller from that scan', async () => {
      heightStub.returns(5001);
      daemonServiceUtilsStub.resolves(scanAt(5001));

      const first = await daemonServiceBlockchainRpcs.getTxOutSetInfo();
      const second = await daemonServiceBlockchainRpcs.getTxOutSetInfo();

      expect(first).to.eql(scanAt(5001));
      expect(second).to.eql(scanAt(5001));
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutSetInfo');
    });

    it('scans again once the daemon reports another block', async () => {
      heightStub.returns(5101);
      daemonServiceUtilsStub.resolves(scanAt(5101));
      await daemonServiceBlockchainRpcs.getTxOutSetInfo();

      heightStub.returns(5102);
      daemonServiceUtilsStub.resolves(scanAt(5102));
      const result = await daemonServiceBlockchainRpcs.getTxOutSetInfo();

      expect(result).to.eql(scanAt(5102));
      sinon.assert.calledTwice(daemonServiceUtilsStub);
    });

    it('gives callers that arrive during a scan the answer of that scan', async () => {
      heightStub.returns(5201);
      let finish;
      daemonServiceUtilsStub.returns(new Promise((resolve) => { finish = resolve; }));

      const first = daemonServiceBlockchainRpcs.getTxOutSetInfo();
      const second = daemonServiceBlockchainRpcs.getTxOutSetInfo();
      finish(scanAt(5201));

      expect(await first).to.eql(scanAt(5201));
      expect(await second).to.eql(scanAt(5201));
      sinon.assert.calledOnce(daemonServiceUtilsStub);
    });

    it('keeps no failed scan', async () => {
      heightStub.returns(5301);
      daemonServiceUtilsStub.onFirstCall().resolves({ status: 'error', data: { message: 'busy' } });
      daemonServiceUtilsStub.onSecondCall().resolves(scanAt(5301));

      const failed = await daemonServiceBlockchainRpcs.getTxOutSetInfo();
      const retried = await daemonServiceBlockchainRpcs.getTxOutSetInfo();

      expect(failed.status).to.equal('error');
      expect(retried).to.eql(scanAt(5301));
      sinon.assert.calledTwice(daemonServiceUtilsStub);
    });

    it('answers through the response when one is passed', async () => {
      heightStub.returns(5401);
      daemonServiceUtilsStub.resolves(scanAt(5401));
      const res = generateResponse();

      await daemonServiceBlockchainRpcs.getTxOutSetInfo(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, scanAt(5401));
    });
  });
  describe('verifyTxOutProof tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.verifyTxOutProof(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyTxOutProof', []);
    });

    it('should trigger rpc, data passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          proof: '123089123781237890ACFDE',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceBlockchainRpcs.verifyTxOutProof(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyTxOutProof', [req.params.proof]);
    });

    it('should trigger rpc, data passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          proof: '123089123781237890ACFDE',
        },
      };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.verifyTxOutProof(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyTxOutProof', [req.query.proof]);
    });
  });

  describe('getSpentInfo tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const res = generateResponse();
      const expectedResponse = 'success';
      const expectedParameters = [{ txid: undefined, index: NaN }];

      const result = await daemonServiceBlockchainRpcs.getSpentInfo(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', expectedParameters);
    });

    it('should trigger rpc, data passed in params, no txid, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          index: '3',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';
      const expectedParameters = [{ txid: undefined, index: 3 }];

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getSpentInfo(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', expectedParameters);
    });

    it('should trigger rpc, data passed in params, no index, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txid: '123089123781237890ACFDE',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';
      const expectedParameters = [{ txid: '123089123781237890ACFDE', index: NaN }];

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getSpentInfo(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', expectedParameters);
    });

    it('should trigger rpc, data passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txid: '123089123781237890ACFDE',
          index: '3',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();
      const expectedParameters = [{ txid: '123089123781237890ACFDE', index: 3 }];

      const result = await daemonServiceBlockchainRpcs.getSpentInfo(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', expectedParameters);
    });

    it('should trigger rpc, data passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          txid: '123089123781237890ACFDE',
          index: '3',
        },
      };
      const expectedResponse = 'success';
      const expectedParameters = [{ txid: '123089123781237890ACFDE', index: 3 }];

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getSpentInfo(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', expectedParameters);
    });
  });

  describe('getSpentInfoPost tests', () => {
    let daemonServiceUtilsStub;
    const execCallResult = 'RPC call executed';

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves(execCallResult);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call getspentinfo if no params are given', async () => {
      const params = {
      };
      const expectedCallParams = [{ txid: undefined, index: NaN }];
      const mockStream = requestWithBody(JSON.stringify(params));
      const res = generateResponse();

      await daemonServiceBlockchainRpcs.getSpentInfoPost(mockStream, res);
      // await because of the async nature of the request processing
      await serviceHelper.delay(150);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', expectedCallParams);
    });

    it('should call getspentinfo with all params', async () => {
      const params = {
        txid: '123089123781237890ACFDE',
        index: '3',
      };
      const mockStream = requestWithBody(JSON.stringify(params));
      const res = generateResponse();

      await daemonServiceBlockchainRpcs.getSpentInfoPost(mockStream, res);
      // await because of the async nature of the request processing
      await serviceHelper.delay(150);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', [{ txid: '123089123781237890ACFDE', index: 3 }]);
    });

    it('should call getspentinfo with no index', async () => {
      const params = {
        txid: '123089123781237890ACFDE',
      };
      const mockStream = requestWithBody(JSON.stringify(params));
      const res = generateResponse();

      await daemonServiceBlockchainRpcs.getSpentInfoPost(mockStream, res);
      // await because of the async nature of the request processing
      await serviceHelper.delay(150);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', [{ txid: '123089123781237890ACFDE', index: NaN }]);
    });

    it('should call rpc with no txid', async () => {
      const params = {
        index: '3',
      };
      const mockStream = requestWithBody(JSON.stringify(params));
      const res = generateResponse();

      await daemonServiceBlockchainRpcs.getSpentInfoPost(mockStream, res);
      // await because of the async nature of the request processing
      await serviceHelper.delay(150);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', [{ txid: undefined, index: 3 }]);
    });
  });
});
