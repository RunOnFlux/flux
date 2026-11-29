const sinon = require('sinon');
const { PassThrough } = require('stream');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const daemonServiceMiningRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiningRpcs');
const { Privilege } = require('../../ZelBack/src/services/utils/privileges');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => `Response: ${param}`);
  return res;
};

describe('daemonServiceMiningRpcs tests', () => {
  describe('getBlockSubsidy tests', () => {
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

      const result = await daemonServiceMiningRpcs.getBlockSubsidy(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockSubsidy', []);
    });

    it('should trigger rpc, height passed in params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          height: '12345',
        },
        query: {
          test2: 'test2',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.getBlockSubsidy(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockSubsidy', [+req.params.height]);
    });

    it('should trigger rpc, height passed in query, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          height: '12345',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.getBlockSubsidy(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockSubsidy', [+req.query.height]);
    });
  });

  describe('getMiningInfo tests', () => {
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

      const result = await daemonServiceMiningRpcs.getMiningInfo();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getMiningInfo');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceMiningRpcs.getMiningInfo(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getMiningInfo');
    });
  });

  describe('prioritiseTransaction tests', () => {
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
          txid: 'ABC212345F09848',
          prioritydelta: '45',
          feedelta: '5',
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

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });

    it('asks for the node operator or the flux team, not any user', async () => {
      verifyPrivilegeStub.returns(false);
      const req = { params: { txid: 'ABC212345F09848', prioritydelta: '45', feedelta: '5' } };

      await daemonServiceMiningRpcs.prioritiseTransaction(req, generateResponse());

      expect(verifyPrivilegeStub.firstCall.args[0]).to.equal(Privilege.NODE_OPERATOR_OR_FLUX_TEAM);
    });

    it('should trigger rpc with dns parameter when no txid is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          prioritydelta: '45',
          feedelta: '5',
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'prioritiseTransaction',
        [],
      );
    });

    it('should trigger rpc with dns parameter when no feedelta is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txid: 'ABC212345F09848',
          prioritydelta: '45',
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'prioritiseTransaction',
        [],
      );
    });

    it('should trigger rpc without parameters if no prioritydelta is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txid: 'ABC212345F09848',
          feedelta: '5',
        },
        query: {
          test: 'test',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'prioritiseTransaction',
        [],
      );
    });

    it('should trigger rpc, all parameters passed in query, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          test: 'test',
        },
        query: {
          txid: 'ABC212345F09848',
          prioritydelta: '45',
          feedelta: '5',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'prioritiseTransaction',
        [req.query.txid, +req.query.prioritydelta, +req.query.feedelta],
      );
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

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'prioritiseTransaction', []);
    });

    it('should trigger rpc, all parameters passed in params,  response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = {
        params: {
          txid: 'ABC212345F09848',
          prioritydelta: '45',
          feedelta: '5',
        },
      };
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'prioritiseTransaction',
        [req.params.txid, +req.params.prioritydelta, +req.params.feedelta],
      );
    });
  });
});
