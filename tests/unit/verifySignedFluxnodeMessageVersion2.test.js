const { expect } = require('chai');
const sinon = require('sinon');

const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const certificateMemory = require('../../ZelBack/src/services/utils/certificateMemory');
const certifiedSignature = require('../../ZelBack/src/services/utils/certifiedSignature');
const { nodeWithRuntimeKey } = require('./runtimeKeyTestDouble');

// A request or an answer between two nodes, signed by a runtime key.
describe('verifySignedFluxnodeMessage, version 2', () => {
  const NOW = 1_800_000_000_000;
  const NOT_AFTER = NOW / 1000 + 6 * 86_400;
  const node = { ...nodeWithRuntimeKey(1), ip: '10.0.0.1' };
  const other = { ...nodeWithRuntimeKey(2), ip: '10.0.0.2:16137' };
  let listed;
  let checks;

  const signedBody = (fields, { by = node, from = by.collateral, cert = by.certificate(NOT_AFTER) } = {}) => {
    const body = {
      ...fields, version: 2, from, cert,
    };
    return { ...body, signature: by.sign(JSON.stringify(body)) };
  };

  beforeEach(() => {
    sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
    certificateMemory.clear();
    listed = [node, other];
    sinon.stub(networkStateService, 'waitStarted').resolves();
    sinon.stub(networkStateService, 'nodeCount').returns(2);
    sinon.stub(networkStateService, 'getFluxnodeByCollateral').callsFake(async (collateral) => {
      const member = listed.find((candidate) => candidate.collateral === collateral);
      return member ? {
        ip: member.ip, pubkey: member.nodeKey, txhash: member.txhash, outidx: member.outidx,
      } : null;
    });
    sinon.stub(networkStateService, 'getFluxnodesByPubkey').rejects(new Error('a version 2 body carries no key to look up'));
    checks = sinon.spy(certifiedSignature, 'check');
  });

  afterEach(() => {
    sinon.restore();
    certificateMemory.clear();
  });

  it('takes a body a listed node\'s runtime key signed', async () => {
    expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(signedBody({ asking: 'portsInUse', timestamp: NOW }))).to.equal(true);
  });

  it('binds the signer to the address the list shows for its collateral, default port or not', async () => {
    const body = signedBody({ ports: [1] });

    expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(body, { socketAddress: '10.0.0.1:16127' })).to.equal(true);
    expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(body, { socketAddress: other.ip })).to.equal(false);
  });

  it('refuses another address before any signature work', async () => {
    await fluxNetworkHelper.verifySignedFluxnodeMessage(signedBody({ ports: [1] }), { socketAddress: other.ip });
    sinon.assert.notCalled(checks);
  });

  it('refuses a collateral that is not listed before any signature work', async () => {
    listed = [other];

    expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(signedBody({ ports: [1] }))).to.equal(false);
    sinon.assert.notCalled(checks);
  });

  const refused = {
    'a field changed after signing': () => ({ ...signedBody({ ports: [1] }), ports: [2] }),
    'a field added after signing': () => ({ ...signedBody({ ports: [1] }), target: '10.0.0.9' }),
    'another node\'s collateral': () => signedBody({ ports: [1] }, { from: other.collateral }),
    'a certificate another node key signed': () => signedBody({ ports: [1] }, { cert: node.certificate(NOT_AFTER, { by: other.nodeSecret }) }),
    'the node key signing the body itself': () => {
      const body = signedBody({ ports: [1] });
      delete body.signature;
      return { ...body, signature: node.sign(JSON.stringify(body), node.nodeSecret) };
    },
    'a certificate that is not one': () => signedBody({ ports: [1] }, { cert: 'AAAA' }),
    // Read as version 1: the key is a listed node's, and did not sign the body.
    'a public key beside the collateral': () => {
      networkStateService.getFluxnodesByPubkey.resolves(new Map([[other.ip, { ip: other.ip, pubkey: other.nodeKey }]]));
      return { ...signedBody({ ports: [1] }), pubKey: other.nodeKey };
    },
    'no signature': () => ({ ...signedBody({ ports: [1] }), signature: undefined }),
  };
  for (const [what, make] of Object.entries(refused)) {
    it(`refuses ${what}`, async () => {
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(make())).to.equal(false);
    });
  }

  describe('the certificate\'s expiry', () => {
    const cert = node.certificate(NOW / 1000 + 10);

    it('is held against the body\'s own time where it has one', async () => {
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(signedBody({ timestamp: NOW + 10_000 }, { cert }))).to.equal(true);
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(signedBody({ timestamp: NOW + 10_001 }, { cert }))).to.equal(false);
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(signedBody({ issuedAt: NOW + 10_001 }, { cert }))).to.equal(false);
    });

    it('is held against this node\'s clock where the body has no time', async () => {
      const body = signedBody({ ports: [1] }, { cert });

      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(body)).to.equal(true);
      sinon.clock.tick(10_001);
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(body)).to.equal(false);
    });
  });

  it('checks a certificate once, and the next body under it against the runtime key alone', async () => {
    const cert = node.certificate(NOT_AFTER);
    expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(signedBody({ ports: [1] }, { cert }))).to.equal(true);
    expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(signedBody({ ports: [2] }, { cert }))).to.equal(true);
    sinon.assert.calledOnce(checks);

    // Remembered, and still not another key's to sign under.
    expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(signedBody({ ports: [3] }, { by: other, from: node.collateral, cert }))).to.equal(false);
  });
});
