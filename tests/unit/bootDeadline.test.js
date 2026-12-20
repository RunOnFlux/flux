process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const proxyquire = require('proxyquire').noCallThru();
const { AsyncGate } = require('../../ZelBack/src/services/utils/asyncGate');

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

  let localDatabase;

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
    localDatabase = new AsyncGate(null, { open: true });
    bootDeadline = proxyquire('../../ZelBack/src/services/utils/bootDeadline', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../nodeDosState': nodeDosState,
      './ownCollateral': ownCollateral,
      './globalState': { localDatabase },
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

  describe('verdict', () => {
    // The verdict, once given, and what had happened by then.
    const given = async (promise) => {
      let value = null;
      promise.then((v) => { value = { ...v, heldFirst: nodeDosState.setStickyDos.called }; });
      await clock.tickAsync(0);
      return value;
    };
    const appCondition = (name) => ({ ...condition(name), holds: false });

    it('is given once every condition is met, before the deadline, and the deadline is cancelled', async () => {
      const fluxd = condition('fluxd ready');
      const database = appCondition('the app database ready');
      bootDeadline.start([fluxd, database]);
      ownCollateral.set(COLLATERAL);
      fluxd.meet();
      expect(await given(bootDeadline.verdict()), 'given while the app database is not ready').to.equal(null);

      database.meet();

      expect(await given(bootDeadline.verdict())).to.deep.equal({
        held: false, unmet: [], appsUndecided: false, heldFirst: false,
      });
      expect(clock.countTimers(), 'the deadline is cancelled').to.equal(0);
    });

    it('is given at the deadline after the node is held, where a condition it needs to be in service is not met', async () => {
      const address = condition('this node\'s address');
      const database = appCondition('the app database ready');
      bootDeadline.start([address, database]);
      ownCollateral.set(COLLATERAL);
      const verdict = bootDeadline.verdict();

      await clock.tickAsync(DEADLINE_MS - 1001);
      expect(await given(verdict), 'given before the deadline').to.equal(null);
      await clock.tickAsync(1);

      expect(await given(verdict)).to.deep.equal({
        held: true, unmet: ['this node\'s address', 'the app database ready'], appsUndecided: false, heldFirst: true,
      });
    });

    it('leaves the apps undecided at the deadline, holding nothing, where only a condition for the apps is not met', async () => {
      const confirmation = appCondition('whether the chain confirms this node');
      bootDeadline.start([confirmation]);
      ownCollateral.set(COLLATERAL);

      await clock.tickAsync(DEADLINE_MS);

      expect(await given(bootDeadline.verdict())).to.deep.equal({
        held: false, unmet: ['whether the chain confirms this node'], appsUndecided: true, heldFirst: false,
      });
      sinon.assert.notCalled(nodeDosState.setStickyDos);
    });

    it('holds nothing at the deadline while the local database does not answer, and judges the conditions once it does', async () => {
      const fluxd = condition('fluxd ready');
      bootDeadline.start([fluxd]);
      ownCollateral.set(COLLATERAL);
      localDatabase.close('no answer');

      await clock.tickAsync(DEADLINE_MS);
      const given = await bootDeadline.verdict();

      expect(given).to.deep.equal({ held: false, unmet: [bootDeadline.LOCAL_DATABASE, 'fluxd ready'], appsUndecided: true });
      sinon.assert.notCalled(nodeDosState.setStickyDos);

      localDatabase.open('answered');
      await clock.tickAsync(0);
      sinon.assert.calledOnceWithMatch(nodeDosState.setStickyDos, 'boot', /fluxd ready/);
    });

    it('holds nothing, and lifts nothing, for a condition for the apps met after the deadline', async () => {
      const database = appCondition('the app database ready');
      bootDeadline.start([database]);
      ownCollateral.set(COLLATERAL);
      await clock.tickAsync(DEADLINE_MS);

      database.meet();
      await clock.tickAsync(0);

      sinon.assert.notCalled(nodeDosState.setStickyDos);
      sinon.assert.notCalled(nodeDosState.clearStickyDos);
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
