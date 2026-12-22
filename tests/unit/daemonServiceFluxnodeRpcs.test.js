const sinon = require('sinon');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const daemonServiceFluxnodeRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceFluxnodeRpcs');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => `Response: ${param}`);
  return res;
};

describe('daemonServiceFluxnodeRpcs tests', () => {
  describe('getFluxNodeStatus tests', () => {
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

      const result = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getfluxnodestatus', [], { useCache: false });
    });

    it('should trigger rpc via api handler, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceFluxnodeRpcs.getFluxNodeStatusApi(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getfluxnodestatus', [], { useCache: false });
    });
  });

  describe('getFluxNodeCount tests', () => {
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

      const result = await daemonServiceFluxnodeRpcs.getFluxNodeCount();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getfluxnodecount');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceFluxnodeRpcs.getFluxNodeCount(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getfluxnodecount');
    });
  });

  describe('listFluxNodeDelegates tests', () => {
    const TXID = '1075db55d416d3ca199f55b6084e2115b9345e16c5cf302fc80e9d5fbf5d48d0';
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('asks fluxd for the collateral named in the path, its index as text', async () => {
      daemonServiceUtilsStub.returns('success');
      const res = generateResponse();

      const result = await daemonServiceFluxnodeRpcs.listFluxNodeDelegates({ params: { txid: TXID, index: '0' }, query: {} }, res);

      expect(result).to.equal('Response: success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'listfluxnodedelegates', [TXID, '0']);
    });

    it('asks fluxd for the collateral named in the query', async () => {
      daemonServiceUtilsStub.returns('success');

      await daemonServiceFluxnodeRpcs.listFluxNodeDelegates({ params: {}, query: { txid: TXID, index: 1 } });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'listfluxnodedelegates', [TXID, '1']);
    });

    it('asks fluxd nothing when the collateral is not named whole', async () => {
      const result = await daemonServiceFluxnodeRpcs.listFluxNodeDelegates({ params: { txid: TXID }, query: {} });

      expect(result.status).to.equal('error');
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });
  });

  describe('getIdentityKey tests', () => {
    const TXID = '1075db55d416d3ca199f55b6084e2115b9345e16c5cf302fc80e9d5fbf5d48d0';
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('asks fluxd for the collateral named in the path, its index as a number', async () => {
      daemonServiceUtilsStub.returns('success');
      const res = generateResponse();

      const result = await daemonServiceFluxnodeRpcs.getIdentityKey({ params: { txid: TXID, index: '3' }, query: {} }, res);

      expect(result).to.equal('Response: success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getidentitykey', [TXID, 3]);
    });

    it('passes a height as a number', async () => {
      daemonServiceUtilsStub.returns('success');

      await daemonServiceFluxnodeRpcs.getIdentityKey({ params: { txid: TXID, index: '0', height: '412' }, query: {} });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getidentitykey', [TXID, 0, 412]);
    });

    it('asks fluxd nothing for an index or height that is not a number', async () => {
      for (const params of [{ txid: TXID }, { txid: TXID, index: '01' }, { txid: TXID, index: 'x' }, { txid: TXID, index: '0', height: '-1' }]) {
        // eslint-disable-next-line no-await-in-loop
        const result = await daemonServiceFluxnodeRpcs.getIdentityKey({ params, query: {} });
        expect(result.status).to.equal('error');
      }
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });
  });

  describe('getIdentityState tests', () => {
    const TXID = '1075db55d416d3ca199f55b6084e2115b9345e16c5cf302fc80e9d5fbf5d48d0';
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('asks fluxd for the collateral named in the query, its index as a number', async () => {
      daemonServiceUtilsStub.returns('success');

      await daemonServiceFluxnodeRpcs.getIdentityState({ params: {}, query: { txid: TXID, index: '1' } });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getidentitystate', [TXID, 1]);
    });

    it('asks fluxd nothing for an index out of range', async () => {
      const result = await daemonServiceFluxnodeRpcs.getIdentityState({ params: { txid: TXID, index: '4294967296' }, query: {} });

      expect(result.status).to.equal('error');
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });
  });

  describe('getDOSList tests', () => {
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

      const result = await daemonServiceFluxnodeRpcs.getDOSList();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getdoslist');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceFluxnodeRpcs.getDOSList(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getdoslist');
    });
  });

  describe('getStartList tests', () => {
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

      const result = await daemonServiceFluxnodeRpcs.getStartList();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getstartlist');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceFluxnodeRpcs.getStartList(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getstartlist');
    });
  });

  describe('fluxNodeCurrentWinner tests', () => {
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

      const result = await daemonServiceFluxnodeRpcs.fluxNodeCurrentWinner();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'fluxnodecurrentwinner');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceFluxnodeRpcs.fluxNodeCurrentWinner(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'fluxnodecurrentwinner');
    });
  });

  describe('listFluxNodes tests', () => {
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

      const result = await daemonServiceFluxnodeRpcs.listFluxNodes(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'listfluxnodes', []);
    });

    it('should trigger rpc, data passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          filter: 'testing',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.listFluxNodes(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'listfluxnodes', [req.params.filter]);
    });

    it('should trigger rpc, data passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          filter: 'testing',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.listFluxNodes(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'listfluxnodes', [req.query.filter]);
    });
  });

  describe('viewDeterministicFluxNodeList tests', () => {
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
      const expectedArgs = ['viewdeterministicfluxnodelist', [], { useCache: false }];

      const result = await daemonServiceFluxnodeRpcs.viewDeterministicFluxNodeList(req);

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, ...expectedArgs);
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
      const expectedArgs = ['viewdeterministicfluxnodelist', [], { useCache: false }];

      const result = await daemonServiceFluxnodeRpcs.viewDeterministicFluxNodeList(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, ...expectedArgs);
    });

    it('should trigger rpc, data passed in params, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          filter: 'test',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';
      const expectedArgs = ['viewdeterministicfluxnodelist', [req.params.filter], { useCache: false }];

      const result = await daemonServiceFluxnodeRpcs.viewDeterministicFluxNodeList(req);

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, ...expectedArgs);
    });

    it('should trigger rpc, data passed in query, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          filter: 'test',
        },
      };
      const expectedResponse = 'success';
      const expectedArgs = ['viewdeterministicfluxnodelist', [req.query.filter], { useCache: false }];

      const result = await daemonServiceFluxnodeRpcs.viewDeterministicFluxNodeList(req);

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, ...expectedArgs);
    });
  });

  describe('listFluxNodeConf tests', () => {
    let daemonServiceUtilsStub;
    let verifyPrivilegeStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is unauthorized, response passed', async () => {
      verifyPrivilegeStub.returns(false);
      const req = {
        params: {
          filter: 'testfilter',
        },
      };
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.listFluxNodeConf(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });

    it('should trigger rpc, all parameters passed in query, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          filter: 'testfilter',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.listFluxNodeConf(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'listfluxnodeconf', [req.query.filter]);
    });

    it('should trigger rpc, even without params', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test1: 'node1',
          test2: 'myCommand',
        },
        query: {
          test: 'test2',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.listFluxNodeConf(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'listfluxnodeconf', []);
    });

    it('should trigger rpc, all parameters passed in params, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          filter: 'testfilter',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceFluxnodeRpcs.listFluxNodeConf(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'listfluxnodeconf', [req.params.filter]);
    });
  });

  describe('createFluxNodeKey tests', () => {
    let daemonServiceUtilsStub;
    let verifyPrivilegeStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is unauthorized, no response passed', async () => {
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const result = await daemonServiceFluxnodeRpcs.createFluxNodeKey(undefined);

      expect(result).to.eql(expectedResponse);
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });

    it('should trigger rpc, no response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          filter: 'testfilter',
        },
      };
      const expectedResponse = 'success';

      const result = await daemonServiceFluxnodeRpcs.createFluxNodeKey(req);

      expect(result).to.eql(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createfluxnodekey');
    });

    it('should trigger rpc,response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceFluxnodeRpcs.createFluxNodeKey(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createfluxnodekey');
    });
  });

  describe('getFluxNodeOutputs tests', () => {
    let daemonServiceUtilsStub;
    let verifyPrivilegeStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is unauthorized, no response passed', async () => {
      verifyPrivilegeStub.returns(false);
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const result = await daemonServiceFluxnodeRpcs.getFluxNodeOutputs();

      expect(result).to.eql(expectedResponse);
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });

    it('should trigger rpc, no response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceFluxnodeRpcs.getFluxNodeOutputs();

      expect(result).to.eql(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getfluxnodeoutputs');
    });

    it('should trigger rpc, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceFluxnodeRpcs.getFluxNodeOutputs(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getfluxnodeoutputs');
    });
  });

  describe('startDeterministicFluxNode tests', () => {
    let daemonServiceUtilsStub;
    let verifyPrivilegeStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is unauthorized, response passed', async () => {
      verifyPrivilegeStub.returns(false);
      const req = {
        params: {
          lockwallet: 'false',
          alias: 'alias1',
        },
      };
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startDeterministicFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });

    it('should trigger rpc, all parameters passed in params as strings, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          lockwallet: 'false',
          alias: 'alias1',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startDeterministicFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startdeterministicfluxnode', ['alias1', false]);
    });

    it('should trigger rpc, no lockwallet param, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          alias: 'alias1',
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startDeterministicFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startdeterministicfluxnode', ['alias1', false]);
    });

    it('should trigger rpc, no alias param, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          lockwallet: 'true',
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startDeterministicFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startdeterministicfluxnode', [undefined, true]);
    });

    it('should trigger rpc, all parameters passed in query, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          lockwallet: true,
          alias: 'alias1',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startDeterministicFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startdeterministicfluxnode', ['alias1', true]);
    });

    it('should trigger rpc, even without params', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test1: 'node1',
          test2: 'myCommand',
        },
        query: {
          test: 'test2',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startDeterministicFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startdeterministicfluxnode', [undefined, false]);
    });

    it('should trigger rpc, all parameters passed in params, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          lockwallet: false,
          alias: 'alias1',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceFluxnodeRpcs.startDeterministicFluxNode(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startdeterministicfluxnode', ['alias1', false]);
    });
  });

  describe('startFluxNode tests', () => {
    let daemonServiceUtilsStub;
    let verifyPrivilegeStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is unauthorized, response passed', async () => {
      verifyPrivilegeStub.returns(false);
      const req = {
        params: {
          lockwallet: 'false',
          alias: 'alias1',
          set: 'set1',
        },
      };
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });

    it('should trigger rpc, no lockwallet param, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          alias: 'alias1',
          set: 'set1',
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startfluxnode', ['set1', undefined, 'alias1']);
    });

    it('should trigger rpc, no set param, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          alias: 'alias1',
          lockwallet: false,
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startfluxnode', [undefined, false, 'alias1']);
    });

    it('should trigger rpc, no alias param, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          lockwallet: 'true',
          set: 'set1',
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startfluxnode', ['set1', 'true']);
    });

    it('should trigger rpc, all parameters passed in query, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          lockwallet: false,
          alias: 'alias1',
          set: 'set1',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startfluxnode', ['set1', false, 'alias1']);
    });

    it('should trigger rpc, even without params', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test1: 'node1',
          test2: 'myCommand',
        },
        query: {
          test: 'test2',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceFluxnodeRpcs.startFluxNode(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startfluxnode', [undefined, undefined]);
    });

    it('should trigger rpc, all parameters passed in params, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          lockwallet: false,
          alias: 'alias1',
          set: 'set1',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceFluxnodeRpcs.startFluxNode(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'startfluxnode', ['set1', false, 'alias1']);
    });
  });
  describe('createConfirmationTransaction tests', () => {
    afterEach(() => {
      daemonServiceUtils.setFluxdClient(null);
      sinon.restore();
    });

    it('sends every confirmation to the daemon, however soon after the last', async () => {
      const run = sinon.stub();
      run.onFirstCall().resolves({ hex: 'first' });
      run.onSecondCall().resolves({ hex: 'second' });
      daemonServiceUtils.setFluxdClient({ run });

      const first = await daemonServiceFluxnodeRpcs.createConfirmationTransaction();
      const second = await daemonServiceFluxnodeRpcs.createConfirmationTransaction();

      sinon.assert.calledTwice(run);
      expect(first.data).to.eql({ hex: 'first' });
      expect(second.data).to.eql({ hex: 'second' });
    });
  });
});
