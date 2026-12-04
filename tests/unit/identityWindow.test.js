process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const proxyquire = require('proxyquire').noCallThru();

describe('identityWindow', () => {
  const WINDOW_MS = config.system.bootDaemonTimeoutMs;
  const COLLATERAL = `${'ab'.repeat(32)}:1`;
  let clock;
  let ownCollateral;
  let nodeDosState;
  let identityWindow;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: 1_800_000_000_000, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    ownCollateral = proxyquire('../../ZelBack/src/services/utils/ownCollateral', {
      '../../lib/log': { info: sinon.stub(), error: sinon.stub() },
      './fluxEventBus': { publish: sinon.stub() },
    });
    nodeDosState = {
      StickyDosOwner: { IDENTITY: 'identity' },
      setStickyDos: sinon.stub(),
      clearStickyDos: sinon.stub(),
    };
    identityWindow = proxyquire('../../ZelBack/src/services/utils/identityWindow', {
      '../../lib/log': { error: sinon.stub() },
      '../nodeDosState': nodeDosState,
      './ownCollateral': ownCollateral,
    });
  });

  afterEach(() => {
    clock.restore();
  });

  it('is starting, for the whole window, before boot opens it', () => {
    expect(identityWindow.standing()).to.deep.equal({ state: 'starting', secondsLeft: WINDOW_MS / 1000 });
  });

  it('is starting, with the time left, while boot waits for fluxd', () => {
    identityWindow.start();
    clock.tick(WINDOW_MS - 61_500);
    expect(identityWindow.standing()).to.deep.equal({ state: 'starting', secondsLeft: 62 });
  });

  it('gives boot the time left until its one deadline, and none once it has passed', () => {
    identityWindow.start();
    clock.tick(WINDOW_MS - 1000);
    expect(identityWindow.msLeft()).to.equal(1000);
    clock.tick(5000);
    expect(identityWindow.msLeft()).to.equal(0);
  });

  it('is out of service, held out by a DOS that says why, once the window closes', () => {
    identityWindow.start();
    clock.tick(WINDOW_MS);
    expect(identityWindow.standing()).to.deep.equal({ state: 'outOfService' });
    sinon.assert.calledOnceWithExactly(nodeDosState.setStickyDos, 'identity', identityWindow.OUT_OF_SERVICE);
  });

  it('is known, and holds no DOS, once fluxd names the collateral inside the window', () => {
    identityWindow.start();
    clock.tick(WINDOW_MS - 1);
    ownCollateral.set(COLLATERAL);
    clock.tick(1);
    expect(identityWindow.standing()).to.deep.equal({ state: 'known' });
    sinon.assert.notCalled(nodeDosState.setStickyDos);
  });

  it('returns to service, its DOS cleared, when fluxd names the collateral after the window', () => {
    identityWindow.start();
    clock.tick(WINDOW_MS);
    ownCollateral.set(COLLATERAL);
    expect(identityWindow.standing()).to.deep.equal({ state: 'known' });
    sinon.assert.calledOnceWithExactly(nodeDosState.clearStickyDos, 'identity');
  });
});
