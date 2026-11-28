const { expect } = require('chai');
const sinon = require('sinon');
const axios = require('axios');
const proxyquire = require('proxyquire');

const runtimeKey = require('../../ZelBack/src/services/daemonService/runtimeKey');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const nodeCollateral = require('../../ZelBack/src/services/nodeCollateral');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const { default: cacheManager } = require('../../ZelBack/src/services/utils/cacheManager');
const certificateMemory = require('../../ZelBack/src/services/utils/certificateMemory');
const { senderTo } = require('../../ZelBack/src/services/utils/nodeSigner');
const { nodeWithRuntimeKey } = require('./runtimeKeyTestDouble');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

// The ask one node at an address puts to the others there, and its answer,
// where each is signed by a runtime key.
describe('the sibling ports ask, version 2', () => {
  const NOW = 1_800_000_000_000;
  const NOT_AFTER = NOW / 1000 + 6 * 86_400;
  const us = { ...nodeWithRuntimeKey(1), ip: '86.9.47.94:16127' };
  const siblingA = { ...nodeWithRuntimeKey(2), ip: '86.9.47.94:16137' };
  const siblingB = { ...nodeWithRuntimeKey(3), ip: '86.9.47.94:16147' };
  let listed;
  let self;
  let portManager;

  const signerOf = (node) => {
    const sender = { version: 2, from: node.collateral, cert: node.certificate(NOT_AFTER) };
    return { ...sender, sender, sign: async (text) => node.sign(text) };
  };
  const listing = (node) => ({
    ip: node.ip, pubkey: node.nodeKey, txhash: node.txhash, outidx: node.outidx,
  });
  // A sibling's answer to an ask, signed as that sibling signs.
  const answerOf = (sibling, ask, { ports = [31000], to = ask.from } = {}) => {
    const sender = { version: 2, from: sibling.collateral, cert: sibling.certificate(NOT_AFTER) };
    const answer = {
      ...sender, ...(to ? { to } : {}), ports, askedAt: ask.timestamp,
    };
    return { data: { status: 'success', data: { ...answer, signature: sibling.sign(JSON.stringify(answer)) } } };
  };

  beforeEach(() => {
    sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
    certificateMemory.clear();
    listed = [us, siblingA, siblingB];
    self = us;
    portManager = proxyquire('../../ZelBack/src/services/appNetwork/portManager', {
      '../utils/nodeSigner': { nodeSigner: async () => signerOf(self), senderTo },
    });
    sinon.stub(networkStateService, 'isReady').returns(true);
    sinon.stub(networkStateService, 'waitStarted').resolves();
    sinon.stub(networkStateService, 'nodeCount').returns(3);
    sinon.stub(networkStateService, 'networkState').callsFake(() => listed.map(listing));
    sinon.stub(networkStateService, 'getFluxnodeByCollateral')
      .callsFake(async (collateral) => listed.filter((node) => node.collateral === collateral).map(listing)[0] ?? null);
    sinon.stub(networkStateService, 'getFluxnodeBySocketAddress')
      .callsFake(async (address) => listed.filter((node) => node.ip === address).map(listing)[0] ?? null);
    sinon.stub(runtimeKey, 'collateral').callsFake(() => self.collateral);
  });

  afterEach(() => {
    sinon.restore();
    certificateMemory.clear();
    nodeCollateral.forget();
  });

  after(() => cacheManager.resetCaches());

  describe('asking', () => {
    it('signs an ask for each sibling, naming that sibling by its collateral', async () => {
      const post = sinon.stub(axios, 'post').callsFake(async (url, ask) => answerOf(url.includes(':16137') ? siblingA : siblingB, ask, { ports: [] }));

      await portManager.siblingHoldingPort([31000], us.ip);

      const asks = Object.fromEntries(post.getCalls().map((call) => [call.args[0], call.args[1]]));
      const toA = asks['http://86.9.47.94:16137/flux/portsinuse'];
      const toB = asks['http://86.9.47.94:16147/flux/portsinuse'];
      expect(toA).to.include({
        version: 2, from: us.collateral, to: siblingA.collateral, asking: 'portsInUse', timestamp: NOW,
      });
      expect(toB.to).to.equal(siblingB.collateral);
      expect(toA).to.not.have.property('pubKey');
      expect(toA.signature).to.not.equal(toB.signature);

      // Each is taken by the sibling it names and refused by the other.
      self = siblingA;
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(toA, { addressed: true })).to.equal(true);
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(toB, { addressed: true })).to.equal(false);
    });

    it('takes the answer of the node listed at the address it asked, for this node', async () => {
      sinon.stub(axios, 'post').callsFake(async (url, ask) => answerOf(url.includes(':16137') ? siblingA : siblingB, ask, { ports: url.includes(':16137') ? [31000] : [] }));

      expect(await portManager.siblingHoldingPort([31000], us.ip)).to.deep.equal({ address: siblingA.ip, port: 31000 });
    });

    const ignored = {
      'another sibling\'s answer at that address': (ask) => answerOf(siblingB, ask),
      'an answer made for another node': (ask) => answerOf(siblingA, ask, { to: siblingB.collateral }),
      'an answer to another ask': (ask) => answerOf(siblingA, { ...ask, timestamp: ask.timestamp - 1 }),
    };
    for (const [what, make] of Object.entries(ignored)) {
      it(`ignores ${what}`, async () => {
        listed = [us, siblingA];
        sinon.stub(axios, 'post').callsFake(async (_url, ask) => make(ask));

        expect(await portManager.siblingHoldingPort([31000], us.ip)).to.equal(null);
      });
    }
  });

  describe('answering', () => {
    const resStub = () => ({ json: sinon.stub() });
    const askFrom = async (node) => {
      const sender = await senderTo(signerOf(node), us.ip);
      const ask = { ...sender, asking: 'portsInUse', timestamp: NOW };
      return { ...ask, signature: node.sign(JSON.stringify(ask)) };
    };

    // What this node holds is read from its database.
    before(requireMongo);
    after(releaseMongo);

    beforeEach(() => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
    });

    it('answers a sibling\'s ask made for this node, and names that sibling in the answer', async () => {
      const res = resStub();

      await portManager.portsInUseApi({ body: await askFrom(siblingA) }, res);

      const { status, data } = res.json.firstCall.args[0];
      expect(status).to.equal('success');
      expect(data).to.include({
        version: 2, from: us.collateral, to: siblingA.collateral, askedAt: NOW,
      });
      self = siblingA;
      expect(await fluxNetworkHelper.verifySignedFluxnodeMessage(data, { socketAddress: us.ip })).to.equal(true);
    });

    it('refuses an ask made for another node', async () => {
      const ask = await askFrom(siblingA);
      self = siblingB;
      portManager = proxyquire('../../ZelBack/src/services/appNetwork/portManager', {
        '../utils/nodeSigner': { nodeSigner: async () => signerOf(self), senderTo },
      });
      const res = resStub();

      await portManager.portsInUseApi({ body: ask }, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('refuses an ask that names no node it is for', async () => {
      const sender = signerOf(siblingA).sender;
      const ask = { ...sender, asking: 'portsInUse', timestamp: NOW };
      const res = resStub();

      await portManager.portsInUseApi({ body: { ...ask, signature: siblingA.sign(JSON.stringify(ask)) } }, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('names nobody when it answers on privilege a body that only claims a collateral', async () => {
      verificationHelper.verifyPrivilege.resolves(true);
      const res = resStub();

      await portManager.portsInUseApi({
        body: {
          version: 2, from: siblingA.collateral, cert: 'not-a-certificate', signature: 'not-a-signature', timestamp: NOW,
        },
      }, res);

      const { status, data } = res.json.firstCall.args[0];
      expect(status).to.equal('success');
      expect(data).to.not.have.property('to');
    });
  });
});
