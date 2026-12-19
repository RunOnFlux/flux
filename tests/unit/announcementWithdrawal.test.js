const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('announcementWithdrawal tests', () => {
  const ip = '203.0.113.7:16127';
  const signed = {
    version: 1, timestamp: 1700000000000, pubKey: 'P', signature: 'S',
  };
  let canSendMessages;
  let getLocalSocketAddress;
  let broadcastMessageToAll;
  let storeAppStateEvent;
  let expireLocationsForSigterm;
  let withdrawal;

  beforeEach(() => {
    canSendMessages = sinon.stub().returns(true);
    getLocalSocketAddress = sinon.stub().resolves(ip);
    broadcastMessageToAll = sinon.stub().resolves(signed);
    storeAppStateEvent = sinon.stub().resolves();
    expireLocationsForSigterm = sinon.stub().resolves();
    withdrawal = proxyquire('../../ZelBack/src/services/appMessaging/announcementWithdrawal', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../nodeConfirmationService': { canSendMessages },
      '../fluxNetworkHelper': { getLocalSocketAddress },
      '../fluxCommunicationMessagesSender': { broadcastMessageToAll },
      './messageStore': {
        APP_STATE_EVENT_TYPES: { SIGTERM: 'sigterm' },
        storeAppStateEvent,
        expireLocationsForSigterm,
      },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('sends fluxnodesigterm at its own address, and records it and shortens its own rows from its broadcast time', async () => {
    expect(await withdrawal.withdrawOwnAnnouncements('local database lost')).to.equal(withdrawal.WithdrawalOutcome.SENT);

    sinon.assert.calledOnce(broadcastMessageToAll);
    const [message] = broadcastMessageToAll.firstCall.args;
    expect(message).to.include({ type: 'fluxnodesigterm', version: 1, ip });
    expect(message.broadcastedAt).to.be.a('number');
    sinon.assert.calledOnceWithExactly(storeAppStateEvent, 'sigterm', {
      message,
      envelope: {
        version: 1, timestamp: 1700000000000, pubKey: 'P', signature: 'S',
      },
    });
    sinon.assert.calledOnceWithExactly(expireLocationsForSigterm, ip, message.broadcastedAt);
  });

  it('neither sends nor records it when the node cannot be heard', async () => {
    canSendMessages.returns(false);

    expect(await withdrawal.withdrawOwnAnnouncements('shutdown')).to.equal(withdrawal.WithdrawalOutcome.UNHEARD);

    sinon.assert.notCalled(broadcastMessageToAll);
    sinon.assert.notCalled(storeAppStateEvent);
    sinon.assert.notCalled(expireLocationsForSigterm);
  });

  it('sends nothing when the node has no address', async () => {
    getLocalSocketAddress.resolves(null);

    expect(await withdrawal.withdrawOwnAnnouncements('shutdown')).to.equal(withdrawal.WithdrawalOutcome.NO_ADDRESS);

    sinon.assert.notCalled(broadcastMessageToAll);
    sinon.assert.notCalled(storeAppStateEvent);
  });

  it('is sent when the local database does not take its record', async () => {
    storeAppStateEvent.rejects(new Error('server selection timed out'));

    expect(await withdrawal.withdrawOwnAnnouncements('local database lost')).to.equal(withdrawal.WithdrawalOutcome.SENT);

    sinon.assert.calledOnce(broadcastMessageToAll);
  });
});
