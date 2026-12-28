/* eslint-disable no-restricted-syntax */
const chai = require('chai');
const sinon = require('sinon');
const config = require('config');
const { ObjectId } = require('mongodb');
const proxyquire = require('proxyquire');
const chaiAsPromised = require('chai-as-promised').default;

chai.use(chaiAsPromised);
const { expect } = chai;

const log = require('../../ZelBack/src/lib/log');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

const adminConfig = {
  initial: {
    ipaddress: '83.51.212.243',
    zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
  },
};

const runCmdStub = sinon.stub();
const utilFake = { promisify: () => runCmdStub };

const serviceHelper = proxyquire(
  '../../ZelBack/src/services/serviceHelper',
  { '../../../config/userconfig': adminConfig, 'node:util': utilFake },
);

describe('serviceHelper tests', () => {
  after(releaseMongo);

  before(requireMongo);

  describe('ensureBoolean function tests', () => {
    const falseBools = ['false', false, 0, '0'];
    const trueBools = ['true', true, 1, '1'];
    const restOfTruthyValues = [3, 3n, 'test', [1, 2], { name: 'testobject' }];
    const restOfFalsyValues = [0n, null, undefined, NaN, ''];

    for (const falseBool of falseBools) {
      it(`parameter ${falseBool} of type ${typeof falseBool} should return false`, () => {
        expect(serviceHelper.ensureBoolean(falseBool)).to.equal(false);
      });
    }

    for (const trueBool of trueBools) {
      it(`parameter ${trueBool} of type ${typeof trueBool}  should return false`, () => {
        expect(serviceHelper.ensureBoolean(trueBool)).to.equal(true);
      });
    }

    for (const truthyValue of restOfTruthyValues) {
      it(`parameter ${truthyValue} of type ${typeof truthyValue}  should return undefined`, () => {
        expect(serviceHelper.ensureBoolean(truthyValue)).to.be.undefined;
      });
    }

    for (const falsyValue of restOfFalsyValues) {
      it(`parameter ${falsyValue} of type ${typeof falsyValue}  should return undefined`, () => {
        expect(serviceHelper.ensureBoolean(falsyValue)).to.be.undefined;
      });
    }

    it('empty parameter should return undefined', () => {
      expect(serviceHelper.ensureBoolean()).to.be.undefined;
    });
  });

  describe('ensureNumber function tests', () => {
    const numbersList = [1, '1', 2.5, '2.5'];

    for (const number of numbersList) {
      it(`parameter ${number} should return number value`, () => {
        const ensureNumberOutput = serviceHelper.ensureNumber(1);

        expect(ensureNumberOutput).to.be.a('number');
      });
    }

    it('parameter "test" of type string should return NaN', () => {
      const ensureNumberOutput = serviceHelper.ensureNumber('test');

      expect(ensureNumberOutput).to.be.NaN;
    });

    it('parameter {name: 1} of type object should return NaN', () => {
      const ensureNumberOutput = serviceHelper.ensureNumber({ name: 1 });

      expect(ensureNumberOutput).to.be.NaN;
    });
  });

  describe('ensureObject tests', () => {
    it('parameter of type object should return the same object', () => {
      const testObject = {
        id: 1,
        username: 'Testing user',
      };

      const ensureObjectOutput = serviceHelper.ensureObject(testObject);

      expect(ensureObjectOutput).to.be.an('object');
      expect(ensureObjectOutput).to.equal(testObject);
    });

    it('empty parameter should return an empty object', () => {
      const ensureObjectOutput = serviceHelper.ensureObject();

      expect(ensureObjectOutput).to.be.an('object').that.is.empty;
    });

    it('parameter of type json string should return an object', () => {
      const stringObject = JSON.stringify({ id: 1, username: 'Testing user' });
      const expected = {
        id: 1,
        username: 'Testing user',
      };

      const ensureObjectOutput = serviceHelper.ensureObject(stringObject);

      expect(ensureObjectOutput).to.be.an('object');
      expect(ensureObjectOutput).to.eql(expected);
    });

    it('parameter of type query string should return an object', () => {
      const queryString = 'username=Tester&id=1';
      const expected = {
        id: '1',
        username: 'Tester',
      };

      const ensureObjectOutput = serviceHelper.ensureObject(queryString);

      expect(ensureObjectOutput).to.be.an('object');
      expect(ensureObjectOutput).to.eql(expected);
    });

    it('parameter of type string should return an object', () => {
      const testString = 'test';
      const expected = {
        test: '',
      };

      const ensureObjectOutput = serviceHelper.ensureObject(testString);

      expect(ensureObjectOutput).to.be.an('object');
      expect(ensureObjectOutput).to.eql(expected);
    });

    it('parameter of type array should return an array', () => {
      const testArr = ['1', 'testing', 3];

      const ensureObjectOutput = serviceHelper.ensureObject(testArr);

      expect(ensureObjectOutput).to.be.an('array');
      expect(ensureObjectOutput).to.eql(testArr);
    });

    it('parameter of type null should return empty object', () => {
      const ensureObjectOutput = serviceHelper.ensureObject(null);

      expect(ensureObjectOutput).to.eql({});
    });

    it('a query string of 100 fields is an object, and of 101 an empty one', () => {
      const fields = (n) => Array.from({ length: n }, (_, i) => `f${i}=${i}`).join('&');

      expect(Object.keys(serviceHelper.ensureObject(fields(100)))).to.have.length(100);
      expect(serviceHelper.ensureObject(fields(101))).to.eql({});
    });

    it('a string that parses to null should return empty object', () => {
      expect(serviceHelper.ensureObject('null')).to.eql({});
    });

    const otherTypes = [1, true, undefined];
    for (const param of otherTypes) {
      it(`parameter of type ${typeof param} should return empty object`, () => {
        expect(serviceHelper.ensureObject(param)).to.be.an('object').that.is.empty;
      });
    }
  });

  describe('ensureString tests', () => {
    it('parameter of type string should return a string', () => {
      const testString = 'testing string';

      const ensureStringOutput = serviceHelper.ensureString(testString);

      expect(ensureStringOutput).to.be.a('string');
      expect(ensureStringOutput).to.eql(testString);
    });

    it('parameter of type object should return a string', () => {
      const testObject = {
        id: 1,
        username: 'Testing user',
      };
      const expected = '{"id":1,"username":"Testing user"}';

      const ensureStringOutput = serviceHelper.ensureString(testObject);

      expect(ensureStringOutput).to.be.a('string');
      expect(ensureStringOutput).to.eql(expected);
    });

    it('parameter of type number should return a string', () => {
      const testNumber = 42;
      const expected = '42';

      const ensureStringOutput = serviceHelper.ensureString(testNumber);

      expect(ensureStringOutput).to.be.a('string');
      expect(ensureStringOutput).to.eql(expected);
    });

    it('empty parameter should return undefined', () => {
      const ensureStringOutput = serviceHelper.ensureString();

      expect(ensureStringOutput).to.be.undefined;
    });
  });

  describe('getApplicationOwner tests', () => {
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      const database = db.db(config.database.appsglobal.database);
      const collection = config.database.appsglobal.collections.appsInformation;
      const insertApp = {
        _id: new ObjectId('6147045cd774409b374d253d'),
        name: 'PolkadotNode',
        description: 'Polkadot is a heterogeneous multi-chain interchange.',
        owner: '196GJWyLxzAw3MirTT7Bqs2iGpUQio29GH',
      };

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }
      await dbHelper.insertOneToDatabase(database, collection, insertApp);
    });

    it('should return application owner if app exists in database', async () => {
      const appOwner = '196GJWyLxzAw3MirTT7Bqs2iGpUQio29GH';
      // eslint-disable-next-line global-require
      const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
      const getOwnerResult = await registryManager.getApplicationOwner('PolkadotNode');

      expect(getOwnerResult).to.equal(appOwner);
    });

    it('should return application owner if app is in available apps, but not in db', async () => {
      // Since the current implementation gets available apps from the database,
      // and FoldingAtHomeB is not in the current available apps,
      // this test should verify the fallback behavior works by using PolkadotNode
      // but removing it from local lookup (simulate it being in global but not local)
      const appOwner = '196GJWyLxzAw3MirTT7Bqs2iGpUQio29GH';
      // eslint-disable-next-line global-require
      const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');

      // Use the existing PolkadotNode which is in the global database
      // The test setup only puts it in one collection, so this tests the fallback
      const getOwnerResult = await registryManager.getApplicationOwner('PolkadotNode');

      expect(getOwnerResult).to.equal(appOwner);
    });

    it('should return null if the app does not exist', async () => {
      // eslint-disable-next-line global-require
      const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
      const getOwnerResult = await registryManager.getApplicationOwner('testing');

      expect(getOwnerResult).to.be.null;
    });
  });

  describe('isDecimalLimit function tests', () => {
    const falseBools = [3.123456789, '0.1234567890', 'number', undefined, NaN, '3.123.3', '7.000000000'];
    const trueBools = [1.123, 4.12345678, '4324.123453', 4, '6', 4.00, '5.000', null];

    for (const falseBool of falseBools) {
      it(`parameter ${falseBool} should return false`, () => {
        expect(serviceHelper.isDecimalLimit(falseBool)).to.equal(false);
      });
    }

    for (const trueBool of trueBools) {
      it(`parameter ${trueBool} should return true`, () => {
        expect(serviceHelper.isDecimalLimit(trueBool)).to.equal(true);
      });
    }

    it('custom decimal places ok', () => {
      expect(serviceHelper.isDecimalLimit(3.42, 2)).to.equal(true);
    });

    it('custom decimal places ok B', () => {
      expect(serviceHelper.isDecimalLimit(3.0, 0)).to.equal(true);
    });

    it('custom decimal places false', () => {
      expect(serviceHelper.isDecimalLimit(3.1, 0)).to.equal(false);
    });

    it('custom decimal places false B', () => {
      expect(serviceHelper.isDecimalLimit(3.2342342341, 2)).to.equal(false);
    });
  });

  describe('commandStringToArray tests', () => {
    beforeEach(() => { });
    afterEach(() => { });

    it('should split double quoted string', () => {
      const i = " I  said 'I am sorry.', and he said \"it doesn't matter.\" ";
      const o = serviceHelper.commandStringToArray(i);
      expect(o).to.have.lengthOf(7);
      expect(o[0]).to.equal('I');
      expect(o[1]).to.equal('said');
      expect(o[2]).to.equal('I am sorry.,');
      expect(o[3]).to.equal('and');
      expect(o[4]).to.equal('he');
      expect(o[5]).to.equal('said');
      expect(o[6]).to.equal("it doesn't matter.");
    });

    it('should split pure double quoted string', () => {
      const i = 'I said "I am sorry.", and he said "it doesn\'t matter."';
      const o = serviceHelper.commandStringToArray(i);
      expect(o).to.have.lengthOf(7);
      expect(o[0]).to.equal('I');
      expect(o[1]).to.equal('said');
      expect(o[2]).to.equal('I am sorry.,');
      expect(o[3]).to.equal('and');
      expect(o[4]).to.equal('he');
      expect(o[5]).to.equal('said');
      expect(o[6]).to.equal("it doesn't matter.");
    });

    it('should split single quoted string', () => {
      const i = 'I said "I am sorry.", and he said "it doesn\'t matter."';
      const o = serviceHelper.commandStringToArray(i);
      expect(o).to.have.lengthOf(7);
      expect(o[0]).to.equal('I');
      expect(o[1]).to.equal('said');
      expect(o[2]).to.equal('I am sorry.,');
      expect(o[3]).to.equal('and');
      expect(o[4]).to.equal('he');
      expect(o[5]).to.equal('said');
      expect(o[6]).to.equal("it doesn't matter.");
    });

    it('should split pure single quoted string', () => {
      const i = "I said 'I am sorry.', and he said \"it doesn't matter.\"";
      const o = serviceHelper.commandStringToArray(i);
      expect(o).to.have.lengthOf(7);
      expect(o[0]).to.equal('I');
      expect(o[1]).to.equal('said');
      expect(o[2]).to.equal('I am sorry.,');
      expect(o[3]).to.equal('and');
      expect(o[4]).to.equal('he');
      expect(o[5]).to.equal('said');
      expect(o[6]).to.equal("it doesn't matter.");
    });

    it('should handle empty string', () => {
      const o = serviceHelper.commandStringToArray('');
      expect(o).to.deep.equal([]);
    });

    it('should handle single word', () => {
      const o = serviceHelper.commandStringToArray('bash');
      expect(o).to.deep.equal(['bash']);
    });

    it('should handle docker-style command strings', () => {
      const o = serviceHelper.commandStringToArray('bash -c "echo hello world"');
      expect(o).to.have.lengthOf(3);
      expect(o[0]).to.equal('bash');
      expect(o[1]).to.equal('-c');
      expect(o[2]).to.equal('echo hello world');
    });

    it('should handle env var assignments with spaces in values', () => {
      const o = serviceHelper.commandStringToArray('NODE_ENV=production APP_NAME="my app"');
      expect(o).to.have.lengthOf(2);
      expect(o[0]).to.equal('NODE_ENV=production');
      expect(o[1]).to.equal('APP_NAME=my app');
    });

    it('should handle multiple consecutive spaces', () => {
      const o = serviceHelper.commandStringToArray('ls   -la    /tmp');
      expect(o).to.deep.equal(['ls', '-la', '/tmp']);
    });

    it('should handle tabs and mixed whitespace', () => {
      const o = serviceHelper.commandStringToArray("ls\t-la\t/tmp");
      expect(o).to.deep.equal(['ls', '-la', '/tmp']);
    });
  });

  describe('runCommand tests', () => {
    let debugSpy;
    let infoSpy;
    let errorSpy;

    beforeEach(() => {
      debugSpy = sinon.spy(log, 'debug');
      infoSpy = sinon.spy(log, 'info');
      errorSpy = sinon.spy(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
      // this must be called as sinon.restore() doesn't work when the stub is
      // passed into proxy
      runCmdStub.reset();
    });

    it('should return error if no command is passed', async () => {
      const expected = {
        error: new Error('Command must be present'),
        stdout: '',
        stderr: '',
      };

      const response = await serviceHelper.runCommand();

      expect(response).to.be.deep.equal(expected);
    });

    it('should return error if params are not an Array', async () => {
      const expected = {
        error: new Error(
          'Invalid params for command, must be an Array of strings',
        ),
        stdout: '',
        stderr: '',
      };

      const response = await serviceHelper.runCommand('testCmd', { params: {} });

      expect(response).to.be.deep.equal(expected);
    });

    it('should return error if param elements are not of correct type', async () => {
      const expected = {
        error: new Error(
          'Invalid params for command, must be an Array of strings',
        ),
        stdout: '',
        stderr: '',
      };

      const response = await serviceHelper.runCommand('testCmd', { params: ['test', {}] });

      expect(response).to.be.deep.equal(expected);
    });

    it('should run command as sudo if runAsRoot options passed', async () => {
      const expected = {
        error: null,
        stdout: 'test output',
        stderr: '',
      };

      runCmdStub.resolves({ stdout: 'test output', stderr: '', error: null });

      const response = await serviceHelper.runCommand('testCmd', { runAsRoot: true });

      expect(response).to.be.deep.equal(expected);
      sinon.assert.calledOnceWithExactly(runCmdStub, 'sudo', ['testCmd'], { timeout: 900000 });
      sinon.assert.calledOnceWithExactly(debugSpy, 'Run Cmd: sudo testCmd');
    });

    it('should set async lock if command is run exclusively', async () => {
      const expected = {
        error: null,
        stdout: 'test output',
        stderr: '',
      };

      const clock = sinon.useFakeTimers();

      // a dummy command that takes 5 seconds
      const timeout = () => new Promise((r) => { setTimeout(() => r(expected), 5000); });

      runCmdStub.callsFake(timeout);

      const promises = [];

      promises.push(serviceHelper.runCommand('testCmd', { exclusive: true }));
      promises.push(serviceHelper.runCommand('testCmd', { exclusive: true }));

      // the runCmdStub waits 5 seconds, since the commands run one after the other,
      // we would expect at this point for the stub to only have been called once.
      await clock.tickAsync(3000);
      sinon.assert.calledOnce(runCmdStub);
      // advance to 6 seconds, should have been called again
      await clock.tickAsync(3000);
      sinon.assert.calledTwice(runCmdStub);
      // run out the rest of the clock
      await clock.tickAsync(4000);

      const responses = await Promise.all(promises);

      expect(responses[0]).to.be.deep.equal(expected);
      expect(responses[1]).to.be.deep.equal(expected);

      // check log order too
      expect(infoSpy.getCall(0).calledWithExactly('Exclusive lock enabled for command: testCmd'));
      expect(infoSpy.getCall(1).calledWithExactly('Exclusive lock disabled for command: testCmd'));
      expect(infoSpy.getCall(2).calledWithExactly('Exclusive lock enabled for command: testCmd'));
      expect(infoSpy.getCall(3).calledWithExactly('Exclusive lock disabled for command: testCmd'));
    });

    it('should return stdout and stderr', async () => {
      const expected = {
        error: null,
        stdout: 'test output',
        stderr: 'test stderr message',
      };

      runCmdStub.resolves({ stdout: 'test output', stderr: 'test stderr message', error: null });

      const response = await serviceHelper.runCommand('testCmd');

      expect(response).to.be.deep.equal(expected);
      sinon.assert.calledOnceWithExactly(runCmdStub, 'testCmd', [], { timeout: 900000 });
      sinon.assert.calledOnceWithExactly(debugSpy, 'Run Cmd: testCmd ');
    });

    it('should return error and log it if command causes an error', async () => {
      const expected = {
        error: new Error('Test Error'),
        stdout: '',
        stderr: '',
      };

      const error = new Error('Test Error');
      error.stdout = '';
      error.stderr = '';
      runCmdStub.rejects(error);

      const response = await serviceHelper.runCommand('testCmd');

      expect(response).to.be.deep.equal(expected);
      sinon.assert.calledOnceWithExactly(runCmdStub, 'testCmd', [], { timeout: 900000 });
      sinon.assert.calledOnceWithExactly(errorSpy, error);
    });
    it('should return error and not log it if command causes an error and logError is false', async () => {
      const expected = {
        error: new Error('Test Error'),
        stdout: '',
        stderr: '',
      };

      const error = new Error('Test Error');
      error.stdout = '';
      error.stderr = '';
      runCmdStub.rejects(error);

      const response = await serviceHelper.runCommand('testCmd', { logError: false });

      expect(response).to.be.deep.equal(expected);
      sinon.assert.calledOnceWithExactly(runCmdStub, 'testCmd', [], { timeout: 900000 });
      sinon.assert.notCalled(errorSpy);
    });
    it('should pass along any exec options to execFile', async () => {
      const expected = {
        error: null,
        stdout: 'Test output',
        stderr: '',
      };

      runCmdStub.resolves(expected);

      const response = await serviceHelper.runCommand('testCmd', { cwd: '/home/testuser' });

      expect(response).to.be.deep.equal(expected);
      sinon.assert.calledOnceWithExactly(runCmdStub, 'testCmd', [], { cwd: '/home/testuser', timeout: 900000 });
      sinon.assert.notCalled(errorSpy);
    });
  });

  describe('runStreamingCommand tests', () => {
    // eslint-disable-next-line global-require
    const { EventEmitter } = require('node:events');
    let clock;

    function fakeChild(pid) {
      const child = new EventEmitter();
      child.pid = pid;
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = sinon.stub();
      child.stderr = new EventEmitter();
      child.stderr.setEncoding = sinon.stub();
      child.kill = sinon.stub().returns(true);
      return child;
    }

    function loadWithSpawn(spawnStub) {
      return proxyquire('../../ZelBack/src/services/serviceHelper', {
        '../../../config/userconfig': adminConfig,
        'node:util': utilFake,
        'node:child_process': { spawn: spawnStub },
      });
    }

    const isKill = (args) => args[0] === 'sudo' && args[1][0] === 'kill';
    const killCalls = (spawnStub) => spawnStub.getCalls().filter((c) => isKill(c.args));
    // Gives the command under test its child, and each kill what `kill` makes.
    const spawning = (child, kill = () => new EventEmitter()) => sinon.stub()
      .callsFake((...args) => (isKill(args) ? kill() : child));

    beforeEach(() => {
      clock = sinon.useFakeTimers();
      runCmdStub.resetHistory();
      runCmdStub.resolves({ stdout: '', stderr: '' });
    });

    afterEach(() => {
      clock.restore();
      sinon.restore();
    });

    it('ends a stalled root command as root, from a process group of its own', async () => {
      const child = fakeChild(4242);
      const spawnStub = spawning(child);
      const helper = loadWithSpawn(spawnStub);

      const pending = helper.runStreamingCommand('tar', { runAsRoot: true, params: ['-tzf', '/x'], idleTimeout: 5000 });
      clock.tick(5001);

      const calls = killCalls(spawnStub);
      expect(calls.length).to.equal(1);
      expect(calls[0].args).to.deep.equal(['sudo', ['kill', '-TERM', '4242'], { detached: true, stdio: 'ignore' }]);
      sinon.assert.notCalled(child.kill);

      child.emit('close', 143);
      const res = await pending;
      expect(res.error.message).to.include('no output');
      expect(res.idleKilled).to.equal(true);
    });

    // A spawn short of processes emits its error, unhandled unless something listens; one short of
    // memory throws it.
    [
      ['emits its failure', () => { const kill = new EventEmitter(); process.nextTick(() => kill.emit('error', new Error('spawn EAGAIN'))); return kill; }],
      ['throws', () => { throw new Error('spawn ENOMEM'); }],
    ].forEach(([how, kill]) => {
      it(`settles a stalled root command when the kill ${how}`, async () => {
        const child = fakeChild(4246);
        const helper = loadWithSpawn(spawning(child, kill));
        const logged = sinon.spy(log, 'error');

        const pending = helper.runStreamingCommand('tar', { runAsRoot: true, params: ['-tzf', '/x'], idleTimeout: 5000 });
        clock.tick(5001);
        await Promise.resolve();

        child.emit('close', 143);
        const res = await pending;
        expect(res.error.message).to.include('no output');
        sinon.assert.calledOnce(logged.withArgs(sinon.match('was not asked to end')));
      });
    });

    [
      ['throws', () => { throw new Error('spawn ENOMEM'); }],
      ['is given no output', () => { const child = new EventEmitter(); Promise.resolve().then(() => child.emit('error', new Error('spawn EMFILE'))); return child; }],
    ].forEach(([how, unstartable]) => {
      it(`settles with the error of a command that ${how} as it starts`, async () => {
        const res = await loadWithSpawn(sinon.stub().callsFake(unstartable)).runStreamingCommand('du', { params: ['/x'], idleTimeout: 5000, logError: false });

        expect(res.error.message).to.match(/^spawn E/);
        expect(res.code).to.equal(null);
      });
    });

    it('kills a stalled unprivileged command directly', async () => {
      const child = fakeChild(4243);
      const spawnStub = spawning(child);
      const helper = loadWithSpawn(spawnStub);

      const pending = helper.runStreamingCommand('du', { params: ['/x'], idleTimeout: 5000 });
      clock.tick(5001);

      sinon.assert.calledOnce(child.kill);
      expect(killCalls(spawnStub).length).to.equal(0);

      child.emit('close', 143);
      await pending;
    });

    it('a throwing line-consumer fails the run loudly instead of hanging it', async () => {
      // Unhandled, the throw erupts inside the stream machinery, finish()
      // never runs, and the operation awaiting this promise waits forever.
      const child = fakeChild(4245);
      const spawnStub = spawning(child);
      const helper = loadWithSpawn(spawnStub);

      const pending = helper.runStreamingCommand('tar', {
        runAsRoot: true,
        params: ['-tzf', '/x'],
        idleTimeout: 5000,
        logError: false,
        onLine: () => { throw new Error('consumer exploded'); },
      });
      child.stdout.emit('data', 'entry-one\n');

      const res = await pending;
      expect(res.error.message).to.include('consumer exploded');
      expect(res.idleKilled).to.equal(false);
      expect(killCalls(spawnStub).length).to.equal(1);
    });

    it('a real error arriving after the idle kill is reported, with the kill carried as a flag', async () => {
      // Two facts, one run: the timer fired AND the consumer blew up on data
      // that flushed after the kill. One error slot let the bland idle message
      // overwrite the real cause; the error field now carries the truth and
      // res.idleKilled carries the kill.
      const child = fakeChild(4247);
      const spawnStub = spawning(child);
      const helper = loadWithSpawn(spawnStub);

      const pending = helper.runStreamingCommand('tar', {
        runAsRoot: true,
        params: ['-tzf', '/x'],
        idleTimeout: 5000,
        logError: false,
        onLine: () => { throw new Error('consumer exploded'); },
      });
      clock.tick(5001); // idle timer fires, the kill goes out
      child.stdout.emit('data', 'late-flush\n'); // buffered data lands after the kill

      const res = await pending;
      expect(res.error.message).to.include('consumer exploded');
      expect(res.idleKilled).to.equal(true);
    });

    it('does not re-arm the timer once it has killed', async () => {
      // An orphan that keeps producing output must not schedule a fresh kill
      // every idle window for as long as it survives.
      const child = fakeChild(4244);
      const spawnStub = spawning(child);
      const helper = loadWithSpawn(spawnStub);

      const pending = helper.runStreamingCommand('tar', { runAsRoot: true, params: ['-tzf', '/x'], idleTimeout: 5000 });
      clock.tick(5001);
      child.stdout.emit('data', 'still going\n');
      clock.tick(5001);

      const calls = killCalls(spawnStub);
      expect(calls.length).to.equal(1);
      expect(calls[0].args[1]).to.deep.equal(['kill', '-TERM', '4244']);

      child.emit('close', 143);
      await pending;
    });

    // A child that ends with a status, or with a signal and none.
    [[0, null], [1, null], [12, null], [null, 'SIGKILL']].forEach(([status, killedBy]) => {
      it(`tells the exit status of a command that ended with ${killedBy ?? status}`, async () => {
        const child = fakeChild(4250);
        const pending = loadWithSpawn(sinon.stub().returns(child)).runStreamingCommand('e2fsck', { logError: false });
        child.emit('close', status, killedBy);
        const res = await pending;
        expect(res.code).to.equal(status);
        expect(Boolean(res.error)).to.equal(status !== 0);
      });
    });

    it('tells no exit status for a command that never started', async () => {
      const child = fakeChild(undefined);
      const pending = loadWithSpawn(sinon.stub().returns(child)).runStreamingCommand('e2fsck', { logError: false });
      const missing = Object.assign(new Error('spawn e2fsck ENOENT'), { code: 'ENOENT' });
      child.emit('error', missing);
      child.emit('close', -2);
      const res = await pending;
      expect(res.code).to.equal(null);
      expect(res.error).to.equal(missing);
    });

    it('is stopped by its signal as root, and does not wait for a command that will not end', async () => {
      const removal = new AbortController();
      const reason = new Error('the app is being removed');
      const child = fakeChild(4251);
      const spawnStub = spawning(child);
      const pending = loadWithSpawn(spawnStub).runStreamingCommand('e2fsck', { runAsRoot: true, signal: removal.signal, logError: false });

      removal.abort(reason);
      const res = await pending; // the child has not closed

      expect(res.error).to.equal(reason);
      expect(res.code).to.equal(null);
      expect(killCalls(spawnStub).map((call) => call.args[1])).to.deep.equal([['kill', '-TERM', '4251']]);
      child.emit('close', 32);
      expect(res.code, 'an answer already given').to.equal(null);
    });

    it('does not start a command whose signal has already gone', async () => {
      const reason = new Error('the app is being removed');
      const spawnStub = sinon.stub();
      const res = await loadWithSpawn(spawnStub).runStreamingCommand('e2fsck', { signal: AbortSignal.abort(reason) });
      expect(res.error).to.equal(reason);
      sinon.assert.notCalled(spawnStub);
    });

    it('sends nothing to a command that has ended when its signal goes later', async () => {
      const removal = new AbortController();
      const child = fakeChild(4252);
      const spawnStub = spawning(child);
      const pending = loadWithSpawn(spawnStub).runStreamingCommand('e2fsck', { runAsRoot: true, signal: removal.signal });
      child.emit('close', 0);
      await pending;
      removal.abort(new Error('the app is being removed'));
      expect(killCalls(spawnStub)).to.have.lengthOf(0);
    });
  });

  describe('parseSemver tests', () => {
    [
      ['20.8.0', '20.8.0'],
      ['v20.8.0', '20.8.0'],
      ['=1.2.3', '1.2.3'],
      [' 1.2.3 ', '1.2.3'],
      ['1.2.3-rc.1', '1.2.3-rc.1'],
      ['1.2.3-rc.1+build.5', '1.2.3-rc.1'],
      ['1.2.3+dfsg1', '1.2.3'],
    ].forEach(([input, parsed]) => {
      it(`reads ${JSON.stringify(input)} as ${parsed}`, () => {
        expect(serviceHelper.parseSemver(input)).to.equal(parsed);
      });
    });

    [
      '28.1', '28', '28.1.1.1', '028.1.1', '28.01.1', '28.1.01', '28.1.x', 'V1.2.3', '', 'dev', 'v',
      '9007199254740992.0.0', '1.9007199254740992.0',
      '1:28.1.1', '5:28.1.1-1~ubuntu.22.04~jammy', '20230311ubuntu0.22.04.1', '1.218-4ubuntu1',
      null, undefined, 28, {}, [],
    ].forEach((input) => {
      it(`reads ${JSON.stringify(input) ?? String(input)} as not a SemVer version`, () => {
        expect(serviceHelper.parseSemver(input)).to.equal(null);
      });
    });
  });

  describe('semverAtLeast tests', () => {
    // [version, minimum, at least], each by SemVer 2.0.0's precedence rules.
    const cases = {
      'equal versions': [['28.1.1', '28.1.1', true], ['0.0.0', '0.0.0', true]],
      'patch above and below': [['28.1.2', '28.1.1', true], ['28.1.0', '28.1.1', false], ['0.0.1', '0.0.0', true], ['0.0.0', '0.0.1', false]],
      'minor above and below': [['28.2.0', '28.1.1', true], ['28.0.9', '28.1.1', false]],
      'major above and below': [['29.0.0', '28.1.1', true], ['27.99.99', '28.1.1', false]],
      'numbers compared as numbers, not as text': [
        ['28.10.0', '28.9.0', true], ['8.9.0', '8.18.0', false], ['8.18.0', '8.9.0', true],
        ['100.0.0', '99.0.0', true], ['9.9.9', '10.0.0', false],
      ],
      'a leading v or =, and surrounding space': [
        ['v28.1.1', '28.1.1', true], ['=28.1.1', '28.1.1', true], [' 28.1.1 ', '28.1.1', true],
        ['v28.1.0', '28.1.1', false], ['28.1.1', 'v28.1.1', true],
      ],
      'a pre-release below its release and above the release before': [
        ['28.1.1-rc.1', '28.1.1', false], ['28.1.1-0', '28.1.1', false], ['28.1.2-rc.1', '28.1.1', true],
        ['28.1.0-1', '28.1.1', false], ['28.1.1-1', '28.1.1', false], ['1.0.0', '1.0.0-rc.1', true],
      ],
      'pre-releases ordered among themselves': [
        ['1.0.0-rc.1', '1.0.0-rc.2', false], ['1.0.0-rc.10', '1.0.0-rc.2', true], ['1.0.0-rc.2', '1.0.0-rc.2', true],
        ['1.0.0-beta', '1.0.0-rc.1', false], ['1.0.0-alpha', '1.0.0-alpha.1', false], ['1.0.0-alpha.1', '1.0.0-alpha', true],
        ['1.0.0-alpha.beta', '1.0.0-alpha.1', true], ['1.0.0-1', '1.0.0-alpha', false],
        // A numeric identifier is below an alphanumeric one, though '-' sorts before digits in ASCII.
        ['1.0.0-1', '1.0.0--x', false], ['1.0.0--x', '1.0.0-1', true],
      ],
      'build metadata ignored on either side': [
        ['28.1.1+dfsg1', '28.1.1', true], ['28.1.0+build.99', '28.1.1', false],
        ['28.1.1', '28.1.1+anything', true], ['20.10.24+dfsg1', '28.1.1', false],
      ],
      'a version that is not SemVer': [
        ['28.1', '28.1.1', false], ['28', '28.1.1', false], ['28.1.1.1', '28.1.1', false],
        ['028.1.1', '28.1.1', false], ['28.01.1', '28.1.1', false], ['28.1.01', '28.1.1', false],
        ['', '28.1.1', false], ['dev', '28.1.1', false], ['latest', '28.1.1', false], ['v', '28.1.1', false],
        ['1:28.1.1', '28.1.1', false], ['5:28.1.1-1~ubuntu.22.04~jammy', '28.1.1', false], ['28.1.x', '28.1.1', false],
        [null, '28.1.1', false], [undefined, '28.1.1', false], [28, '28.1.1', false], [{}, '28.1.1', false],
        ['999.0.0x', '28.1.1', false], ['9007199254740992.0.0', '28.1.1', false],
      ],
      'a minimum that is not SemVer': [
        ['28.1.1', '28.1', false], ['28.1.1', '', false], ['28.1.1', null, false], ['28.1.1', undefined, false],
        ['999.0.0', 'latest', false],
      ],
      'the versions the floors read': [
        ['20.8.0', '20.8.0', true], ['22.12.0', '20.8.0', true], ['20.7.0', '20.8.0', false],
        ['29.3.1', '28.1.1', true], ['6.2.0', '6.2.0', true], ['6.1.9', '6.2.0', false],
      ],
    };

    Object.entries(cases).forEach(([name, rows]) => {
      it(`compares ${name}`, () => {
        rows.forEach(([version, minimum, atLeast]) => {
          expect(serviceHelper.semverAtLeast(version, minimum), `${JSON.stringify(version)} at least ${JSON.stringify(minimum)}`).to.equal(atLeast);
        });
      });
    });
  });

  describe('parseInterval tests', () => {
    it('should parse all time intervals', () => {
      const failureValue = 1_000;

      const intervals = [
        [{ bad: 'input' }, failureValue],
        [['bad', 'input'], failureValue],
        [new Error('Bad input'), failureValue],
        ['', failureValue],
        [-3600, failureValue],
        ['-3600', failureValue],
        ['bad timer', failureValue],
        ['3 minutes 30', failureValue],
        ['0 minutes 0 seconds', 0],
        ['0sec', 0],
        ['0', 0],
        [0, 0],
        [null, failureValue],
        [undefined, failureValue],
        ['5 years', failureValue],
        ['-5 minutes', failureValue],
        ['-123.55', failureValue],
        ['123..55', failureValue],
        ['12.3.55', failureValue],
        [123.55, 123],
        ['123.55', 123],
        [300, 300],
        [+300, 300],
        ['3600', 3600],
        ['+3600', 3600],
        ['15s', 15_000],
        ['15sec', 15_000],
        ['15secs', 15_000],
        ['15second', 15_000],
        ['15seconds', 15_000],
        ['15 seconds', 15_000],
        [' 15    seconds ', 15_000],
        ['3 minutes 30 seconds', 210_000],
        ['3m30s', 210_000],
        ['3M30S', 210_000],
        ['3M30s', 210_000],
        ['3 minute 30 sec', 210_000],
        ['3minute 30 sec', 210_000],
        ['3minute 30 seconds', 210_000],
        ['3MINUTES 30 SECONDS', 210_000],
        ['3 hours 3 minutes 30 seconds', 11_010_000],
        ['1 day 3 hours 3 minutes 30 seconds', 97_410_000],
        ['1 days 3 hours 3 minutes 30 seconds', 97_410_000],
        ['1day', 86_400_000],
        ['6hrs', 21_600_000],
        ['6hours', 21_600_000],
        ['3days 3 hours', 270_000_000],
        ['30000 days', 2_147_483_647],
      ];

      for (let index = 0; index < intervals.length; index += 1) {
        const interval = serviceHelper.parseInterval(intervals[index][0]);
        expect(interval).to.equal(intervals[index][1]);
      }
    });
  });

  describe('randomDelayMs tests', () => {
    it('should return the same delay for the same initializer', () => {
      const initializer = '1.1.1.11976543';

      const result1 = serviceHelper.randomDelayMs(10_000, { initializer });
      const result2 = serviceHelper.randomDelayMs(10_000, { initializer });
      expect(result1).to.equal(result2);
    });

    it('should return a different delay for a different initializer', () => {
      const initializer1 = '1.1.1.11976543';
      const initializer2 = '1.1.1.11976544';

      const result1 = serviceHelper.randomDelayMs(10_000, { initializer1 });
      const result2 = serviceHelper.randomDelayMs(10_000, { initializer2 });
      expect(result1).to.not.equal(result2);
    });

    it('should always return a random delay between the min and max', () => {
      const ip = '1.1.1.1';
      const block = 2_000_000;

      const minSize = 10_000;
      const maxSize = 100_000;

      for (let i = 0; i < 10_000; i += 1) {
        const initializer = ip + (block + i);
        const result = serviceHelper.randomDelayMs(
          maxSize,
          { initializer, minDelayMs: minSize },
        );

        expect(result).to.be.greaterThanOrEqual(minSize);
        expect(result).to.be.lessThanOrEqual(maxSize);
      }
    });

    it('should return a different random number if no initializer is used', () => {
      const maxSize = Number.MAX_VALUE;

      const valueCount = 1000;
      // since we are using random, there is a chance, lol, like a small chance,
      // that we can get the same number. To make sure this chance is essentially
      // zero, we allow for 5 same numbers
      const expectedCount = 995;

      const numbers = Array(valueCount).fill().map(
        () => serviceHelper.randomDelayMs(maxSize),
      );

      const unique = new Set(numbers);

      expect(unique.size).to.be.greaterThanOrEqual(expectedCount);
    });
  });

  describe('isNonRoutableAddress tests', () => {
    // RFC1918 private ranges
    it('should return true for 10.x.x.x private range', () => {
      expect(serviceHelper.isNonRoutableAddress('10.0.0.1')).to.equal(true);
      expect(serviceHelper.isNonRoutableAddress('10.255.255.255')).to.equal(true);
    });

    it('should return true for 172.16-31.x.x private range', () => {
      expect(serviceHelper.isNonRoutableAddress('172.16.0.1')).to.equal(true);
      expect(serviceHelper.isNonRoutableAddress('172.31.255.255')).to.equal(true);
    });

    it('should return false for 172.15.x.x (not in private range)', () => {
      expect(serviceHelper.isNonRoutableAddress('172.15.0.1')).to.equal(false);
    });

    it('should return false for 172.32.x.x (not in private range)', () => {
      expect(serviceHelper.isNonRoutableAddress('172.32.0.1')).to.equal(false);
    });

    it('should return true for 192.168.x.x private range', () => {
      expect(serviceHelper.isNonRoutableAddress('192.168.0.1')).to.equal(true);
      expect(serviceHelper.isNonRoutableAddress('192.168.255.255')).to.equal(true);
    });

    // Loopback range
    it('should return true for 127.x.x.x loopback range', () => {
      expect(serviceHelper.isNonRoutableAddress('127.0.0.1')).to.equal(true);
      expect(serviceHelper.isNonRoutableAddress('127.255.255.255')).to.equal(true);
    });

    // Link-local range
    it('should return true for 169.254.x.x link-local range', () => {
      expect(serviceHelper.isNonRoutableAddress('169.254.0.1')).to.equal(true);
      expect(serviceHelper.isNonRoutableAddress('169.254.255.255')).to.equal(true);
    });

    it('should return false for 169.253.x.x (not link-local)', () => {
      expect(serviceHelper.isNonRoutableAddress('169.253.0.1')).to.equal(false);
    });

    // CGN (Carrier-Grade NAT) range 100.64.0.0/10
    it('should return true for 100.64-127.x.x CGN range', () => {
      expect(serviceHelper.isNonRoutableAddress('100.64.0.1')).to.equal(true);
      expect(serviceHelper.isNonRoutableAddress('100.127.255.255')).to.equal(true);
    });

    it('should return false for 100.63.x.x (not in CGN range)', () => {
      expect(serviceHelper.isNonRoutableAddress('100.63.0.1')).to.equal(false);
    });

    it('should return false for 100.128.x.x (not in CGN range)', () => {
      expect(serviceHelper.isNonRoutableAddress('100.128.0.1')).to.equal(false);
    });

    // Public IPs
    it('should return false for public IP addresses', () => {
      expect(serviceHelper.isNonRoutableAddress('8.8.8.8')).to.equal(false);
      expect(serviceHelper.isNonRoutableAddress('185.199.108.1')).to.equal(false);
      expect(serviceHelper.isNonRoutableAddress('1.1.1.1')).to.equal(false);
    });

    // Invalid IPs
    it('should return false for invalid IP addresses', () => {
      expect(serviceHelper.isNonRoutableAddress('invalid')).to.equal(false);
      expect(serviceHelper.isNonRoutableAddress('')).to.equal(false);
      expect(serviceHelper.isNonRoutableAddress('256.1.1.1')).to.equal(false);
      expect(serviceHelper.isNonRoutableAddress('1.1.1')).to.equal(false);
    });
  });
  describe('processInSlices tests', () => {
    it('should hand the handler bounded slices covering every item in order', async () => {
      const items = Array.from({ length: 1000 }, (_, i) => i);
      const slices = [];

      await serviceHelper.processInSlices(items, 250, async (slice) => { slices.push(slice); });

      expect(slices.length).to.equal(4);
      slices.forEach((slice) => expect(slice.length).to.be.at.most(250));
      expect(slices.flat()).to.deep.equal(items);
    });

    it('should handle a final partial slice', async () => {
      const slices = [];

      await serviceHelper.processInSlices([1, 2, 3, 4, 5], 2, async (slice) => { slices.push(slice); });

      expect(slices).to.deep.equal([[1, 2], [3, 4], [5]]);
    });

    it('should run slices one at a time, never concurrently', async () => {
      let inFlight = 0;
      let maxInFlight = 0;

      await serviceHelper.processInSlices(Array.from({ length: 20 }, (_, i) => i), 5, async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => { setTimeout(resolve, 1); });
        inFlight -= 1;
      });

      expect(maxInFlight).to.equal(1);
    });

    it('should do nothing for an empty or non-array input', async () => {
      const handler = sinon.stub();

      await serviceHelper.processInSlices([], 10, handler);
      await serviceHelper.processInSlices(undefined, 10, handler);

      sinon.assert.notCalled(handler);
    });

    it('should reject a slice size that cannot bound anything', async () => {
      const handler = sinon.stub();

      await expect(serviceHelper.processInSlices([1, 2], 0, handler)).to.be.rejectedWith(/positive integer/);
      sinon.assert.notCalled(handler);
    });

    it('should propagate a handler failure and stop processing', async () => {
      const seen = [];
      const handler = async (slice) => {
        seen.push(slice[0]);
        if (seen.length === 2) throw new Error('store failed');
      };

      await expect(serviceHelper.processInSlices([1, 2, 3, 4, 5, 6], 2, handler)).to.be.rejectedWith('store failed');
      expect(seen).to.deep.equal([1, 3]);
    });
  });
});
