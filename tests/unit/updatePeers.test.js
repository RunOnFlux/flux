const { expect } = require('chai');
const sinon = require('sinon');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const peerIdentityService = require('../../ZelBack/src/services/peerIdentityService');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const updatePeers = require('../../ZelBack/src/services/appLifecycle/updatePeers');

const OWN = '10.0.0.1:16127';

describe('updatePeers', () => {
  afterEach(() => sinon.restore());

  describe('what this node answers', () => {
    const answer = async (body) => {
      const res = { json: sinon.stub() };
      await updatePeers.updateStateAnswer({ body }, res);
      return res.json.firstCall.args[0];
    };

    it('signs what it is doing for the app, over the caller\'s challenge, for this question only', async () => {
      sinon.stub(appsRuntimeState, 'updateIntent').resolves({ doing: 'shrinking', down: true });
      const sealer = sinon.stub(peerIdentityService, 'answerSealer').returns(async (fields) => ({ ...fields, signed: true }));

      const reply = await answer({ appName: 'myapp', challenge: 'c'.repeat(32) });

      expect(reply).to.deep.include({
        status: 'success',
        data: {
          appName: 'myapp', doing: 'shrinking', down: true, signed: true,
        },
      });
      sinon.assert.calledOnceWithExactly(sealer, 'fluxnodeUpdateState', { appName: 'myapp', challenge: 'c'.repeat(32) });
    });

    it('refuses a question that names no app', async () => {
      const updateIntent = sinon.stub(appsRuntimeState, 'updateIntent');

      expect((await answer({ challenge: 'c'.repeat(32) })).status).to.equal('error');
      sinon.assert.notCalled(updateIntent);
    });

    it('answers an error, not nothing, when it cannot read what it is doing', async () => {
      sinon.stub(appsRuntimeState, 'updateIntent').rejects(new Error('db gone'));

      expect((await answer({ appName: 'myapp' })).status).to.equal('error');
    });
  });

  describe('asking the other holders', () => {
    let askSigned;

    beforeEach(() => {
      sinon.stub(fluxNetworkHelper, 'getKnownLocalSocketAddress').returns(OWN);
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'findInDatabase').resolves([{ ip: OWN }, { ip: '10.0.0.2:16127' }, { ip: '10.0.0.3:16127' }, { ip: '10.0.0.4:16127' }]);
      askSigned = sinon.stub(peerIdentityService, 'askSigned');
    });

    it('asks every holder on its location list but itself, and reads each signed answer', async () => {
      askSigned.withArgs('10.0.0.2:16127').resolves({ verdict: 'verified', answer: { appName: 'myapp', doing: 'switching', down: false } });
      askSigned.withArgs('10.0.0.3:16127').resolves({ verdict: 'verified', answer: { appName: 'myapp', doing: null, down: true } });
      askSigned.withArgs('10.0.0.4:16127').resolves({ verdict: 'verified', answer: { appName: 'myapp', doing: 'shrinking', down: false } });

      const answers = await updatePeers.askHolders('myapp');

      expect(answers).to.deep.equal([
        { ip: '10.0.0.2:16127', doing: 'switching', down: false },
        { ip: '10.0.0.3:16127', doing: null, down: true },
        { ip: '10.0.0.4:16127', doing: 'shrinking', down: false },
      ]);
      expect(askSigned.getCalls().map((call) => call.args.slice(1, 4))).to.deep.equal(Array(3).fill(['/apps/updatestate', 'fluxnodeUpdateState', { appName: 'myapp' }]));
    });

    it('takes as unanswered a holder that is unreachable, unproven, fails, or answers about another app', async () => {
      askSigned.withArgs('10.0.0.2:16127').resolves({ verdict: 'unreachable' });
      askSigned.withArgs('10.0.0.3:16127').rejects(new Error('boom'));
      askSigned.withArgs('10.0.0.4:16127').resolves({ verdict: 'verified', answer: { appName: 'otherapp', doing: null, down: false } });

      const answers = await updatePeers.askHolders('myapp');

      expect(answers.every((a) => a.unanswered === true)).to.equal(true);
      expect(answers).to.have.length(3);
    });
  });
});
