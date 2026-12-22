const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const log = require('../../ZelBack/src/lib/log');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const verifyPool = require('../../ZelBack/src/services/utils/verifyPool');

// Two listed operators' keys, and one the list does not show.
const KEYS = {
  operator: { wif: '5JTeg79dTLzzHXoJPALMWuoGDM8QmLj4n5f6MeFjx8dzsirvjAh', pub: '0474eb4690689bb408139249eda7f361b7881c4254ccbe303d3b4d58c2b48897d0f070b44944941998551f9ea0e1befd96f13adf171c07c885e62d0c2af56d3dab' },
  stranger: { wif: 'KxA2iy4aVuVKXsK8pBnJGM9vNm4z6PLNRTzsPuSFBw6vWL5StbqD', pub: '03ef7d0b1b1c6c8e9ae36ea9dbbd2ff2fdd2cbb1ff0a6c0b0fcd1a8ab8a5b1f0aa' },
};
const HERE = `${'a'.repeat(64)}:0`;
const ELSEWHERE = `${'b'.repeat(64)}:1`;
const NOW = Date.UTC(2026, 11, 21, 12);

describe('ephemeralAdmission', () => {
  let peerManager;
  let listed;
  let certifiedSigner;
  let signer;
  let admission;

  before(() => verifyPool.start?.());
  after(() => verifyPool.stop());

  beforeEach(() => {
    sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
    peerManager = { acceptingConnections: true, ephemeralAdmitted: sinon.stub() };
    listed = sinon.stub().callsFake(async (key) => key === KEYS.operator.pub);
    certifiedSigner = sinon.stub().resolves({ txhash: 'c' });
    signer = {
      version: 1,
      sender: { pubKey: KEYS.operator.pub },
      sign: async (message) => verificationHelper.signMessage(message, KEYS.operator.wif),
    };
    admission = proxyquire('../../ZelBack/src/services/ephemeralAdmission', {
      './utils/peerState': { peerManager },
      './networkStateService': { pubkeyInNetworkState: listed },
      './fluxCommunicationUtils': { BROADCAST_CLOCK_SKEW_MS: 120000, certifiedSigner, collateralAt: sinon.stub().resolves(HERE) },
      './utils/ownCollateral': { isFor: (to) => to === HERE },
      './utils/nodeSigner': {
        nodeSigner: async () => signer,
        signedRequestTo: async (by, _to, fields) => {
          const request = { ...fields, ...by.sender };
          return { ...request, signature: await by.sign(JSON.stringify(request)) };
        },
      },
    });
  });

  afterEach(() => sinon.restore());

  const encode = (proof) => Buffer.from(JSON.stringify(proof)).toString('base64url');
  const decode = (header) => JSON.parse(Buffer.from(header, 'base64url').toString());
  const request = (proof, ip = '8.8.8.8') => ({
    headers: { ...(proof && { [admission.PROOF_HEADER]: proof }) }, socket: { remoteAddress: ip },
  });
  // A proof the operator signed over `fields`.
  const signed = (fields) => {
    const body = {
      purpose: 'fluxnodeTemporaryQuestion', to: HERE, at: NOW, pubKey: KEYS.operator.pub, ...fields,
    };
    return { ...body, signature: verificationHelper.signMessage(JSON.stringify(body), KEYS.operator.wif) };
  };
  const refused = async (proof, reason, { status = 403, ip, port = '16127' } = {}) => {
    const refusal = await admission.admit(request(proof && encode(proof), ip), port);
    expect(refusal).to.include({ status, reason });
    sinon.assert.notCalled(peerManager.ephemeralAdmitted);
  };

  it('admits a node by the proof it makes, and records the request under its signer', async () => {
    const incoming = request(await admission.proofFor('8.8.4.4:16127'));

    expect(await admission.admit(incoming, '16127')).to.equal(null);
    sinon.assert.calledOnceWithExactly(peerManager.ephemeralAdmitted, incoming, `key:${KEYS.operator.pub}`);
  });

  it('makes a proof that names its purpose, the node it is for and its time', async () => {
    expect(decode(await admission.proofFor('8.8.4.4:16127'))).to.include({
      purpose: 'fluxnodeTemporaryQuestion', to: HERE, at: NOW, pubKey: KEYS.operator.pub,
    });
  });

  it('makes no proof for a node that cannot sign', async () => {
    signer = null;
    expect(await admission.proofFor('8.8.4.4:16127')).to.equal(null);
  });

  it('names a node signing with its certified key by its collateral, its signature checked in the workers', async () => {
    const proof = {
      purpose: 'fluxnodeTemporaryQuestion', to: HERE, at: NOW, version: 2, from: ELSEWHERE, cert: 'cert', signature: 'signed',
    };
    const incoming = request(encode(proof));

    expect(await admission.admit(incoming, '16127')).to.equal(null);
    sinon.assert.calledOnceWithExactly(peerManager.ephemeralAdmitted, incoming, `collateral:${ELSEWHERE}`);
    expect(JSON.parse(certifiedSigner.firstCall.args[1]), 'what its signature is over').to.deep.equal((({ purpose, to, at, version, from, cert }) => ({
      purpose, to, at, version, from, cert,
    }))(proof));
    expect(certifiedSigner.firstCall.args[4], 'checked elsewhere than on the main thread').to.be.a('function');
  });

  it('refuses one certified for no listed node', async () => {
    certifiedSigner.resolves(null);
    await refused({
      purpose: 'fluxnodeTemporaryQuestion', to: HERE, at: NOW, version: 2, from: ELSEWHERE, cert: 'cert', signature: 'signed',
    }, 'unproven');
  });

  // The key is what is verified, so the key is who signed, whatever else the body names.
  it('names a proof carrying a key and a collateral by the key that signed it', async () => {
    const incoming = request(encode(signed({ version: 2, from: ELSEWHERE, cert: 'cert' })));

    expect(await admission.admit(incoming, '16127')).to.equal(null);
    sinon.assert.calledOnceWithExactly(peerManager.ephemeralAdmitted, incoming, `key:${KEYS.operator.pub}`);
    sinon.assert.notCalled(certifiedSigner);
  });

  describe('refuses, holding nothing', () => {
    it('a request with no proof', () => refused(null, 'no-proof'));
    it('a proof that is not one', async () => {
      for (const header of ['%%%', 'bm90IGpzb24', encode(null), encode(7), encode([])]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await admission.admit(request(header), '16127'), header).to.include({ status: 403, reason: 'no-proof' });
      }
    });
    it('a signature made for another purpose', () => refused(signed({ purpose: 'fluxnodeIdentity' }), 'no-proof'));
    it('a proof for another node', () => refused(signed({ to: ELSEWHERE }), 'not-for-this-node'));
    it('a proof that names no node', () => refused(signed({ to: undefined }), 'not-for-this-node'));
    it('a proof with no time, or one that is no number', async () => {
      await refused(signed({ at: undefined }), 'no-proof');
      await refused(signed({ at: `${NOW}` }), 'no-proof');
      await refused(signed({ at: null }), 'no-proof');
    });
    it('a proof signed more than two minutes ago, or ahead', async () => {
      await refused(signed({ at: NOW - 120001 }), 'proof-time');
      await refused(signed({ at: NOW + 120001 }), 'proof-time');
    });
    it('a key the list does not show, checking no signature', async () => {
      const check = sinon.spy(verifyPool, 'verify');
      await refused(signed({ pubKey: KEYS.stranger.pub }), 'unproven');
      sinon.assert.notCalled(check);
    });
    it('a listed key over a signature that is not its own', () => refused({
      ...signed(), signature: verificationHelper.signMessage('something else', KEYS.operator.wif),
    }, 'unproven'));
    it('a proof changed after it was signed', () => refused({ ...signed({ at: NOW - 1 }), at: NOW }, 'unproven'));
    it('a proof with no signature', () => refused({ ...signed(), signature: undefined }, 'unproven'));
    it('a port no node serves on, or one written otherwise', async () => {
      await refused(signed(), 'port-not-allowed', { port: '22' });
      await refused(signed(), 'port-not-allowed', { port: '016127' });
    });
    it('an address that is not routable', () => refused(signed(), 'address-not-routable', { ip: '192.168.1.4' }));
  });

  it('writes nothing of a port it refuses to the log', async () => {
    const info = sinon.stub(log, 'info');
    await refused(signed(), 'port-not-allowed', { port: '1\n2026-12-22T10:00:00.000Z          written by the caller' });
    expect(info.args.flat().join()).to.include('8.8.8.8').and.not.include('written by the caller');
  });

  it('admits a proof at the edge of its window, either side', async () => {
    expect(await admission.admit(request(encode(signed({ at: NOW - 120000 }))), '16127')).to.equal(null);
    expect(await admission.admit(request(encode(signed({ at: NOW + 120000 }))), '16127')).to.equal(null);
  });

  it('takes the default port when the path names none', async () => {
    expect(await admission.admit(request(encode(signed())))).to.equal(null);
  });

  it('refuses one judged as the node stops taking connections', async () => {
    listed.callsFake(async () => { peerManager.acceptingConnections = false; return true; });
    await refused(signed(), 'node-not-accepting-connections', { status: 503 });
  });

  it('checks no more proofs at once than its limit, and takes the next once one is done', async () => {
    const done = [];
    listed.callsFake(() => new Promise((resolve) => { done.push(() => resolve(true)); }));
    const waiting = Array.from({ length: admission.CHECKS_MAX }, () => admission.admit(request(encode(signed())), '16127'));

    await refused(signed(), 'busy', { status: 503 });

    done.forEach((finish) => finish());
    expect(await Promise.all(waiting)).to.deep.equal(waiting.map(() => null));
    listed.resolves(true);
    expect(await admission.admit(request(encode(signed())), '16127')).to.equal(null);
  });

  it('frees the place of a check that fails', async () => {
    listed.rejects(new Error('the list cannot be read'));
    for (let i = 0; i <= admission.CHECKS_MAX; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const error = await admission.admit(request(encode(signed())), '16127').catch((e) => e);
      expect(error.message, `check ${i}`).to.equal('the list cannot be read');
    }
  });
});
