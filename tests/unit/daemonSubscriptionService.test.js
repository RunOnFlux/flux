const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');

const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');

describe('daemonSubscriptionService tests', () => {
  let published;
  let created;
  let refused;
  let service;

  function load() {
    created = [];
    refused = null;
    return proxyquire('../../ZelBack/src/services/daemonService/daemonSubscriptionService', {
      '../utils/fluxdSubscriber': {
        createFluxdSubscriber: (options) => {
          const subscriber = {
            options, start: sinon.spy(() => { if (options.endpoint === refused) throw new Error('Invalid argument'); }), stop: sinon.spy(), subscribedTopics: () => [...options.topics],
          };
          created.push(subscriber);
          return subscriber;
        },
      },
    });
  }

  beforeEach(() => {
    published = new Map();
    sinon.stub(daemonServiceUtils, 'getConfigValue').callsFake((key) => published.get(key));
    service = load();
  });

  afterEach(() => {
    service.stop();
    sinon.restore();
  });

  it('takes a topic as published when fluxd names an address for it', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');

    expect(service.isTopicAvailable('hashblock')).to.equal(true);
    expect(service.isTopicAvailable('hashblockheight')).to.equal(false);
  });

  it('subscribes only the topics a consumer asked for and fluxd publishes', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    service.subscribe('hashblock', { onMessage: () => {} });
    service.subscribe('hashblockheight', { onMessage: () => {} });

    expect(service.start()).to.deep.equal(['hashblock']);
    expect(created).to.have.length(1);
    expect(created[0].options.endpoint).to.equal('tcp://127.0.0.1:16123');
    expect(created[0].options.topics).to.deep.equal(['hashblock']);
    sinon.assert.calledOnce(created[0].start);
  });

  it('opens one socket per address fluxd publishes on', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    published.set('zmqpubhashblockheight', 'tcp://127.0.0.1:16124');
    service.subscribe('hashblock', { onMessage: () => {} });
    service.subscribe('hashblockheight', { onMessage: () => {} });

    service.start();

    expect(created.map(({ options }) => [options.endpoint, options.topics])).to.deep.equal([
      ['tcp://127.0.0.1:16123', ['hashblock']],
      ['tcp://127.0.0.1:16124', ['hashblockheight']],
    ]);
  });

  it('connects to this machine for a publisher on every interface', () => {
    published.set('zmqpubhashblock', 'tcp://*:16123');
    service.subscribe('hashblock', { onMessage: () => {} });

    expect(service.isTopicAvailable('hashblock')).to.equal(true);
    expect(service.start()).to.deep.equal(['hashblock']);
    expect(created[0].options.endpoint).to.equal('tcp://127.0.0.1:16123');
  });

  it('takes a topic at an address nothing can publish on as not published', () => {
    published.set('zmqpubhashblock', 'tcp:/127.0.0.1:16123');
    service.subscribe('hashblock', { onMessage: () => {} });

    expect(service.isTopicAvailable('hashblock')).to.equal(false);
    expect(service.start()).to.deep.equal([]);
    expect(created).to.have.length(0);
  });

  it('leaves the topics of an address the socket refuses, and follows the rest', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    published.set('zmqpubhashblockheight', 'tcp://127.0.0.1:16124');
    service.subscribe('hashblock', { onMessage: () => {} });
    service.subscribe('hashblockheight', { onMessage: () => {} });
    refused = 'tcp://127.0.0.1:16123';

    expect(service.start()).to.deep.equal(['hashblockheight']);
    sinon.assert.calledOnce(created[0].stop);
    sinon.assert.notCalled(created[1].stop);
  });

  it('opens no socket when fluxd publishes none of the topics asked for', () => {
    service.subscribe('hashblock', { onMessage: () => {} });

    expect(service.start()).to.deep.equal([]);
    expect(created).to.have.length(0);
  });

  it('hands each message to the consumers of its topic', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    const onMessage = sinon.spy();
    service.subscribe('hashblock', { onMessage });
    service.start();

    created[0].options.onMessage('hashblock', { hash: 'ab' }, 7);

    sinon.assert.calledOnceWithExactly(onMessage, { hash: 'ab' }, 7);
  });

  it('asks the consumers of a topic to read again after a gap in it', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    const onResync = sinon.spy();
    service.subscribe('hashblock', { onMessage: () => {}, onResync });
    service.start();

    created[0].options.onGap('hashblock', 3);

    sinon.assert.calledOnceWithExactly(onResync, service.RESYNC_REASONS.messageGap);
  });

  it('asks every consumer on a socket to read again when it reconnects, not when it first connects', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    const onResync = sinon.spy();
    service.subscribe('hashblock', { onMessage: () => {}, onResync });
    service.start();

    created[0].options.onConnect({ reconnected: false });
    sinon.assert.notCalled(onResync);
    created[0].options.onConnect({ reconnected: true });

    sinon.assert.calledOnceWithExactly(onResync, service.RESYNC_REASONS.reconnected);
  });

  it('tells every consumer on a socket when its connection drops, and no other', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    published.set('zmqpubhashblockheight', 'tcp://127.0.0.1:16124');
    const dropped = sinon.spy();
    const other = sinon.spy();
    service.subscribe('hashblock', { onMessage: () => {}, onDisconnect: dropped });
    service.subscribe('hashblock', { onMessage: () => {} });
    service.subscribe('hashblockheight', { onMessage: () => {}, onDisconnect: other });
    service.start();

    created[0].options.onDisconnect();

    sinon.assert.calledOnce(dropped);
    sinon.assert.notCalled(other);
  });

  it('refuses a topic it has no decoder for, and a consumer with no message handler', () => {
    expect(() => service.subscribe('rawtx', { onMessage: () => {} })).to.throw('Unknown topic rawtx');
    expect(() => service.subscribe('hashblock', {})).to.throw('Topic hashblock needs an onMessage handler');
  });

  it('opens a socket for a topic fluxd begins to publish after the first start', () => {
    service.subscribe('hashblock', { onMessage: () => {} });
    expect(service.start()).to.deep.equal([]);

    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');

    expect(service.start()).to.deep.equal(['hashblock']);
    expect(created.map(({ options }) => options.endpoint)).to.deep.equal(['tcp://127.0.0.1:16123']);
  });

  it('keeps its sockets when started again where fluxd still publishes the same', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    service.subscribe('hashblock', { onMessage: () => {} });
    service.start();

    expect(service.start()).to.deep.equal(['hashblock']);
    expect(created).to.have.length(1);
    sinon.assert.notCalled(created[0].stop);
  });

  it('moves to the address fluxd publishes on now, closing the old socket', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    service.subscribe('hashblock', { onMessage: () => {} });
    service.start();

    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16124');
    service.start();

    sinon.assert.calledOnce(created[0].stop);
    expect(created.map(({ options }) => options.endpoint)).to.deep.equal(['tcp://127.0.0.1:16123', 'tcp://127.0.0.1:16124']);
  });

  it('closes every socket on stop, and opens them again on the next start', () => {
    published.set('zmqpubhashblock', 'tcp://127.0.0.1:16123');
    service.subscribe('hashblock', { onMessage: () => {} });
    service.start();

    service.stop();
    sinon.assert.calledOnce(created[0].stop);
    service.start();

    expect(created).to.have.length(2);
  });
});
