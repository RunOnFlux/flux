const { expect } = require('chai');
const sinon = require('sinon');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const sessionLog = require('../../ZelBack/src/services/sessionGrants/sessionLog');

describe('the session log start', () => {
  // Each case its own height, since a start once read is kept for that height.
  let height = 3_000_000;

  beforeEach(() => {
    height += 1;
    sinon.stub(daemonServiceUtils, 'executeCall');
    daemonServiceUtils.executeCall.withArgs('getBlockHash', [height]).resolves({ status: 'success', data: `hash${height}` });
    daemonServiceUtils.executeCall.withArgs('getBlockHeader', [`hash${height}`]).resolves({ status: 'success', data: { time: 1_800_000_000 } });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('is the time of the block at the height, in milliseconds', async () => {
    expect(await sessionLog.logStart(height)).to.equal(1_800_000_000_000);
  });

  it('is read from the daemon once', async () => {
    await sessionLog.logStart(height);
    await sessionLog.logStart(height);
    sinon.assert.calledTwice(daemonServiceUtils.executeCall);
  });

  it('is null while the height is unset, and asks the daemon nothing', async () => {
    expect(await sessionLog.logStart(null)).to.equal(null);
    sinon.assert.notCalled(daemonServiceUtils.executeCall);
  });

  it('is null while the chain is below the height, and read once the chain holds it', async () => {
    daemonServiceUtils.executeCall.withArgs('getBlockHash', [height]).resolves({ status: 'error', data: { code: -8 } });
    expect(await sessionLog.logStart(height)).to.equal(null);
    daemonServiceUtils.executeCall.withArgs('getBlockHash', [height]).resolves({ status: 'success', data: `hash${height}` });
    expect(await sessionLog.logStart(height)).to.equal(1_800_000_000_000);
  });

  it('is null when the block header has no time', async () => {
    daemonServiceUtils.executeCall.withArgs('getBlockHeader', [`hash${height}`]).resolves({ status: 'success', data: {} });
    expect(await sessionLog.logStart(height)).to.equal(null);
  });
});
