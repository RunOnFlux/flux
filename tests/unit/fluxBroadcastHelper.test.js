const { expect } = require('chai');
const sinon = require('sinon');
const secp256k1 = require('secp256k1');

const nodeSignerModule = require('../../ZelBack/src/services/utils/nodeSigner');
const bitcoinMessage = require('../../ZelBack/src/services/utils/bitcoinMessage');
const { pubKeyToAddr } = require('../../ZelBack/src/services/utils/fluxCryptoUtils');

describe('fluxBroadcastHelper', () => {
  const NOW = 1_800_000_000_000;
  const FROM = `${'c1'.repeat(32)}:0`;
  const secret = Buffer.alloc(32, 0x33);
  const address = pubKeyToAddr(Buffer.from(secp256k1.publicKeyCreate(secret, true)).toString('hex'), '00');
  const sign = async (message) => bitcoinMessage.sign(message, secret, true).toString('base64');
  const data = { type: 'fluxapprunning', apps: [] };
  let fluxBroadcastHelper;
  let signer;

  beforeEach(() => {
    sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
    sinon.stub(nodeSignerModule, 'nodeSigner').callsFake(async () => signer);
    delete require.cache[require.resolve('../../ZelBack/src/services/utils/fluxBroadcastHelper')];
    // eslint-disable-next-line global-require
    fluxBroadcastHelper = require('../../ZelBack/src/services/utils/fluxBroadcastHelper');
  });

  afterEach(() => sinon.restore());

  describe('a broadcast signed in version 2', () => {
    beforeEach(() => {
      signer = {
        version: 2, from: FROM, cert: 'a-certificate', sender: { version: 2, from: FROM, cert: 'a-certificate' }, sign,
      };
    });

    it('names its node by collateral, carries the certificate and no public key', async () => {
      const frame = JSON.parse(await fluxBroadcastHelper.serialiseAndSignFluxBroadcast(data));

      expect(frame).to.have.all.keys('version', 'timestamp', 'from', 'cert', 'signature', 'data');
      expect(frame).to.include({
        version: 2, timestamp: NOW, from: FROM, cert: 'a-certificate',
      });
      expect(frame.data).to.deep.equal(data);
    });

    it('is signed over the version, the collateral, the message and the time', async () => {
      const frame = JSON.parse(await fluxBroadcastHelper.serialiseAndSignFluxBroadcast(data));

      expect(bitcoinMessage.verify(`2${FROM}${JSON.stringify(data)}${NOW}`, address, frame.signature)).to.equal(true);
      // Not over the version 1 text: a signature does not pass under another collateral.
      expect(bitcoinMessage.verify(`2${JSON.stringify(data)}${NOW}`, address, frame.signature)).to.equal(false);
    });

    it('is kept and passed on with its collateral and certificate', async () => {
      const frame = JSON.parse(await fluxBroadcastHelper.serialiseAndSignFluxBroadcast(data));

      expect(fluxBroadcastHelper.envelopeOf({ ...frame, pubKey: 'not-its-own', other: 1 })).to.deep.equal({
        version: 2, timestamp: NOW, from: FROM, cert: 'a-certificate', signature: frame.signature,
      });
      expect(fluxBroadcastHelper.signedBroadcast(frame)).to.deep.equal({ ...frame, networkPath: [] });
    });
  });

  describe('a broadcast signed in version 1', () => {
    beforeEach(() => {
      signer = {
        version: 1, pubKey: '04pubkey', sender: { pubKey: '04pubkey' }, sign,
      };
    });

    it('carries the public key, and is signed over the version, the message and the time', async () => {
      const frame = JSON.parse(await fluxBroadcastHelper.serialiseAndSignFluxBroadcast(data));

      expect(frame).to.have.all.keys('version', 'timestamp', 'pubKey', 'signature', 'data');
      expect(frame).to.include({ version: 1, timestamp: NOW, pubKey: '04pubkey' });
      expect(bitcoinMessage.verify(`1${JSON.stringify(data)}${NOW}`, address, frame.signature)).to.equal(true);
    });

    it('is kept and passed on with its public key, and no collateral or certificate another put beside it', async () => {
      const frame = JSON.parse(await fluxBroadcastHelper.serialiseAndSignFluxBroadcast(data));

      expect(fluxBroadcastHelper.envelopeOf({ ...frame, from: FROM, cert: 'a-certificate' })).to.deep.equal({
        version: 1, timestamp: NOW, pubKey: '04pubkey', signature: frame.signature,
      });
    });
  });

  it('is signed by the signer it is given, whatever this node signs as now', async () => {
    signer = { version: 2, from: FROM, cert: 'a-certificate', sign };

    const frame = JSON.parse(await fluxBroadcastHelper.signFluxBroadcast({ version: 1, pubKey: 'a-key', sign }, data));

    expect(frame).to.have.all.keys('version', 'timestamp', 'pubKey', 'signature', 'data');
    expect(frame).to.include({ version: 1, pubKey: 'a-key' });
    expect(bitcoinMessage.verify(`1${JSON.stringify(data)}${NOW}`, address, frame.signature)).to.equal(true);
  });

  it('answers nothing when this node cannot sign as itself', async () => {
    signer = null;

    expect(await fluxBroadcastHelper.serialiseAndSignFluxBroadcast(data)).to.equal(null);
  });

  it('answers nothing when the signature fails', async () => {
    signer = { version: 2, from: FROM, cert: 'a-certificate', sign: async () => null };

    expect(await fluxBroadcastHelper.serialiseAndSignFluxBroadcast(data)).to.equal(null);
  });
});
