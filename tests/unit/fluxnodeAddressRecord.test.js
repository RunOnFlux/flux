const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;

chai.use(chaiAsPromised);
const { expect } = chai;
const sinon = require('sinon');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const fluxnodeAddressRecord = require('../../ZelBack/src/services/fluxnodeAddressRecord');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

describe('fluxnodeAddressRecord', () => {
  after(releaseMongo);

  before(requireMongo);

  const A = { txhash: 'cc'.repeat(32), outidx: '0' };
  const B = { txhash: 'dd'.repeat(32), outidx: '3' };
  const idOf = ({ txhash, outidx }) => fluxnodeAddressRecord.collateralOf(txhash, outidx);
  let database;
  let records;
  // each test's blocks sit above every block recorded before it
  let base = 7_000_000;

  const confirmation = (collateral, ip, sigtime = 1796000000) => ({
    version: 5, type: 'Confirming a fluxnode', txhash: collateral.txhash, outidx: collateral.outidx, ip, sigtime,
  });
  const block = (height, txs, confirmations = 1) => fluxnodeAddressRecord.recordBlock({ height, confirmations, tx: txs });
  const recordOf = (collateral) => records.findOne({ _id: idOf(collateral) });

  beforeEach(async () => {
    await dbHelper.initiateDB();
    database = dbHelper.databaseConnection().db(config.database.daemon.database);
    records = database.collection(config.database.daemon.collections.fluxnodeAddresses);
    // emptied, so the heights it has recorded go with it
    await fluxnodeAddressRecord.clear();
    base += 10_000;
  });

  afterEach(async () => {
    sinon.restore();
    await records.deleteMany({});
  });

  it('records a node at the address it first confirms at, with no change', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16137')]);

    const record = await recordOf(A);
    expect(record).to.include({ ip: '203.0.113.1:16137', height: base, firstHeight: base });
    expect(record.changes).to.deep.equal([]);
  });

  it('records a bare ip at the default port', async () => {
    await block(base, [confirmation(A, '203.0.113.1')]);

    expect((await recordOf(A)).ip).to.equal('203.0.113.1:16127');
  });

  it('moves a confirmation at the same address to its block, recording no change', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16127')]);
    await block(base + 500, [confirmation(A, '203.0.113.1')]);

    const record = await recordOf(A);
    expect(record).to.include({ ip: '203.0.113.1:16127', height: base + 500 });
    expect(record.changes).to.deep.equal([]);
  });

  it('records a confirmation at another address as a change from the one before', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16127')]);
    await block(base + 10, [confirmation(A, '203.0.113.2:16127'), confirmation(B, '203.0.113.9:16127')]);

    const record = await recordOf(A);
    expect(record.ip).to.equal('203.0.113.2:16127');
    expect(record.changes).to.deep.equal([{ from: '203.0.113.1:16127', to: '203.0.113.2:16127', height: base + 10 }]);
    expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.1', '203.0.113.2:16127')).to.equal(true);
    expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.2:16127', '203.0.113.1:16127')).to.equal(false);
    expect(await fluxnodeAddressRecord.movedBetween(idOf(B), '203.0.113.1:16127', '203.0.113.2:16127')).to.equal(false);
  });

  it('keeps when the node signed its last confirmation, not when the block was made, and answers where and when that was', async () => {
    await fluxnodeAddressRecord.recordBlock({
      height: base, confirmations: 1, time: 1796000000, tx: [confirmation(A, '203.0.113.1:16127', 1795999990)],
    });
    await fluxnodeAddressRecord.recordBlock({
      height: base + 5, confirmations: 1, time: 1796000600, tx: [confirmation(A, '203.0.113.2:16127', 1796000100)],
    });

    expect(await fluxnodeAddressRecord.lastConfirmation(idOf(A))).to.deep.equal({ ip: '203.0.113.2:16127', height: base + 5, signedAt: 1796000100 });
    expect(await fluxnodeAddressRecord.lastConfirmation(idOf(B))).to.equal(null);
  });

  it('tells its listeners the collaterals each block it records confirmed', async () => {
    const told = [];
    const stop = fluxnodeAddressRecord.onConfirmed((collaterals) => told.push(collaterals));
    try {
      await block(base, [confirmation(A, '203.0.113.1:16127'), confirmation(B, '203.0.113.9:16127')]);
      await block(base + 1, []);
    } finally {
      stop();
    }
    await block(base + 2, [confirmation(A, '203.0.113.1:16127')]);

    expect(told).to.deep.equal([[idOf(A), idOf(B)]]);
  });

  it('records a block processed again once', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16127')]);
    await block(base + 10, [confirmation(A, '203.0.113.2:16127')]);
    await block(base + 10, [confirmation(A, '203.0.113.2:16127')]);

    expect((await recordOf(A)).changes).to.have.length(1);
  });

  it('drops a change 640 blocks after it was made, when the next change is recorded', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16127')]);
    await block(base + 10, [confirmation(A, '203.0.113.2:16127')]);
    await block(base + 300, [confirmation(A, '203.0.113.3:16127')]);
    await block(base + 650, [confirmation(A, '203.0.113.4:16127')]);

    expect((await recordOf(A)).changes.map((change) => change.height)).to.deep.equal([base + 300, base + 650]);
  });

  it('proves a move for 640 blocks after it was made, while the node confirms at its new address', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16127')]);
    await block(base + 10, [confirmation(A, '203.0.113.2:16127')]);
    await block(base + 649, [confirmation(A, '203.0.113.2:16127')]);
    expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.1:16127', '203.0.113.2:16127'), 'within 640 blocks').to.equal(true);

    await block(base + 650, [confirmation(A, '203.0.113.2:16127')]);

    expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.1:16127', '203.0.113.2:16127')).to.equal(false);
  });

  it('drops a node that has not confirmed for 640 blocks', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16127')]);
    await block(base + 300, [confirmation(B, '203.0.113.9:16127')]);
    expect(await recordOf(A), 'still within 640 blocks').to.not.equal(null);

    await block(base + 641, []);

    expect(await recordOf(A)).to.equal(null);
    expect(await recordOf(B)).to.not.equal(null);
  });

  it('starts again at the first block it can hold after passing one deeper than it reaches', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16127')]);
    await block(base + 10, [confirmation(A, '203.0.113.1:16127')], fluxnodeAddressRecord.RECORD_BLOCKS + 1);
    expect(await recordOf(A), 'a record from before the skipped block').to.equal(null);

    await block(base + 300, [confirmation(A, '203.0.113.2:16127')]);

    const record = await recordOf(A);
    expect(record).to.include({ ip: '203.0.113.2:16127', firstHeight: base + 300 });
    expect(record.changes, 'the first confirmation after the skipped block logged as a change').to.deep.equal([]);
    expect(await fluxnodeAddressRecord.whenRecorded(base + 300, 1)).to.equal(true);
  });

  it('records nothing from a block deeper than the record reaches', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16127')], fluxnodeAddressRecord.RECORD_BLOCKS + 1);
    expect(await recordOf(A)).to.equal(null);

    await block(base + 1, [confirmation(A, '203.0.113.1:16127')], fluxnodeAddressRecord.RECORD_BLOCKS);
    expect(await recordOf(A)).to.not.equal(null);
  });

  describe('a block that lists its confirmations apart from its transactions', () => {
    // An entry of `confirms` as fluxd's getblock gives it at verbosity 2.
    const confirm = (collateral, ip, sigtime = 1796000000) => ({
      number: 7,
      update_type: 1,
      benchmark_tier: 'CUMULUS',
      collateral: `COutPoint(${collateral.txhash}, ${collateral.outidx})`,
      txhash: collateral.txhash,
      outidx: Number(collateral.outidx),
      sigtime,
      ...(ip ? { ip } : {}),
    });
    const blockOf = (height, confirms, tx = []) => fluxnodeAddressRecord.recordBlock({
      height, confirmations: 1, tx, confirms,
    });

    it('records where each confirmed, and when it was signed', async () => {
      await blockOf(base, [confirm(A, '203.0.113.1:16127', 1795999990), confirm(B, '203.0.113.9')]);

      expect(await fluxnodeAddressRecord.lastConfirmation(idOf(A))).to.deep.equal({ ip: '203.0.113.1:16127', height: base, signedAt: 1795999990 });
      expect((await recordOf(B)).ip).to.equal('203.0.113.9:16127');
    });

    it('proves a move from a node\'s last confirmation by transaction', async () => {
      await block(base, [confirmation(A, '203.0.113.1:16127')]);
      await blockOf(base + 10, [confirm(A, '203.0.113.2:16127')]);

      expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.1:16127', '203.0.113.2:16127')).to.equal(true);
    });

    it('records a start among the transactions beside them', async () => {
      await blockOf(base, [confirm(A, '203.0.113.1:16127')], [confirmation(B, '203.0.113.9:16127')]);

      expect((await recordOf(A)).ip).to.equal('203.0.113.1:16127');
      expect((await recordOf(B)).ip).to.equal('203.0.113.9:16127');
    });

    it('leaves a node\'s record as it was where its confirmation gives no address', async () => {
      await block(base, [confirmation(A, '203.0.113.1:16127')]);
      await blockOf(base + 10, [confirm(A)]);

      expect(await recordOf(A)).to.include({ ip: '203.0.113.1:16127', height: base });
    });
  });

  it('ignores a transaction that is not a fluxnode start or confirmation', async () => {
    await block(base, [{ version: 4, txid: 'ee'.repeat(32), vout: [] }, { version: 5, txhash: A.txhash, outidx: '0' }]);

    expect(await records.countDocuments({})).to.equal(0);
  });

  describe('rebuild', () => {
    const tip = () => base + 500;
    // The chain: A confirms at one address, then moves; B confirms once.
    const chain = (height) => {
      const txs = [];
      if (height === base) txs.push(confirmation(A, '203.0.113.1:16127'));
      if (height === base + 300) txs.push(confirmation(B, '203.0.113.9:16127'));
      if (height === base + 400) txs.push(confirmation(A, '203.0.113.2:16127'));
      return { height, confirmations: tip() - height + 1, tx: txs };
    };

    // These tests read what the record holds, which no index changes; building
    // the indexes is the one test that checks them.
    beforeEach(() => {
      sinon.stub(dbHelper, 'ensureIndexes').resolves();
    });

    it('reads as not built while it holds no signing time', async () => {
      await records.insertOne({
        _id: idOf(A), ip: '203.0.113.1:16127', height: base, firstHeight: base, changes: [],
      });

      expect(await fluxnodeAddressRecord.isBuilt()).to.equal(false);
    });

    it('proves a move by a node that last confirmed before the explorer first kept the record', async () => {
      expect(await fluxnodeAddressRecord.isBuilt(), 'an empty record reads as built').to.equal(false);

      await fluxnodeAddressRecord.rebuild(tip(), async (height) => chain(height), database);

      expect(await fluxnodeAddressRecord.isBuilt()).to.equal(true);
      expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.1:16127', '203.0.113.2:16127')).to.equal(true);
      expect((await recordOf(B)).ip).to.equal('203.0.113.9:16127');
      expect(await fluxnodeAddressRecord.whenRecorded(tip(), 1)).to.equal(true);
    });

    it('a canary: the same chain recorded from the tip only proves no move', async () => {
      await block(base + 400, [confirmation(A, '203.0.113.2:16127')]);

      expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.1:16127', '203.0.113.2:16127')).to.equal(false);
    });

    it('leaves the record as it was when it stops part way, and the next rebuild builds it whole', async () => {
      await block(base + 450, [confirmation(B, '198.51.100.7:16127')], 51);

      const failing = async (height) => {
        if (height === base + 350) throw new Error('daemon gone');
        return chain(height);
      };
      await expect(fluxnodeAddressRecord.rebuild(tip(), failing, database)).to.be.rejectedWith('daemon gone');

      expect((await recordOf(B)).ip, 'a reader saw the record part built').to.equal('198.51.100.7:16127');
      expect(await recordOf(A)).to.equal(null);

      await fluxnodeAddressRecord.rebuild(tip(), async (height) => chain(height), database);

      expect((await recordOf(A)).changes).to.deep.equal([{ from: '203.0.113.1:16127', to: '203.0.113.2:16127', height: base + 400 }]);
      expect((await recordOf(B)).ip).to.equal('203.0.113.9:16127');
    });

    it('answers a move that asks while it builds, once the record is built', async () => {
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      const building = fluxnodeAddressRecord.rebuild(tip(), async (height) => {
        if (height === base) await held;
        return chain(height);
      }, database);

      const asked = fluxnodeAddressRecord.whenRecorded(tip(), 5000);
      const early = await Promise.race([asked, new Promise((resolve) => { setTimeout(() => resolve('waiting'), 100); })]);
      expect(early, 'answered before the record held its blocks').to.equal('waiting');

      release();
      await building;
      expect(await asked).to.equal(true);
      expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.1:16127', '203.0.113.2:16127')).to.equal(true);
    });

    it('builds the record the explorer writes from the same blocks, one at a time', async () => {
      // A moves twice, the first change old enough to drop by the second; B
      // confirms once; C misses the confirmations that keep it listed and comes
      // back as a new node.
      const C = { txhash: 'ee'.repeat(32), outidx: '1' };
      const first = tip() - fluxnodeAddressRecord.RECORD_BLOCKS + 1;
      const events = new Map([
        [first, [confirmation(A, '203.0.113.1:16127'), confirmation(C, '198.51.100.1:16127')]],
        [first + 100, [confirmation(A, '203.0.113.2:16127')]],
        [base + 200, [confirmation(A, '203.0.113.2:16127')]],
        [base + 300, [confirmation(B, '203.0.113.9:16127'), confirmation(C, '198.51.100.2:16127')]],
        [base + 400, [confirmation(A, '203.0.113.3:16127')]],
      ]);
      const blockAt = (height) => ({ height, confirmations: tip() - height + 1, tx: events.get(height) ?? [] });
      // The explorer's writes, against a collection held in memory.
      const held = new Map();
      const live = {
        find: ({ _id: { $in: ids } }) => ({ toArray: async () => ids.filter((id) => held.has(id)).map((id) => ({ _id: id, ...held.get(id) })) }),
        bulkWrite: async (writes) => writes.forEach(({ replaceOne: { filter, replacement } }) => held.set(filter._id, replacement)),
        deleteMany: async ({ height: { $lt: below } }) => held.forEach((record, id) => { if (record.height < below) held.delete(id); }),
      };
      for (let height = first; height <= tip(); height += 1) {
        // eslint-disable-next-line no-await-in-loop
        await fluxnodeAddressRecord.writeBlock(blockAt(height), live);
      }

      await fluxnodeAddressRecord.rebuild(tip(), async (height) => blockAt(height), database);

      const rebuilt = await records.find({}).sort({ _id: 1 }).toArray();
      expect(rebuilt).to.deep.equal([...held].map(([_id, record]) => ({ _id, ...record })).sort((x, y) => x._id.localeCompare(y._id)));
      expect((await recordOf(A)).changes, 'the change older than a node\'s confirmations was kept').to.deep.equal([{ from: '203.0.113.2:16127', to: '203.0.113.3:16127', height: base + 400 }]);
      expect((await recordOf(C)).firstHeight, 'a node that left the list kept its old record').to.equal(base + 300);
    });

    it('keeps the blocks below the tip when the tip moves on while it builds, as the explorer would', async () => {
      // The tip moves on ADVANCE blocks before the rebuild fetches its first block:
      // the oldest ADVANCE blocks are by then more than RECORD_BLOCKS deep.
      const ADVANCE = 5;
      const first = tip() - fluxnodeAddressRecord.RECORD_BLOCKS + 1;
      const C = { txhash: 'ee'.repeat(32), outidx: '1' };
      // D confirms in a skipped block and again, elsewhere, inside the blocks kept:
      // the move between them was made before those blocks, so it is no longer applied.
      const D = { txhash: 'ff'.repeat(32), outidx: '2' };
      const events = new Map([
        [first + 1, [confirmation(C, '198.51.100.1:16127')]],
        [first + 2, [confirmation(D, '192.0.2.1:16127')]],
        [first + 602, [confirmation(D, '192.0.2.2:16127')]],
        // within CONFIRMATION_EXPIRY_BLOCKS of A's move, so A stays listed between them
        [base - 200, [confirmation(A, '203.0.113.1:16127')]],
        [base + 400, [confirmation(A, '203.0.113.2:16127')]],
      ]);
      const blockAt = (height) => ({ height, confirmations: tip() + ADVANCE - height + 1, tx: events.get(height) ?? [] });
      const held = new Map();
      const live = {
        find: ({ _id: { $in: ids } }) => ({ toArray: async () => ids.filter((id) => held.has(id)).map((id) => ({ _id: id, ...held.get(id) })) }),
        bulkWrite: async (writes) => writes.forEach(({ replaceOne: { filter, replacement } }) => held.set(filter._id, replacement)),
        deleteMany: async ({ height: { $lt: below } }) => held.forEach((record, id) => { if (record.height < below) held.delete(id); }),
      };
      for (let height = first; height <= tip(); height += 1) {
        // eslint-disable-next-line no-await-in-loop
        await fluxnodeAddressRecord.writeBlock(blockAt(height), live);
      }

      await fluxnodeAddressRecord.rebuild(tip(), async (height) => blockAt(height), database);

      const rebuilt = await records.find({}).sort({ _id: 1 }).toArray();
      expect(rebuilt).to.deep.equal([...held].map(([_id, record]) => ({ _id, ...record })).sort((x, y) => x._id.localeCompare(y._id)));
      expect(await recordOf(C), 'a confirmation more than RECORD_BLOCKS below the tip was kept').to.equal(null);
      expect((await recordOf(D)).changes, 'a move made before the blocks kept was recorded').to.deep.equal([]);
      expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.1:16127', '203.0.113.2:16127')).to.equal(true);
    });

    it('carries the record\'s indexes', async () => {
      dbHelper.ensureIndexes.restore();
      await fluxnodeAddressRecord.rebuild(tip(), async (height) => chain(height), database);

      const names = (await records.indexes()).map((index) => index.name);
      expect(names).to.include('records by the block of their last confirmation');
    });
  });

  describe('restoreToHeight', () => {
    it('returns a node to the address it held at the height restored to', async () => {
      await block(base, [confirmation(A, '203.0.113.1:16127')]);
      await block(base + 10, [confirmation(A, '203.0.113.2:16127')]);
      await block(base + 20, [confirmation(A, '203.0.113.3:16127')]);

      await fluxnodeAddressRecord.restoreToHeight(base + 15, database);

      const record = await recordOf(A);
      expect(record.ip).to.equal('203.0.113.2:16127');
      expect(record.height).to.equal(base + 15);
      expect(record.changes.map((change) => change.to)).to.deep.equal(['203.0.113.2:16127']);
      expect(await fluxnodeAddressRecord.movedBetween(idOf(A), '203.0.113.2:16127', '203.0.113.3:16127')).to.equal(false);
    });

    it('drops a node first confirmed above the height restored to', async () => {
      await block(base, [confirmation(A, '203.0.113.1:16127')]);
      await block(base + 10, [confirmation(B, '203.0.113.9:16127')]);

      await fluxnodeAddressRecord.restoreToHeight(base + 5, database);

      expect(await recordOf(A)).to.not.equal(null);
      expect(await recordOf(B)).to.equal(null);
    });

    it('records the blocks processed again after it', async () => {
      await block(base, [confirmation(A, '203.0.113.1:16127')]);
      await block(base + 10, [confirmation(A, '203.0.113.2:16127')]);
      await fluxnodeAddressRecord.restoreToHeight(base + 5, database);

      await block(base + 10, [confirmation(A, '203.0.113.5:16127')]);

      expect((await recordOf(A)).changes).to.deep.equal([{ from: '203.0.113.1:16127', to: '203.0.113.5:16127', height: base + 10 }]);
    });
  });

  describe('movedAwayFrom', () => {
    const X = '203.0.113.90:16127';
    const Y = '203.0.113.91:16127';
    const Z = '203.0.113.92:16127';

    it('names where the node left for, and the block that moved it', async () => {
      await block(base + 1, [confirmation(A, X)]);
      await block(base + 2, [confirmation(A, Y)]);

      expect(await fluxnodeAddressRecord.movedAwayFrom(X)).to.deep.equal({ to: Y, height: base + 2 });
    });

    it('names where the node is now when it has moved on since', async () => {
      await block(base + 1, [confirmation(A, X)]);
      await block(base + 2, [confirmation(A, Y)]);
      await block(base + 3, [confirmation(A, Z)]);

      expect(await fluxnodeAddressRecord.movedAwayFrom(X)).to.deep.equal({ to: Z, height: base + 2 });
    });

    it('is null for a node still confirmed at the address', async () => {
      await block(base + 1, [confirmation(A, X)]);

      expect(await fluxnodeAddressRecord.movedAwayFrom(X)).to.equal(null);
    });

    it('is null for an address the record has never seen', async () => {
      expect(await fluxnodeAddressRecord.movedAwayFrom(X)).to.equal(null);
    });

    it('is null for a node that left the address and came back to it', async () => {
      await block(base + 1, [confirmation(A, X)]);
      await block(base + 2, [confirmation(A, Y)]);
      await block(base + 3, [confirmation(A, X)]);

      expect(await fluxnodeAddressRecord.movedAwayFrom(X)).to.equal(null);
    });

    it('is null when another node took the address after the first left it', async () => {
      await block(base + 1, [confirmation(A, X)]);
      await block(base + 2, [confirmation(A, Y)]);
      await block(base + 3, [confirmation(B, X)]);

      expect(await fluxnodeAddressRecord.movedAwayFrom(X)).to.equal(null);
    });

    it('names the later of two nodes that held the address, when it is the one that left', async () => {
      await block(base + 1, [confirmation(A, X)]);
      await block(base + 2, [confirmation(A, Y)]);
      await block(base + 3, [confirmation(B, X)]);
      await block(base + 4, [confirmation(B, Z)]);

      expect(await fluxnodeAddressRecord.movedAwayFrom(X)).to.deep.equal({ to: Z, height: base + 4 });
    });

    it('takes the last time a node that left an address twice left it', async () => {
      await block(base + 1, [confirmation(A, X)]);
      await block(base + 2, [confirmation(A, Y)]);
      await block(base + 3, [confirmation(A, X)]);
      await block(base + 4, [confirmation(A, Y)]);

      expect(await fluxnodeAddressRecord.movedAwayFrom(X)).to.deep.equal({ to: Y, height: base + 4 });
    });
  });

  describe('holds', () => {
    it('holds a block once it is recorded and not before', async () => {
      await block(base + 1, []);

      expect(fluxnodeAddressRecord.holds(base + 1)).to.equal(true);
      expect(fluxnodeAddressRecord.highestRecorded()).to.equal(base + 1);
      expect(fluxnodeAddressRecord.holds(base + 2)).to.equal(false);
    });
  });

  describe('whenRecorded', () => {
    it('resolves at once for a block already recorded', async () => {
      await block(base, []);

      expect(await fluxnodeAddressRecord.whenRecorded(base, 1)).to.equal(true);
    });

    it('resolves once the block is recorded', async () => {
      await block(base, []);
      const reached = fluxnodeAddressRecord.whenRecorded(base + 1, 10_000);

      await block(base + 1, []);

      expect(await reached).to.equal(true);
    });

    it('resolves false when the block is not recorded in time', async () => {
      await block(base, []);

      expect(await fluxnodeAddressRecord.whenRecorded(base + 1, 20)).to.equal(false);
    });

    it('resolves for every block up to the height the explorer resumes at, and no further', async () => {
      const reached = fluxnodeAddressRecord.whenRecorded(base, 10_000);

      fluxnodeAddressRecord.resumeAt(base);

      expect(await reached).to.equal(true);
      expect(await fluxnodeAddressRecord.whenRecorded(base - 100, 1)).to.equal(true);
      expect(await fluxnodeAddressRecord.whenRecorded(base + 1, 20)).to.equal(false);
    });
  });

  it('is emptied whole, and rebuilt from the blocks recorded after', async () => {
    await block(base, [confirmation(A, '203.0.113.1:16127')]);

    await fluxnodeAddressRecord.clear();
    expect(await records.countDocuments({})).to.equal(0);
    expect(await fluxnodeAddressRecord.whenRecorded(base, 20), 'nothing is recorded once emptied').to.equal(false);

    await block(base + 1, [confirmation(A, '203.0.113.1:16127')]);
    expect(await recordOf(A)).to.not.equal(null);
  });

  it('keeps its indexes once emptied, for the blocks recorded after', async () => {
    // as FluxOS prepares the explorer's collections at start
    await fluxnodeAddressRecord.ensureIndexes(database);
    await block(base, [confirmation(A, '203.0.113.1:16127')]);

    await fluxnodeAddressRecord.clear();
    await block(base + 1, [confirmation(A, '203.0.113.1:16127')]);

    const names = (await records.indexes()).map((index) => index.name);
    expect(names).to.include.members([
      'records by the block of their last confirmation',
      'records by the block of their first confirmation',
      'records by the blocks of their changes',
      'records by the addresses their nodes left',
      'records by the address their nodes are at',
    ]);
  });
});
