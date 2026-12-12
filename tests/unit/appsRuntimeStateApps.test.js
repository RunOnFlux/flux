const { expect } = require('chai');
const config = require('config');
const proxyquire = require('proxyquire');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

describe('appsRuntimeState: the app level', () => {
  after(releaseMongo);

  before(requireMongo);

  const me = '203.0.113.50:16127';
  const other = '203.0.113.51:16127';
  const june = new Date('2026-06-01T00:00:00.000Z');
  const july = new Date('2026-07-01T00:00:00.000Z');
  let placements;
  let locations;

  // The placement times on record, one per app.
  const recorded = async () => (await placements.find({ placedAt: { $exists: true } }, { projection: { _id: 0, name: 1, placedAt: 1 } }).sort({ name: 1 }).toArray());

  beforeEach(async () => {
    placements = dbHelper.databaseConnection().db(config.database.appslocal.database)
      .collection(config.database.appslocal.collections.appsRuntimeState);
    locations = dbHelper.databaseConnection().db(config.database.appsglobal.database)
      .collection(config.database.appsglobal.collections.appsLocations);
    await placements.deleteMany({});
    await locations.deleteMany({ ip: { $in: [me, other] } });
    await appsRuntimeState.prepareCollection();
  });

  afterEach(async () => {
    await placements.deleteMany({});
    await locations.deleteMany({ ip: { $in: [me, other] } });
  });

  it('holds one document per app name', async () => {
    const indexes = await placements.indexes();
    expect(indexes.find((index) => index.name === 'name_unique')).to.include({ unique: true });
  });

  // A record written as an install writes it: dated at the call, over whatever
  // record the app had.
  const seed = (name, placedAt) => placements.insertOne({ name, placedAt });

  describe('recordPlacement', () => {
    it('records that this node took an app now', async () => {
      const before = Date.now();
      await appsRuntimeState.recordPlacement('web');

      const [record] = await recorded();
      expect(record.name).to.equal('web');
      expect(record.placedAt.getTime()).to.be.within(before, Date.now());
    });

    // A hard install creates the app's volume: the record of the data before it
    // describes data this node no longer holds.
    it('replaces a record the app already had', async () => {
      await seed('web', june);
      const before = Date.now();

      await appsRuntimeState.recordPlacement('web');

      const records = await recorded();
      expect(records).to.have.length(1);
      expect(records[0].placedAt.getTime()).to.be.within(before, Date.now());
    });

    it('keeps one record when two writers race the first one', async () => {
      await Promise.all([
        appsRuntimeState.recordPlacement('web'),
        appsRuntimeState.recordPlacement('web'),
        appsRuntimeState.recordPlacement('web'),
      ]);

      expect(await recorded()).to.have.length(1);
    });
  });

  describe('placementsOf', () => {
    it('answers the apps it has records for, and only those', async () => {
      await seed('web', june);
      await seed('db', july);

      const found = await appsRuntimeState.placementsOf(['web', 'cache']);

      expect([...found]).to.deep.equal([['web', june]]);
    });
  });

  describe('removeApp', () => {
    it('drops the one app\'s document', async () => {
      await seed('web', june);
      await seed('db', july);

      await appsRuntimeState.removeApp('web');

      expect(await recorded()).to.deep.equal([{ name: 'db', placedAt: july }]);
    });
  });

  describe('removeStrayApps', () => {
    it('removes the document of an app not installed here, and only that', async () => {
      await seed('gone', june);
      await seed('web', july);

      const removed = await appsRuntimeState.removeStrayApps(['web']);

      expect(removed).to.equal(1);
      expect(await recorded()).to.deep.equal([{ name: 'web', placedAt: july }]);
    });

    it('removes every document when nothing is installed', async () => {
      await seed('gone', june);

      await appsRuntimeState.removeStrayApps([]);

      expect(await recorded()).to.deep.equal([]);
    });
  });

  describe('backfillPlacements', () => {
    const row = (name, ip, runningSince) => ({
      name, ip, hash: `${name}hash`, broadcastedAt: new Date(), expireAt: new Date(Date.now() + 3600000), runningSince,
    });

    // Seeding from the row keeps every app where the network already ranks it, so
    // a node that has just upgraded does not become the newest copy of all it holds.
    it('dates an installed app with no record at the runningSince of this node\'s own row', async () => {
      await locations.insertOne(row('web', me, june));

      const result = await appsRuntimeState.backfillPlacements(['web'], me);

      expect(result).to.deep.equal({ created: 1, fromLocationRows: 1 });
      expect(await recorded()).to.deep.equal([{ name: 'web', placedAt: june }]);
    });

    it('reads only this node\'s row, never another node\'s', async () => {
      await locations.insertOne(row('web', other, june));
      const before = Date.now();

      await appsRuntimeState.backfillPlacements(['web'], me);

      const [{ placedAt }] = await recorded();
      expect(placedAt.getTime()).to.be.within(before, Date.now());
    });

    it('dates an installed app with neither a record nor a row now', async () => {
      const before = Date.now();

      await appsRuntimeState.backfillPlacements(['web'], me);

      const [{ placedAt }] = await recorded();
      expect(placedAt.getTime()).to.be.within(before, Date.now());
    });

    it('leaves a record it already has, whatever the row says', async () => {
      await seed('web', june);
      await locations.insertOne(row('web', me, july));

      const result = await appsRuntimeState.backfillPlacements(['web'], me);

      expect(result).to.deep.equal({ created: 0, fromLocationRows: 0 });
      expect(await recorded()).to.deep.equal([{ name: 'web', placedAt: june }]);
    });

    it('touches no record of an app not installed here', async () => {
      await seed('gone', june);

      await appsRuntimeState.backfillPlacements(['web'], me);

      expect((await recorded()).map((r) => r.name)).to.deep.equal(['gone', 'web']);
    });
  });

  describe('waitForBackfill', () => {
    it('resolves once the backfill has written, and not before', async () => {
      const fresh = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {});
      let resolved = false;
      const waiting = fresh.waitForBackfill().then(() => { resolved = true; });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(resolved, 'resolved before the backfill ran').to.equal(false);

      await fresh.backfillPlacements(['web'], me);
      await waiting;

      expect(resolved).to.equal(true);
      expect((await recorded()).map((r) => r.name)).to.deep.equal(['web']);
    });
  });

  describe('the leaving mark', () => {
    it('is none for an app this node holds', async () => {
      expect(await appsRuntimeState.leavingOf('web')).to.equal(null);
    });

    it('records the reason and the time it was set, and keeps that time when set again', async () => {
      const before = Date.now();
      await appsRuntimeState.setLeaving('web', appsRuntimeState.LeavingReason.MISPLACED);
      const first = await appsRuntimeState.leavingOf('web');
      expect(first.reason).to.equal('MISPLACED');
      expect(first.since.getTime()).to.be.within(before - 1000, Date.now() + 1000);

      await new Promise((resolve) => { setTimeout(resolve, 5); });
      await appsRuntimeState.setLeaving('web', appsRuntimeState.LeavingReason.MISPLACED);
      expect((await appsRuntimeState.leavingOf('web')).since.getTime()).to.equal(first.since.getTime());
    });

    it('is cleared when the node holds the app again', async () => {
      await appsRuntimeState.setLeaving('web', appsRuntimeState.LeavingReason.SURPLUS);
      await appsRuntimeState.clearLeaving('web');
      expect(await appsRuntimeState.leavingOf('web')).to.equal(null);
    });

    it('refuses a reason it does not know', async () => {
      const error = await appsRuntimeState.setLeaving('web', 'BORED').catch((caught) => caught);
      expect(error).to.be.an('error');
      expect(await appsRuntimeState.leavingOf('web')).to.equal(null);
    });

    it('stays on the app while its components come and go, and goes with the app', async () => {
      await appsRuntimeState.setOperatorStopped('www_web', true);
      await appsRuntimeState.setLeaving('web', appsRuntimeState.LeavingReason.MISPLACED);
      await appsRuntimeState.remove('www_web');
      expect((await appsRuntimeState.leavingOf('web')).reason).to.equal('MISPLACED');

      await appsRuntimeState.removeApp('web');
      expect(await appsRuntimeState.leavingOf('web')).to.equal(null);
    });

    it('is left as it is by a spec update or a placement recorded again', async () => {
      await appsRuntimeState.setLeaving('web', appsRuntimeState.LeavingReason.MISPLACED);
      await appsRuntimeState.recordPlacement('web');
      expect((await appsRuntimeState.leavingOf('web')).reason).to.equal('MISPLACED');
    });
  });

  describe('the generation of an app\'s g: folders', () => {
    it('is none for an app that holds none, and nothing is answered for it', async () => {
      expect(await appsRuntimeState.generationOf('web')).to.equal(null);
      expect(await appsRuntimeState.readyGenerationOf('web')).to.equal(null);
      expect(await appsRuntimeState.generationAnswers()).to.deep.equal({ generation: {}, ready: {} });
    });

    it('is the one last recorded, members and all', async () => {
      await appsRuntimeState.setGeneration('web', { n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'] });
      await appsRuntimeState.setGeneration('web', { n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127', '10.0.0.3:16127'] });
      expect(await appsRuntimeState.generationOf('web')).to.deep.equal({ n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127', '10.0.0.3:16127'] });
    });

    it('records the generation it is ready to be admitted to, and none', async () => {
      await appsRuntimeState.recordReady('web', { n: 3, by: '10.0.0.2:16127', members: ['ignored'] });
      expect(await appsRuntimeState.readyGenerationOf('web')).to.deep.equal({ n: 3, by: '10.0.0.2:16127' });
      await appsRuntimeState.recordReady('web', null);
      expect(await appsRuntimeState.readyGenerationOf('web')).to.equal(null);
    });

    it('answers, per app, the generation held with its members and the one it is ready for', async () => {
      await appsRuntimeState.setGeneration('web', { n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'] });
      await appsRuntimeState.recordReady('web', { n: 2, by: '10.0.0.1:16127' });
      await appsRuntimeState.setGeneration('game', { n: 5, by: '10.0.0.4:16127', members: ['10.0.0.4:16127', '10.0.0.5:16127'] });
      await appsRuntimeState.setFenced('solo');

      expect(await appsRuntimeState.generationAnswers()).to.deep.equal({
        generation: {
          web: { n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'] },
          game: { n: 5, by: '10.0.0.4:16127', members: ['10.0.0.4:16127', '10.0.0.5:16127'] },
        },
        ready: { web: { n: 2, by: '10.0.0.1:16127' } },
      });
    });

    it('answers, of a generation its opener has not started on, the one it was opened from and nothing else of the opening', async () => {
      const opening = {
        previous: { n: 1, by: '10.0.0.2:16127' }, previousMembers: ['10.0.0.2:16127'], freed: ['10.0.0.2:16127'], sequences: {},
      };
      await appsRuntimeState.setGeneration('web', { n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'], opening });

      expect((await appsRuntimeState.generationAnswers()).generation.web).to.deep.equal({
        n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'], opening: { previous: { n: 1, by: '10.0.0.2:16127' } },
      });
    });

    it('keeps the opening state of a generation this node opened, and drops it once written without', async () => {
      const opening = { previous: null, freed: ['10.0.0.2:16127'], sequences: { '10.0.0.3:16127': { fluxweb_web: 4 } } };
      await appsRuntimeState.setGeneration('web', { n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'], opening });
      expect((await appsRuntimeState.generationOf('web')).opening).to.deep.equal(opening);
      await appsRuntimeState.setGeneration('web', { n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'] });
      expect(await appsRuntimeState.generationOf('web')).to.deep.equal({ n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'] });
    });

    it('goes with the app', async () => {
      await appsRuntimeState.setGeneration('web', { n: 2, by: '10.0.0.1:16127', members: ['10.0.0.1:16127'] });
      await appsRuntimeState.removeApp('web');
      expect(await appsRuntimeState.generationOf('web')).to.equal(null);
    });
  });

  describe('the fence', () => {
    it('is none for an app this node has not fenced', async () => {
      expect(await appsRuntimeState.fencedOf('web')).to.equal(null);
      expect(await appsRuntimeState.isFenced('www_web')).to.equal(false);
    });

    it('records the time it was set, and keeps that time when set again', async () => {
      const before = Date.now();
      await appsRuntimeState.setFenced('web');
      const first = await appsRuntimeState.fencedOf('web');
      expect(first.since.getTime()).to.be.within(before - 1000, Date.now() + 1000);

      await new Promise((resolve) => { setTimeout(resolve, 5); });
      await appsRuntimeState.setFenced('web');
      expect((await appsRuntimeState.fencedOf('web')).since.getTime()).to.equal(first.since.getTime());
    });

    it('is read for each component of the app, and for an app named alone', async () => {
      await appsRuntimeState.setFenced('web');
      await appsRuntimeState.setFenced('solo');
      expect(await appsRuntimeState.isFenced('www_web')).to.equal(true);
      expect(await appsRuntimeState.isFenced('db_web')).to.equal(true);
      expect(await appsRuntimeState.isFenced('solo')).to.equal(true);
      expect(await appsRuntimeState.isFenced('www_other')).to.equal(false);
    });

    it('is cleared on release', async () => {
      await appsRuntimeState.setFenced('web');
      await appsRuntimeState.clearFenced('web');
      expect(await appsRuntimeState.fencedOf('web')).to.equal(null);
    });

    it('leaves the leaving mark and the components as they are', async () => {
      await appsRuntimeState.setOperatorStopped('www_web', true);
      await appsRuntimeState.setLeaving('web', appsRuntimeState.LeavingReason.MISPLACED);
      await appsRuntimeState.setFenced('web');
      await appsRuntimeState.clearFenced('web');
      expect((await appsRuntimeState.leavingOf('web')).reason).to.equal('MISPLACED');
      expect((await appsRuntimeState.operatorStopState('www_web')).stopped).to.equal(true);
    });

    it('goes with the app', async () => {
      await appsRuntimeState.setFenced('web');
      await appsRuntimeState.removeApp('web');
      expect(await appsRuntimeState.fencedOf('web')).to.equal(null);
    });
  });

  describe('components on the app document', () => {
    it('keeps each component under its own name, beside the app level', async () => {
      await appsRuntimeState.recordPlacement('web');
      await appsRuntimeState.setOperatorStopped('www_web', true);
      await appsRuntimeState.recordExit('db_web', 137);

      const doc = await placements.findOne({ name: 'web' }, { projection: { _id: 0 } });
      expect(doc.placedAt).to.be.instanceOf(Date);
      expect(doc.components.www.operator.stopped).to.equal(true);
      expect(doc.components.www.identifier).to.equal('www_web');
      expect(doc.components.db.exit.code).to.equal(137);
      expect(await placements.countDocuments({})).to.equal(1);
    });

    it('keeps an app of one component under the app\'s name', async () => {
      await appsRuntimeState.setVolumeOwed('solo');
      const doc = await placements.findOne({ name: 'solo' }, { projection: { _id: 0 } });
      expect(doc.components.solo.volume.owed).to.equal(true);
      expect(await appsRuntimeState.isVolumeOwed('solo')).to.equal(true);
    });

    it('drops one component and leaves the others and the app level', async () => {
      await appsRuntimeState.recordPlacement('web');
      await appsRuntimeState.setOperatorStopped('www_web', true);
      await appsRuntimeState.setOperatorStopped('db_web', true);

      await appsRuntimeState.remove('db_web');

      const doc = await placements.findOne({ name: 'web' }, { projection: { _id: 0 } });
      expect(Object.keys(doc.components)).to.deep.equal(['www']);
      expect(doc.placedAt).to.be.instanceOf(Date);
    });

    it('raises a keyed restart request once, on the component asked', async () => {
      await appsRuntimeState.requestRestart('www_web', { key: 'k1' });
      await appsRuntimeState.requestRestart('www_web', { key: 'k1' });
      await appsRuntimeState.requestRestart('db_web', { key: 'k1' });
      await appsRuntimeState.requestRestart('www_web', { key: 'k2' });

      expect((await appsRuntimeState.getState('www_web')).restartGeneration).to.equal(2);
      expect((await appsRuntimeState.getState('db_web')).restartGeneration).to.equal(1);
    });
  });

  describe('the earlier layout, moved at start', () => {
    let legacyPlacements;

    beforeEach(async () => {
      legacyPlacements = dbHelper.databaseConnection().db(config.database.appslocal.database).collection('zelappsplacements');
      await placements.deleteMany({});
      await legacyPlacements.deleteMany({});
      const indexes = await placements.indexes();
      if (indexes.some((index) => index.name === 'name_unique')) await placements.dropIndex('name_unique');
    });

    afterEach(async () => {
      await legacyPlacements.drop().catch(() => {});
      await appsRuntimeState.prepareCollection();
    });

    it('moves each component document onto its app, and each placement record with it', async () => {
      await placements.insertMany([
        { identifier: 'www_web', operatorStopped: true, operatorStoppedAsPrimary: true, restartHistory: [1, 2], updatedAt: 1 },
        { identifier: 'db_web', volumeImagePath: '/dat/img', volumeFsUuid: 'uuid', updatedAt: 1 },
        { identifier: 'solo', restoreUnfinished: true, restoreUnfinishedAt: 77, updatedAt: 1 },
      ]);
      await legacyPlacements.insertMany([{ name: 'web', placedAt: june }, { name: 'gone', placedAt: july }]);

      await appsRuntimeState.prepareCollection();

      expect(await placements.countDocuments({ identifier: { $exists: true } })).to.equal(0);
      expect(await appsRuntimeState.operatorHeldIdentifiers()).to.deep.equal(['www_web']);
      expect((await appsRuntimeState.getState('www_web')).restartHistory).to.deep.equal([1, 2]);
      expect(await appsRuntimeState.getVolumeImage('db_web')).to.deep.equal({ path: '/dat/img', fsUuid: 'uuid', removedByFluxOs: false });
      expect(await appsRuntimeState.unfinishedRestore('solo')).to.deep.equal({ at: 77, scanned: false });
      expect(Object.fromEntries(await appsRuntimeState.placementsOf(['web', 'gone']))).to.deep.equal({ web: june, gone: july });
      const collections = await dbHelper.databaseConnection().db(config.database.appslocal.database)
        .listCollections({ name: 'zelappsplacements' }).toArray();
      expect(collections, 'the placement collection is dropped once moved').to.deep.equal([]);
      const indexes = await placements.indexes();
      expect(indexes.find((index) => index.name === 'name_unique')).to.include({ unique: true });
    });

    it('finishes a move a start left part way, without changing what it already moved', async () => {
      await placements.insertOne({ identifier: 'www_web', operatorStopped: true, updatedAt: 1 });
      await appsRuntimeState.prepareCollection();
      await placements.insertOne({ identifier: 'db_web', lastExitCode: 3, updatedAt: 1 });

      await appsRuntimeState.prepareCollection();

      expect((await appsRuntimeState.getState('www_web')).operatorStopped).to.equal(true);
      expect((await appsRuntimeState.getState('db_web')).lastExitCode).to.equal(3);
      expect(await placements.countDocuments({})).to.equal(1);
    });

    it('moves an update\'s switch record onto its app, and a volume\'s owed size and shrink with its component', async () => {
      await placements.insertMany([
        { identifier: 'switch:web', switchingFrom: 'oldhash', doing: 'shrinking', updatedAt: 1 },
        { identifier: 'db_web', volumeImagePath: '/dat/img', volumeFsUuid: 'uuid', shrinkIntent: 'newuuid', resizeOwed: 40, updatedAt: 1 },
      ]);

      await appsRuntimeState.prepareCollection();

      expect(await placements.countDocuments({ identifier: { $exists: true } })).to.equal(0);
      expect(await placements.countDocuments({})).to.equal(1);
      expect(await appsRuntimeState.updateIntent('web')).to.deep.equal({ doing: 'shrinking', down: true });
      expect([...await appsRuntimeState.switchesInProgress()]).to.deep.equal([['web', 'oldhash']]);
      expect(await appsRuntimeState.getShrinkIntent('db_web')).to.equal('newuuid');
      expect(await appsRuntimeState.resizesOwed()).to.deep.equal([{ identifier: 'db_web', resizeOwed: 40 }]);
    });

    it('keeps a placement time the app\'s document already has', async () => {
      await placements.insertOne({ name: 'web', placedAt: july });
      await legacyPlacements.insertOne({ name: 'web', placedAt: june });

      await appsRuntimeState.prepareCollection();

      expect([...await appsRuntimeState.placementsOf(['web'])]).to.deep.equal([['web', july]]);
    });
  });
});
