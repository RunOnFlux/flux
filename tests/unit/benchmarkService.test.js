const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');

const { PassThrough } = require('stream');

const fluxRpc = require('../../ZelBack/src/services/utils/fluxRpc');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const fs = require('node:fs/promises');

chai.use(chaiAsPromised);
const { expect } = chai;
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const benchmarkService = require('../../ZelBack/src/services/benchmarkService');
const generalService = require('../../ZelBack/src/services/generalService');
const upnpd = require('../../ZelBack/src/services/upnpd');

describe('benchmarkService tests', () => {
  describe('executeUpnpBench tests', () => {
    let run;
    let userconfigBefore;

    beforeEach(() => {
      userconfigBefore = globalThis.userconfig;
      sinon.stub(fs, 'stat').resolves(true);
      sinon.stub(generalService, 'checkSynced').resolves(true);
      run = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('started');
    });

    afterEach(() => {
      globalThis.userconfig = userconfigBefore;
      sinon.restore();
    });

    [[true, 1], [false, 0]].forEach(([upnp, calls]) => {
      it(`should ${calls ? '' : 'not '}bench every port of a node flux-upnpd says ${upnp ? 'maps' : 'does not map'} through UPnP, whatever its api port and userconfig.js`, async () => {
        sinon.stub(upnpd, 'connection').returns('/run/flux-upnpd/api.sock');
        sinon.stub(upnpd, 'upnpOn').returns(upnp);
        globalThis.userconfig = { initial: { apiport: 16137, upnp: !upnp } };

        await benchmarkService.executeUpnpBench();

        expect(run.getCalls().filter((call) => call.args[0] === 'startmultiportbench')).to.have.length(calls);
      });
    });
  });

  describe('buildBenchdClient tests', () => {
    let connectionBefore;

    beforeEach(() => {
      connectionBefore = process.env.FLUXBENCH_CONNECTION;
      sinon.stub(fs, 'stat').resolves(true);
    });

    afterEach(() => {
      if (connectionBefore === undefined) delete process.env.FLUXBENCH_CONNECTION;
      else process.env.FLUXBENCH_CONNECTION = connectionBefore;
      sinon.restore();
    });

    it('should call over the socket FLUXBENCH_CONNECTION names', async () => {
      process.env.FLUXBENCH_CONNECTION = 'unix:///run/fluxbenchd/full.sock';

      const client = await benchmarkService.buildBenchdClient();

      expect(client.socketPath).to.equal('/run/fluxbenchd/full.sock');
    });

    it('should call over TCP with the bench credentials when FLUXBENCH_CONNECTION is unset', async () => {
      delete process.env.FLUXBENCH_CONNECTION;

      const client = await benchmarkService.buildBenchdClient();

      expect(client.socketPath).to.equal(null);
      expect(client.auth).to.eql({ username: 'fluxbenchuser', password: 'fluxbenchpassword' });
    });

    it('should refuse a FLUXBENCH_CONNECTION that is not a unix socket', async () => {
      process.env.FLUXBENCH_CONNECTION = 'http://127.0.0.1:16224/run/fluxbenchd/full.sock';

      await expect(benchmarkService.buildBenchdClient()).to.be.rejectedWith('FLUXBENCH_CONNECTION must be unix:///<socket path>');
    });

    it('should refuse a FLUXBENCH_CONNECTION that names no socket path', async () => {
      process.env.FLUXBENCH_CONNECTION = 'unix:///';

      await expect(benchmarkService.buildBenchdClient()).to.be.rejectedWith('FLUXBENCH_CONNECTION must be unix:///<socket path>');
    });
  });

  describe('executeCall tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called properly with no parameters', async () => {
      const executeCallResult = await benchmarkService.executeCall('getstatus');
      expect(executeCallResult).to.be.an('object');
      expect(executeCallResult.status).to.equal('success');
      expect(executeCallResult.data).to.equal('called');
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'getstatus', { params: [] });
    });

    it('should return a sucessful response if called properly with parameters', async () => {
      const params = ['test', 10, '192.168.0.0'];

      const executeCallResult = await benchmarkService.executeCall('getstatus', params);

      expect(executeCallResult).to.be.an('object');
      expect(executeCallResult.status).to.equal('success');
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'getstatus', { params });
    });

    it('should throw error if called function does not exist', async () => {
      benchmarkStub.rejects(new Error('Invalid Method: testing123'));

      const expectedErrorMessage = {
        status: 'error',
        data: {
          code: undefined,
          message: 'Invalid Method: testing123',
          name: 'Error',
        },
      };
      const executeCallRes = await benchmarkService.executeCall('testing123');

      expect(executeCallRes).to.eql(expectedErrorMessage);
    });

    it('should throw error if parameter is not an iterable', async () => {
      benchmarkStub.rejects(new Error('Params must be an Array'));

      const params = {
        test: 'test1',
        test2: 'test3',
      };
      const expectedErrorMessage = {
        status: 'error',
        data: {
          code: undefined,
          name: 'Error',
          message: 'Params must be an Array',
        },
      };
      const executeCallRes = await benchmarkService.executeCall('getstatus', params);

      expect(executeCallRes).to.eql(expectedErrorMessage);
    });
  });

  describe('app request tests', () => {
    const appCalls = [
      ['getPublicKey', 'getpublickey'],
      ['decryptRSAMessage', 'decryptrsamessage'],
      ['encryptMessage', 'encryptmessage'],
      ['decryptMessage', 'decryptmessage'],
    ];
    const validRequest = {
      fluxID: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
      appName: 'my-app1',
      message: 'aGVsbG8=',
      blockHeight: 2000000,
    };
    const refused = {
      status: 'error',
      data: { code: undefined, name: undefined, message: 'Invalid app name or owner' },
    };
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    appCalls.forEach(([fn, rpc]) => {
      it(`${fn} should send a request with a valid app name and owner`, async () => {
        const message = JSON.stringify(validRequest);

        const result = await benchmarkService[fn](message);

        expect(result).to.eql({ status: 'success', data: 'called' });
        sinon.assert.calledOnceWithExactly(benchmarkStub, rpc, { params: [message] });
      });

      [
        ['an invalid app name', { appName: 'my_app' }],
        ['an invalid owner', { fluxID: 'my-owner' }],
      ].forEach(([description, change]) => {
        it(`${fn} should refuse a request with ${description}`, async () => {
          const message = JSON.stringify({ ...validRequest, ...change });

          const result = await benchmarkService[fn](message);

          expect(result).to.eql(refused);
          sinon.assert.notCalled(benchmarkStub);
        });
      });

      ['not json', 'null', '"myapp"', '[]'].forEach((message) => {
        it(`${fn} should refuse ${message} as a request`, async () => {
          const result = await benchmarkService[fn](message);

          expect(result).to.eql(refused);
          sinon.assert.notCalled(benchmarkStub);
        });
      });
    });
  });

  describe('getStatus tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called without parameters', async () => {
      const getStatusResult = await benchmarkService.getStatus();

      expect(getStatusResult).to.be.an('object');
      expect(getStatusResult.status).to.equal('success');
      expect(getStatusResult.data).to.equal('called');
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('should call getstatus properly if response object is passed', async () => {
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.getStatus(undefined, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
    });
  });

  describe('restartNodeBenchmarks tests', () => {
    let benchmarkStub;
    let verificationHelperStub;

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    // No need to test specific privilege - function has been tested in verification helper
    it('should return a sucessful response if called without parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };

      const restartNodeBenchmarksResult = await benchmarkService.restartNodeBenchmarks(req);

      expect(restartNodeBenchmarksResult).to.be.an('object');
      expect(restartNodeBenchmarksResult.status).to.equal('success');
      expect(restartNodeBenchmarksResult.data).to.equal('called');
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    });

    it('should return a sucessful response if called with parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.restartNodeBenchmarks(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    });

    it('should return an access denied response if called without parameters by an unauthorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uV',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBx=',
          },
        },
      };
      const restartNodeBenchmarksResult = await benchmarkService.restartNodeBenchmarks(req);

      expect(restartNodeBenchmarksResult).to.be.an('object');
      expect(restartNodeBenchmarksResult.status).to.equal('error');
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
      sinon.assert.notCalled(benchmarkStub);
    });
  });

  describe('signFluxTransaction tests', () => {
    let benchmarkStub;
    let verificationHelperStub;

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called without parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
        params: {
          hexstring: '0x0123ABCDF',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.signFluxTransaction(req, mockResponse);

      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'signzelnodetransaction', { params: [req.params.hexstring] });
    });

    it('should return a sucessful response if called with parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uZ',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNx7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
        params: {
          hexstring: '0x0123ABCDF',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.signFluxTransaction(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'signzelnodetransaction', { params: [req.params.hexstring] });
    });

    it('should return an access denied response if called without parameters by an unauthorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
        params: {
          hexstring: '0x0123ABCDF',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedErrorMessage = {
        status: 'error',
        data: {
          code: 401,
          name: 'Unauthorized',
          message: 'Unauthorized. Access denied.',
        },
      };

      await benchmarkService.signFluxTransaction(req, mockResponse);

      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedErrorMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.notCalled(benchmarkStub);
    });
  });

  describe.skip('signFluxTransactionPost tests', () => {
    // TODO: These tests are going to be altered when we're switching all requests from streams to body.parse.
    // As they are right now - it's almost impossible to test without actually starting the deamon or without using hacky workarounds

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should sign flux transaction if called properly', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);

      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
        params: {
          hexstring: '0x0123ABCDF',
        },
      };
      const mockStream = new PassThrough();
      mockStream.push(JSON.stringify(req));
      mockStream.end();
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.signFluxTransactionPost(mockStream, mockResponse);

      sinon.assert.calledOnce(mockResponse.json);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
    });
  });

  describe('help tests', () => {
    let benchmarkStub;

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called with response', async () => {
      const req = {
        params: {
          command: 'testing',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.help(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'help', { params: [req.params.command] });
    });

    it('should return a sucessful response if called with paramaters in query', async () => {
      const req = {
        params: {
          test: 'something',
        },
        query: {
          command: 'test',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.help(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'help', { params: [req.query.command] });
    });

    it('should return a sucessful response if called without parameters in query or params', async () => {
      const req = {
        params: {
          test: 'something',
        },
        query: {
          test2: 'test3',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.help(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'help', { params: [''] });
    });
  });

  describe('stop tests', () => {
    let benchmarkStub;
    let verificationHelperStub;

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called without parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };

      const signFluxTransactionResult = await benchmarkService.stop(req);

      expect(signFluxTransactionResult).to.be.an('object');
      expect(signFluxTransactionResult.status).to.equal('success');
      expect(signFluxTransactionResult.data).to.equal('called');
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('should return a sucessful response if called with parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uZ',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNx7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.stop(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
    });

    it('should return an access denied response if called without parameters by an unauthorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };
      const signFluxTransactionResult = await benchmarkService.stop(req);

      expect(signFluxTransactionResult).to.be.an('object');
      expect(signFluxTransactionResult.status).to.equal('error');
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.notCalled(benchmarkStub);
    });
  });

  describe('getBenchmarks tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called without parameters', async () => {
      const getBenchmarksResult = await benchmarkService.getBenchmarks();

      expect(getBenchmarksResult).to.be.an('object');
      expect(getBenchmarksResult.status).to.equal('success');
      expect(getBenchmarksResult.data).to.equal('called');
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('should call getstatus properly if response object is passed', async () => {
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.getBenchmarks(undefined, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
    });
  });

  describe('getInfo tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called without parameters', async () => {
      const getInfoResult = await benchmarkService.getInfo();

      expect(getInfoResult).to.be.an('object');
      expect(getInfoResult.status).to.equal('success');
      expect(getInfoResult.data).to.equal('called');
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('should call getstatus properly if response object is passed', async () => {
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.getInfo(undefined, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
    });
  });

  describe('getPublicIp tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called without parameters', async () => {
      const getPublicIpResult = await benchmarkService.getPublicIp();

      expect(getPublicIpResult).to.be.an('object');
      expect(getPublicIpResult.status).to.equal('success');
      expect(getPublicIpResult.data).to.equal('called');
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('should call getstatus properly if response object is passed', async () => {
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.getPublicIp(undefined, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
    });
  });

  describe('nodeAuthEncrypt tests', () => {
    let runStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      runStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should ask encryptmessage under the node-auth identity and answer the ciphertext', async () => {
      runStub.resolves('{"message":"rEiRvMwsSgr1k8Fe/CFsHw==","status":"ok"}');

      const result = await benchmarkService.nodeAuthEncrypt('x');

      expect(result).to.equal('rEiRvMwsSgr1k8Fe/CFsHw==');
      sinon.assert.calledOnce(runStub);
      const [rpc, { params }] = runStub.firstCall.args;
      expect(rpc).to.equal('encryptmessage');
      expect(JSON.parse(params[0])).to.eql({
        fluxID: 'ARCANEOS_NODE_AUTH', appName: 'ARCANEOS_SYSTEM', message: 'x', blockHeight: 0,
      });
    });

    it('should answer the ciphertext when the client has already parsed the result', async () => {
      runStub.resolves({ message: 'abc=', status: 'ok' });

      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal('abc=');
    });

    it('should answer null when fluxbench refuses the identity', async () => {
      runStub.rejects(new Error('System not Secure'));

      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal(null);
    });

    it('should answer null for a result that is not ok or carries no ciphertext', async () => {
      runStub.onCall(0).resolves('{"message":"abc=","status":"error"}');
      runStub.onCall(1).resolves('{"status":"ok"}');
      runStub.onCall(2).resolves('not json');

      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal(null);
      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal(null);
      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal(null);
    });
  });
});
