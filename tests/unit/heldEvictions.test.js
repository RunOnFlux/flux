const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

// The record of the chain, the node list and the store are stood in for: which height each has
// reached is what the module decides by.
describe('heldEvictions', () => {
  const IP = '203.0.113.7:16127';
  const OTHER = '203.0.113.8:16127';
  const OWN = '203.0.113.9:16127';
  const BEHIND = 'recordBehind';
  const APPLIED = 'applied';
  let recorded;
  let listed;
  let own;
  let waiters;
  let applyEviction;
  let failing;
  let withRows;
  let heldEvictions;

  const settle = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
  const record = async (height) => {
    recorded = height;
    waiters.filter((waiter) => waiter.height <= recorded).forEach((waiter) => waiter.resolve(true));
    waiters = waiters.filter((waiter) => waiter.height > recorded);
    await settle();
  };
  const judged = () => applyEviction.getCalls().filter((_call, i) => applyEviction.outcomes[i] === APPLIED).map((call) => call.args);

  beforeEach(() => {
    recorded = 100;
    listed = 100;
    own = OWN;
    waiters = [];
    failing = new Set();
    withRows = new Set([IP, OTHER, OWN]);
    applyEviction = sinon.spy(async (ip) => {
      if (failing.has(ip)) {
        applyEviction.outcomes.push('failed');
        throw new Error('the database did not answer');
      }
      const outcome = recorded >= listed ? APPLIED : BEHIND;
      applyEviction.outcomes.push(outcome);
      return outcome;
    });
    applyEviction.outcomes = [];
    heldEvictions = proxyquire('../../ZelBack/src/services/appMessaging/heldEvictions', {
      '../../lib/log': { error: sinon.stub() },
      '../fluxnodeAddressRecord': {
        highestRecorded: () => recorded,
        whenRecorded: (height) => (recorded >= height
          ? Promise.resolve(true)
          : new Promise((resolve) => { waiters.push({ height, resolve }); })),
      },
      '../fluxNetworkHelper': { getKnownLocalSocketAddress: () => own },
      '../networkStateService': { highestConfirmedHeight: () => listed },
      '../utils/socketAddressUtils': { socketAddressesMatch: (a, b) => a === b },
      './messageStore': {
        applyEviction: (...args) => applyEviction(...args),
        holdsLocationsAt: async (ip) => withRows.has(ip),
        evictionTime: (at) => (Number.isFinite(at) ? at : 5000),
        EvictionOutcome: { APPLIED, REFUSED: 'refused', RECORD_BEHIND: BEHIND },
      },
    });
  });

  it('applies an eviction at once while the record holds the node list', async () => {
    await heldEvictions.take(IP, 1000);

    expect(judged()).to.deep.equal([[IP, 1000]]);
    expect(waiters).to.have.length(0);
  });

  it('applies an eviction it could not judge when the record reaches the list, and not before', async () => {
    listed = 102;
    await heldEvictions.take(IP, 1000);
    await record(101);
    expect(judged(), 'before the record is there').to.deep.equal([]);

    await record(102);
    expect(judged()).to.deep.equal([[IP, 1000]]);
  });

  it('keeps it while the list has gone further ahead meanwhile', async () => {
    listed = 101;
    await heldEvictions.take(IP, 1000);
    listed = 103;
    await record(101);
    expect(judged()).to.deep.equal([]);

    await record(103);
    expect(judged()).to.deep.equal([[IP, 1000]]);
  });

  it('applies each one kept once, and of two of one node the newer', async () => {
    listed = 101;
    await heldEvictions.take(IP, 2000);
    await heldEvictions.take(IP, 1000);
    await heldEvictions.take(OTHER, 1500);
    await record(101);

    expect(judged()).to.deep.equal([[IP, 2000], [OTHER, 1500]]);
    await record(102);
    expect(judged(), 'after the next block').to.have.length(2);
  });

  it('keeps the time one that carried none was heard at', async () => {
    listed = 101;
    await heldEvictions.take(IP, NaN);
    await record(101);

    expect(judged()).to.deep.equal([[IP, 5000]]);
  });

  it('takes none of the address this node holds, nor one it came to hold while it was kept', async () => {
    await heldEvictions.take(OWN, 1000);
    sinon.assert.notCalled(applyEviction);

    listed = 101;
    await heldEvictions.take(IP, 1000);
    own = IP;
    await record(101);
    expect(judged()).to.deep.equal([]);
  });

  it('keeps none of an address this node holds no rows at, however many a peer names', async () => {
    listed = 101;
    for (let i = 0; i < 50; i += 1) await heldEvictions.take(`198.51.100.${i}:16127`, 1000);
    await heldEvictions.take(IP, 1000);
    applyEviction.resetHistory();
    applyEviction.outcomes = [];
    await record(101);

    expect(applyEviction.args).to.deep.equal([[IP, 1000]]);
  });

  it('tries one the database did not take again at the next block, and applies the others', async () => {
    listed = 101;
    await heldEvictions.take(IP, 1000);
    await heldEvictions.take(OTHER, 1500);
    failing.add(IP);
    await record(101);
    failing.clear();
    expect(judged(), 'at the block').to.deep.equal([[OTHER, 1500]]);

    await record(102);
    expect(judged()).to.deep.equal([[OTHER, 1500], [IP, 1000]]);
  });

  it('tells the sync of one that cannot be applied, which asks another peer', async () => {
    failing.add(IP);

    let failed;
    await heldEvictions.take(IP, 1000).catch((error) => { failed = error; });
    expect(failed?.message).to.equal('the database did not answer');
  });
});
