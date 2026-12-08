const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');

const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');

describe('blockNotifications tests', () => {
  let available;
  let subscriptions;
  let blockNotifications;

  beforeEach(() => {
    available = new Set();
    subscriptions = [];
    sinon.stub(daemonServiceMiscRpcs, 'refreshDaemonHeight').resolves();
    blockNotifications = proxyquire('../../ZelBack/src/services/daemonService/blockNotifications', {
      './daemonSubscriptionService': {
        TOPICS: { hashBlockHeight: 'hashblockheight', hashBlock: 'hashblock' },
        isTopicAvailable: (topic) => available.has(topic),
        subscribe: (topic, handler) => subscriptions.push({ topic, handler }),
      },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('follows hashblockheight where fluxd publishes it', () => {
    available = new Set(['hashblock', 'hashblockheight']);

    expect(blockNotifications.start()).to.equal('hashblockheight');
    expect(subscriptions.map(({ topic }) => topic)).to.deep.equal(['hashblockheight']);
  });

  it('follows hashblock where fluxd publishes only that', () => {
    available = new Set(['hashblock']);

    expect(blockNotifications.start()).to.equal('hashblock');
    expect(subscriptions.map(({ topic }) => topic)).to.deep.equal(['hashblock']);
  });

  it('follows nothing where fluxd announces no block', () => {
    expect(blockNotifications.start()).to.equal(null);
    expect(subscriptions).to.have.length(0);
  });

  it('reads fluxd\'s height on each block it announces, and after missing any', () => {
    available = new Set(['hashblock']);
    blockNotifications.start();
    const [{ handler }] = subscriptions;

    handler.onMessage({ hash: 'ab' }, 1);
    handler.onResync('message_gap');

    sinon.assert.calledTwice(daemonServiceMiscRpcs.refreshDaemonHeight);
  });

  it('subscribes once however often it is started', () => {
    available = new Set(['hashblock']);

    blockNotifications.start();
    blockNotifications.start();

    expect(subscriptions).to.have.length(1);
  });
});
