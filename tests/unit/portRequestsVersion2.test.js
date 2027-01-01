const { expect } = require('chai');
const sinon = require('sinon');
const axios = require('axios');
const proxyquire = require('proxyquire');

const { EventEmitter } = require('node:events');

const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const upnpService = require('../../ZelBack/src/services/upnpService');
const fluxHttpTestServer = require('../../ZelBack/src/services/utils/fluxHttpTestServer');
const fluxUdpTestServer = require('../../ZelBack/src/services/utils/fluxUdpTestServer');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const ownCollateral = require('../../ZelBack/src/services/utils/ownCollateral');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const { default: cacheManager } = require('../../ZelBack/src/services/utils/cacheManager');
const certificateMemory = require('../../ZelBack/src/services/utils/certificateMemory');
const { senderTo, signedRequestTo } = require('../../ZelBack/src/services/utils/nodeSigner');
const { nodeWithRuntimeKey, CHAIN_ID } = require('./runtimeKeyTestDouble');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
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
    sinon.stub(daemonServiceMiscRpcs, 'getChainId').returns(CHAIN_ID);
    sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
    certificateMemory.clear();
    listed = [us, siblingA, siblingB];
    self = us;
    portManager = proxyquire('../../ZelBack/src/services/appNetwork/portManager', {
      '../utils/nodeSigner': { nodeSigner: async () => signerOf(self), senderTo, signedRequestTo },
    });
    sinon.stub(networkStateService, 'isReady').returns(true);
    sinon.stub(networkStateService, 'waitStarted').resolves();
    sinon.stub(networkStateService, 'nodeCount').returns(3);
    sinon.stub(networkStateService, 'networkState').callsFake(() => listed.map(listing));
    sinon.stub(networkStateService, 'getFluxnodeByCollateral')
      .callsFake(async (collateral) => listed.filter((node) => node.collateral === collateral).map(listing)[0] ?? null);
    sinon.stub(networkStateService, 'getFluxnodeBySocketAddress')
      .callsFake(async (address) => listed.filter((node) => node.ip === address).map(listing)[0] ?? null);
    sinon.stub(ownCollateral, 'get').callsFake(() => self.collateral);
  });

  afterEach(() => {
    sinon.restore();
    certificateMemory.clear();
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

  // A port test asks a node elsewhere to reach this one. Each is a request, and
  // is signed for the one node it is put to.
  describe('the port tests', () => {
    const observer = { ...nodeWithRuntimeKey(4), ip: '10.0.0.4:16127' };
    const another = { ...nodeWithRuntimeKey(5), ip: '10.0.0.5:16127' };
    const takenBy = async (node, request) => {
      self = node;
      const taken = await fluxNetworkHelper.verifySignedFluxnodeMessage(request, { addressed: true });
      self = us;
      return taken;
    };

    beforeEach(() => {
      listed = [us, observer, another];
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(us.ip);
      sinon.stub(serviceHelper, 'delay').resolves();
    });

    it('signs the install port test for each peer it asks, in turn', async () => {
      sinon.stub(fluxHttpTestServer, 'FluxHttpTestServer').callsFake(() => {
        const server = new EventEmitter();
        server.listen = () => { setImmediate(() => server.emit('listening')); return server; };
        server.close = (callback) => { if (callback) setImmediate(callback); return server; };
        return server;
      });
      sinon.stub(fluxUdpTestServer, 'FluxUdpTestServer').callsFake(() => ({ listen: sinon.stub().resolves(), allow: sinon.stub(), close: sinon.stub() }));
      sinon.stub(fluxNetworkHelper, 'isPortBanned').returns(false);
      sinon.stub(fluxNetworkHelper, 'isFirewallActive').resolves(false);
      sinon.stub(upnpService, 'isUPNP').returns(false);
      const drawn = [observer.ip, another.ip];
      sinon.stub(networkStateService, 'getRandomExternalObserver').callsFake(async () => drawn.shift() ?? null);
      const post = sinon.stub(axios, 'post').rejects(new Error('connect ECONNREFUSED'));

      await portManager.checkInstallingAppPortAvailable([31350], 'web');

      expect(post.callCount).to.equal(2);
      const [toObserver, toAnother] = post.getCalls().map((call) => JSON.parse(call.args[1]));
      expect(post.firstCall.args[0]).to.equal('http://10.0.0.4:16127/flux/checkappavailability');
      expect(toObserver).to.include({
        version: 2, from: us.collateral, to: observer.collateral, appname: 'appPortsTest',
      });
      expect(toObserver.ports).to.deep.equal([31350]);
      expect(toObserver).to.not.have.property('pubKey');
      expect(toAnother.to).to.equal(another.collateral);
      expect(await takenBy(observer, toObserver)).to.equal(true);
      expect(await takenBy(another, toObserver)).to.equal(false);
      expect(await takenBy(another, toAnother)).to.equal(true);
    });

    it('signs the UPnP keep-alive for the peer it asks', async () => {
      sinon.stub(networkStateService, 'getRandomExternalObserver').resolves(observer.ip);
      sinon.stub(appQueryService, 'installedApps').resolves({ status: 'success', data: [{ version: 1, port: 31000 }] });
      const post = sinon.stub(axios, 'post').resolves({});

      await portManager.callOtherNodeToKeepUpnpPortsOpen();

      const [url, request] = post.firstCall.args;
      expect(url).to.equal('http://10.0.0.4:16127/flux/keepupnpportsopen');
      expect(request).to.include({
        version: 2, from: us.collateral, to: observer.collateral, timestamp: NOW / 1000,
      });
      expect(request.ports).to.include(31000);
      expect(await takenBy(observer, request)).to.equal(true);
      expect(await takenBy(another, request)).to.equal(false);
    });

    it('sends no keep-alive it cannot sign for the peer, where the list shows no node at the address drawn', async () => {
      sinon.stub(networkStateService, 'getRandomExternalObserver').resolves('10.0.0.9:16127');
      sinon.stub(appQueryService, 'installedApps').resolves({ status: 'success', data: [] });
      const post = sinon.stub(axios, 'post').resolves({});

      await portManager.callOtherNodeToKeepUpnpPortsOpen();

      sinon.assert.notCalled(post);
    });

    describe('the peer that keeps the UPnP ports open', () => {
      const ttl = 15 * 60 * 1000;
      let draw;
      let post;

      beforeEach(() => {
        draw = sinon.stub(networkStateService, 'getRandomExternalObserver').resolves(observer.ip);
        sinon.stub(appQueryService, 'installedApps').resolves({ status: 'success', data: [] });
        post = sinon.stub(axios, 'post').resolves({});
      });

      afterEach(() => portManager.failedNodesTestPortsCache.clear());

      const leftOut = () => draw.lastCall.args[1].exclude;

      it('is left out of the next draw, for fifteen minutes, when it does not answer', async () => {
        post.rejects(new Error('timeout of 5000ms exceeded'));

        await portManager.callOtherNodeToKeepUpnpPortsOpen();
        expect(leftOut()).to.deep.equal([]);
        await portManager.callOtherNodeToKeepUpnpPortsOpen();

        expect(leftOut()).to.deep.equal([observer.ip]);
        expect(portManager.failedNodesTestPortsCache.getRemainingTTL(observer.ip)).to.be.within(ttl - 60_000, ttl);
      });

      it('may be drawn again when it answered, whatever it said', async () => {
        post.rejects(Object.assign(new Error('Request failed with status code 503'), { response: { status: 503 } }));

        await portManager.callOtherNodeToKeepUpnpPortsOpen();
        await portManager.callOtherNodeToKeepUpnpPortsOpen();

        expect(leftOut()).to.deep.equal([]);
      });

      it('is drawn once a call, where no node is left to ask', async () => {
        portManager.failedNodesTestPortsCache.set(observer.ip, '');
        draw.resolves(null);

        await portManager.callOtherNodeToKeepUpnpPortsOpen();

        sinon.assert.calledOnce(draw);
        sinon.assert.notCalled(post);
      });
    });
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
        '../utils/nodeSigner': { nodeSigner: async () => signerOf(self), senderTo, signedRequestTo },
      });
      const res = resStub();

      await portManager.portsInUseApi({ body: ask }, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('refuses an ask that names no node it is for', async () => {
      const { sender } = signerOf(siblingA);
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
