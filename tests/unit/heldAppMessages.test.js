const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { MongoNetworkTimeoutError } = require('mongodb');
const { resetGlobalState } = require('./fixtures/globalState');

describe('heldAppMessages tests', () => {
  const MAX_BYTES = 4000;
  const RETRY_MS = 60000;
  let held;
  let globalState;
  let clock;
  let published;

  const dbError = () => new MongoNetworkTimeoutError('connection timed out');
  const running = (ip, broadcastedAt, pad = 0) => ({
    data: {
      type: 'fluxapprunning', ip, broadcastedAt, apps: [{ name: 'a'.repeat(pad) }],
    },
  });
  const removed = (name) => ({ data: { type: 'fluxappremoved', ip: '1.1.1.1:16127', appName: name, broadcastedAt: 1 } });

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    globalState = resetGlobalState();
    published = [];
    held = proxyquire('../../ZelBack/src/services/appMessaging/heldAppMessages', {
      config: { fluxapps: { heldAppMessagesMaxBytes: MAX_BYTES } },
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../dbHelper': { isDatabaseError: (error) => error instanceof MongoNetworkTimeoutError },
      '../utils/globalState': globalState,
      '../utils/fluxEventBus': { publish: (name, data) => published.push({ name, data }) },
    });
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  it('closes appMessagesWritten while a message is held, and opens it once the database writes it', async () => {
    const handle = sinon.stub().resolves();
    globalState.localDatabase.close('no answer');
    held.hold(removed('A'), 'h1', handle);
    expect(globalState.appMessagesWritten.ready).to.equal(false);

    await clock.tickAsync(RETRY_MS * 2);
    sinon.assert.notCalled(handle);
    globalState.localDatabase.open('answered');
    await clock.tickAsync(0);

    sinon.assert.calledOnce(handle);
    expect(globalState.appMessagesWritten.ready).to.equal(true);
    expect(held.size().count).to.equal(0);
  });

  it('writes a message again a minute on while the database answers with errors', async () => {
    const handle = sinon.stub();
    handle.onFirstCall().rejects(dbError());
    handle.resolves();
    held.hold(removed('A'), 'h1', handle);

    await clock.tickAsync(RETRY_MS);
    sinon.assert.calledOnce(handle);
    expect(globalState.appMessagesWritten.ready).to.equal(false);
    await clock.tickAsync(RETRY_MS);
    sinon.assert.calledTwice(handle);
    expect(globalState.appMessagesWritten.ready).to.equal(true);
  });

  it('writes the held messages in the order taken', async () => {
    const order = [];
    globalState.localDatabase.close('no answer');
    held.hold(removed('A'), 'h1', async () => { order.push('A'); });
    held.hold(removed('B'), 'h2', async () => { order.push('B'); });
    globalState.localDatabase.open('answered');
    await clock.tickAsync(0);
    expect(order).to.deep.equal(['A', 'B']);
  });

  it('holds one app running message per node, the newest', async () => {
    const older = sinon.stub().resolves();
    const newer = sinon.stub().resolves();
    const stale = sinon.stub().resolves();
    globalState.localDatabase.close('no answer');
    held.hold(running('2.2.2.2:16127', 100), 'r1', older);
    held.hold(running('2.2.2.2:16127', 200), 'r2', newer);
    held.hold(running('2.2.2.2:16127', 150), 'r3', stale);
    expect(held.size().count).to.equal(1);

    globalState.localDatabase.open('answered');
    await clock.tickAsync(0);
    sinon.assert.calledOnce(newer);
    sinon.assert.notCalled(older);
    sinon.assert.notCalled(stale);
  });

  it('drops a message the database refuses for another reason, and is written', async () => {
    globalState.localDatabase.close('no answer');
    held.hold(removed('A'), 'h1', sinon.stub().rejects(new Error('not a database error')));
    globalState.localDatabase.open('answered');
    await clock.tickAsync(0);
    expect(held.size().count).to.equal(0);
    expect(globalState.appMessagesWritten.ready).to.equal(true);
  });

  it('drops every held message once they come to more than the cap, and tells its listeners', () => {
    const dropped = sinon.spy();
    held.onDropped(dropped);
    globalState.localDatabase.close('no answer');
    held.hold(running('2.2.2.2:16127', 1, 1500), 'r1', sinon.stub().resolves());
    held.hold(running('3.3.3.3:16127', 1, 1500), 'r2', sinon.stub().resolves());
    sinon.assert.notCalled(dropped);
    held.hold(running('4.4.4.4:16127', 1, 1500), 'r3', sinon.stub().resolves());

    sinon.assert.calledOnce(dropped);
    expect(held.size()).to.deep.equal({ count: 0, bytes: 0 });
    expect(globalState.appMessagesWritten.ready).to.equal(true);
    expect(published.map((p) => p.name)).to.deep.equal(['appMessages:dropped']);
  });

  it('drops every held message once the local database\'s loss is confirmed', async () => {
    globalState.localDatabase.setGrace(1000);
    const dropped = sinon.spy();
    held.onDropped(dropped);
    const handle = sinon.stub().resolves();
    globalState.localDatabase.close('no answer');
    held.hold(removed('A'), 'h1', handle);

    await clock.tickAsync(1000);
    sinon.assert.calledOnce(dropped);
    globalState.localDatabase.open('answered');
    await clock.tickAsync(0);
    sinon.assert.notCalled(handle);
  });

  it('drops nothing, and tells nobody, when the loss is confirmed with nothing held', async () => {
    globalState.localDatabase.setGrace(1000);
    const dropped = sinon.spy();
    held.onDropped(dropped);
    globalState.localDatabase.close('no answer');
    await clock.tickAsync(1000);
    sinon.assert.notCalled(dropped);
  });
});
