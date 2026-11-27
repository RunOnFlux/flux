const { expect } = require('chai');
const sinon = require('sinon');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonNodeKey = require('../../ZelBack/src/services/daemonService/daemonNodeKey');

describe('daemonNodeKey', () => {
  const KEY = '02aa';
  const ok = (data) => ({ status: 'success', data });
  const failed = (message) => ({ status: 'error', data: { message } });
  let call;

  beforeEach(() => {
    daemonNodeKey.forget();
    call = sinon.stub(daemonServiceUtils, 'executeCall');
  });

  afterEach(() => {
    sinon.restore();
    daemonNodeKey.forget();
  });

  describe('publicKey', () => {
    it('is the key fluxd reports in its status', async () => {
      call.resolves(ok({ status: 'CONFIRMED', node_pubkey: KEY }));

      expect(await daemonNodeKey.publicKey()).to.equal(KEY);
      sinon.assert.calledOnceWithExactly(call, 'getzelnodestatus', [], { useCache: false });
    });

    it('is nothing beside a fluxd whose status names no node key', async () => {
      call.resolves(ok({ status: 'CONFIRMED' }));

      expect(await daemonNodeKey.publicKey()).to.equal(null);
    });

    it('is nothing while fluxd does not answer, and is asked again', async () => {
      call.resolves(failed('Loading block index...'));
      expect(await daemonNodeKey.publicKey()).to.equal(null);

      call.resolves(ok({ node_pubkey: KEY }));
      expect(await daemonNodeKey.publicKey()).to.equal(KEY);
    });

    it('asks fluxd again only once its answer is a minute old', async () => {
      call.resolves(ok({ node_pubkey: KEY }));

      await daemonNodeKey.publicKey(1000);
      await daemonNodeKey.publicKey(60999);
      sinon.assert.calledOnce(call);
      await daemonNodeKey.publicKey(61000);
      sinon.assert.calledTwice(call);
    });
  });

  describe('sign', () => {
    it('is fluxd\'s signature when fluxd signed with the key named', async () => {
      call.resolves(ok({ node_pubkey: KEY, signature: 'c2ln' }));

      expect(await daemonNodeKey.sign('a message', KEY)).to.equal('c2ln');
      sinon.assert.calledOnceWithExactly(call, 'signwithnodekey', ['a message'], { useCache: false });
    });

    it('is nothing when fluxd does not sign', async () => {
      call.resolves(failed('the key store did not sign'));

      expect(await daemonNodeKey.sign('a message', KEY)).to.equal(null);
    });

    it('is nothing when fluxd signed with another key, and the key is asked for again', async () => {
      call.withArgs('getzelnodestatus').resolves(ok({ node_pubkey: KEY }));
      call.withArgs('signwithnodekey').resolves(ok({ node_pubkey: '03bb', signature: 'c2ln' }));
      await daemonNodeKey.publicKey();

      expect(await daemonNodeKey.sign('a message', KEY)).to.equal(null);

      await daemonNodeKey.publicKey();
      sinon.assert.calledTwice(call.withArgs('getzelnodestatus'));
    });
  });
});
