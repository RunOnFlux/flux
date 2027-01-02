const chai = require('chai');
const sinon = require('sinon');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const volumeService = require('../../ZelBack/src/services/utils/volumeService');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const volumeExecutor = require('../../ZelBack/src/services/appSystem/volumeExecutor');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const shrinkCopies = require('../../ZelBack/src/services/appLifecycle/shrinkCopies');
const { appsFolder } = require('../../ZelBack/src/services/utils/appConstants');

const { expect } = chai;

const APP_ID = 'fluxdata_myapp';
const IMAGE = '/dat/fluxdata_myappFLUXFSVOL';
const COPY = {
  image: `${IMAGE}.shrink`, mountPoint: '/flux/volumeshrink/fluxdata_myapp.shrink', fsUuid: 'copy-uuid',
};

describe('shrinkCopies', () => {
  let plan;
  let recorded;
  let passMs;
  let passExit;
  let clock;
  let settled;
  let budget;
  let fetched;

  // Lets every pass that is due run, each taking passMs[i] of the clock.
  const drain = async () => {
    for (let i = 0; i < 50; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await clock.tickAsync(0);
    }
  };

  beforeEach(() => {
    shrinkCopies.clearForTests();
    clock = sinon.useFakeTimers({ now: 1_000_000, toFake: ['Date', 'setImmediate'] });
    plan = {
      image: IMAGE, fits: true, room: true, refusal: null,
    };
    recorded = { path: IMAGE, fsUuid: 'old-uuid' };
    passMs = [];
    passExit = [];
    budget = 10000;
    settled = sinon.stub();
    shrinkCopies.configure({ lastPassBudgetMs: () => budget, settled });
    fetched = Promise.resolve(true);
    sinon.stub(volumeExecutor, 'fetchImage').callsFake(() => fetched);
    sinon.stub(volumeService, 'shrinkPlan').callsFake(async () => plan);
    sinon.stub(volumeService, 'makeShrinkCopy').resolves(COPY);
    sinon.stub(volumeService, 'removeShrinkCopy').resolves();
    sinon.stub(volumeService, 'swapInShrinkCopy').resolves();
    sinon.stub(appsRuntimeState, 'getVolumeImage').callsFake(async () => recorded);
    let pass = 0;
    sinon.stub(volumeExecutor, 'copyVolume').callsFake(async () => {
      const ms = passMs[pass] ?? 1000;
      const exitCode = passExit[pass] ?? 0;
      pass += 1;
      clock.tick(ms);
      return { exitCode, output: '' };
    });
    sinon.spy(fluxEventBus, 'publish');
  });

  afterEach(() => {
    clock.restore();
    globalState.departingApps.leave('myapp');
    sinon.restore();
  });

  const shrinks = [{ appId: APP_ID, hdd: 10 }];

  it('starts a copy and answers copying until a pass fits the last pass\'s budget', async () => {
    passMs = [200000, 60000, 9000];

    expect(await shrinkCopies.prepare('myapp', 'h1', shrinks)).to.equal('copying');
    await drain();

    sinon.assert.calledOnceWithExactly(volumeService.makeShrinkCopy, APP_ID, IMAGE, 10);
    sinon.assert.calledThrice(volumeExecutor.copyVolume);
    expect(volumeExecutor.copyVolume.firstCall.args.slice(0, 3)).to.deep.equal([APP_ID, `${appsFolder}${APP_ID}`, COPY.mountPoint]);
    expect(shrinkCopies.methodFor(APP_ID)).to.equal('copy');
    sinon.assert.calledOnceWithExactly(settled, 'myapp');
    expect(await shrinkCopies.prepare('myapp', 'h1', shrinks)).to.equal('ready');
  });

  it('gives way to a shrink in place when a pass is no shorter than the one before and still too long', async () => {
    passMs = [200000, 60000, 61000];

    await shrinkCopies.prepare('myapp', 'h1', shrinks);
    await drain();

    expect(shrinkCopies.methodFor(APP_ID)).to.equal('inPlace');
    sinon.assert.called(volumeService.removeShrinkCopy);
    sinon.assert.calledOnceWithExactly(settled, 'myapp');
    expect(await shrinkCopies.prepare('myapp', 'h1', shrinks)).to.equal('inPlace');
  });

  it('gives way to a shrink in place when a pass fails, and accepts files vanishing mid-pass', async () => {
    passMs = [20000, 15000, 5000];
    passExit = [24, 0, 11];

    await shrinkCopies.prepare('myapp', 'h1', shrinks);
    await drain();

    expect(shrinkCopies.methodFor(APP_ID)).to.equal('inPlace');
  });

  describe('on a node that does not hold the file operation image', () => {
    let arrive;

    beforeEach(() => { fetched = new Promise((resolve) => { arrive = resolve; }); });

    it('waits for the image, however long it takes, with nothing made on the disk, then copies', async () => {
      expect(await shrinkCopies.prepare('myapp', 'h1', shrinks)).to.equal('copying');
      await drain();
      clock.tick(60 * 60 * 1000);
      shrinkCopies.onBlock();
      await drain();
      expect(await shrinkCopies.prepare('myapp', 'h1', shrinks)).to.equal('copying');
      sinon.assert.notCalled(volumeService.makeShrinkCopy);
      sinon.assert.notCalled(volumeExecutor.copyVolume);
      sinon.assert.notCalled(settled);

      arrive(true);
      await drain();
      sinon.assert.calledOnce(volumeService.makeShrinkCopy);
      expect(shrinkCopies.methodFor(APP_ID)).to.equal('copy');
      sinon.assert.calledOnceWithExactly(settled, 'myapp');
      sinon.assert.calledOnce(volumeExecutor.fetchImage);
    });

    it('gives way to a shrink in place when the image cannot be had, with nothing made on the disk', async () => {
      await shrinkCopies.prepare('myapp', 'h1', shrinks);
      arrive(false);
      await drain();
      expect(shrinkCopies.methodFor(APP_ID)).to.equal('inPlace');
      sinon.assert.notCalled(volumeService.makeShrinkCopy);
      sinon.assert.calledOnceWithExactly(settled, 'myapp');
    });

    [true, false].forEach((held) => {
      it(`does nothing for an update given up meanwhile, whether the image comes or not (${held})`, async () => {
        await shrinkCopies.prepare('myapp', 'h1', shrinks);
        await shrinkCopies.cancel(APP_ID);
        arrive(held);
        await drain();
        expect(shrinkCopies.jobOf(APP_ID)).to.equal(null);
        sinon.assert.notCalled(volumeService.makeShrinkCopy);
        sinon.assert.notCalled(settled);
      });
    });
  });

  it('copies nothing when there is no room for the copy: shrunk in place', async () => {
    plan = {
      image: IMAGE, fits: true, room: false, refusal: 'no room',
    };

    expect(await shrinkCopies.prepare('myapp', 'h1', shrinks)).to.equal('inPlace');

    sinon.assert.notCalled(volumeService.makeShrinkCopy);
    expect(shrinkCopies.methodFor(APP_ID)).to.equal('inPlace');
  });

  it('copies nothing when the data does not fit the new size: it keeps its size', async () => {
    plan = {
      image: IMAGE, fits: false, room: false, refusal: 'holds too much',
    };

    expect(await shrinkCopies.prepare('myapp', 'h1', shrinks)).to.equal('ready');

    sinon.assert.notCalled(volumeService.makeShrinkCopy);
    expect(shrinkCopies.methodFor(APP_ID)).to.equal('keep');
  });

  it('copies nothing from an image with no recorded filesystem UUID: shrunk in place', async () => {
    recorded = { path: IMAGE, fsUuid: null };

    expect(await shrinkCopies.prepare('myapp', 'h1', shrinks)).to.equal('inPlace');
    sinon.assert.notCalled(volumeService.makeShrinkCopy);
  });

  it('drops a copy made for another update and starts again for the one in hand', async () => {
    passMs = [5000];
    await shrinkCopies.prepare('myapp', 'h1', shrinks);
    await drain();
    expect(shrinkCopies.methodFor(APP_ID)).to.equal('copy');

    expect(await shrinkCopies.prepare('myapp', 'h2', [{ appId: APP_ID, hdd: 8 }])).to.equal('copying');

    sinon.assert.called(volumeService.removeShrinkCopy);
    sinon.assert.calledWith(volumeService.makeShrinkCopy, APP_ID, IMAGE, 8);
    expect(shrinkCopies.jobOf(APP_ID)).to.include({ hash: 'h2', hdd: 8 });
  });

  it('stops when its volume is no longer the one it copies from, leaving nothing', async () => {
    passMs = [200000, 150000];
    volumeExecutor.copyVolume.onFirstCall().callsFake(async () => {
      clock.tick(200000);
      // the volume is rebuilt while the first pass runs
      recorded = { path: IMAGE, fsUuid: 'rebuilt-uuid' };
      return { exitCode: 0, output: '' };
    });
    await shrinkCopies.prepare('myapp', 'h1', shrinks);
    await drain();

    sinon.assert.calledOnce(volumeExecutor.copyVolume);
    expect(shrinkCopies.jobOf(APP_ID)).to.equal(null);
    sinon.assert.called(volumeService.removeShrinkCopy);
  });

  it('stops its pass when its app is being removed', async () => {
    let isCanceled;
    volumeExecutor.copyVolume.callsFake(async (appId, source, destination, options) => {
      ({ isCanceled } = options);
      return { exitCode: 0, output: '' };
    });
    await shrinkCopies.prepare('myapp', 'h1', shrinks);
    await clock.tickAsync(0);

    expect(isCanceled()).to.equal(false);
    globalState.departingApps.enter('myapp');
    expect(isCanceled()).to.equal(true);
  });

  it('passes a ready copy again at each block, one pass at a time', async () => {
    passMs = [5000];
    await shrinkCopies.prepare('myapp', 'h1', shrinks);
    await drain();
    sinon.assert.calledOnce(volumeExecutor.copyVolume);

    shrinkCopies.onBlock();
    shrinkCopies.onBlock();
    await drain();

    sinon.assert.calledTwice(volumeExecutor.copyVolume);
  });

  it('copies nothing while an operation holds its app, and goes on at the next block once it is released', async () => {
    passMs = [5000, 4000];
    await shrinkCopies.prepare('myapp', 'h1', shrinks);
    await drain();
    sinon.assert.calledOnce(volumeExecutor.copyVolume);

    const token = operationRegistry.acquire('myapp', 'update', 'test');
    shrinkCopies.onBlock();
    await drain();
    sinon.assert.calledOnce(volumeExecutor.copyVolume);

    operationRegistry.release('myapp', token);
    shrinkCopies.onBlock();
    await drain();
    sinon.assert.calledTwice(volumeExecutor.copyVolume);
  });

  it('makes its last pass only after a pass already running has ended', async () => {
    passMs = [5000];
    await shrinkCopies.prepare('myapp', 'h1', shrinks);
    await drain();
    let finish;
    const order = [];
    volumeExecutor.copyVolume.callsFake(async (appId, source, destination, options) => {
      if (options?.checkSince !== undefined) {
        order.push('last pass');
        return { exitCode: 0, output: '' };
      }
      order.push('pass started');
      await new Promise((resolve) => { finish = resolve; });
      order.push('pass ended');
      return { exitCode: 0, output: '' };
    });
    shrinkCopies.onBlock();
    await drain();

    const swapping = shrinkCopies.swap(APP_ID);
    await drain();
    expect(order).to.deep.equal(['pass started']);
    finish();
    expect(await swapping).to.equal(true);
    expect(order).to.deep.equal(['pass started', 'pass ended', 'last pass']);
  });

  describe('swap', () => {
    beforeEach(async () => {
      passMs = [20000, 5000, 4000];
      await shrinkCopies.prepare('myapp', 'h1', shrinks);
      await drain();
      shrinkCopies.onBlock();
      await drain();
    });

    it('makes a last pass checking the contents of what changed since the pass before last began, then puts the copy in place', async () => {
      sinon.assert.calledThrice(volumeExecutor.copyVolume);
      const secondPassStart = 1_000_000 + 20000;

      expect(await shrinkCopies.swap(APP_ID)).to.equal(true);

      const last = volumeExecutor.copyVolume.lastCall.args[3];
      expect(last.checkSince).to.equal(secondPassStart);
      sinon.assert.calledOnceWithExactly(volumeService.swapInShrinkCopy, APP_ID, IMAGE, COPY);
      sinon.assert.callOrder(volumeExecutor.copyVolume, volumeService.swapInShrinkCopy);
      expect(shrinkCopies.jobOf(APP_ID)).to.equal(null);
    });

    it('keeps the volume as it is and removes the copy when the last pass does not finish cleanly', async () => {
      volumeExecutor.copyVolume.resolves({ exitCode: 24, output: 'file has vanished' });

      expect(await shrinkCopies.swap(APP_ID)).to.equal(false);

      sinon.assert.notCalled(volumeService.swapInShrinkCopy);
      sinon.assert.called(volumeService.removeShrinkCopy);
    });

    it('keeps the volume as it is when it is no longer the one it copied from', async () => {
      recorded = { path: IMAGE, fsUuid: 'rebuilt-uuid' };

      expect(await shrinkCopies.swap(APP_ID)).to.equal(false);

      sinon.assert.notCalled(volumeService.swapInShrinkCopy);
    });

    it('answers false for a volume with no ready copy', async () => {
      expect(await shrinkCopies.swap('fluxother_myapp')).to.equal(false);
    });
  });
});
