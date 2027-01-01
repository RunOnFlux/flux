const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const mountCheckOwed = { owe: sinon.stub() };
const volumeLooks = proxyquire('../../ZelBack/src/services/appMonitoring/volumeLooks', {
  '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
  './mountCheckOwed': mountCheckOwed,
  '../utils/fluxEventBus': { count: sinon.stub() },
});

const FOLDER = 'fluxa_app';
const ASKER = '10.0.0.2:16127';
const OTHER = '10.0.0.3:16127';

// A look that ends when the returned function is called with its answer.
function heldLook() {
  const held = { calls: 0 };
  held.look = () => {
    held.calls += 1;
    return new Promise((resolve, reject) => { held.answer = resolve; held.fail = reject; });
  };
  return held;
}
const settle = () => new Promise((resolve) => { setImmediate(resolve); });
const looks = (answer) => sinon.stub().resolves(answer);

describe('the looks a node takes at a volume for another holder', () => {
  beforeEach(() => {
    volumeLooks.keepOnly(() => false);
    mountCheckOwed.owe.resetHistory();
  });

  it('tells a first ask nothing, and starts a look', async () => {
    const look = looks(true);

    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', look)).to.equal(null);

    sinon.assert.calledOnce(look);
  });

  it('tells a later ask what the look its first ask started found', async () => {
    volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true));
    await settle();

    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true))).to.equal(true);
  });

  it('tells of a volume found without its data, and has its mount check owed', async () => {
    volumeLooks.askedBy(FOLDER, ASKER, '1', looks(false));
    await settle();

    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', looks(false))).to.equal(false);
    sinon.assert.calledWithExactly(mountCheckOwed.owe, [FOLDER]);
  });

  it('owes no mount check for a volume that holds its data, or one it could not establish', async () => {
    volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true));
    await settle();
    volumeLooks.askedBy(FOLDER, ASKER, '1', looks(null));
    await settle();

    sinon.assert.notCalled(mountCheckOwed.owe);
  });

  it('tells nothing while the look its first ask started still runs', async () => {
    const held = heldLook();
    volumeLooks.askedBy(FOLDER, ASKER, '1', held.look);

    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', held.look)).to.equal(null);
    expect(held.calls, 'looks started while one runs').to.equal(1);

    held.answer(true);
    await settle();
    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true))).to.equal(true);
  });

  it('tells an asker nothing of a look that began before it first asked', async () => {
    const held = heldLook();
    volumeLooks.askedBy(FOLDER, OTHER, '1', held.look);
    volumeLooks.askedBy(FOLDER, ASKER, '1', held.look);
    held.answer(true);
    await settle();

    // the look the other holder's ask started says nothing to this one
    const next = looks(true);
    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', next)).to.equal(null);
    sinon.assert.calledOnce(next);
    await settle();

    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true))).to.equal(true);
    expect(volumeLooks.askedBy(FOLDER, OTHER, '1', looks(true))).to.equal(true);
  });

  it('starts again from nothing for an asker that asks since a new time', async () => {
    volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true));
    await settle();
    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true))).to.equal(true);
    await settle();

    expect(volumeLooks.askedBy(FOLDER, ASKER, '2', looks(true)), 'the first ask of the new time').to.equal(null);
    await settle();
    expect(volumeLooks.askedBy(FOLDER, ASKER, '2', looks(true)), 'a later ask of the new time').to.equal(true);
  });

  it('looks again at each ask that finds no look running, and tells the newest finished one', async () => {
    volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true));
    await settle();
    volumeLooks.askedBy(FOLDER, ASKER, '1', looks(false));
    await settle();

    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', looks(false))).to.equal(false);
  });

  it('tells nothing of a look that failed, and looks again', async () => {
    volumeLooks.askedBy(FOLDER, ASKER, '1', sinon.stub().rejects(new Error('volume unreadable')));
    await settle();

    const next = looks(true);
    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', next)).to.equal(null);
    sinon.assert.calledOnce(next);
  });

  it('keeps nothing of a look that ends after its folder is dropped', async () => {
    const held = heldLook();
    volumeLooks.askedBy(FOLDER, ASKER, '1', held.look);
    volumeLooks.keepOnly(() => false);
    held.answer(false);
    await settle();

    sinon.assert.notCalled(mountCheckOwed.owe);
    expect(volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true))).to.equal(null);
  });

  it('keeps one folder\'s looks apart from another\'s', async () => {
    volumeLooks.askedBy(FOLDER, ASKER, '1', looks(true));
    await settle();

    expect(volumeLooks.askedBy('fluxb_app', ASKER, '1', looks(true))).to.equal(null);
  });
});
