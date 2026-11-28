const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const { load } = require('@runonflux/flux-spec-cjs');
const sessionRevocations = require('../../ZelBack/src/services/sessionGrants/sessionRevocations');
const sessionStores = require('../../ZelBack/src/services/sessionGrants/sessionStores');
const sessionLog = require('../../ZelBack/src/services/sessionGrants/sessionLog');
const fluxCommunicationMessagesSender = require('../../ZelBack/src/services/fluxCommunicationMessagesSender');

describe('session revocations', () => {
  let spec;
  let owner;
  let other;

  before(async () => {
    spec = await load();
    owner = { kind: 'btc', privateKey: new Uint8Array(32).fill(31) };
    owner.address = spec.p2pkhAddressOf(owner.privateKey);
    other = { kind: 'btc', privateKey: new Uint8Array(32).fill(32) };
    other.address = spec.p2pkhAddressOf(other.privateKey);
  });

  beforeEach(() => {
    sinon.stub(sessionLog, 'logStart').resolves(0);
    sinon.stub(sessionStores, 'recordGrantRevocation').resolves(true);
    sinon.stub(sessionStores, 'recordDelegationRevocation').resolves(true);
  });

  afterEach(() => {
    sinon.restore();
  });

  const grantRevocation = (wallet = owner, signer = wallet) => {
    const line = spec.buildGrantRevocation({ network: config.network, fluxid: wallet.address });
    return { line, sig: spec.signLine(line, signer) };
  };
  const delegationRevocation = () => {
    const line = spec.buildDelegationRevocation({
      network: config.network, fluxid: owner.address, id: spec.newNonce(), expires: Date.now() + 86_400_000,
    });
    return { line, sig: spec.signLine(line, owner) };
  };

  describe('recordRevocation', () => {
    it('records a grant revocation under its Flux ID and cutoff, with the line it was verified from', async () => {
      const signed = grantRevocation();
      expect(await sessionRevocations.recordRevocation(signed)).to.deep.equal({ outcome: 'recorded' });
      sinon.assert.calledOnce(sessionStores.recordGrantRevocation);
      const [fluxid, before, kept] = sessionStores.recordGrantRevocation.firstCall.args;
      expect(fluxid).to.equal(owner.address);
      expect(before).to.equal(spec.parseLine(signed.line, spec.GRANT_REVOKE_LINE).fields.before);
      expect(kept).to.deep.equal(signed);
    });

    it('records a delegation revocation under its owner, id and expiry', async () => {
      const signed = delegationRevocation();
      const { fields } = spec.parseLine(signed.line, spec.DELEGATION_REVOKE_LINE);
      expect(await sessionRevocations.recordRevocation(signed)).to.deep.equal({ outcome: 'recorded' });
      sinon.assert.calledOnceWithExactly(sessionStores.recordDelegationRevocation, owner.address, fields.id, fields.expires, signed);
    });

    it('answers held for a revocation this node already holds', async () => {
      sessionStores.recordGrantRevocation.resolves(false);
      expect(await sessionRevocations.recordRevocation(grantRevocation())).to.deep.equal({ outcome: 'held' });
    });

    it('refuses a revocation signed by another wallet, and records nothing', async () => {
      const result = await sessionRevocations.recordRevocation(grantRevocation(owner, other));
      expect(result.outcome).to.equal('refused');
      sinon.assert.notCalled(sessionStores.recordGrantRevocation);
    });

    it('refuses every revocation while the session log has not started', async () => {
      sessionLog.logStart.resolves(null);
      const result = await sessionRevocations.recordRevocation(grantRevocation());
      expect(result).to.deep.equal({ outcome: 'refused', message: 'The session log has not started on this network' });
      sinon.assert.notCalled(sessionStores.recordGrantRevocation);
    });

    it('refuses a line that is not a revocation, and a body that is not a line and signature', async () => {
      const { keyid } = spec.rawSessionSigner('Ed25519', new Uint8Array(32).fill(33));
      const grant = spec.buildGrant({
        network: config.network, fluxid: owner.address, keyid, lifetimeMs: 60_000,
      }).line;
      expect((await sessionRevocations.recordRevocation({ line: grant, sig: spec.signLine(grant, owner) })).outcome).to.equal('refused');
      expect((await sessionRevocations.recordRevocation({ line: 42 })).outcome).to.equal('refused');
      expect((await sessionRevocations.recordRevocation(undefined)).outcome).to.equal('refused');
    });
  });

  describe('POST /session/revoke', () => {
    const response = () => {
      const res = { statusCode: 200, body: null };
      res.status = (code) => { res.statusCode = code; return res; };
      res.json = (body) => { res.body = body; return res; };
      return res;
    };

    beforeEach(() => {
      sinon.stub(fluxCommunicationMessagesSender, 'broadcastMessageToAll').resolves({});
    });

    it('records a new revocation and broadcasts it to every peer as fluxsessionrevoke', async () => {
      const signed = grantRevocation();
      const res = response();
      await sessionRevocations.postRevocation({ body: signed }, res);
      expect(res.body.status).to.equal('success');
      sinon.assert.calledOnce(fluxCommunicationMessagesSender.broadcastMessageToAll);
      const [message] = fluxCommunicationMessagesSender.broadcastMessageToAll.firstCall.args;
      expect(message).to.include({ type: 'fluxsessionrevoke', version: 1, line: signed.line, sig: signed.sig });
      expect(message.broadcastedAt).to.be.a('number');
    });

    it('answers success for a revocation already held, and broadcasts nothing', async () => {
      sessionStores.recordGrantRevocation.resolves(false);
      const res = response();
      await sessionRevocations.postRevocation({ body: grantRevocation() }, res);
      expect(res.body.status).to.equal('success');
      sinon.assert.notCalled(fluxCommunicationMessagesSender.broadcastMessageToAll);
    });

    it('refuses an unverifiable revocation with 400 and its reason, and broadcasts nothing', async () => {
      const res = response();
      await sessionRevocations.postRevocation({ body: grantRevocation(owner, other) }, res);
      expect(res.statusCode).to.equal(400);
      expect(res.body.status).to.equal('error');
      sinon.assert.notCalled(fluxCommunicationMessagesSender.broadcastMessageToAll);
    });
  });
});
