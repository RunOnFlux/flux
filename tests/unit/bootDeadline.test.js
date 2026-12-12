process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const proxyquire = require('proxyquire').noCallThru();

describe('bootDeadline', () => {
  const DEADLINE_MS = config.system.bootDeadlineMs;
  const COLLATERAL = `${'ab'.repeat(32)}:1`;
  let clock;
  let ownCollateral;
  let nodeDosState;
  let bootDeadline;

  // A condition the test meets when it likes.
  const condition = (name) => {
    let met = false;
    let meet;
    const whenMet = new Promise((resolve) => { meet = resolve; });
    return {
      name,
      isMet: () => met,
      whenMet: () => whenMet,
      meet: () => { met = true; meet(); },
      lose: () => { met = false; },
    };
  };

  beforeEach(() => {
    // FluxOS started a second ago.
    clock = sinon.useFakeTimers({ now: 1_800_000_000_000, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    sinon.stub(process, 'uptime').returns(1);
    ownCollateral = proxyquire('../../ZelBack/src/services/utils/ownCollateral', {
      '../../lib/log': { info: sinon.stub(), error: sinon.stub() },
      './fluxEventBus': { publish: sinon.stub() },
    });
    nodeDosState = {
      StickyDosOwner: { BOOT: 'boot' },
      setStickyDos: sinon.stub(),
      clearStickyDos: sinon.stub(),
    };
    bootDeadline = proxyquire('../../ZelBack/src/services/utils/bootDeadline', {
      '../../lib/log': { info: sinon.stub(), error: sinon.stub() },
      '../nodeDosState': nodeDosState,
      './ownCollateral': ownCollateral,
    });
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  it('falls bootDeadlineMs after FluxOS started, not after it is started itself', () => {
    expect(bootDeadline.msLeft()).to.equal(DEADLINE_MS - 1000);
    clock.tick(DEADLINE_MS);
    expect(bootDeadline.msLeft()).to.equal(0);
  });

  it('holds nothing when every condition is met by the deadline', async () => {
    const fluxd = condition('fluxd ready');
    bootDeadline.start([fluxd]);
    ownCollateral.set(COLLATERAL);
    fluxd.meet();

    await clock.tickAsync(DEADLINE_MS);

    sinon.assert.notCalled(nodeDosState.setStickyDos);
  });

  // The node's address is known, then not: boot was done.
  it('is cancelled once every condition is met: a condition lost after that holds nothing', async () => {
    const address = condition('this node\'s address');
    bootDeadline.start([address]);
    ownCollateral.set(COLLATERAL);
    address.meet();
    await clock.tickAsync(0);
    address.lose();

    await clock.tickAsync(DEADLINE_MS);

    sinon.assert.notCalled(nodeDosState.setStickyDos);
    expect(clock.countTimers(), 'the deadline is cancelled').to.equal(0);
  });

  it('holds the node out of service at the deadline, naming every condition not met', async () => {
    const fluxd = condition('fluxd ready');
    const address = condition('this node\'s address');
    bootDeadline.start([fluxd, address]);
    address.meet();

    await clock.tickAsync(DEADLINE_MS - 1001);
    sinon.assert.notCalled(nodeDosState.setStickyDos);
    await clock.tickAsync(1);

    sinon.assert.calledOnceWithExactly(nodeDosState.setStickyDos, 'boot',
      `boot did not meet fluxd naming this node's collateral, fluxd ready within ${DEADLINE_MS / 1000}s of FluxOS's start`);
  });

  it('names fewer conditions as each is met, and lifts the hold once every one is', async () => {
    const fluxd = condition('fluxd ready');
    bootDeadline.start([fluxd]);
    await clock.tickAsync(DEADLINE_MS);

    fluxd.meet();
    await clock.tickAsync(0);
    sinon.assert.calledWithExactly(nodeDosState.setStickyDos.lastCall, 'boot',
      `boot did not meet fluxd naming this node's collateral within ${DEADLINE_MS / 1000}s of FluxOS's start`);
    sinon.assert.notCalled(nodeDosState.clearStickyDos);

    ownCollateral.set(COLLATERAL);
    await clock.tickAsync(0);
    sinon.assert.calledOnceWithExactly(nodeDosState.clearStickyDos, 'boot');
  });

  describe('whenPassed', () => {
    const settled = async (promise) => {
      let done = false;
      promise.then(() => { done = true; });
      await clock.tickAsync(0);
      return done;
    };

    it('resolves when the deadline falls, whether or not every condition is met', async () => {
      const fluxd = condition('fluxd ready');
      bootDeadline.start([fluxd]);
      ownCollateral.set(COLLATERAL);
      fluxd.meet();
      const passed = bootDeadline.whenPassed();

      await clock.tickAsync(DEADLINE_MS - 1001);
      expect(await settled(passed), 'resolved before the deadline').to.equal(false);
      await clock.tickAsync(1);
      expect(await settled(passed)).to.equal(true);
    });

    it('resolves at once after the deadline', async () => {
      clock.tick(DEADLINE_MS);
      expect(await settled(bootDeadline.whenPassed())).to.equal(true);
    });
  });

  describe('standing', () => {
    it('is starting, with the time left, before the deadline', () => {
      clock.tick(DEADLINE_MS - 62_500);
      expect(bootDeadline.standing()).to.deep.equal({ state: 'starting', secondsLeft: 62 });
    });

    it('is out of service after the deadline while the collateral is not known', () => {
      clock.tick(DEADLINE_MS);
      expect(bootDeadline.standing()).to.deep.equal({ state: 'outOfService' });
    });

    it('is known once fluxd names the collateral, before or after the deadline', () => {
      clock.tick(DEADLINE_MS);
      ownCollateral.set(COLLATERAL);
      expect(bootDeadline.standing()).to.deep.equal({ state: 'known' });
    });
  });
});
