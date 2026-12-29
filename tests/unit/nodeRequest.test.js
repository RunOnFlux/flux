const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const { isNodeCaller } = require('../../ZelBack/src/services/nodeRequests/nodeCaller');

const SIBLING_WINDOW_MS = 60_000;

describe('a request a Flux node signed', () => {
  let fluxNetworkHelper;
  let nodeRequest;
  let NodeForm;

  const OWN = '10.0.0.9:16127';
  const addressed = (over = {}) => ({
    target: OWN, timestamp: Date.now(), pubKey: 'PUB', signature: 'SIG', ...over,
  });

  beforeEach(() => {
    fluxNetworkHelper = {
      verifySignedFluxnodeMessage: sinon.stub().resolves(true),
      getLocalSocketAddress: sinon.stub().resolves(OWN),
    };
    nodeRequest = proxyquire('../../ZelBack/src/services/nodeRequests/nodeRequest', {
      config: { fluxapps: { siblingAskValidityMs: SIBLING_WINDOW_MS } },
      '../fluxNetworkHelper': fluxNetworkHelper,
      '../../lib/log': { error: sinon.stub() },
    });
    ({ NodeForm } = nodeRequest);
  });

  afterEach(() => sinon.restore());

  const callerOf = (body, forms = [NodeForm.ADDRESSED]) => nodeRequest.nodeCallerOfBody(body, forms);

  describe('addressed to one node for one moment', () => {
    it('is a node caller when a listed node signed it, for this node, now', async () => {
      const caller = await callerOf(addressed());

      expect(isNodeCaller(caller)).to.equal(true);
      expect(caller.pubKey).to.equal('PUB');
    });

    // The bound is the fleet's clocks disagreeing, which is honest and must still work.
    it('is a node caller when the node\'s clock runs a little ahead', async () => {
      expect(isNodeCaller(await callerOf(addressed({ timestamp: Date.now() + 60_000 })))).to.equal(true);
    });

    [
      ['nothing is signed', {}],
      ['the signature does not verify', addressed(), () => fluxNetworkHelper.verifySignedFluxnodeMessage.resolves(false)],
      // A request stamped for next year is not stale, so a freshness check alone passes
      // it forever: signed once against a chosen target, the body itself would be a
      // credential for whoever holds it.
      ['it is stamped beyond the clock-skew bound', addressed({ timestamp: Date.now() + (365 * 24 * 60 * 60 * 1000) })],
      ['it is too old to be fresh', addressed({ timestamp: Date.now() - (10 * 60 * 1000) })],
      ['its time is not a number', addressed({ timestamp: String(Date.now()) })],
      // The signature verifies, so the address is all that refuses a body captured in
      // flight and sent to another node.
      ['it is addressed to another node', addressed({ target: '10.0.0.8:16127' })],
      ['this node does not know its own address', addressed(), () => fluxNetworkHelper.getLocalSocketAddress.resolves(null)],
    ].forEach(([what, body, arrange]) => {
      it(`is no caller when ${what}`, async () => {
        if (arrange) arrange();

        expect(await callerOf(body)).to.equal(null);
      });
    });

    it('does not ask whether a body with no signature is a node\'s', async () => {
      await callerOf({ target: OWN, timestamp: Date.now(), pubKey: 'PUB' });

      sinon.assert.notCalled(fluxNetworkHelper.verifySignedFluxnodeMessage);
    });

    // Own-address is the first thing that reaches outside the body, so a caller that
    // proved nothing never gets that far.
    it('looks nothing up about itself for a body whose signature does not verify', async () => {
      fluxNetworkHelper.verifySignedFluxnodeMessage.resolves(false);

      await callerOf(addressed());

      sinon.assert.notCalled(fluxNetworkHelper.getLocalSocketAddress);
    });
  });

  describe('the forms older nodes send', () => {
    it('refuses a body with no target where a route takes the addressed form alone', async () => {
      expect(await callerOf({ pubKey: 'PUB', signature: 'SIG', timestamp: Date.now() })).to.equal(null);
    });

    it('takes an unstamped body where the route accepts that form', async () => {
      const caller = await callerOf({ pubKey: 'PUB', signature: 'SIG' }, [NodeForm.ADDRESSED, NodeForm.UNSTAMPED]);

      expect(isNodeCaller(caller)).to.equal(true);
      sinon.assert.notCalled(fluxNetworkHelper.getLocalSocketAddress);
    });

    it('takes a body stamped in seconds within ten minutes where the route accepts that form', async () => {
      const body = { pubKey: 'PUB', signature: 'SIG', timestamp: Math.floor(Date.now() / 1000) - 590 };

      expect(isNodeCaller(await callerOf(body, [NodeForm.ADDRESSED, NodeForm.SECONDS]))).to.equal(true);
    });

    it('refuses a body stamped in seconds more than ten minutes ago', async () => {
      const body = { pubKey: 'PUB', signature: 'SIG', timestamp: Math.floor(Date.now() / 1000) - 610 };

      expect(await callerOf(body, [NodeForm.ADDRESSED, NodeForm.SECONDS])).to.equal(null);
    });

    it('takes a body stamped in ms within the sibling window either way where the route accepts that form', async () => {
      const forms = [NodeForm.ADDRESSED, NodeForm.MILLISECONDS];

      expect(isNodeCaller(await callerOf({ pubKey: 'PUB', signature: 'SIG', timestamp: Date.now() - 50_000 }, forms))).to.equal(true);
      expect(isNodeCaller(await callerOf({ pubKey: 'PUB', signature: 'SIG', timestamp: Date.now() + 50_000 }, forms))).to.equal(true);
    });

    it('refuses a body stamped in ms outside the sibling window, or with no time', async () => {
      const forms = [NodeForm.ADDRESSED, NodeForm.MILLISECONDS];

      expect(await callerOf({ pubKey: 'PUB', signature: 'SIG', timestamp: Date.now() - 70_000 }, forms)).to.equal(null);
      expect(await callerOf({ pubKey: 'PUB', signature: 'SIG', timestamp: Date.now() + 70_000 }, forms)).to.equal(null);
      expect(await callerOf({ pubKey: 'PUB', signature: 'SIG' }, forms)).to.equal(null);
    });

    it('holds an addressed body to the addressed form on a route that also takes an older one', async () => {
      const forms = [NodeForm.ADDRESSED, NodeForm.UNSTAMPED];

      expect(await callerOf(addressed({ target: '10.0.0.8:16127' }), forms)).to.equal(null);
    });

    it('refuses an older form where the signature does not verify', async () => {
      fluxNetworkHelper.verifySignedFluxnodeMessage.resolves(false);

      expect(await callerOf({ pubKey: 'PUB', signature: 'SIG' }, [NodeForm.ADDRESSED, NodeForm.UNSTAMPED])).to.equal(null);
    });
  });

  describe('signed in version 2', () => {
    const COLLATERAL = `${'c1'.repeat(32)}:0`;
    const ASKER = '10.0.0.5:16127';
    const version2 = (over = {}) => addressed({
      pubKey: undefined, version: 2, from: COLLATERAL, cert: 'CERT', asker: ASKER, ...over,
    });

    it('is a node caller by its collateral, at the address it asks from', async () => {
      const caller = await callerOf(version2());

      expect(isNodeCaller(caller)).to.equal(true);
      expect(caller).to.include({ collateral: COLLATERAL, address: ASKER, pubKey: undefined });
    });

    it('is checked as addressed to this node, and against the node listed at its address', async () => {
      await callerOf(version2());

      sinon.assert.calledWithExactly(fluxNetworkHelper.verifySignedFluxnodeMessage, sinon.match({ from: COLLATERAL }), { addressed: true, socketAddress: ASKER });
    });

    it('is checked as addressed to this node alone where it names no address', async () => {
      const caller = await callerOf(version2({ asker: undefined }));

      expect(caller.address).to.equal(undefined);
      sinon.assert.calledWithExactly(fluxNetworkHelper.verifySignedFluxnodeMessage, sinon.match({ from: COLLATERAL }), { addressed: true });
    });

    it('reads a version 1 caller\'s address from `from`', async () => {
      const caller = await callerOf(addressed({ from: ASKER }));

      expect(caller).to.include({ pubKey: 'PUB', address: ASKER, collateral: undefined });
      sinon.assert.calledWithExactly(fluxNetworkHelper.verifySignedFluxnodeMessage, sinon.match({ pubKey: 'PUB' }), {});
    });

    [
      ['it carries no certificate', version2({ cert: undefined })],
      ['it names no collateral', version2({ from: undefined })],
      ['its signature does not verify', version2(), () => fluxNetworkHelper.verifySignedFluxnodeMessage.resolves(false)],
      ['it is addressed to another node', version2({ target: '10.0.0.8:16127' })],
    ].forEach(([what, body, arrange]) => {
      it(`is no caller when ${what}`, async () => {
        if (arrange) arrange();

        expect(await callerOf(body)).to.equal(null);
      });
    });

    it('is no caller in a form older nodes send, which carries no version 2', async () => {
      expect(await callerOf(version2({ target: undefined }), [NodeForm.ADDRESSED, NodeForm.UNSTAMPED])).to.equal(null);
      sinon.assert.notCalled(fluxNetworkHelper.verifySignedFluxnodeMessage);
    });
  });

  describe('the router step', () => {
    it('leaves the node caller on the request, or null, and refuses nobody', async () => {
      const route = { auth: { nodeForms: [NodeForm.ADDRESSED] } };
      const next = sinon.stub();
      const signed = { body: addressed() };
      const unsigned = { body: {} };

      await nodeRequest.identifyNodeFor(route)(signed, {}, next);
      await nodeRequest.identifyNodeFor(route)(unsigned, {}, next);

      expect(isNodeCaller(signed.nodeCaller)).to.equal(true);
      expect(unsigned.nodeCaller).to.equal(null);
      sinon.assert.calledTwice(next);
    });

    it('leaves no node caller when the node list cannot be read', async () => {
      fluxNetworkHelper.verifySignedFluxnodeMessage.rejects(new Error('list unavailable'));
      const req = { body: addressed() };
      const next = sinon.stub();

      await nodeRequest.identifyNodeFor({ auth: { nodeForms: [NodeForm.ADDRESSED] } })(req, {}, next);

      expect(req.nodeCaller).to.equal(null);
      sinon.assert.calledOnce(next);
    });
  });
});
