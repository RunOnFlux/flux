const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const {
  buildAppInstruction, buildDelegation, p2pkhAddressOf, signLine,
} = require('@runonflux/flux-spec-crypto');
const { SESSION_LIMITS } = require('@runonflux/flux-spec');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const sessionAuth = require('../../ZelBack/src/services/sessionGrants/sessionAuth');
const sessionLog = require('../../ZelBack/src/services/sessionGrants/sessionLog');
const sessionStores = require('../../ZelBack/src/services/sessionGrants/sessionStores');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const fluxCommunicationMessagesSender = require('../../ZelBack/src/services/fluxCommunicationMessagesSender');
const appInstructionStore = require('../../ZelBack/src/services/appInstructions/appInstructionStore');
const appInstructions = require('../../ZelBack/src/services/appInstructions/appInstructions');

const REGISTRATION = 'd'.repeat(64);

const wallet = (fill) => {
  const privateKey = new Uint8Array(32).fill(fill);
  return { kind: 'btc', privateKey, address: p2pkhAddressOf(privateKey) };
};

describe('app instructions', () => {
  const owner = wallet(41);
  const delegate = wallet(42);
  const stranger = wallet(43);
  let registry;

  const instruction = ({ signer = owner, change = 'stopped', date = Date.now() - 1000 } = {}) => {
    const line = buildAppInstruction({
      network: config.network, fluxid: signer.address, app: 'myapp', registration: REGISTRATION, change, date,
    });
    return { line, sig: signLine(line, signer) };
  };
  const delegated = (date = Date.now() - 1000) => {
    const { line } = buildDelegation({
      network: config.network, fluxid: owner.address, to: delegate.address, app: 'myapp', scopes: ['control'], lifetimeMs: 86_400_000, now: Date.now() - 3_600_000,
    });
    return { ...instruction({ signer: delegate, date }), delegation: line, 'delegation-sig': signLine(line, owner) };
  };

  beforeEach(() => {
    registry = { MyApp: { name: 'MyApp', owner: owner.address } };
    sinon.stub(sessionAuth, 'grantsSwitchedOn').returns(true);
    sinon.stub(sessionLog, 'logStart').resolves(0);
    sinon.stub(globalState, 'isSyncStreamComplete').returns(true);
    sinon.stub(sessionStores, 'isDelegationRevoked').resolves(false);
    sinon.stub(sessionStores, 'delegationRevokedAt').resolves(null);
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
    sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async (_db, _collection, query) => (
      Object.values(registry).find(({ name }) => query.name.test(name)) ?? null));
    sinon.stub(registryManager, 'appRegistration').callsFake(async (name) => (registry[name] ? REGISTRATION : null));
    sinon.stub(appInstructionStore, 'recordInstruction').resolves('recorded');
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('recordInstruction', () => {
    it('verifies an owner\'s instruction against the app as the registry holds it, and records it under the registry\'s spelling', async () => {
      const signed = instruction();
      expect(await appInstructions.recordInstruction({ ...signed, type: 'fluxappinstruction', version: 1, broadcastedAt: 1 }))
        .to.deep.equal({ outcome: 'recorded' });
      sinon.assert.calledOnce(appInstructionStore.recordInstruction);
      const [verified, kept, app] = appInstructionStore.recordInstruction.firstCall.args;
      expect(verified).to.include({ ok: true, role: 'owner', change: 'stopped', registration: REGISTRATION });
      expect(kept).to.deep.equal(signed);
      expect(app).to.deep.equal({ name: 'MyApp', owner: owner.address });
    });

    it('tells the applier the app\'s name, as the registry spells it, when it records an instruction, and not when it holds one', async () => {
      const recorded = sinon.stub();
      appInstructions.setOnRecorded(recorded);
      try {
        await appInstructions.recordInstruction(instruction());
        sinon.assert.calledOnceWithExactly(recorded, 'MyApp');
        appInstructionStore.recordInstruction.resolves('held');
        await appInstructions.recordInstruction(instruction());
        sinon.assert.calledOnce(recorded);
      } finally {
        appInstructions.setOnRecorded(null);
      }
    });

    it('answers held when the record holds it or a newer one', async () => {
      appInstructionStore.recordInstruction.resolves('held');
      expect(await appInstructions.recordInstruction(instruction())).to.deep.equal({ outcome: 'held' });
    });

    it('accepts nothing before the version floor admits grants, or before the session log starts', async () => {
      sessionAuth.grantsSwitchedOn.returns(false);
      expect((await appInstructions.recordInstruction(instruction())).outcome).to.equal('unready');
      sessionAuth.grantsSwitchedOn.returns(true);
      sessionLog.logStart.resolves(null);
      expect((await appInstructions.recordInstruction(instruction())).outcome).to.equal('unready');
      sinon.assert.notCalled(appInstructionStore.recordInstruction);
    });

    it('refuses an instruction for an app this node\'s registry does not hold', async () => {
      registry = {};
      const result = await appInstructions.recordInstruction(instruction());
      expect(result).to.deep.equal({ outcome: 'refused', message: 'This node holds no registered app myapp' });
      sinon.assert.notCalled(appInstructionStore.recordInstruction);
    });

    it('records an instruction signed by a Flux ID in the team list', async () => {
      sinon.stub(sessionAuth, 'teamFluxIds').returns([stranger.address]);
      expect(await appInstructions.recordInstruction(instruction({ signer: stranger }))).to.deep.equal({ outcome: 'recorded' });
      expect(appInstructionStore.recordInstruction.firstCall.args[0].role).to.equal('team');
    });

    it('refuses an instruction signed by someone with no part in the app', async () => {
      expect((await appInstructions.recordInstruction(instruction({ signer: stranger }))).outcome).to.equal('refused');
      sinon.assert.notCalled(appInstructionStore.recordInstruction);
    });

    it('records a delegate\'s instruction with its delegation, once this node holds every session revocation', async () => {
      const signed = delegated();
      globalState.isSyncStreamComplete.withArgs('sessionrevocations').returns(false);
      expect((await appInstructions.recordInstruction(signed)).outcome).to.equal('unready');
      sinon.assert.notCalled(appInstructionStore.recordInstruction);

      globalState.isSyncStreamComplete.withArgs('sessionrevocations').returns(true);
      expect(await appInstructions.recordInstruction(signed)).to.deep.equal({ outcome: 'recorded' });
      const [verified, kept] = appInstructionStore.recordInstruction.firstCall.args;
      expect(verified.role).to.equal('delegate');
      expect(kept).to.deep.equal(signed);
    });

    it('refuses a delegate\'s instruction whose delegation was issued before the session log starts', async () => {
      const signed = delegated();
      sessionLog.logStart.resolves(Date.now() + 1000);
      expect((await appInstructions.recordInstruction(signed)).outcome).to.equal('refused');
      sinon.assert.notCalled(appInstructionStore.recordInstruction);
    });

    it('refuses a delegate\'s instruction dated the revocation grace after its delegation was revoked', async () => {
      const date = Date.now() - 1000;
      sessionStores.delegationRevokedAt.resolves(date - SESSION_LIMITS.revocationGrace);
      expect((await appInstructions.recordInstruction(delegated(date))).outcome).to.equal('refused');
      sinon.assert.notCalled(appInstructionStore.recordInstruction);
    });

    it('records a delegate\'s instruction dated within the revocation grace after its delegation was revoked', async () => {
      const date = Date.now() - 1000;
      sessionStores.delegationRevokedAt.resolves(date - SESSION_LIMITS.revocationGrace + 1);
      expect(await appInstructions.recordInstruction(delegated(date))).to.deep.equal({ outcome: 'recorded' });
    });

    it('refuses a delegate\'s instruction posted to it dated past the session window, and takes it from a peer', async () => {
      const old = delegated(Date.now() - SESSION_LIMITS.window - 60_000);
      expect((await appInstructions.recordInstruction(old, { posted: true })).outcome).to.equal('refused');
      sinon.assert.notCalled(appInstructionStore.recordInstruction);
      expect(await appInstructions.recordInstruction(old)).to.deep.equal({ outcome: 'recorded' });
    });

    it('refuses a body that is not a line and signature, or carries a delegation without its signature', async () => {
      const { delegation, line, sig } = delegated();
      for (const body of [undefined, { line }, { line, sig: 7 }, { line, sig, delegation }]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await appInstructions.recordInstruction(body)).outcome).to.equal('refused');
      }
      expect((await appInstructions.recordInstruction({ line: 'flux-session-revoke v1', sig }))).to.deep.equal({ outcome: 'refused', message: 'Not an app instruction line' });
    });
  });

  const response = () => {
    const res = { statusCode: 200, body: null, headers: {} };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    res.setHeader = (name, value) => { res.headers[name] = value; };
    return res;
  };

  describe('POST /apps/instruction', () => {
    beforeEach(() => {
      sinon.stub(fluxCommunicationMessagesSender, 'broadcastMessageToAll').resolves({});
    });

    it('records a new instruction and broadcasts it to every peer as fluxappinstruction, with only its signed fields', async () => {
      const signed = delegated();
      const res = response();
      await appInstructions.postInstruction({ body: { ...signed, extra: 'x' } }, res);
      expect(res.body.status).to.equal('success');
      sinon.assert.calledOnce(fluxCommunicationMessagesSender.broadcastMessageToAll);
      const [message] = fluxCommunicationMessagesSender.broadcastMessageToAll.firstCall.args;
      expect(message).to.have.all.keys('type', 'version', 'line', 'sig', 'delegation', 'delegation-sig', 'broadcastedAt');
      expect(message).to.include({ type: 'fluxappinstruction', version: 1, ...signed });
    });

    it('answers success for an instruction already held, and broadcasts nothing', async () => {
      appInstructionStore.recordInstruction.resolves('held');
      const res = response();
      await appInstructions.postInstruction({ body: instruction() }, res);
      expect(res.body.status).to.equal('success');
      sinon.assert.notCalled(fluxCommunicationMessagesSender.broadcastMessageToAll);
    });

    it('refuses an unverifiable instruction with 400, and one this node cannot decide yet with 503', async () => {
      const refused = response();
      await appInstructions.postInstruction({ body: instruction({ signer: stranger }) }, refused);
      expect(refused.statusCode).to.equal(400);
      sessionAuth.grantsSwitchedOn.returns(false);
      const unready = response();
      await appInstructions.postInstruction({ body: instruction() }, unready);
      expect(unready.statusCode).to.equal(503);
      expect(unready.headers['Retry-After']).to.equal('30');
      sinon.assert.notCalled(fluxCommunicationMessagesSender.broadcastMessageToAll);
    });
  });

  describe('GET /apps/instructions/:appname', () => {
    it('answers this node\'s time, the app as the registry holds it, its instructions, and the nodes holding it with what each reports', async () => {
      const stop = { date: 5, line: 'l', sig: 's' };
      sinon.stub(appInstructionStore, 'instructionRecord').resolves({ name: 'MyApp', app: { runState: stop }, components: { web: { restart: stop } } });
      sinon.stub(registryManager, 'appLocation').resolves([
        { ip: '1.2.3.4:16127', name: 'MyApp', hash: 'h' },
        {
          ip: '1.2.3.5:16127', name: 'MyApp', hash: 'h', instructionsApplied: 5, instructionsOverridden: 6, ownerStopped: ['web'],
        },
      ]);
      const res = response();
      const before = Date.now();
      await appInstructions.getInstructions({ params: { appname: 'myapp' } }, res);
      sinon.assert.calledOnceWithExactly(appInstructionStore.instructionRecord, 'MyApp');
      const { data } = res.body;
      expect(data.nodeTime).to.be.at.least(before);
      expect(data).to.deep.include({
        name: 'MyApp',
        registration: REGISTRATION,
        app: { runState: stop },
        components: { web: { restart: stop } },
        instances: [{ ip: '1.2.3.4:16127' }, {
          ip: '1.2.3.5:16127', instructionsApplied: 5, instructionsOverridden: 6, ownerStopped: ['web'],
        }],
      });
    });

    it('answers an app with no instructions with empty parts', async () => {
      sinon.stub(appInstructionStore, 'instructionRecord').resolves(null);
      sinon.stub(registryManager, 'appLocation').resolves([]);
      const res = response();
      await appInstructions.getInstructions({ params: { appname: 'MyApp' } }, res);
      expect(res.body.data).to.deep.include({ app: {}, components: {}, instances: [] });
    });

    it('answers 404 for an app the registry does not hold', async () => {
      registry = {};
      const res = response();
      await appInstructions.getInstructions({ params: { appname: 'myapp' } }, res);
      expect(res.statusCode).to.equal(404);
    });
  });
});
