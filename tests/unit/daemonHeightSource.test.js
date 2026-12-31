const config = require('config');
const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');

const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');

describe('daemonHeightSource tests', () => {
  const interval = config.fluxapps.daemonInfoIntervalMs;
  const silence = config.daemon.subscriptions.silenceThresholdMs;
  let clock;
  let available;
  let subscriptions;
  let source;
  let read;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    available = new Set(['hashblock', 'hashblockheight']);
    subscriptions = [];
    read = sinon.stub(daemonServiceMiscRpcs, 'refreshDaemonHeight').resolves(true);
    source = proxyquire('../../ZelBack/src/services/daemonService/daemonHeightSource', {
      './daemonSubscriptionService': {
        TOPICS: { hashBlockHeight: 'hashblockheight', hashBlock: 'hashblock' },
        RESYNC_REASONS: { messageGap: 'message_gap', reconnected: 'reconnected' },
        isTopicAvailable: (topic) => available.has(topic),
        subscribe: (topic, handler) => subscriptions.push({ topic, handler }),
      },
    });
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  const fluxd = () => subscriptions[0].handler;
  const announce = () => fluxd().onMessage({ hash: 'ab' }, 1);

  // Started, and in the announced mode with no read since.
  async function announced() {
    await source.start();
    await announce();
    expect(source.currentMode()).to.equal('announced');
    read.resetHistory();
  }

  describe('the topic it follows', () => {
    [
      [['hashblock', 'hashblockheight'], ['hashblockheight']],
      [['hashblock'], ['hashblock']],
      [[], []],
    ].forEach(([published, followed]) => {
      it(`is ${followed[0] ?? 'none'} where fluxd publishes ${published.join(' and ') || 'neither'}`, async () => {
        available = new Set(published);
        await source.start();
        expect(subscriptions.map(({ topic }) => topic)).to.deep.equal(followed);
      });
    });

    it('is followed, with no read, once fluxd begins to publish it after the start', async () => {
      available = new Set();
      await source.start();
      expect(subscriptions).to.have.length(0);
      read.resetHistory();

      available = new Set(['hashblockheight']);
      source.followAnnouncements();
      expect(subscriptions.map(({ topic }) => topic)).to.deep.equal(['hashblockheight']);
      sinon.assert.notCalled(read);
      await announce();
      expect(source.currentMode()).to.equal('announced');
    });

    it('is subscribed once however often it is started', async () => {
      await source.start();
      await source.start();
      expect(subscriptions).to.have.length(1);
    });
  });

  describe('the answers kept from the chain\'s last tip', () => {
    it('are let go as a block is announced, before the height is read', async () => {
      const moved = sinon.stub(daemonServiceUtils, 'chainTipMoved');
      await source.start();
      sinon.assert.notCalled(moved);
      read.resetHistory();

      const announcement = announce();
      sinon.assert.calledOnce(moved);
      sinon.assert.callOrder(moved, read);
      await announcement;
    });

    it('are let go when announcements were missed', async () => {
      const moved = sinon.stub(daemonServiceUtils, 'chainTipMoved');
      await source.start();
      await fluxd().onResync('message_gap');
      await fluxd().onResync('reconnected');
      sinon.assert.calledTwice(moved);
    });
  });

  describe('polling', () => {
    it('is where a node starts, whatever fluxd is set to publish, and reads each interval', async () => {
      await source.start();
      expect(source.currentMode()).to.equal('polling');
      sinon.assert.calledOnce(read);

      await clock.tickAsync(3 * interval);

      sinon.assert.callCount(read, 4);
      expect(source.currentMode()).to.equal('polling');
    });

    it('keeps one timer however often it is started', async () => {
      await source.start();
      await source.start();
      read.resetHistory();

      await clock.tickAsync(3 * interval);

      sinon.assert.callCount(read, 3);
    });

    it('is left at the first block announced', async () => {
      await source.start();
      await announce();
      expect(source.currentMode()).to.equal('announced');
    });
  });

  describe('announced', () => {
    it('reads for each block and at no other time while they keep coming', async () => {
      await announced();

      for (let block = 0; block < 5; block += 1) {
        // eslint-disable-next-line no-await-in-loop
        await announce();
        // eslint-disable-next-line no-await-in-loop
        await clock.tickAsync(silence - 1);
      }

      sinon.assert.callCount(read, 5);
    });

    it('goes to polling once nothing has been announced for the silence', async () => {
      await announced();

      await clock.tickAsync(silence - 1);
      sinon.assert.notCalled(read);
      await clock.tickAsync(1);
      sinon.assert.calledOnce(read);
      expect(source.currentMode()).to.equal('polling');
      await clock.tickAsync(interval);
      sinon.assert.calledTwice(read);
    });

    it('goes to polling, reading at once, when the connection to the publisher drops', async () => {
      await announced();
      await fluxd().onDisconnect();
      sinon.assert.calledOnce(read);
      expect(source.currentMode()).to.equal('polling');
    });

    it('goes to polling when fluxd does not answer the read for an announced block', async () => {
      await announced();
      read.resolves(false);
      await announce();
      expect(source.currentMode()).to.equal('polling');
    });

    it('stays through a gap in the announcements, which the next one shows', async () => {
      await announced();
      await fluxd().onResync('message_gap');
      sinon.assert.calledOnce(read);
      expect(source.currentMode()).to.equal('announced');
    });

    it('is not entered by a reconnection alone', async () => {
      await announced();
      await fluxd().onDisconnect();
      await fluxd().onResync('reconnected');
      expect(source.currentMode()).to.equal('polling');
    });
  });

  [
    ['a block announced after the connection dropped', () => [fluxd().onDisconnect(), announce()], 'announced'],
    ['the connection dropped after a block was announced', () => [announce(), fluxd().onDisconnect()], 'polling'],
  ].forEach(([what, happen, mode]) => {
    it(`makes one read after the one under way for what asks during it, and is ${mode} for ${what}`, () => oneReadFor(happen, mode));
  });

  async function oneReadFor(happen, mode) {
    await source.start();
    read.resetHistory();
    const answers = [];
    read.callsFake(() => new Promise((resolve) => { answers.push(() => resolve(true)); }));
    const settled = [];
    const asked = [source.start(), ...happen()].map((done) => done.then(() => settled.push(true)));
    await clock.tickAsync(0);
    sinon.assert.calledOnce(read);

    answers[0]();
    await clock.tickAsync(0);
    sinon.assert.calledTwice(read);
    expect(settled, 'a read asked for resolved before it was made').to.have.length(0);
    answers[1]();
    await Promise.all(asked);

    sinon.assert.calledTwice(read);
    expect(source.currentMode()).to.equal(mode);
  }

  it('keeps fluxd synced through any length of time without a block', async () => {
    read.restore();
    sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: { blocks: 100, headers: 100 } });
    daemonServiceMiscRpcs.setCurrentDaemonHeader(100);
    await source.start();
    await announce();

    const seen = new Set();
    for (let elapsed = 0; elapsed < 30 * 60 * 1000; elapsed += 1000) {
      // eslint-disable-next-line no-await-in-loop
      await clock.tickAsync(1000);
      seen.add(daemonServiceMiscRpcs.isDaemonSynced().data.synced);
    }

    expect([...seen]).to.deep.equal([true]);
    daemonServiceMiscRpcs.setCurrentDaemonHeight(0);
  });
});
