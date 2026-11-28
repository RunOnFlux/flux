const { expect } = require('chai');
const sinon = require('sinon');
const axios = require('axios');

const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const runtimeKey = require('../../ZelBack/src/services/daemonService/runtimeKey');
const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const nodeCollateral = require('../../ZelBack/src/services/nodeCollateral');
const nodeSignerModule = require('../../ZelBack/src/services/utils/nodeSigner');
const peerIdentityService = require('../../ZelBack/src/services/peerIdentityService');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const certificateMemory = require('../../ZelBack/src/services/utils/certificateMemory');
const { nodeWithRuntimeKey } = require('./runtimeKeyTestDouble');
const { version1Signer } = require('./nodeSignerTestDouble');

// What two nodes sign for each other, where the signer's key is a runtime key.
describe('requests and answers between two nodes, version 2', () => {
  const NOW = 1_800_000_000_000;
  const NOT_AFTER = NOW / 1000 + 6 * 86_400;
  const CHALLENGE = 'c0ffee'.padEnd(32, '0');
  const a = { ...nodeWithRuntimeKey(1), ip: '10.0.0.1:16127' };
  const b = { ...nodeWithRuntimeKey(2), ip: '10.0.0.2:16127' };
  let listed;
  // The node this process is, for what it signs and for what it takes as its own.
  let self;

  const version2Signer = (node) => {
    const sender = { version: 2, from: node.collateral, cert: node.certificate(NOT_AFTER) };
    return { ...sender, sender, sign: async (text) => node.sign(text) };
  };
  const listing = (node) => ({
    ip: node.ip, pubkey: node.nodeKey, txhash: node.txhash, outidx: node.outidx,
  });

  beforeEach(() => {
    sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
    certificateMemory.clear();
    nodeCollateral.forget();
    peerIdentityService.clearVerdicts();
    listed = [a, b];
    self = a;
    sinon.stub(networkStateService, 'waitStarted').resolves();
    sinon.stub(networkStateService, 'nodeCount').returns(2);
    sinon.stub(networkStateService, 'getFluxnodeByCollateral')
      .callsFake(async (collateral) => listed.filter((node) => node.collateral === collateral).map(listing)[0] ?? null);
    sinon.stub(networkStateService, 'getFluxnodeBySocketAddress')
      .callsFake(async (address) => listed.filter((node) => node.ip === address).map(listing)[0] ?? null);
    sinon.stub(nodeSignerModule, 'nodeSigner').callsFake(async () => version2Signer(self));
    sinon.stub(runtimeKey, 'collateral').callsFake(() => self.collateral);
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').callsFake(async () => self.ip);
    sinon.stub(syncthingService, 'heldDeviceId').returns('DEVICE');
    sinon.stub(syncthingService, 'getDeviceId').resolves('DEVICE');
  });

  afterEach(() => {
    sinon.restore();
    certificateMemory.clear();
    nodeCollateral.forget();
    peerIdentityService.clearVerdicts();
  });

  describe('a node\'s collateral', () => {
    it('is the one the list shows at an address, and none where nobody is listed', async () => {
      expect(await nodeCollateral.at(b.ip)).to.equal(b.collateral);
      expect(await nodeCollateral.at('10.0.0.9:16127')).to.equal(null);
    });

    it('is, for this node, the one its certificate is for', async () => {
      expect(await nodeCollateral.own()).to.equal(a.collateral);
    });

    it('is, for a node with no certificate, the one fluxd reports, asked once a minute', async () => {
      runtimeKey.collateral.returns(null);
      const fluxd = sinon.stub(daemonServiceUtils, 'executeCall')
        .resolves({ status: 'success', data: { collateral: `COutPoint(${b.txhash}, 3)` } });

      expect(await nodeCollateral.own(NOW)).to.equal(`${b.txhash}:3`);
      expect(await nodeCollateral.own(NOW + 59_999)).to.equal(`${b.txhash}:3`);
      sinon.assert.calledOnce(fluxd);
      await nodeCollateral.own(NOW + 60_000);
      sinon.assert.calledTwice(fluxd);
    });

    it('is unknown while fluxd does not answer, and fluxd is asked again after five seconds, not for each request', async () => {
      runtimeKey.collateral.returns(null);
      const fluxd = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'error', data: {} });

      for (let request = 0; request < 100; request += 1) {
        // eslint-disable-next-line no-await-in-loop
        expect(await nodeCollateral.own(NOW + request)).to.equal(null);
      }
      sinon.assert.calledOnce(fluxd);

      fluxd.resolves({ status: 'success', data: { collateral: `COutPoint(${b.txhash}, 0)` } });
      expect(await nodeCollateral.own(NOW + 4_999)).to.equal(null);
      expect(await nodeCollateral.own(NOW + 5_000)).to.equal(b.collateral);
      sinon.assert.calledTwice(fluxd);
    });

    it('asks fluxd once for every request that arrives while it has not answered yet', async () => {
      runtimeKey.collateral.returns(null);
      let answer;
      const fluxd = sinon.stub(daemonServiceUtils, 'executeCall').returns(new Promise((resolve) => { answer = resolve; }));

      const waiting = Array.from({ length: 50 }, () => nodeCollateral.own(NOW));
      answer({ status: 'success', data: { collateral: `COutPoint(${b.txhash}, 0)` } });

      expect(new Set(await Promise.all(waiting))).to.deep.equal(new Set([b.collateral]));
      sinon.assert.calledOnce(fluxd);
    });

    it('takes for a collateral nothing fluxd reports that is not one', async () => {
      runtimeKey.collateral.returns(null);
      sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: { collateral: 'COutPoint(0000, 0)' } });

      expect(await nodeCollateral.own(NOW)).to.equal(null);
    });
  });

  describe('what a request carries to say who signed it', () => {
    it('names the recipient by the collateral listed at its address', async () => {
      const signer = version2Signer(a);
      expect(await nodeSignerModule.senderTo(signer, b.ip)).to.deep.equal({ ...signer.sender, to: b.collateral });
    });

    it('is nothing where no node is listed at the address', async () => {
      expect(await nodeSignerModule.senderTo(version2Signer(a), '10.0.0.9:16127')).to.equal(null);
    });

    it('is the public key alone in version 1, whoever it is for', async () => {
      expect(await nodeSignerModule.senderTo(version1Signer('04key', () => 'sig'), '10.0.0.9:16127')).to.deep.equal({ pubKey: '04key' });
      sinon.assert.notCalled(networkStateService.getFluxnodeBySocketAddress);
    });
  });

  describe('a request signed for another node', () => {
    it('is the fields, who signed it and who it is for, signed as sent', async () => {
      const request = await nodeSignerModule.signedRequestTo(version2Signer(a), b.ip, { asking: 'portsInUse', timestamp: NOW });

      expect(Object.keys(request)).to.deep.equal(['asking', 'timestamp', 'version', 'from', 'cert', 'to', 'signature']);
      expect(request).to.include({ version: 2, from: a.collateral, to: b.collateral });
      self = b;
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(request, { addressed: true })).to.equal(true);
    });

    it('lets no field stand where its signer and its recipient are named', async () => {
      const request = await nodeSignerModule.signedRequestTo(version2Signer(a), b.ip, {
        version: 9, from: 'an-address', to: 'another-node', cert: 'another-certificate', folder: 'f',
      });

      expect(request).to.include({
        version: 2, from: a.collateral, to: b.collateral, folder: 'f',
      });
      expect(request.cert).to.not.equal('another-certificate');
    });

    it('is nothing where no node is listed at the address, or the signature fails', async () => {
      expect(await nodeSignerModule.signedRequestTo(version2Signer(a), '10.0.0.9:16127', { asking: 'portsInUse' })).to.equal(null);
      expect(await nodeSignerModule.signedRequestTo({ ...version2Signer(a), sign: async () => null }, b.ip, { asking: 'portsInUse' })).to.equal(null);
    });

    it('carries the public key and names nobody in version 1', async () => {
      const request = await nodeSignerModule.signedRequestTo(version1Signer('04key', (text) => `signed:${text}`), b.ip, { asking: 'portsInUse' });

      expect(request).to.deep.equal({ asking: 'portsInUse', pubKey: '04key', signature: 'signed:{"asking":"portsInUse","pubKey":"04key"}' });
    });
  });

  describe('the identity answer', () => {
    // B introduces itself to A as it asks.
    const introductionFromB = async (changes = {}) => {
      const signer = version2Signer(b);
      const introduction = {
        purpose: peerIdentityService.INTRODUCTION_PURPOSE,
        socketAddress: b.ip,
        ...signer.sender,
        to: a.collateral,
        deviceId: 'DEVICE-B',
        recipient: a.ip,
        issuedAt: NOW,
        ...changes,
      };
      return { ...introduction, signature: await signer.sign(JSON.stringify(introduction)) };
    };

    it('names its signer by collateral, carries the certificate and no public key', async () => {
      const answer = await peerIdentityService.identityAnswer({ challenge: CHALLENGE });

      expect(Object.keys(answer)).to.deep.equal(['purpose', 'socketAddress', 'version', 'from', 'cert', 'deviceId', 'challenge', 'signature']);
      expect(answer).to.include({ version: 2, from: a.collateral });
    });

    it('is taken by the node that asked as the answer of the node listed at that address', async () => {
      const answer = await peerIdentityService.identityAnswer({ challenge: CHALLENGE });
      self = b;

      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: a.ip })).to.equal(true);
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: b.ip })).to.equal(false);
    });

    it('names the caller, by its collateral, once the caller\'s introduction has proven it', async () => {
      const answer = await peerIdentityService.identityAnswer({ challenge: CHALLENGE, introduction: await introductionFromB() });

      expect(answer.to).to.equal(b.collateral);
      expect(peerIdentityService.introducedPeer(b.ip)).to.deep.equal({ socketAddress: b.ip, from: b.collateral, deviceId: 'DEVICE-B' });
      self = b;
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: a.ip })).to.equal(true);
    });

    const unproven = {
      'an introduction for another node': () => introductionFromB({ to: b.collateral }),
      'an introduction that names no node it is for': () => introductionFromB({ to: undefined }),
      'an introduction whose signature does not cover it': async () => ({ ...await introductionFromB(), deviceId: 'ANOTHER' }),
      'a collateral the caller only claims': async () => ({ version: 2, from: b.collateral }),
    };
    for (const [what, make] of Object.entries(unproven)) {
      it(`signs no name it is handed: ${what}`, async () => {
        const answer = await peerIdentityService.identityAnswer({ challenge: CHALLENGE, introduction: await make() });

        expect(answer).to.not.have.property('to');
        expect(peerIdentityService.introducedPeer(b.ip)).to.equal(null);
      });
    }

    it('is refused by a node it is not for', async () => {
      const answer = await peerIdentityService.identityAnswer({ challenge: CHALLENGE, introduction: await introductionFromB() });
      const c = { ...nodeWithRuntimeKey(3), ip: '10.0.0.3:16127' };
      listed.push(c);
      self = c;

      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: a.ip })).to.equal(false);
    });
  });

  describe('a sealed answer', () => {
    const { FOLDER_RECORDS } = peerIdentityService.AnswerPurpose;

    it('names its signer by collateral and, asked by nobody proven, is bound to its question by the challenge alone', async () => {
      const answer = await peerIdentityService.signedAnswer(FOLDER_RECORDS, CHALLENGE, { folder: 'f' });

      expect(answer).to.include({
        version: 2, from: a.collateral, challenge: CHALLENGE, folder: 'f',
      });
      expect(answer).to.not.have.property('to');
      expect(answer).to.not.have.property('pubKey');
      self = b;
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: a.ip })).to.equal(true);
    });

    it('names the node that asked where the handler has checked that node\'s signature', async () => {
      const seal = peerIdentityService.answerSealer(FOLDER_RECORDS, { challenge: CHALLENGE, version: 2, from: 'only-claimed' }, b.collateral);
      const answer = await seal({ folder: 'f' });

      expect(answer.to).to.equal(b.collateral);
      self = b;
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: a.ip })).to.equal(true);
      const c = { ...nodeWithRuntimeKey(3), ip: '10.0.0.3:16127' };
      self = c;
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: a.ip })).to.equal(false);
    });

    it('takes no name from the request itself', async () => {
      const seal = peerIdentityService.answerSealer(FOLDER_RECORDS, { challenge: CHALLENGE, version: 2, from: b.collateral, to: b.collateral });

      expect(await seal({ folder: 'f' })).to.not.have.property('to');
    });

    it('names nobody in version 1, proven asker or not', async () => {
      nodeSignerModule.nodeSigner.resolves(version1Signer('04key', () => 'sig'));

      expect(await peerIdentityService.signedAnswer(FOLDER_RECORDS, CHALLENGE, { folder: 'f' }, b.collateral)).to.not.have.property('to');
    });
  });

  // A node dropped from the list goes on answering while it takes its apps down.
  describe('an answer from a node the list has just proven', () => {
    const { HELD_COMPONENTS } = peerIdentityService.AnswerPurpose;
    let certificateOfB;

    // A asks B; B answers as itself, under the certificate it holds.
    const bAnswers = () => sinon.stub(axios, 'post').callsFake(async (_url, body) => {
      self = b;
      nodeSignerModule.nodeSigner.callsFake(async () => {
        const sender = { version: 2, from: b.collateral, cert: certificateOfB };
        return { ...sender, sender, sign: async (text) => b.sign(text) };
      });
      const data = await peerIdentityService.signedAnswer(HELD_COMPONENTS, body.challenge, { held: [] });
      self = a;
      return { status: 200, data: { status: 'success', data } };
    });

    beforeEach(() => {
      certificateOfB = b.certificate(NOT_AFTER);
      sinon.stub(fluxCommunicationUtils, 'socketAddressInFluxList').callsFake(async (address) => listed.some((node) => node.ip === address));
      bAnswers();
    });

    it('is taken, off the list, under the certificate and runtime key the list proved', async () => {
      expect((await peerIdentityService.askSigned(b.ip, '/apps/heldcomponents', HELD_COMPONENTS)).verdict).to.equal('verified');

      listed = [a];
      certificateMemory.clear();

      expect((await peerIdentityService.askSigned(b.ip, '/apps/heldcomponents', HELD_COMPONENTS)).verdict).to.equal('verified');
    });

    it('is not taken, off the list, under another certificate or by a node never proven', async () => {
      expect((await peerIdentityService.askSigned(b.ip, '/apps/heldcomponents', HELD_COMPONENTS)).verdict).to.equal('verified');
      listed = [a];
      certificateOfB = b.certificate(NOT_AFTER + 1);

      expect((await peerIdentityService.askSigned(b.ip, '/apps/heldcomponents', HELD_COMPONENTS)).verdict).to.not.equal('verified');

      peerIdentityService.clearVerdicts();
      certificateOfB = b.certificate(NOT_AFTER);
      expect((await peerIdentityService.askSigned(b.ip, '/apps/heldcomponents', HELD_COMPONENTS)).verdict).to.not.equal('verified');
    });
  });
});
