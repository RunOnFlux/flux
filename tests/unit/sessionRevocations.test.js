const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const { DELEGATION_REVOKE_LINE, GRANT_REVOKE_LINE, SESSION_LIMITS, parseLine } = require('@runonflux/flux-spec');
const { buildDelegationRevocation, buildGrant, buildGrantRevocation, newNonce, p2pkhAddressOf, rawSessionSigner, signLine } = require('@runonflux/flux-spec-crypto');
const sessionRevocations = require('../../ZelBack/src/services/sessionGrants/sessionRevocations');
const sessionStores = require('../../ZelBack/src/services/sessionGrants/sessionStores');
const sessionLog = require('../../ZelBack/src/services/sessionGrants/sessionLog');
const fluxCommunicationMessagesSender = require('../../ZelBack/src/services/fluxCommunicationMessagesSender');
const globalState = require('../../ZelBack/src/services/utils/globalState');

describe('session revocations', () => {
  let owner;
  let other;

  before(() => {
    owner = { kind: 'btc', privateKey: new Uint8Array(32).fill(31) };
    owner.address = p2pkhAddressOf(owner.privateKey);
    other = { kind: 'btc', privateKey: new Uint8Array(32).fill(32) };
    other.address = p2pkhAddressOf(other.privateKey);
  });

  beforeEach(() => {
    sinon.stub(sessionLog, 'logStart').resolves(0);
    sinon.stub(sessionStores, 'recordGrantRevocation').resolves(true);
    sinon.stub(sessionStores, 'recordDelegationRevocation').resolves(true);
  });

  afterEach(() => {
    sinon.restore();
  });

  const grantRevocation = (wallet = owner, signer = wallet, now = Date.now()) => {
    const line = buildGrantRevocation({ network: config.network, fluxid: wallet.address, now });
    return { line, sig: signLine(line, signer) };
  };
  const delegationRevocation = (expires = Date.now() + 86_400_000, issued = Date.now()) => {
    const line = buildDelegationRevocation({
      network: config.network, fluxid: owner.address, id: newNonce(), expires, now: issued,
    });
    return { line, sig: signLine(line, owner) };
  };

  describe('recordRevocation', () => {
    it('records a grant revocation under its Flux ID and cutoff, with the line it was verified from', async () => {
      const signed = grantRevocation();
      expect(await sessionRevocations.recordRevocation(signed)).to.deep.equal({ outcome: 'recorded' });
      sinon.assert.calledOnce(sessionStores.recordGrantRevocation);
      const [fluxid, before, kept] = sessionStores.recordGrantRevocation.firstCall.args;
      expect(fluxid).to.equal(owner.address);
      expect(before).to.equal(parseLine(signed.line, GRANT_REVOKE_LINE).fields.before);
      expect(kept).to.deep.equal(signed);
    });

    it('records a delegation revocation under its owner, id and expiry', async () => {
      const signed = delegationRevocation();
      const { fields } = parseLine(signed.line, DELEGATION_REVOKE_LINE);
      expect(await sessionRevocations.recordRevocation(signed)).to.deep.equal({ outcome: 'recorded' });
      sinon.assert.calledOnceWithExactly(sessionStores.recordDelegationRevocation, owner.address, fields.id, fields.expires, fields.issued, signed);
    });

    it('refuses a grant cutoff older than the longest a grant lasts, and records nothing', async () => {
      const ended = grantRevocation(owner, owner, Date.now() - SESSION_LIMITS.grantLifetime - 1000);
      expect(await sessionRevocations.recordRevocation(ended)).to.deep.equal({ outcome: 'refused', message: 'Every grant issued before this cutoff has expired' });
      sinon.assert.notCalled(sessionStores.recordGrantRevocation);

      const lasting = grantRevocation(owner, owner, Date.now() - SESSION_LIMITS.grantLifetime + 60_000);
      expect(await sessionRevocations.recordRevocation(lasting)).to.deep.equal({ outcome: 'recorded' });
    });

    it('refuses a delegation revocation whose delegation has expired, and records nothing', async () => {
      const ended = delegationRevocation(Date.now() - 1000);
      expect(await sessionRevocations.recordRevocation(ended)).to.deep.equal({ outcome: 'refused', message: 'The delegation has already expired' });
      sinon.assert.notCalled(sessionStores.recordDelegationRevocation);
    });

    it('refuses a delegation revocation posted to it dated past the session window, and takes one from a peer', async () => {
      const old = delegationRevocation(Date.now() + 86_400_000, Date.now() - SESSION_LIMITS.window - 60_000);
      expect((await sessionRevocations.recordRevocation(old)).outcome).to.equal('refused');
      expect(await sessionRevocations.recordRevocation(old, { via: 'gossip' })).to.deep.equal({ outcome: 'recorded' });
      expect(await sessionRevocations.recordRevocation(old, { via: 'sync' })).to.deep.equal({ outcome: 'recorded' });
    });

    it('tells what it is set to of a delegation revocation it records, with the owner, id and date', async () => {
      const revoked = sinon.stub().resolves();
      sessionRevocations.setOnDelegationRevoked(revoked);
      try {
        const signed = delegationRevocation();
        const { fields } = parseLine(signed.line, DELEGATION_REVOKE_LINE);
        await sessionRevocations.recordRevocation(signed);
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnceWithExactly(revoked, owner.address, fields.id, fields.issued);
        sessionStores.recordDelegationRevocation.resolves(false);
        await sessionRevocations.recordRevocation(signed);
        sinon.assert.calledOnce(revoked);
      } finally {
        sessionRevocations.setOnDelegationRevoked(null);
      }
    });

    it('answers recorded, so the revocation is relayed, before what a revoked delegation changes here has finished', async () => {
      let finish;
      const revoked = sinon.stub().returns(new Promise((resolve) => { finish = resolve; }));
      sessionRevocations.setOnDelegationRevoked(revoked);
      let timer;
      try {
        const answer = await Promise.race([
          sessionRevocations.recordRevocation(delegationRevocation()),
          new Promise((resolve) => { timer = setTimeout(() => resolve('waited'), 1000); }),
        ]);
        expect(answer).to.deep.equal({ outcome: 'recorded' });
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnce(revoked);
      } finally {
        clearTimeout(timer);
        finish?.();
        sessionRevocations.setOnDelegationRevoked(null);
      }
    });

    it('records a delegation revocation whose changes here fail', async () => {
      sessionRevocations.setOnDelegationRevoked(sinon.stub().rejects(new Error('database gone')));
      try {
        expect(await sessionRevocations.recordRevocation(delegationRevocation())).to.deep.equal({ outcome: 'recorded' });
        await new Promise((resolve) => { setImmediate(resolve); });
      } finally {
        sessionRevocations.setOnDelegationRevoked(null);
      }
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
      const { keyid } = rawSessionSigner('Ed25519', new Uint8Array(32).fill(33));
      const grant = buildGrant({
        network: config.network, fluxid: owner.address, keyid, lifetimeMs: 60_000,
      }).line;
      expect((await sessionRevocations.recordRevocation({ line: grant, sig: signLine(grant, owner) })).outcome).to.equal('refused');
      expect((await sessionRevocations.recordRevocation({ line: 42 })).outcome).to.equal('refused');
      expect((await sessionRevocations.recordRevocation(undefined)).outcome).to.equal('refused');
    });
  });

  const response = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
  };

  describe('GET /session/revocation/:fluxid', () => {
    beforeEach(() => {
      globalState.syncStream('sessionrevocations').open('test');
    });

    afterEach(() => {
      globalState.syncStream('sessionrevocations').close('test');
    });

    it('answers the latest grant revocation this node holds for the Flux ID, line and signature', async () => {
      const signed = grantRevocation();
      sinon.stub(sessionStores, 'grantRevocation').withArgs(owner.address).resolves(signed);
      const res = response();
      await sessionRevocations.getGrantRevocation({ params: { fluxid: owner.address } }, res);
      expect(res.body).to.deep.equal({ status: 'success', data: signed });
    });

    it('answers null for a Flux ID this node holds no revocation for', async () => {
      sinon.stub(sessionStores, 'grantRevocation').resolves(null);
      const res = response();
      await sessionRevocations.getGrantRevocation({ params: { fluxid: other.address } }, res);
      expect(res.body).to.deep.equal({ status: 'success', data: null });
    });

    it('answers 503 while this node is still taking revocations from its peers, and reads nothing', async () => {
      globalState.syncStream('sessionrevocations').close('test');
      sinon.stub(sessionStores, 'grantRevocation').resolves(null);
      const res = response();
      await sessionRevocations.getGrantRevocation({ params: { fluxid: owner.address } }, res);
      expect(res.statusCode).to.equal(503);
      expect(res.body.data.message).to.equal('This node does not yet hold every session revocation');
      sinon.assert.notCalled(sessionStores.grantRevocation);
    });
  });

  describe('POST /session/revoke', () => {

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
