const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');

describe('containerStartGate', () => {
  let gate;
  const held = () => {
    let end;
    const promise = new Promise((resolve) => { end = resolve; });
    return { promise, end };
  };
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });

  beforeEach(() => {
    // Its state is the module's, so each test loads its own.
    gate = proxyquire('../../ZelBack/src/services/utils/containerStartGate', {});
  });

  it('starts a container at once when no check runs', async () => {
    expect(await gate.start('web_app', async () => 'started')).to.equal('started');
  });

  it('holds a start until the check under way has ended', async () => {
    const check = held();
    const running = gate.whileNoneStarts(() => check.promise);
    const startContainer = sinon.stub().resolves();
    const started = gate.start('web_app', startContainer);
    await settle();
    sinon.assert.notCalled(startContainer);

    check.end();
    await running;
    await started;

    sinon.assert.calledOnce(startContainer);
  });

  it('starts a container after a check that threw', async () => {
    const running = gate.whileNoneStarts(async () => { throw new Error('docker did not answer'); }).then(() => null, (error) => error);

    expect(await gate.start('web_app', async () => 'started')).to.equal('started');
    expect((await running).message).to.equal('docker did not answer');
  });

  it('runs no check while a container is being started, and one after', async () => {
    const starting = held();
    const started = gate.start('web_app', () => starting.promise);
    const check = sinon.stub().resolves('checked');

    expect(await gate.whileNoneStarts(check)).to.equal(undefined);
    sinon.assert.notCalled(check);

    starting.end();
    await started;
    expect(await gate.whileNoneStarts(check)).to.equal('checked');
  });

  it('counts a start that failed as ended', async () => {
    await gate.start('web_app', async () => { throw new Error('port in use'); }).catch(() => {});

    expect(await gate.whileNoneStarts(async () => 'checked')).to.equal('checked');
  });

  it('refuses a start, and says why, until it is told not to', async () => {
    const startContainer = sinon.stub().resolves('started');
    gate.refuse('the CPU is wrong');

    const error = await gate.start('web_app', startContainer).then(() => null, (e) => e);
    expect(error.message).to.equal('Not starting web_app: the CPU is wrong');
    expect(gate.refusedBecause()).to.equal('the CPU is wrong');
    sinon.assert.notCalled(startContainer);

    gate.refuse(null);
    expect(await gate.start('web_app', startContainer)).to.equal('started');
  });

  it('refuses a start that waited for the check that made the refusal', async () => {
    const check = held();
    const running = gate.whileNoneStarts(async () => { await check.promise; gate.refuse('the CPU is wrong'); });
    const startContainer = sinon.stub().resolves();
    const started = gate.start('web_app', startContainer).then(() => null, (e) => e);

    check.end();
    await running;

    expect((await started).message).to.include('the CPU is wrong');
    sinon.assert.notCalled(startContainer);
  });
});
