const chai = require('chai');
const sinon = require('sinon');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const fluxBroadcastHelper = require('../../ZelBack/src/services/utils/fluxBroadcastHelper');
const holderEntries = require('../../ZelBack/src/services/appNeighbours/holderEntries');

const { expect } = chai;

const PRIV = '5JTeg79dTLzzHXoJPALMWuoGDM8QmLj4n5f6MeFjx8dzsirvjAh';
const PUB = '0474eb4690689bb408139249eda7f361b7881c4254ccbe303d3b4d58c2b48897d0f070b44944941998551f9ea0e1befd96f13adf171c07c885e62d0c2af56d3dab';
const IP = '192.168.1.100:16127';
const TXHASH = '56'.repeat(32);
const DOWN = { state: 'down', op: 'short', operation: 'hash1' };

async function frameOf(data) {
  return JSON.parse(await fluxBroadcastHelper.serialiseAndSignFluxBroadcast(data, PRIV));
}

describe('holderEntries tests', () => {
  let listedAt;

  beforeEach(() => {
    listedAt = sinon.stub(networkStateService, 'getFluxnodeBySocketAddress');
    listedAt.withArgs(IP).resolves({
      ip: IP, tier: 'CUMULUS', pubkey: PUB, txhash: TXHASH, outidx: '1',
    });
    sinon.stub(networkStateService, 'waitStarted').resolves();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('signEntry', () => {
    it('signs this node\'s entry about itself as a fluxappholder frame', async () => {
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(IP);
      sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves(PRIV);
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves(PUB);
      const frame = await holderEntries.signEntry('myapp', DOWN);
      expect(frame.data).to.deep.equal({
        type: 'fluxappholder', app: 'myapp', ip: IP, ...DOWN,
      });
      expect(await holderEntries.checkFrame(frame)).to.deep.equal({
        appName: 'myapp', holder: `${TXHASH}:1`, entry: DOWN, signedAt: frame.timestamp,
      });
    });

    it('signs nothing while this node does not know its address', async () => {
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(null);
      expect(await holderEntries.signEntry('myapp', DOWN)).to.equal(null);
    });
  });

  describe('checkFrame', () => {
    it('names the holder by the collateral the list shows at the frame\'s address', async () => {
      const frame = await frameOf({
        type: 'fluxappholder', app: 'myapp', ip: IP, ...DOWN,
      });
      expect((await holderEntries.checkFrame(frame)).holder).to.equal(`${TXHASH}:1`);
    });

    it('refuses a frame signed by a key the list does not show at its address', async () => {
      listedAt.withArgs(IP).resolves({
        ip: IP, tier: 'CUMULUS', pubkey: 'otherkey', txhash: TXHASH, outidx: '1',
      });
      const frame = await frameOf({
        type: 'fluxappholder', app: 'myapp', ip: IP, ...DOWN,
      });
      expect(await holderEntries.checkFrame(frame)).to.equal(null);
    });

    it('refuses a frame for an address the list does not show', async () => {
      const frame = await frameOf({
        type: 'fluxappholder', app: 'myapp', ip: '10.0.0.9:16127', ...DOWN,
      });
      expect(await holderEntries.checkFrame(frame)).to.equal(null);
    });

    it('refuses a frame whose fields were changed after it was signed', async () => {
      const frame = await frameOf({
        type: 'fluxappholder', app: 'myapp', ip: IP, ...DOWN,
      });
      frame.data.state = 'up';
      frame.data.op = null;
      frame.data.operation = null;
      expect(await holderEntries.checkFrame(frame)).to.equal(null);
    });

    it('refuses a frame of another type, for a malformed app name, or with an entry a holder may not send', async () => {
      const ofType = await frameOf({
        type: 'fluxapprunning', app: 'myapp', ip: IP, ...DOWN,
      });
      const badName = await frameOf({
        type: 'fluxappholder', app: 'my app', ip: IP, ...DOWN,
      });
      const badEntry = await frameOf({
        type: 'fluxappholder', app: 'myapp', ip: IP, state: 'announced', op: 'short', operation: 'h',
      });
      expect(await holderEntries.checkFrame(ofType)).to.equal(null);
      expect(await holderEntries.checkFrame(badName)).to.equal(null);
      expect(await holderEntries.checkFrame(badEntry)).to.equal(null);
    });

    it('refuses a frame larger than a frame can be', async () => {
      const frame = await frameOf({
        type: 'fluxappholder', app: 'myapp', ip: IP, ...DOWN, padding: 'x'.repeat(holderEntries.MAX_FRAME_BYTES),
      });
      expect(await holderEntries.checkFrame(frame)).to.equal(null);
    });
  });
});
