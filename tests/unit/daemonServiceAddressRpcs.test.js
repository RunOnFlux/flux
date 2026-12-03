const sinon = require('sinon');
const { requestWithBody } = require('./requestTestHelper');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonServiceAddressRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceAddressRpcs');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => param);
  return res;
};

describe('daemonServiceAddressRpcs tests', () => {
  describe('getAddressTxids tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    async function post(body) {
      const mockStream = requestWithBody(JSON.stringify(body));
      const res = generateResponse();
      await daemonServiceAddressRpcs.getAddressTxids(mockStream, res);
      await serviceHelper.delay(150);
      return res;
    }

    it('asks for the transaction ids of one address within a block range', async () => {
      daemonServiceUtilsStub.resolves('success');

      const res = await post({ addresses: ['t1abc'], start: 3159931, end: 3159954 });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddresstxids', [{ addresses: ['t1abc'], start: 3159931, end: 3159954 }]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('takes one address given as a string', async () => {
      daemonServiceUtilsStub.resolves('success');

      await post({ addresses: 't1abc', start: 1, end: 10001 });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddresstxids', [{ addresses: ['t1abc'], start: 1, end: 10001 }]);
    });

    it('refuses more than one address', async () => {
      const res = await post({ addresses: ['t1abc', 't1def'], start: 1, end: 2 });

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    [
      ['no range', {}],
      ['a start without an end', { start: 5 }],
      ['a start of zero, which fluxd reads as the whole history', { start: 0, end: 5 }],
      ['an end before its start', { start: 10, end: 5 }],
      ['a range longer than 10000 blocks', { start: 1, end: 10002 }],
      ['heights that are not whole numbers', { start: 1.5, end: 3 }],
    ].forEach(([what, range]) => {
      it(`refuses ${what}`, async () => {
        const res = await post({ addresses: ['t1abc'], ...range });

        sinon.assert.notCalled(daemonServiceUtilsStub);
        expect(res.json.firstCall.args[0].status).to.equal('error');
      });
    });
  });
  describe('getSingleAddresssTxids tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('takes the address and range from the path, no response passed', async () => {
      const req = { params: { address: 't1abc', start: '3159931', end: '3159954' } };
      daemonServiceUtilsStub.resolves('success');

      const result = await daemonServiceAddressRpcs.getSingleAddresssTxids(req);

      expect(result).to.eql('success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddresstxids', [{ addresses: ['t1abc'], start: 3159931, end: 3159954 }]);
    });

    it('takes the address and range from the query, response passed', async () => {
      const req = { params: {}, query: { address: 't1abc', start: '100', end: '135' } };
      daemonServiceUtilsStub.resolves('success');
      const res = generateResponse();

      const result = await daemonServiceAddressRpcs.getSingleAddresssTxids(req, res);

      expect(result).to.eql('success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddresstxids', [{ addresses: ['t1abc'], start: 100, end: 135 }]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('refuses a request without a range', async () => {
      const req = { params: { address: 't1abc' }, query: {} };
      const res = generateResponse();

      const result = await daemonServiceAddressRpcs.getSingleAddresssTxids(req, res);

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(result.status).to.equal('error');
    });

    it('refuses a range longer than 10000 blocks', async () => {
      const req = { params: { address: 't1abc', start: '1', end: '10002' }, query: {} };

      const result = await daemonServiceAddressRpcs.getSingleAddresssTxids(req);

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(result.status).to.equal('error');
    });

    it('refuses a request without an address', async () => {
      const req = { params: { start: '1', end: '2' }, query: {} };

      const result = await daemonServiceAddressRpcs.getSingleAddresssTxids(req);

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(result.status).to.equal('error');
    });
  });
  describe('getAddressBalance tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    async function post(body) {
      const mockStream = requestWithBody(JSON.stringify(body));
      const res = generateResponse();
      await daemonServiceAddressRpcs.getAddressBalance(mockStream, res);
      await serviceHelper.delay(150);
      return res;
    }

    it('asks for up to 10 addresses', async () => {
      daemonServiceUtilsStub.resolves('success');
      const addresses = Array.from({ length: 10 }, (_, i) => `t1addr${i}`);

      const res = await post({ addresses });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressbalance', [{ addresses }]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('takes one address given as a string', async () => {
      daemonServiceUtilsStub.resolves('success');

      await post({ addresses: 't1abc' });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressbalance', [{ addresses: ['t1abc'] }]);
    });

    it('refuses more than 10 addresses', async () => {
      const addresses = Array.from({ length: 11 }, (_, i) => `t1addr${i}`);

      const res = await post({ addresses });

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('refuses a request without addresses', async () => {
      const res = await post({});

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });
  });
  describe('getSingleAddressBalance tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should execute RPC if parameters are passed in params, no response passed', async () => {
      const req = {
        params: {
          address: '12QSasdfggYy4sditOpQzsee',
        },
      };
      daemonServiceUtilsStub.returns('success');
      const expectedParams = {
        addresses: [req.params.address],
      };

      const result = await daemonServiceAddressRpcs.getSingleAddressBalance(req);

      expect(result).to.eql('success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressbalance', [expectedParams]);
    });

    it('should execute RPC if parameters are passed in query, response passed', async () => {
      const req = {
        params: {
          test: 'test',
        },
        query: {
          address: '12QSasdfggYy4sditOpQzsee',
        },
      };
      daemonServiceUtilsStub.returns('success');
      const expectedParams = {
        addresses: [req.query.address],
      };
      const res = generateResponse();

      const result = await daemonServiceAddressRpcs.getSingleAddressBalance(req, res);

      expect(result).to.eql('success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressbalance', [expectedParams]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('should execute RPC if no params are given', async () => {
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',

        },
      };
      daemonServiceUtilsStub.returns('NoParams');
      const expectedParams = {
        addresses: [req.query.address],
      };
      const res = generateResponse();

      const result = await daemonServiceAddressRpcs.getSingleAddressBalance(req, res);

      expect(result).to.eql('NoParams');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressbalance', [expectedParams]);
      sinon.assert.calledOnceWithExactly(res.json, 'NoParams');
    });
  });

  describe('getAddressUtxos tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    async function post(body) {
      const mockStream = requestWithBody(JSON.stringify(body));
      const res = generateResponse();
      await daemonServiceAddressRpcs.getAddressUtxos(mockStream, res);
      await serviceHelper.delay(150);
      return res;
    }

    it('asks for up to 10 addresses', async () => {
      daemonServiceUtilsStub.resolves('success');
      const addresses = Array.from({ length: 10 }, (_, i) => `t1addr${i}`);

      const res = await post({ addresses, chainInfo: true });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressutxos', [{ addresses, chainInfo: true }]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('takes one address given as a string', async () => {
      daemonServiceUtilsStub.resolves('success');

      await post({ addresses: 't1abc', chainInfo: true });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressutxos', [{ addresses: ['t1abc'], chainInfo: true }]);
    });

    it('refuses more than 10 addresses', async () => {
      const addresses = Array.from({ length: 11 }, (_, i) => `t1addr${i}`);

      const res = await post({ addresses });

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('refuses a request without addresses', async () => {
      const res = await post({});

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });
  });
  describe('getSingleAddressUtxos tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should execute RPC if parameters are passed in params, no response passed', async () => {
      const req = {
        params: {
          address: '12QSasdfggYy4sditOpQzsee',
          chaininfo: true,
        },
      };
      daemonServiceUtilsStub.returns('success');
      const expectedParams = {
        addresses: [req.params.address],
        chainInfo: req.params.chaininfo,
      };

      const result = await daemonServiceAddressRpcs.getSingleAddressUtxos(req);

      expect(result).to.eql('success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressutxos', [expectedParams]);
    });

    it('should execute RPC if parameters are passed in query, response passed', async () => {
      const req = {
        params: {
          test: 'test',
        },
        query: {
          address: '12QSasdfggYy4sditOpQzsee',
          chaininfo: true,
        },
      };
      daemonServiceUtilsStub.returns('success');
      const expectedParams = {
        addresses: [req.query.address],
        chainInfo: req.query.chaininfo,
      };
      const res = generateResponse();

      const result = await daemonServiceAddressRpcs.getSingleAddressUtxos(req, res);

      expect(result).to.eql('success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressutxos', [expectedParams]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('should execute RPC if no params are given', async () => {
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',

        },
      };
      daemonServiceUtilsStub.returns('NoParams');
      const expectedParams = {
        addresses: [req.query.address],
        chainInfo: req.query.chaininfo,
      };
      const res = generateResponse();

      const result = await daemonServiceAddressRpcs.getSingleAddressUtxos(req, res);

      expect(result).to.eql('NoParams');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressutxos', [expectedParams]);
      sinon.assert.calledOnceWithExactly(res.json, 'NoParams');
    });
  });

  describe('getAddressMempool tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    async function post(body) {
      const mockStream = requestWithBody(JSON.stringify(body));
      const res = generateResponse();
      await daemonServiceAddressRpcs.getAddressMempool(mockStream, res);
      await serviceHelper.delay(150);
      return res;
    }

    it('asks for up to 10 addresses', async () => {
      daemonServiceUtilsStub.resolves('success');
      const addresses = Array.from({ length: 10 }, (_, i) => `t1addr${i}`);

      const res = await post({ addresses });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressmempool', [{ addresses }]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('takes one address given as a string', async () => {
      daemonServiceUtilsStub.resolves('success');

      await post({ addresses: 't1abc' });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressmempool', [{ addresses: ['t1abc'] }]);
    });

    it('refuses more than 10 addresses', async () => {
      const addresses = Array.from({ length: 11 }, (_, i) => `t1addr${i}`);

      const res = await post({ addresses });

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('refuses a request without addresses', async () => {
      const res = await post({});

      sinon.assert.notCalled(daemonServiceUtilsStub);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });
  });
  describe('getSingleAddressMempool tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should execute RPC if parameters are passed in params, response passed', async () => {
      const req = {
        params: {
          address: '12QSasdfggYy4sditOpQzsee',
        },
      };
      daemonServiceUtilsStub.returns('success');
      const expectedParams = {
        addresses: [req.params.address],
      };

      const res = generateResponse();
      await daemonServiceAddressRpcs.getSingleAddressMempool(req, res);

      sinon.assert.calledOnceWithExactly(res.json, 'success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressmempool', [expectedParams]);
    });

    it('should execute RPC if parameters are passed in query, response passed', async () => {
      const req = {
        params: {
          test: 'test',
        },
        query: {
          address: '12QSasdfggYy4sditOpQzsee',
          chaininfo: true,
        },
      };
      daemonServiceUtilsStub.returns('success');
      const expectedParams = {
        addresses: [req.query.address],
      };
      const res = generateResponse();

      const result = await daemonServiceAddressRpcs.getSingleAddressMempool(req, res);

      expect(result).to.eql('success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressmempool', [expectedParams]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('should execute RPC if no params are given', async () => {
      const req = {
        params: {
          test: 'test',
        },
        query: {
          test2: 'test2',

        },
      };
      daemonServiceUtilsStub.returns('NoParams');
      const expectedParams = {
        addresses: [req.query.address],
      };
      const res = generateResponse();

      const result = await daemonServiceAddressRpcs.getSingleAddressMempool(req, res);

      expect(result).to.eql('NoParams');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressmempool', [expectedParams]);
      sinon.assert.calledOnceWithExactly(res.json, 'NoParams');
    });
  });
});
