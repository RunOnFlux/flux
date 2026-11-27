const { expect } = require('chai');
const runtimeCertificate = require('../../ZelBack/src/services/utils/runtimeCertificate');

describe('runtimeCertificate', () => {
  // Made by fluxd's regtest suite's own key code: the node key and the runtime key
  // are SHA256 of "a node key" and "a runtime key".
  const COLLATERAL = `${'aa'.repeat(31)}01:3`;
  const RUNTIME = '023701ae54a78326b82d9cc467759726cf7a7a8d2cb1be3d9546a8414d19b0874e';
  const NOT_AFTER = 1800000000;
  const BY_COMPRESSED = {
    nodeKey: '026dcbb0065476a4db0b89d45903a9f1cf4acf1d7c1d37ed59899523c179dcbdb4',
    certificate: 'ANJJayB4rLiO9TcZvpMuSKHUyncReWTSx34i19dnaxZAEqddAlGCe+cxmpBvSn9c8/5Xw5Wiieti9fdocJeQB3eujB+x',
  };
  const BY_UNCOMPRESSED = {
    nodeKey: '046dcbb0065476a4db0b89d45903a9f1cf4acf1d7c1d37ed59899523c179dcbdb4734dd1fa5853ff61f72844f5a263a67a9266c7da0df2deb54f5195bd6063cbb0',
    certificate: 'ANJJaxx4rLiO9TcZvpMuSKHUyncReWTSx34i19dnaxZAEqddAlGCe+cxmpBvSn9c8/5Xw5Wiieti9fdocJeQB3eujB+x',
  };
  const { certificate } = BY_COMPRESSED;

  describe('signer', () => {
    for (const [form, vector] of [['compressed', BY_COMPRESSED], ['uncompressed', BY_UNCOMPRESSED]]) {
      it(`is the node key that signed, as the node list spells a ${form} key`, () => {
        expect(runtimeCertificate.signer(vector.certificate, COLLATERAL, RUNTIME)).to.eql({ nodeKey: vector.nodeKey, notAfter: NOT_AFTER });
      });
    }

    // Each part is under the signature: change one and another key, or none, signed it.
    const others = {
      'another collateral txid': [certificate, `${'aa'.repeat(31)}02:3`, RUNTIME],
      'another collateral index': [certificate, `${'aa'.repeat(31)}01:4`, RUNTIME],
      'another runtime key': [certificate, COLLATERAL, BY_COMPRESSED.nodeKey],
      'another expiry': [`AdJJay${certificate.slice(6)}`, COLLATERAL, RUNTIME],
    };
    for (const [what, args] of Object.entries(others)) {
      it(`is not that node key for ${what}`, () => {
        expect(runtimeCertificate.signer(...args)?.nodeKey).to.not.equal(BY_COMPRESSED.nodeKey);
      });
    }

    const malformed = {
      'a certificate that is not a string': [69, COLLATERAL, RUNTIME],
      'a certificate a byte short': [Buffer.from(certificate, 'base64').subarray(0, 68).toString('base64'), COLLATERAL, RUNTIME],
      'a certificate a byte long': [Buffer.concat([Buffer.from(certificate, 'base64'), Buffer.from([0])]).toString('base64'), COLLATERAL, RUNTIME],
      'a certificate in another base64 spelling': [certificate.replace('+', '-'), COLLATERAL, RUNTIME],
      'a signature header that is none': [Buffer.from(certificate, 'base64').fill(0, 4, 5).toString('base64'), COLLATERAL, RUNTIME],
      'a collateral with no index': [certificate, 'aa'.repeat(32), RUNTIME],
      'a collateral in upper case': [certificate, COLLATERAL.toUpperCase(), RUNTIME],
      'a collateral index with a leading zero': [certificate, `${'aa'.repeat(31)}01:03`, RUNTIME],
      'a collateral index past 32 bits': [certificate, `${'aa'.repeat(31)}01:4294967296`, RUNTIME],
      'a runtime key that is uncompressed': [certificate, COLLATERAL, BY_UNCOMPRESSED.nodeKey],
      'a runtime key that is not a string': [certificate, COLLATERAL, null],
    };
    for (const [what, args] of Object.entries(malformed)) {
      it(`is nothing for ${what}`, () => {
        expect(runtimeCertificate.signer(...args)).to.equal(null);
      });
    }
  });

  describe('parseCollateral', () => {
    it('splits a txid and an index', () => {
      expect(runtimeCertificate.parseCollateral(COLLATERAL)).to.eql({ txid: `${'aa'.repeat(31)}01`, index: 3 });
      expect(runtimeCertificate.parseCollateral(`${'0f'.repeat(32)}:4294967295`).index).to.equal(4294967295);
    });
  });

  describe('parse', () => {
    it('reads the expiry', () => {
      expect(runtimeCertificate.parse(certificate).notAfter).to.equal(NOT_AFTER);
    });
  });
});
