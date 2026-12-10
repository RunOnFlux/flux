const { expect } = require('chai');
const runtimeCertificate = require('../../ZelBack/src/services/utils/runtimeCertificate');

describe('runtimeCertificate', () => {
  // fluxd's identity vectors, made by its test suite's own signer (RFC 6979, low s):
  // a node key certifies a runtime key for a collateral on regtest and on labnet.
  const COLLATERAL = `${'11'.repeat(31)}22:3`;
  const RUNTIME = '0345c3f88a89affafa9312a13edefccbe67651b0f8253154cf92f0f399190edb8e';
  const NOT_AFTER = 1800000000;
  const NODE_KEY = '031ff0a491ef23ecfe33e31c7658fbb16c16c275c0de6478478d37f5724aaa932f';
  const NODE_KEY_UNCOMPRESSED = '041ff0a491ef23ecfe33e31c7658fbb16c16c275c0de6478478d37f5724aaa932f28efbd6f1fb2fc68834993d0db68fd4e8ed70a0bd2d4018fa794d1c52ad4c9f7';
  const REGTEST = 'cee0d18d04f3af9e09d942226104b6e0901d8cf1d2695f71b5c28da860879901';
  const LABNET = '0cfc528b0493b7000b3d5f843079246d5a77c6e6ceb61c19ac27bda21d28c2f0';
  const MAINNET = '440490b04957a28debc304562d91075669082a9948ce743b2e6c00a561240500';
  const ON_REGTEST = 'ANJJayAPD5BdjoPE8nAGVrDktJIBfOn6nRV4TrJriT+ng6h94nI0Fhq+i3IZnrBHjX1YpcpV9VpxghhDq6rxzMaSDWev';
  // The same signature, its header declaring an uncompressed key.
  const ON_REGTEST_UNCOMPRESSED = 'ANJJaxwPD5BdjoPE8nAGVrDktJIBfOn6nRV4TrJriT+ng6h94nI0Fhq+i3IZnrBHjX1YpcpV9VpxghhDq6rxzMaSDWev';
  const ON_LABNET = 'ANJJayA+936ucPnIYDsed6wlBYpkNVRYlIlIiirvRx+xXYaTbgeg7BQP51ybYo2GmbB1PywbDGkWz0vTT/e4HfMnTXA5';
  const certificate = ON_REGTEST;

  describe('signer', () => {
    for (const [chain, chainId, vector] of [['regtest', REGTEST, ON_REGTEST], ['labnet', LABNET, ON_LABNET]]) {
      it(`is the node key that signed on ${chain}`, () => {
        expect(runtimeCertificate.signer(vector, COLLATERAL, RUNTIME, chainId)).to.eql({ nodeKey: NODE_KEY, notAfter: NOT_AFTER });
      });
    }

    it('is the node key as the node list spells an uncompressed key, where the signature declares one', () => {
      expect(runtimeCertificate.signer(ON_REGTEST_UNCOMPRESSED, COLLATERAL, RUNTIME, REGTEST)).to.eql({ nodeKey: NODE_KEY_UNCOMPRESSED, notAfter: NOT_AFTER });
    });

    // Each part is under the signature: change one and another key, or none, signed it.
    const others = {
      'another chain': [certificate, COLLATERAL, RUNTIME, MAINNET],
      'the chain another certificate was signed on': [ON_LABNET, COLLATERAL, RUNTIME, REGTEST],
      'another collateral txid': [certificate, `${'11'.repeat(31)}23:3`, RUNTIME, REGTEST],
      'another collateral index': [certificate, `${'11'.repeat(31)}22:4`, RUNTIME, REGTEST],
      'another runtime key': [certificate, COLLATERAL, NODE_KEY, REGTEST],
      'another expiry': [`AdJJay${certificate.slice(6)}`, COLLATERAL, RUNTIME, REGTEST],
    };
    for (const [what, args] of Object.entries(others)) {
      it(`is not that node key for ${what}`, () => {
        expect(runtimeCertificate.signer(...args)?.nodeKey).to.not.equal(NODE_KEY);
      });
    }

    const malformed = {
      'a certificate that is not a string': [69, COLLATERAL, RUNTIME, REGTEST],
      'a certificate a byte short': [Buffer.from(certificate, 'base64').subarray(0, 68).toString('base64'), COLLATERAL, RUNTIME, REGTEST],
      'a certificate a byte long': [Buffer.concat([Buffer.from(certificate, 'base64'), Buffer.from([0])]).toString('base64'), COLLATERAL, RUNTIME, REGTEST],
      'a certificate in another base64 spelling': [certificate.replace('+', '-'), COLLATERAL, RUNTIME, REGTEST],
      'a signature header that is none': [Buffer.from(certificate, 'base64').fill(0, 4, 5).toString('base64'), COLLATERAL, RUNTIME, REGTEST],
      'a collateral with no index': [certificate, '11'.repeat(32), RUNTIME, REGTEST],
      'a collateral in upper case': [certificate, `${'11'.repeat(31)}22:3`.replace('22', 'AA'), RUNTIME, REGTEST],
      'a collateral index with a leading zero': [certificate, `${'11'.repeat(31)}22:03`, RUNTIME, REGTEST],
      'a collateral index past 32 bits': [certificate, `${'11'.repeat(31)}22:4294967296`, RUNTIME, REGTEST],
      'a runtime key that is uncompressed': [certificate, COLLATERAL, NODE_KEY_UNCOMPRESSED, REGTEST],
      'a runtime key that is not a string': [certificate, COLLATERAL, null, REGTEST],
      'no chain': [certificate, COLLATERAL, RUNTIME, null],
      'a chain that is not 32 bytes of lowercase hex': [certificate, COLLATERAL, RUNTIME, REGTEST.toUpperCase()],
    };
    for (const [what, args] of Object.entries(malformed)) {
      it(`is nothing for ${what}`, () => {
        expect(runtimeCertificate.signer(...args)).to.equal(null);
      });
    }
  });

  describe('parseCollateral', () => {
    it('splits a txid and an index', () => {
      expect(runtimeCertificate.parseCollateral(COLLATERAL)).to.eql({ txid: `${'11'.repeat(31)}22`, index: 3 });
      expect(runtimeCertificate.parseCollateral(`${'0f'.repeat(32)}:4294967295`).index).to.equal(4294967295);
    });
  });

  describe('parse', () => {
    it('reads the expiry', () => {
      expect(runtimeCertificate.parse(certificate).notAfter).to.equal(NOT_AFTER);
    });
  });
});
