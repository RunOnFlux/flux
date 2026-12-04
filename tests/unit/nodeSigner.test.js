const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const runtimeKey = require('../../ZelBack/src/services/daemonService/runtimeKey');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const log = require('../../ZelBack/src/lib/log');

// The network reads version 2 from RELEASE on; `floor` is what it requires of a node.
const RELEASE = '8.26.0';
const atFloor = (floor) => proxyquire('../../ZelBack/src/services/utils/nodeSigner', {
  './versionTwo': proxyquire('../../ZelBack/src/services/utils/versionTwo', {
    config: { minimumFluxOSAllowedVersion: floor, runtimeKeySignsFrom: RELEASE },
  }),
});
const { nodeSigner, ownSignerName } = atFloor(RELEASE);

// The one place that asks whether this node can speak as itself. It exists
// because the answer used to be a value nobody checked: the key accessors
// returned the Error on failure, so pubKey could be an object that is truthy,
// is not a string, and becomes {} the moment it is stringified - and only two
// of nine callers looked. What went out was a message every peer refused, from
// a node that had logged nothing.
describe('nodeSigner', () => {
  const PUB = '04pubkey';
  const PRIV = 'Kwif';

  afterEach(() => sinon.restore());

  // A fluxd that has certified nothing: the key is the daemon config's.
  beforeEach(() => sinon.stub(runtimeKey, 'certified').returns(false));

  const keys = (pub, priv) => {
    sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves(pub);
    sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves(priv);
  };

  it('signs as this node when it has both halves of its identity', async () => {
    keys(PUB, PRIV);
    sinon.stub(verificationHelper, 'signMessage').returns('a-signature');

    const signer = await nodeSigner();

    expect(signer.version).to.equal(1);
    expect(signer.pubKey).to.equal(PUB);
    expect(signer.sender).to.deep.equal({ pubKey: PUB });
    expect(await signer.sign('anything')).to.equal('a-signature');
    // The public half is the one of the key that signs, whatever fluxd reports.
    sinon.assert.calledWithExactly(fluxNetworkHelper.getFluxNodePublicKey, PRIV);
  });

  it('answers nothing when the public key is unavailable', async () => {
    keys(null, PRIV);

    expect(await nodeSigner()).to.equal(null);
  });

  it('answers nothing when the private key is unavailable', async () => {
    keys(PUB, undefined);

    expect(await nodeSigner()).to.equal(null);
  });

  // The shape that used to get through every guard: truthy, not a string, and
  // "pubKey":{} once JSON.stringify reaches it.
  it('answers nothing when a key comes back as an Error rather than a key', async () => {
    keys(new Error('daemon down'), PRIV);

    expect(await nodeSigner()).to.equal(null);
  });

  describe('beside a fluxd that has certified this FluxOS\'s key', () => {
    const FROM = `${'c1'.repeat(32)}:0`;
    const certifiedSigner = { from: FROM, cert: 'a-certificate', sign: () => 'a-runtime-signature' };

    beforeEach(() => {
      runtimeKey.certified.returns(true);
      // The chain is past the identity upgrade's activation height.
      sinon.stub(daemonServiceMiscRpcs, 'getIdentityUpgrade').returns({ activationHeight: 1000, active: true });
      sinon.stub(runtimeKey, 'signer').returns(certifiedSigner);
      sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves(PRIV);
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves(PUB);
    });

    it('signs in version 2 with the runtime key, and names the node by its collateral', async () => {
      const signer = await nodeSigner();

      expect(signer.version).to.equal(2);
      expect(signer.from).to.equal(FROM);
      expect(signer.cert).to.equal('a-certificate');
      expect(signer.sender).to.deep.equal({ version: 2, from: FROM, cert: 'a-certificate' });
      expect(signer).to.not.have.property('pubKey');
      expect(await signer.sign('anything')).to.equal('a-runtime-signature');
      sinon.assert.notCalled(fluxNetworkHelper.getFluxNodePrivateKey);
    });

    it('answers nothing while the certificate cannot be used, and reads no node key', async () => {
      runtimeKey.signer.returns(null);

      expect(await nodeSigner()).to.equal(null);
      sinon.assert.notCalled(fluxNetworkHelper.getFluxNodePrivateKey);
    });

    it('logs a lapsed certificate once, and again only after a certificate in its life has lapsed', async () => {
      await nodeSigner();
      const warn = sinon.stub(log, 'warn');
      runtimeKey.signer.returns(null);
      await nodeSigner();
      await nodeSigner();
      await nodeSigner();
      sinon.assert.calledOnce(warn);

      runtimeKey.signer.returns(certifiedSigner);
      await nodeSigner();
      runtimeKey.signer.returns(null);
      await nodeSigner();
      await nodeSigner();
      sinon.assert.calledTwice(warn);
    });

    it('names this node by the collateral it signs under, and by nothing once its certificate has lapsed', async () => {
      expect(await ownSignerName()).to.equal(FROM);
      runtimeKey.signer.returns(null);
      expect(await ownSignerName()).to.equal(null);
    });

    it('signs nothing when the signature itself fails', async () => {
      runtimeKey.signer.returns({ ...certifiedSigner, sign: () => '' });

      expect(await (await nodeSigner()).sign('anything')).to.equal(null);
    });

    it('signs in version 1 with the configured node key while the network requires less than the release that reads version 2', async () => {
      sinon.stub(verificationHelper, 'signMessage').returns('a-signature');

      const signer = await atFloor('8.25.0').nodeSigner();

      expect(signer.version).to.equal(1);
      expect(signer.pubKey).to.equal(PUB);
      sinon.assert.notCalled(runtimeKey.signer);
    });

    it('signs in version 1 with the configured node key before the identity upgrade\'s activation height', async () => {
      daemonServiceMiscRpcs.getIdentityUpgrade.returns({ activationHeight: 1000, active: false });
      sinon.stub(verificationHelper, 'signMessage').returns('a-signature');

      const signer = await nodeSigner();

      expect(signer.version).to.equal(1);
      expect(signer.pubKey).to.equal(PUB);
      sinon.assert.notCalled(runtimeKey.signer);
    });

    it('signs with an explicit key itself, in version 1', async () => {
      sinon.stub(verificationHelper, 'signMessage').returns('a-signature');

      const signer = await nodeSigner(PRIV);

      expect(signer.version).to.equal(1);
      expect(signer.pubKey).to.equal(PUB);
      expect(await signer.sign('anything')).to.equal('a-signature');
    });
  });

  it('names this node by its node key\'s public half in version 1', async () => {
    keys(PUB, PRIV);
    expect(await ownSignerName()).to.equal(PUB);
  });

  // A key this node holds is not a signature it produced.
  it('signs nothing when the signature itself fails', async () => {
    keys(PUB, PRIV);
    sinon.stub(verificationHelper, 'signMessage').returns(null);

    const signer = await nodeSigner();

    expect(signer).to.not.equal(null);
    expect(await signer.sign('anything')).to.equal(null);
  });
});
