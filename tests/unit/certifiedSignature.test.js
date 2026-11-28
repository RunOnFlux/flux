const { expect } = require('chai');

const certifiedSignature = require('../../ZelBack/src/services/utils/certifiedSignature');
const { nodeWithRuntimeKey } = require('./runtimeKeyTestDouble');

describe('certifiedSignature', () => {
  const NOT_AFTER = 1_800_600_000;
  const node = nodeWithRuntimeKey(1);
  const other = nodeWithRuntimeKey(2);
  const text = 'a message';
  const item = (changes = {}) => ({
    messageToVerify: text, signature: node.sign(text), from: node.collateral, cert: node.certificate(NOT_AFTER), nodeKey: node.nodeKey, ...changes,
  });

  it('names the runtime key that signed and until when it is certified', () => {
    expect(certifiedSignature.check(item())).to.deep.equal({ runtimeKey: node.runtimeKey, notAfter: NOT_AFTER });
  });

  it('takes a certificate signed by an uncompressed node key, as the list spells it', () => {
    const listed = nodeWithRuntimeKey(3, { compressedNodeKey: false });
    expect(listed.nodeKey).to.have.length(130);
    expect(certifiedSignature.check({
      messageToVerify: text, signature: listed.sign(text), from: listed.collateral, cert: listed.certificate(NOT_AFTER), nodeKey: listed.nodeKey,
    })).to.deep.equal({ runtimeKey: listed.runtimeKey, notAfter: NOT_AFTER });
  });

  const refused = {
    'another text than the one signed': { messageToVerify: 'another message' },
    'a certificate for another runtime key': { signature: other.sign(text) },
    'a certificate for another collateral': { from: other.collateral },
    'a certificate by another node key than the list shows': { nodeKey: other.nodeKey },
    'a certificate another node key signed for this node': { cert: node.certificate(NOT_AFTER, { by: other.nodeSecret }) },
    'a certificate with its expiry changed': { cert: `AQ${node.certificate(NOT_AFTER).slice(2)}` },
    'the node key itself signing the message': { signature: node.sign(text, node.nodeSecret) },
    'a signature that declares an uncompressed key': { signature: node.sign(text, node.runtimeSecret, false) },
    'a signature that is not one': { signature: 'AAAA' },
    'a certificate that is not one': { cert: 'AAAA' },
    'a collateral that is not one': { from: '1.2.3.4:16127' },
  };
  for (const [what, changes] of Object.entries(refused)) {
    it(`refuses ${what}`, () => {
      expect(certifiedSignature.check(item(changes))).to.equal(false);
    });
  }

  it('recovers no runtime key from a signature of the wrong length', () => {
    expect(certifiedSignature.runtimeKeyOf(text, Buffer.alloc(64, 1).toString('base64'))).to.equal(null);
  });
});
