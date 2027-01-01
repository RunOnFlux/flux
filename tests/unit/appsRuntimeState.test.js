const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

describe('appsRuntimeState tests', () => {
  let appsRuntimeState;
  let store; // fake collection: identifier -> doc
  let logStub;
  let readFails;
  let removeFails;
  let writeFails;

  beforeEach(() => {
    store = new Map();
    readFails = false;
    removeFails = false;
    writeFails = false;
    logStub = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };

    const dbHelperStub = {
      databaseConnection: () => ({ db: () => ({}) }),
      findOneInDatabase: async (_db, _coll, query) => {
        if (readFails) throw new Error('connection reset');
        return store.get(query.identifier) || null;
      },
      // The fake honors projections the way mongo does: a query that stops
      // selecting a field loses that field here too. operatorHeldIdentifiers
      // reads doc.identifier off an unauthenticated peer route, and a stub that
      // ignores the projection serves the field regardless - the seam where a
      // wrong projection answers [] to an election in production while every
      // test stays green.
      findInDatabase: async (_db, _coll, query = {}, options = {}) => {
        // $or, $ne, $gt and $exists as mongo reads them: $ne matches a field that is absent.
        const matches = (doc, clause) => Object.entries(clause).every(([field, value]) => {
          if (field === '$or') return value.some((alternative) => matches(doc, alternative));
          if (value && typeof value === 'object' && '$ne' in value) return doc[field] !== value.$ne;
          if (value && typeof value === 'object' && '$gt' in value) return doc[field] > value.$gt;
          if (value && typeof value === 'object' && '$exists' in value) return (field in doc) === value.$exists;
          return doc[field] === value;
        });
        const docs = [...store.values()].filter((doc) => matches(doc, query));
        const projection = options.projection || {};
        const included = Object.entries(projection)
          .filter(([field, mode]) => mode === 1 && field !== '_id')
          .map(([field]) => field);
        if (included.length) {
          return docs.map((doc) => Object.fromEntries(
            included.filter((field) => field in doc).map((field) => [field, doc[field]]),
          ));
        }
        const excluded = Object.keys(projection).filter((field) => projection[field] === 0);
        if (excluded.length) {
          return docs.map((doc) => Object.fromEntries(
            Object.entries(doc).filter(([field]) => !excluded.includes(field)),
          ));
        }
        return docs;
      },
      // upsert and $max as mongo does them: without upsert a document the query
      // does not match - missing, or differing in any field the query names - is
      // left as it is, and $max keeps the larger of what is there and what is given.
      updateOneInDatabase: async (_db, _coll, query, update, options = {}) => {
        if (writeFails) throw new Error('connection pool closed');
        const found = store.get(query.identifier);
        const matched = found && Object.entries(query).every(([field, value]) => found[field] === value);
        if (!matched && options.upsert !== true) return { matchedCount: 0 };
        const existing = found || {};
        const next = { ...existing, ...update.$set };
        Object.entries(update.$max || {}).forEach(([field, value]) => {
          next[field] = existing[field] === undefined ? value : Math.max(existing[field], value);
        });
        // $inc as mongo does it: add to what is there, and CREATE the field at the
        // increment when there is nothing - which is the whole reason a counter can
        // be raised without reading it first. A fake that ignored $inc would let a
        // read-then-write implementation pass these tests unchanged.
        Object.entries(update.$inc || {}).forEach(([field, by]) => {
          next[field] = (existing[field] || 0) + by;
        });
        store.set(query.identifier, next);
        return { matchedCount: matched ? 1 : 0 };
      },
      removeDocumentsFromCollection: async (_db, _coll, query) => {
        if (removeFails) throw new Error('connection timed out');
        store.delete(query.identifier);
      },
    };

    appsRuntimeState = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
      '../../lib/log': logStub,
      '../dbHelper': dbHelperStub,
      '../dockerService': { getBaseAppName: (id) => id.replace(/^flux/, '').replace(/^zel/, ''), getAppIdentifier: (id) => `flux${id}` },
    });
  });

  afterEach(() => sinon.restore());

  // The generation is raised BY the database. Read-then-write asked getState for the
  // current number and got null for two different answers - "no record yet" and "the
  // read failed" - so a failed read wrote 1 over a generation already past it, which
  // the reconciler reads as nothing pending: reported, never done.
  describe('requestRestart', () => {
    it('creates the generation at 1 when the component has no record', async () => {
      await appsRuntimeState.requestRestart('www_App');
      expect((await appsRuntimeState.getState('www_App')).restartGeneration).to.equal(1);
    });

    it('raises an existing generation rather than restarting the count', async () => {
      store.set('www_App', { identifier: 'www_App', restartGeneration: 7, actuatedRestartGeneration: 7 });
      await appsRuntimeState.requestRestart('www_App');
      expect((await appsRuntimeState.getState('www_App')).restartGeneration).to.equal(8);
    });

    it('raises it correctly even when the state cannot be read', async () => {
      store.set('www_App', { identifier: 'www_App', restartGeneration: 7, actuatedRestartGeneration: 7 });
      readFails = true;
      await appsRuntimeState.requestRestart('www_App');
      readFails = false;
      expect((await appsRuntimeState.getState('www_App')).restartGeneration,
        'a generation below the actuated one is never actuated').to.equal(8);
    });

    it('counts two concurrent requests as two', async () => {
      await Promise.all([
        appsRuntimeState.requestRestart('www_App'),
        appsRuntimeState.requestRestart('www_App'),
      ]);
      expect((await appsRuntimeState.getState('www_App')).restartGeneration).to.equal(2);
    });
  });

  describe('restoreUnfinished', () => {
    it('persists the record and reads it back', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      expect(await appsRuntimeState.isRestoreUnfinished('www_App')).to.be.true;
      await appsRuntimeState.setRestoreUnfinished('www_App', false);
      expect(await appsRuntimeState.isRestoreUnfinished('www_App')).to.be.false;
    });

    it('reads as none for a component with no record', async () => {
      expect(await appsRuntimeState.isRestoreUnfinished('nope_App')).to.be.false;
    });

    ['www_App', 'fluxwww_App'].forEach((identifier) => {
      it(`is followed by what this node claims of the folder to its peers, named as ${identifier}`, async () => {
        // eslint-disable-next-line global-require
        const { folderStates } = require('../../ZelBack/src/services/utils/globalState');
        folderStates.set('fluxwww_App', { state: 'measured', bytes: 5, newestModified: 1 });
        try {
          await appsRuntimeState.setRestoreUnfinished(identifier, true);
          expect(folderStates.get('fluxwww_App')).to.deep.equal({ state: 'restoring' });
          await appsRuntimeState.setRestoreUnfinished(identifier, false);
          expect(folderStates.get('fluxwww_App')).to.deep.equal({ state: 'notLookedAt' });
        } finally {
          folderStates.delete('fluxwww_App');
        }
      });
    });

    it('says when the record was set, and nothing once it is cleared', async () => {
      const before = Date.now();
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const record = await appsRuntimeState.dataHold('www_App');
      expect(record.at).to.be.within(before, Date.now());
      expect(record.scanned).to.equal(false);

      await appsRuntimeState.setRestoreUnfinished('www_App', false);
      expect(await appsRuntimeState.dataHold('www_App')).to.equal(null);
      expect(await appsRuntimeState.dataHold('nope_App')).to.equal(null);
    });

    it('marks the record it was asked for scanned, and a new record starts unscanned', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const { at } = await appsRuntimeState.dataHold('www_App');
      await appsRuntimeState.setHoldScanned('www_App', { reason: 'restoreUnfinished', at });
      expect(await appsRuntimeState.dataHold('www_App')).to.deep.equal({
        reason: 'restoreUnfinished', at, scanned: true, indexUnread: false,
      });

      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      expect((await appsRuntimeState.dataHold('www_App')).scanned).to.equal(false);
    });

    it('says when it marked a record scanned, and only then', async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const { at } = await appsRuntimeState.dataHold('www_App');
      publish.resetHistory();

      await appsRuntimeState.setHoldScanned('www_App', { reason: 'restoreUnfinished', at: at - 1 });
      sinon.assert.notCalled(publish);
      await appsRuntimeState.setHoldScanned('www_App', { reason: 'restoreUnfinished', at });
      sinon.assert.calledOnceWithExactly(publish, 'restore:scanned', { identifier: 'www_App' });
    });

    it('leaves a record set again since the scan was asked for unscanned', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const { at } = await appsRuntimeState.dataHold('www_App');
      await appsRuntimeState.setHoldScanned('www_App', { reason: 'restoreUnfinished', at: at - 1 });
      expect((await appsRuntimeState.dataHold('www_App')).scanned).to.equal(false);
    });

    it('leaves a cleared record cleared', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const { at } = await appsRuntimeState.dataHold('www_App');
      await appsRuntimeState.setRestoreUnfinished('www_App', false);
      await appsRuntimeState.setHoldScanned('www_App', { reason: 'restoreUnfinished', at });
      expect(await appsRuntimeState.dataHold('www_App')).to.equal(null);
      expect(store.get('www_App').restoreScanned).to.equal(false);
    });

    it('rejects when the record\'s time cannot be read', async () => {
      readFails = true;
      const error = await appsRuntimeState.dataHold('www_App').catch((caught) => caught);
      expect(error).to.be.an('error');
    });

    it('rejects when the record cannot be read, rather than reading as none', async () => {
      readFails = true;
      const error = await appsRuntimeState.isRestoreUnfinished('www_App').catch((caught) => caught);
      expect(error).to.be.an('error');
    });

    it('is not touched by the operator lock', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      await appsRuntimeState.setOperatorStopped('www_App', false);
      expect(await appsRuntimeState.isRestoreUnfinished('www_App')).to.be.true;
    });
  });

  describe('a volume that lost its data', () => {
    const lost = async (identifier = 'www_App') => (await appsRuntimeState.dataHold(identifier))?.reason ?? null;

    it('holds the component from the finding on, stored, with its time and unscanned', async () => {
      const before = Date.now();
      expect(await appsRuntimeState.recordVolumeLostItsData('www_App')).to.equal(true);

      const hold = await appsRuntimeState.dataHold('www_App');
      expect(hold.reason).to.equal('volumeLostItsData');
      expect(hold.at).to.be.within(before, Date.now());
      expect(hold.scanned).to.equal(false);
      expect(store.get('www_App').dataHoldReason).to.equal('volumeLostItsData');
      expect(await appsRuntimeState.isRestoreUnfinished('www_App'), 'it is no unfinished restore').to.equal(false);
    });

    it('carries that it was set while the folder\'s index could not be read, until that index is read', async () => {
      expect(await appsRuntimeState.recordVolumeLostItsData('www_App', { indexUnread: true })).to.equal(true);
      expect((await appsRuntimeState.dataHold('www_App')).indexUnread).to.equal(true);
      expect(store.get('www_App').dataHoldIndexUnread).to.equal(true);

      await appsRuntimeState.recordOwnIndexRead('www_App');

      const hold = await appsRuntimeState.dataHold('www_App');
      expect(hold.reason).to.equal('volumeLostItsData');
      expect(hold.indexUnread).to.equal(false);
    });

    it('set from a finding made against its index has that index as read', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App');

      expect((await appsRuntimeState.dataHold('www_App')).indexUnread).to.equal(false);
      expect(store.get('www_App').dataHoldIndexUnread).to.equal(false);
    });

    it('keeps its index as unread when the finding is made again from one that was read', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App', { indexUnread: true });
      await appsRuntimeState.recordVolumeLostItsData('www_App');

      expect((await appsRuntimeState.dataHold('www_App')).indexUnread).to.equal(true);
    });

    it('released, leaves a later hold with its index as read', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App', { indexUnread: true });
      await appsRuntimeState.releaseDataHold('www_App');
      expect(store.get('www_App').dataHoldIndexUnread).to.equal(false);

      await appsRuntimeState.recordVolumeLostItsData('www_App');

      expect((await appsRuntimeState.dataHold('www_App')).indexUnread).to.equal(false);
    });

    it('is the same hold whether named by the component or by its folder', async () => {
      await appsRuntimeState.recordVolumeLostItsData('fluxwww_App');
      expect(await lost('www_App')).to.equal('volumeLostItsData');
      expect(await lost('fluxwww_App')).to.equal('volumeLostItsData');
    });

    it('says the finding once, and keeps the time of the first', async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      const { at } = await appsRuntimeState.dataHold('www_App');
      await appsRuntimeState.setHoldScanned('www_App', { reason: 'volumeLostItsData', at });

      expect(await appsRuntimeState.recordVolumeLostItsData('www_App')).to.equal(true);

      expect(await appsRuntimeState.dataHold('www_App')).to.deep.equal({
        reason: 'volumeLostItsData', at, scanned: true, indexUnread: false,
      });
      expect(publish.args.filter(([name]) => name === 'dataHold:set')).to.deep.equal([['dataHold:set', { identifier: 'www_App', reason: 'volumeLostItsData' }]]);
    });

    it('holds from memory while the finding cannot be stored, and says it is not stored', async () => {
      writeFails = true;
      expect(await appsRuntimeState.recordVolumeLostItsData('www_App')).to.equal(false);

      expect(store.has('www_App')).to.equal(false);
      const hold = await appsRuntimeState.dataHold('www_App');
      expect(hold.reason).to.equal('volumeLostItsData');
      expect(hold.scanned).to.equal(false);
    });

    it('says a hold is not stored while it is held from memory alone, without trying to store it', async () => {
      expect(appsRuntimeState.holdIsStored('www_App'), 'nothing held').to.equal(true);
      writeFails = true;
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      writeFails = false;

      expect(appsRuntimeState.holdIsStored('www_App')).to.equal(false);
      expect(store.has('www_App'), 'the asking stored it').to.equal(false);

      await appsRuntimeState.storeHoldsNotStored();
      expect(appsRuntimeState.holdIsStored('www_App')).to.equal(true);
    });

    it('stores a finding held from memory on a later call, with the time it was made', async () => {
      writeFails = true;
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      const { at } = await appsRuntimeState.dataHold('www_App');
      await appsRuntimeState.storeHoldsNotStored();
      expect(store.has('www_App'), 'a store that failed again wrote something').to.equal(false);
      expect(await lost()).to.equal('volumeLostItsData');

      writeFails = false;
      await appsRuntimeState.storeHoldsNotStored();

      expect(store.get('www_App')).to.include({ dataHoldReason: 'volumeLostItsData', dataHoldAt: at, dataHoldScanned: false });
      expect(await appsRuntimeState.recordVolumeLostItsData('www_App'), 'stored now').to.equal(true);
    });

    it('held from memory carries that its index is unread, and is stored with it', async () => {
      writeFails = true;
      expect(await appsRuntimeState.recordVolumeLostItsData('www_App', { indexUnread: true })).to.equal(false);
      expect((await appsRuntimeState.dataHold('www_App')).indexUnread).to.equal(true);

      writeFails = false;
      await appsRuntimeState.storeHoldsNotStored();

      expect(store.get('www_App').dataHoldIndexUnread).to.equal(true);
    });

    it('answers stored once a second ask lands the write', async () => {
      writeFails = true;
      expect(await appsRuntimeState.recordVolumeLostItsData('www_App')).to.equal(false);
      writeFails = false;
      expect(await appsRuntimeState.recordVolumeLostItsData('www_App')).to.equal(true);
      expect(store.get('www_App').dataHoldReason).to.equal('volumeLostItsData');
    });

    it('marks the hold it was asked for scanned, says so, and leaves any other as it is', async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      const { at } = await appsRuntimeState.dataHold('www_App');
      publish.resetHistory();

      await appsRuntimeState.setHoldScanned('www_App', { reason: 'volumeLostItsData', at: at - 1 });
      await appsRuntimeState.setHoldScanned('www_App', { reason: 'restoreUnfinished', at });
      sinon.assert.notCalled(publish);
      expect((await appsRuntimeState.dataHold('www_App')).scanned).to.equal(false);

      await appsRuntimeState.setHoldScanned('www_App', { reason: 'volumeLostItsData', at });
      sinon.assert.calledOnceWithExactly(publish, 'dataHold:scanned', { identifier: 'www_App', reason: 'volumeLostItsData' });
      expect((await appsRuntimeState.dataHold('www_App')).scanned).to.equal(true);
    });

    it('is not released by what releases an unfinished restore for its owner', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      await appsRuntimeState.setRestoreUnfinished('www_App', false);
      expect(await lost()).to.equal('volumeLostItsData');
    });

    it('is taken over by a restore that begins, whose end leaves nothing held', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      expect(await lost()).to.equal('restoreUnfinished');
      expect(store.get('www_App').dataHoldReason).to.equal(null);

      await appsRuntimeState.setRestoreUnfinished('www_App', false);
      expect(await lost()).to.equal(null);
    });

    it('is taken over by a restore that begins while the finding is still only in memory', async () => {
      writeFails = true;
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      writeFails = false;
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      await appsRuntimeState.setRestoreUnfinished('www_App', false);
      expect(await lost()).to.equal(null);
    });

    it('leaves a component an unfinished restore holds as it is', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      expect(await appsRuntimeState.recordVolumeLostItsData('www_App')).to.equal(true);
      expect(await lost()).to.equal('restoreUnfinished');
      expect(store.get('www_App').dataHoldReason ?? null).to.equal(null);
    });

    it('rejects when the hold cannot be read, rather than reading as none', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      readFails = true;
      const error = await appsRuntimeState.dataHold('www_App').catch((caught) => caught);
      expect(error).to.be.an('error');
    });

    it('goes with the component\'s record when it is removed, stored or not', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      writeFails = true;
      await appsRuntimeState.recordVolumeLostItsData('db_App');
      writeFails = false;

      await appsRuntimeState.remove('www_App');
      await appsRuntimeState.remove('db_App');

      expect(await lost('www_App')).to.equal(null);
      expect(await lost('db_App')).to.equal(null);
    });

    ['www_App', 'fluxwww_App'].forEach((identifier) => {
      it(`is followed by what this node claims of the folder to its peers, named as ${identifier}`, async () => {
        // eslint-disable-next-line global-require
        const { folderStates } = require('../../ZelBack/src/services/utils/globalState');
        folderStates.set('fluxwww_App', { state: 'measured', bytes: 5, newestModified: 1 });
        try {
          await appsRuntimeState.recordVolumeLostItsData(identifier);
          expect(folderStates.get('fluxwww_App')).to.deep.equal({ state: 'restoring' });
          await appsRuntimeState.releaseDataHold(identifier);
          expect(folderStates.get('fluxwww_App')).to.deep.equal({ state: 'notLookedAt' });
        } finally {
          folderStates.delete('fluxwww_App');
        }
      });
    });
  });

  describe('releaseDataHold', () => {
    it('releases a lost volume, says so, and answers what it released', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      const publish = sinon.stub(fluxEventBus, 'publish');

      expect(await appsRuntimeState.releaseDataHold('www_App')).to.equal('volumeLostItsData');

      expect(await appsRuntimeState.dataHold('www_App')).to.equal(null);
      sinon.assert.calledOnceWithExactly(publish, 'dataHold:released', { identifier: 'www_App', reason: 'volumeLostItsData' });
    });

    it('releases an unfinished restore, and says so as the restore\'s record does', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const publish = sinon.stub(fluxEventBus, 'publish');

      expect(await appsRuntimeState.releaseDataHold('www_App')).to.equal('restoreUnfinished');

      expect(await appsRuntimeState.isRestoreUnfinished('www_App')).to.equal(false);
      sinon.assert.calledOnceWithExactly(publish, 'restore:record', { identifier: 'www_App', unfinished: false });
    });

    it('releases a finding held from memory alone', async () => {
      writeFails = true;
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      writeFails = false;
      expect(await appsRuntimeState.releaseDataHold('www_App')).to.equal('volumeLostItsData');
      expect(await appsRuntimeState.dataHold('www_App')).to.equal(null);
    });

    it('writes and says nothing when nothing holds the component', async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      expect(await appsRuntimeState.releaseDataHold('www_App')).to.equal(null);
      expect(store.has('www_App')).to.equal(false);
      sinon.assert.notCalled(publish);
    });

    it('rejects, the hold standing, when it cannot be written', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      writeFails = true;
      const error = await appsRuntimeState.releaseDataHold('www_App').catch((caught) => caught);
      writeFails = false;
      expect(error).to.be.an('error');
      expect((await appsRuntimeState.dataHold('www_App')).reason).to.equal('volumeLostItsData');
    });
  });

  describe('operatorStopped', () => {
    it('persists the stop lock and reads it back', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App')).to.be.true;
    });

    it('defaults to not-stopped for an unknown component', async () => {
      expect(await appsRuntimeState.operatorStoppedOrThrow('nope_App')).to.be.false;
    });

    it('clearing the lock (start) also clears the restart backoff history', async () => {
      await appsRuntimeState.recordRestart('www_App');
      await appsRuntimeState.recordRestart('www_App');
      expect(store.get('www_App').restartHistory).to.have.lengthOf(2);

      await appsRuntimeState.setOperatorStopped('www_App', false);
      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App')).to.be.false;
      expect(store.get('www_App').restartHistory).to.deep.equal([]);
    });
 
    describe('whether the node was the primary when it was stopped', () => {
      it('records it, and reports it while the lock stands', async () => {
        await appsRuntimeState.setOperatorStopped('www_App', true, { asPrimary: true });
        await appsRuntimeState.setOperatorStopped('db_App', true);

        expect((await appsRuntimeState.operatorStopState('www_App')).asPrimary).to.equal(true);
        expect((await appsRuntimeState.operatorStopState('db_App')).asPrimary).to.equal(false);
      });

      it('keeps it through a second stop of a component already locked', async () => {
        await appsRuntimeState.setOperatorStopped('www_App', true, { asPrimary: true });
        await appsRuntimeState.setOperatorStopped('www_App', true, { force: true });

        expect((await appsRuntimeState.operatorStopState('www_App')).asPrimary).to.equal(true);
      });

      it('forgets it when the lock is lifted, so a later stop records afresh', async () => {
        await appsRuntimeState.setOperatorStopped('www_App', true, { asPrimary: true });
        await appsRuntimeState.setOperatorStopped('www_App', false);
        await appsRuntimeState.setOperatorStopped('www_App', true);

        expect((await appsRuntimeState.operatorStopState('www_App')).asPrimary).to.equal(false);
      });
    });

    it('operatorStoppedIdentifiers lists every lock, a standby\'s included', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true, { asPrimary: true });
      await appsRuntimeState.setOperatorStopped('db_App', true);
      await appsRuntimeState.setOperatorStopped('web_App', true);
      await appsRuntimeState.setOperatorStopped('web_App', false);

      expect((await appsRuntimeState.operatorStoppedIdentifiers()).sort()).to.deep.equal(['db_App', 'www_App']);
    });

    // The set, not one component at a time. This is what a peer is told this node
    // owns, so it is read on an unauthenticated route at election cadence.
    describe('operatorHeldIdentifiers', () => {
      it('lists only the components carrying the lock', async () => {
        await appsRuntimeState.setOperatorStopped('www_App', true, { asPrimary: true });
        await appsRuntimeState.setOperatorStopped('db_App', true, { asPrimary: true });
        await appsRuntimeState.recordRestart('api_App'); // a row, but no lock

        const held = await appsRuntimeState.operatorHeldIdentifiers();

        expect(held.sort()).to.deep.equal(['db_App', 'www_App']);
      });

      // Stopped on every node and started on every node, the starts arriving one
      // node at a time: only the node that was the primary holds it, before its
      // start arrives and after, so it starts and the rest stand aside for it.
      it('holds a component only on the node that was its primary, whether or not its start has arrived', async () => {
        await appsRuntimeState.setOperatorStopped('www_App', true, { asPrimary: true });
        await appsRuntimeState.requestOperatorStart('www_App');
        await appsRuntimeState.setOperatorStopped('web_App', true, { asPrimary: true });
        await appsRuntimeState.setOperatorStopped('db_App', true);
        await appsRuntimeState.requestOperatorStart('db_App');
        await appsRuntimeState.setOperatorStopped('api_App', true);

        const held = await appsRuntimeState.operatorHeldIdentifiers();

        expect(held.sort()).to.deep.equal(['web_App', 'www_App']);
      });

      it('holds a lock taken before the lock recorded whether this node was the primary, until its start is asked for', async () => {
        store.set('www_App', { identifier: 'www_App', operatorStopped: true });
        store.set('db_App', { identifier: 'db_App', operatorStopped: true, operatorStartRequested: true });

        const held = await appsRuntimeState.operatorHeldIdentifiers();

        expect(held).to.deep.equal(['www_App']);
      });

      it('is empty when nothing is stopped, and distinguishes that from unreadable', async () => {
        expect(await appsRuntimeState.operatorHeldIdentifiers()).to.deep.equal([]);
      });

      it('drops a component whose lock was lifted', async () => {
        await appsRuntimeState.setOperatorStopped('www_App', true, { asPrimary: true });
        await appsRuntimeState.setOperatorStopped('www_App', false);

        expect(await appsRuntimeState.operatorHeldIdentifiers()).to.deep.equal([]);
      });

      it('THROWS when the store cannot be read, rather than reporting nothing stopped', async () => {
        // getState swallows and answers "no lock" because its callers act on this
        // node and get another pass. This answer leaves the node: an empty list
        // tells a peer the component is free, and the peer starts a second writer
        // on the shared volume. A read it could not perform must not look like a
        // read that found nothing.
        const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
          '../../lib/log': logStub,
          '../dbHelper': {
            databaseConnection: () => ({ db: () => ({}) }),
            findInDatabase: async () => { throw new Error('no primary available'); },
          },
          '../dockerService': { getBaseAppName: (id) => id },
        });

        let threw = null;
        await failing.operatorHeldIdentifiers().catch((err) => { threw = err; });

        expect(threw, 'an unreadable lock store answered as an empty one').to.be.an('error');
        expect(threw.message).to.include('no primary available');
      });
    });
  });

  // An operator start of a component the election decides keeps the lock until
  // the election has decided: the lock is what holds the component on this node
  // while it is stopped, and lifted at the start it would be held by nothing
  // until the election next ran.
  describe('an operator start the election decides', () => {
    it('records the start on a locked component and keeps the lock, still held on the node that was its primary', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true, { asPrimary: true });

      expect(await appsRuntimeState.requestOperatorStart('www_App')).to.be.true;

      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App')).to.be.true;
      expect(await appsRuntimeState.operatorStopState('www_App')).to.deep.equal({
        stopped: true, startRequested: true, force: false, asPrimary: true,
      });
      expect(await appsRuntimeState.operatorHeldIdentifiers()).to.deep.equal(['www_App']);
    });

    it('records nothing on a component with no lock', async () => {
      await appsRuntimeState.recordRestart('www_App');

      expect(await appsRuntimeState.requestOperatorStart('www_App')).to.be.false;

      expect(store.get('www_App').operatorStartRequested).to.equal(undefined);
      expect((await appsRuntimeState.operatorStopState('www_App')).startRequested).to.be.false;
    });

    it('lifts a lock whose start was asked for, and clears the backoff as a start does', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      await appsRuntimeState.recordRestart('www_App');
      await appsRuntimeState.requestOperatorStart('www_App');

      expect(await appsRuntimeState.releaseOperatorStart('www_App')).to.be.true;

      expect(await appsRuntimeState.operatorStopState('www_App')).to.deep.equal({
        stopped: false, startRequested: false, force: false, asPrimary: false,
      });
      expect(store.get('www_App').restartHistory).to.deep.equal([]);
      expect(await appsRuntimeState.operatorHeldIdentifiers()).to.deep.equal([]);
    });

    it('leaves a lock whose start was never asked for', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);

      expect(await appsRuntimeState.releaseOperatorStart('www_App')).to.be.false;

      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App')).to.be.true;
    });

    it('leaves a lock the operator set again after asking for the start', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      await appsRuntimeState.requestOperatorStart('www_App');
      await appsRuntimeState.setOperatorStopped('www_App', true);

      expect((await appsRuntimeState.operatorStopState('www_App')).startRequested).to.be.false;
      expect(await appsRuntimeState.releaseOperatorStart('www_App')).to.be.false;
      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App')).to.be.true;
    });

    it('does not report a start request once the lock is gone', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      await appsRuntimeState.requestOperatorStart('www_App');
      await appsRuntimeState.setOperatorStopped('www_App', false);

      expect(await appsRuntimeState.operatorStopState('www_App')).to.deep.equal({
        stopped: false, startRequested: false, force: false, asPrimary: false,
      });
    });

    // A FluxOS that predates the request lifts the lock without clearing it, so a
    // node downgraded while a start waited, then upgraded, holds a request with
    // no lock. There is nothing for the election to lift.
    it('reports no start request on an unlocked component that still carries one', async () => {
      store.set('www_App', { identifier: 'www_App', operatorStopped: false, operatorStartRequested: true });

      expect(await appsRuntimeState.operatorStopState('www_App')).to.deep.equal({
        stopped: false, startRequested: false, force: false, asPrimary: false,
      });
      expect(await appsRuntimeState.releaseOperatorStart('www_App')).to.be.false;
    });

    it('reads the lock for a caller about to commit a component to running, and throws when it cannot', async () => {
      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App')).to.equal(false);
      await appsRuntimeState.setOperatorStopped('www_App', true);
      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App')).to.equal(true);

      readFails = true;
      const result = await appsRuntimeState.operatorStoppedOrThrow('www_App').catch((err) => err);
      expect(result, 'an unread lock was answered').to.be.an('error');
    });

    it('THROWS from both when the lock cannot be read, rather than reading it as none', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      await appsRuntimeState.requestOperatorStart('www_App');
      readFails = true;

      const requested = await appsRuntimeState.requestOperatorStart('www_App').catch((err) => err);
      const released = await appsRuntimeState.releaseOperatorStart('www_App').catch((err) => err);

      expect(requested, 'an unread lock was answered').to.be.an('error');
      expect(released, 'an unread lock was answered').to.be.an('error');
      readFails = false;
      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App'), 'the lock was lifted').to.be.true;
    });
  });

  describe('a record that cannot be read', () => {
    it('rejects rather than answering no record', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      readFails = true;

      const state = await appsRuntimeState.getState('www_App').catch((err) => err);
      const stop = await appsRuntimeState.operatorStopState('www_App').catch((err) => err);

      expect(state, 'an unread record was answered').to.be.an('error');
      expect(stop, 'an unread lock was answered').to.be.an('error');
    });

    it('records no restart over a ladder it could not read', async () => {
      await appsRuntimeState.recordRestart('www_App');
      await appsRuntimeState.recordRestart('www_App');
      const ladder = store.get('www_App').restartHistory;
      readFails = true;

      await appsRuntimeState.recordRestart('www_App');

      readFails = false;
      expect(store.get('www_App').restartHistory).to.deep.equal(ladder);
    });
  });

  describe('restartHistory + backoff', () => {
    it('caps restartHistory at the ladder length', async () => {
      for (let i = 0; i < appsRuntimeState.MAX_HISTORY + 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart('www_App');
      }
      expect(store.get('www_App').restartHistory).to.have.lengthOf(appsRuntimeState.MAX_HISTORY);
    });

    it('restartWaitMs is 0 with no history (restart immediately)', async () => {
      expect(await appsRuntimeState.restartWaitMs('www_App')).to.equal(0);
    });

    it('returns the remaining ladder delay and counts down', async () => {
      const clock = sinon.useFakeTimers();
      await appsRuntimeState.recordRestart('www_App'); // history length 1 -> ladder[1] = 30s
      expect(await appsRuntimeState.restartWaitMs('www_App')).to.equal(30 * 1000);
      clock.tick(10 * 1000);
      expect(await appsRuntimeState.restartWaitMs('www_App')).to.equal(20 * 1000);
      clock.tick(20 * 1000);
      expect(await appsRuntimeState.restartWaitMs('www_App')).to.equal(0);
      clock.restore();
    });

    it('escalates up the ladder and caps at 30m', async () => {
      const clock = sinon.useFakeTimers();
      const ladder = appsRuntimeState.BACKOFF_DELAYS_MS;
      // record enough restarts to reach and exceed the cap, ticking past each wait
      for (let i = 1; i < ladder.length + 2; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart('www_App');
        // eslint-disable-next-line no-await-in-loop
        const wait = await appsRuntimeState.restartWaitMs('www_App');
        const expected = ladder[Math.min(i, ladder.length - 1)];
        expect(wait).to.equal(expected);
        clock.tick(expected); // advance to allow next
      }
      // capped at the last ladder entry (30m)
      clock.restore();
    });

  });

  // A run that something asked Docker to stop did not die: the reconciler reads
  // this record to tell the two apart, since both can exit 137.
  describe('a stop Docker was asked for', () => {
    const id = 'www_App';

    it('records Docker\'s time of the request and keeps the latest', async () => {
      await appsRuntimeState.setOperatorStopped(id, false);
      await appsRuntimeState.recordStopRequested(id, 2000);
      await appsRuntimeState.recordStopRequested(id, 1000);
      expect(store.get(id).lastStopRequestedAt).to.equal(2000);
    });

    it('writes no record for a component that has none', async () => {
      await appsRuntimeState.recordStopRequested(id, 2000);
      expect(store.has(id), 'a stop during removal brought the record back').to.be.false;
    });

    it('reads a request made since the run began as a stop, and one before it as not', async () => {
      await appsRuntimeState.setOperatorStopped(id, false);
      await appsRuntimeState.recordStopRequested(id, 5000);
      expect(await appsRuntimeState.stopRequestedSince(id, 4000), 'requested during the run').to.be.true;
      expect(await appsRuntimeState.stopRequestedSince(id, 5000), 'requested as the run began').to.be.true;
      expect(await appsRuntimeState.stopRequestedSince(id, 6000), 'requested of an earlier run').to.be.false;
      expect(await appsRuntimeState.stopRequestedSince(id, null), 'the run\'s start unknown').to.be.false;
    });

    it('judges the exit as a death when the record cannot be read', async () => {
      await appsRuntimeState.setOperatorStopped(id, false);
      await appsRuntimeState.recordStopRequested(id, 5000);
      readFails = true;
      expect(await appsRuntimeState.stopRequestedSince(id, 4000)).to.be.false;
    });

    it('clears the ladder: no rungs and an empty burst window', async () => {
      await appsRuntimeState.recordRestart(id, true);
      await appsRuntimeState.recordRestart(id, true);
      await appsRuntimeState.clearRestartLadder(id);
      expect(store.get(id).restartHistory).to.deep.equal([]);
      expect(store.get(id).autoRestartWindow).to.deep.equal([]);
      expect(await appsRuntimeState.restartWaitMs(id)).to.equal(0);
    });
  });

  describe('exit + remove', () => {
    it('records the last exit code and time', async () => {
      await appsRuntimeState.recordExit('www_App', 137);
      const state = await appsRuntimeState.getState('www_App');
      expect(state.lastExitCode).to.equal(137);
      expect(state.lastDiedAt).to.be.a('number');
    });

    it('remove drops all runtime state for a component', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      await appsRuntimeState.remove('www_App');
      expect(store.has('www_App')).to.be.false;
    });

    it('remove rejects when the delete fails, rather than leaving the stop lock in silence', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      removeFails = true;

      const failure = await appsRuntimeState.remove('www_App').catch((err) => err);

      expect(failure).to.be.an('error');
      expect(store.get('www_App').operatorStopped).to.be.true;
    });
  });

  describe('backoff ladder reset requires a stable RUN (not time since the attempt)', () => {
    // "Stable" must mean the container provably RAN for STABLE_RUN_MS - measured
    // from the last start to the death. Time spent sitting stopped in backoff is
    // not stability: resetting on time-since-attempt launders a crash loop's
    // history at any rung longer than STABLE_RUN_MS, making the cap unreachable.
    // Death evidence comes from the recorded die event OR docker's State.FinishedAt
    // (passed in by the reconciler from the inspect it already performed) - docker
    // records the true death time even when the event was missed (reboot, FluxOS
    // restart, stream gap).
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: 1_000_000_000 });
    });

    afterEach(() => clock.restore());

    it('walks the full ladder to the cap on a continuous crash loop (waits honored)', async () => {
      const id = 'www_App';
      const runMs = 20 * 1000; // each run crashes after 20s
      let lastWait = null;

      for (let i = 0; i < 6; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        let wait = await appsRuntimeState.restartWaitMs(id);
        if (wait > 0) {
          clock.tick(wait); // reconciler defers exactly this long
          // eslint-disable-next-line no-await-in-loop
          wait = await appsRuntimeState.restartWaitMs(id);
        }
        expect(wait).to.equal(0);
        lastWait = null;
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart(id);
        clock.tick(runMs);
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordExit(id, 1);
        // eslint-disable-next-line no-await-in-loop
        lastWait = await appsRuntimeState.restartWaitMs(id);
      }

      // the cap rung must be reachable and sticky: 30m minus the 20s run
      expect(lastWait).to.equal(appsRuntimeState.BACKOFF_DELAYS_MS[appsRuntimeState.BACKOFF_DELAYS_MS.length - 1] - runMs);
      expect(store.get('www_App').restartHistory.length).to.be.at.least(4);
    });

    it('holds the history when docker FinishedAt shows the run was short (die event lost)', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id);
      const startedAt = Date.now();
      clock.tick(15 * 60 * 1000); // sat stopped for 15 minutes, death never recorded

      await appsRuntimeState.restartWaitMs(id, startedAt + 5000); // docker: died 5s after start

      expect(store.get('www_App').restartHistory).to.have.lengthOf(1); // not laundered
    });

    it('resets at boot when FinishedAt shows the previous run was stable (deaths unrecorded while FluxOS was down)', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordExit(id, 1); // an old crash, long before this run
      clock.tick(1000);
      await appsRuntimeState.recordRestart(id);
      const startedAt = Date.now();
      clock.tick(3 * 24 * 60 * 60 * 1000); // ran for days; died during reboot, no event

      const wait = await appsRuntimeState.restartWaitMs(id, startedAt + (2 * 24 * 60 * 60 * 1000));

      expect(wait).to.equal(0);
      expect(store.get('www_App').restartHistory).to.deep.equal([]);
    });

    it('resets after a recorded stable run (die event present)', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id);
      clock.tick(11 * 60 * 1000); // ran 11 minutes
      await appsRuntimeState.recordExit(id, 1);

      const wait = await appsRuntimeState.restartWaitMs(id);

      expect(wait).to.equal(0);
      expect(store.get('www_App').restartHistory).to.deep.equal([]);
    });

    it('holds the history when there is no death evidence at all', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id);
      clock.tick(60 * 60 * 1000); // an hour since the attempt, nothing else known

      const wait = await appsRuntimeState.restartWaitMs(id);

      expect(wait).to.equal(0); // the hour exceeds every rung - restart now
      expect(store.get('www_App').restartHistory).to.have.lengthOf(1); // but no laundering
    });
  });

  describe('a clean exit is not a crash (and the burst window is what catches the ones that lie)', () => {
    // Docker's exit code cannot be trusted to mean "no fault": an image whose
    // entrypoint is a wrapper script ending in `exit 0` reports a clean stop for
    // a segfault, and nothing we wrap around the container can recover a status
    // the image already threw away. So the code is used only in the direction it
    // is sound - non-zero PROVES a fault, zero proves nothing - and the burst
    // window is the backstop for everything the code hid.
    let clock;

    beforeEach(() => { clock = sinon.useFakeTimers({ now: 1_000_000_000 }); });
    afterEach(() => clock.restore());

    it('restarts a clean exit immediately and leaves the ladder untouched', async () => {
      await appsRuntimeState.recordRestart('www_App', false);
      expect(store.get('www_App').restartHistory, 'no ladder entry for a clean exit').to.be.undefined;
      expect(await appsRuntimeState.restartWaitMs('www_App', null, false)).to.equal(0);
    });

    // An operator restart is not "a clean exit" - it is appStart/appRestart
    // clearing the lock, and the rungs go with it. Recognising it by exit code
    // instead would hand the same exemption to a laundered segfault, which also
    // exits 0, and walk it out of every wait the ladder had put it in.
    it('does not spend a rung built by earlier crashes on an operator restart', async () => {
      await appsRuntimeState.recordRestart('www_App', true);
      await appsRuntimeState.recordRestart('www_App', true);
      expect(await appsRuntimeState.restartWaitMs('www_App'), 'a crash is still paced').to.be.above(0);

      clock.tick(1000);
      await appsRuntimeState.setOperatorStopped('www_App', false);

      expect(await appsRuntimeState.restartWaitMs('www_App'), 'the operator is not').to.equal(0);
      expect(store.get('www_App').restartHistory, 'the ladder went with the lock').to.deep.equal([]);
    });

    // The shape nothing else drives: a rung longer than a stable run, served in
    // full, then a death. The wait is time the component spent stopped, and
    // reading it as time the component spent running clears the ladder every
    // time a long rung fires - so it never reaches the cap.
    it('does not read a wait it just served as a stable run', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id, true);
      await appsRuntimeState.recordRestart(id, true);
      await appsRuntimeState.recordRestart(id, true);
      expect(store.get(id).restartHistory, 'three rungs to reach one longer than a stable run').to.have.lengthOf(3);

      const wait = await appsRuntimeState.restartWaitMs(id);
      expect(wait, 'the rung must outlast STABLE_RUN_MS, or this proves nothing').to.be.above(appsRuntimeState.STABLE_RUN_MS);
      clock.tick(wait);

      // the wait ends: it starts, runs two seconds, and dies reporting success
      await appsRuntimeState.recordRestart(id, false);
      clock.tick(2000);
      await appsRuntimeState.recordExit(id, 0);

      expect(store.get(id).restartHistory, 'the ladder survived its own wait').to.have.lengthOf(4);
      expect(await appsRuntimeState.restartWaitMs(id, Date.now()), 'and it climbs instead of starting over').to.be.above(0);
    });

    it('paces a container restarting faster than the burst window, whatever the exit code says', async () => {
      const id = 'www_App';
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        expect(await appsRuntimeState.restartWaitMs(id, null, false), `restart ${i} is free`).to.equal(0);
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart(id, false);
        clock.tick(1000);
      }
      expect(store.get(id).restartHistory, 'still no ladder entry while under the burst').to.be.undefined;

      // The window is now full, so this restart is the one that carries the count
      // over - and it is counted, not held. restartWaitMs runs ahead of
      // recordRestart in the reconciler, so it sees an empty ladder and lets this
      // one straight back; the rung is earned on its way past. Asserted because
      // every comment describing the ceiling describes this step, and reordering
      // the two calls would change it with nothing to object.
      expect(await appsRuntimeState.restartWaitMs(id, null, false), 'the restart that crosses the line is not itself held').to.equal(0);
      await appsRuntimeState.recordRestart(id, false);
      expect(store.get(id).restartHistory, 'the trip is recorded as a crash would be').to.have.lengthOf(1);
      expect(await appsRuntimeState.restartWaitMs(id, null, false)).to.equal(appsRuntimeState.BACKOFF_DELAYS_MS[1]);
    });

    it('never trips on restarts spaced wider than the window', async () => {
      const id = 'www_App';
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT * 2; i += 1) {
        clock.tick(appsRuntimeState.RESTART_BURST_WINDOW_MS);
        // eslint-disable-next-line no-await-in-loop
        expect(await appsRuntimeState.restartWaitMs(id, null, false), `restart ${i}`).to.equal(0);
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart(id, false);
      }
      expect(store.get(id).restartHistory).to.be.undefined;
    });

    // How far the ceiling reaches is window/count, NOT the window: the check runs
    // BEFORE the append, so the five entries it judges span five gaps. Nothing
    // pinned that derived number, and the PR body described the reach as "a
    // minute or two" while the shipped values reached twelve seconds.
    const spacingIsPaced = async (id, spacingMs) => {
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT * 3; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        if (await appsRuntimeState.restartWaitMs(id, null, false) > 0) return true;
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart(id, false);
        clock.tick(spacingMs);
      }
      return false;
    };

    it('reaches restarts spaced window/count apart, and nothing slower', async () => {
      const reach = appsRuntimeState.RESTART_BURST_WINDOW_MS / appsRuntimeState.RESTART_BURST_COUNT;
      expect(await spacingIsPaced('atReach_App', reach), 'at the reach').to.equal(true);
      expect(await spacingIsPaced('pastReach_App', reach + 1), 'one millisecond past it').to.equal(false);
    });

    // The reach is a product decision, not just a mechanism: an image that
    // launders its exit status has no other protection, so what the shipped
    // configuration actually catches is the whole guarantee. Asserted in seconds
    // on purpose - a test derived from the same constants cannot notice them
    // being retuned, which is how the twelve-second reach went unnoticed.
    it('paces a laundered-exit container dying every 30 seconds', async () => {
      expect(await spacingIsPaced('halfMinute_App', 30_000)).to.equal(true);
    });

    it('leaves a container restarting every 90 seconds alone', async () => {
      expect(await spacingIsPaced('ninetySeconds_App', 90_000)).to.equal(false);
    });

    it('caps the burst window so a permanently restarting container cannot grow the document', async () => {
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT + 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart('www_App', false);
      }
      expect(store.get('www_App').autoRestartWindow).to.have.lengthOf(appsRuntimeState.RESTART_BURST_COUNT);
    });

    it('a deliberate start clears the burst window, not just the ladder', async () => {
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart('www_App', false);
      }
      await appsRuntimeState.setOperatorStopped('www_App', false);
      expect(store.get('www_App').autoRestartWindow).to.deep.equal([]);
      expect(await appsRuntimeState.restartWaitMs('www_App', null, false), 'starts from clean').to.equal(0);
    });
  });

  describe('config-tunable ladder (harness compression)', () => {
    it('reads the ladder and stable-run window from config when present', () => {
      const tuned = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {},
        '../dockerService': { getBaseAppName: (id) => id },
        config: {
          database: { appslocal: { database: 'localzelapps', collections: { appsRuntimeState: 'zelappsruntimestate' } } },
          fluxapps: {
            crashBackoffDelaysMs: [0, 1000, 2000],
            crashBackoffStableRunMs: 5000,
            restartBurstCount: 3,
            restartBurstWindowMs: 2000,
          },
        },
      });
      expect(tuned.BACKOFF_DELAYS_MS).to.deep.equal([0, 1000, 2000]);
      expect(tuned.STABLE_RUN_MS).to.equal(5000);
      expect(tuned.MAX_HISTORY).to.equal(3);
      expect(tuned.RESTART_BURST_COUNT).to.equal(3);
      expect(tuned.RESTART_BURST_WINDOW_MS).to.equal(2000);
    });
  });

  describe('identifier namespace (storage-boundary normalization)', () => {
    // The collection is keyed by the bare component identifier. All six current
    // call sites pass that form by convention, but convention across files is not
    // an invariant: a future caller passing the docker-prefixed form would create
    // a same-component twin the unique index cannot see (different key strings).
    // The module therefore normalizes at its own boundary.
    it('keys a docker-prefixed identifier and its bare form to the same document', async () => {
      await appsRuntimeState.setOperatorStopped('fluxwww_App', true);
      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App')).to.be.true;
      expect(store.has('fluxwww_App')).to.be.false;
    });

    it('removes under either form', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      await appsRuntimeState.remove('fluxwww_App');
      expect(await appsRuntimeState.operatorStoppedOrThrow('www_App')).to.be.false;
    });
  });

  describe('setFields duplicate-key retry', () => {
    // Under a unique index, the loser of a concurrent first-upsert THROWS E11000
    // instead of converting to an update (mongo behavior). The document exists at
    // that point, so one retry takes the update path; without it the loser's
    // write - possibly the operator stop lock - is silently dropped.
    let updateStub;
    let retryState;

    beforeEach(() => {
      updateStub = sinon.stub();
      retryState = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => null,
          updateOneInDatabase: updateStub,
        },
        '../dockerService': { getBaseAppName: (id) => id },
      });
    });

    it('retries once when the upsert loses a concurrent-insert race (E11000)', async () => {
      const dup = new Error('E11000 duplicate key error');
      dup.code = 11000;
      updateStub.onFirstCall().rejects(dup);
      updateStub.onSecondCall().resolves();

      await retryState.setOperatorStopped('www_App', true);

      expect(updateStub.callCount).to.equal(2);
      expect(updateStub.secondCall.args[3].$set.operatorStopped).to.equal(true);
      sinon.assert.notCalled(logStub.error);
    });

    it('gives up after one retry on a persistent duplicate-key failure and surfaces it', async () => {
      const dup = new Error('E11000 duplicate key error');
      dup.code = 11000;
      updateStub.rejects(dup);

      let thrown = null;
      await retryState.setOperatorStopped('www_App', true).catch((e) => { thrown = e; });

      expect(updateStub.callCount).to.equal(2); // exactly one retry, no loop
      expect(thrown).to.be.an('error');
    });

    it('does not retry non-duplicate errors', async () => {
      updateStub.rejects(new Error('network blip'));

      let thrown = null;
      await retryState.setOperatorStopped('www_App', true).catch((e) => { thrown = e; });

      expect(updateStub.callCount).to.equal(1);
      expect(thrown).to.be.an('error');
    });

    // recordRestartGeneration reads like a recorder and sits among others that
    // swallow, but it is not history: it is the only thing that stops the next
    // pass bouncing the container again. Swallowed, a failed write read as
    // "recorded", and a node whose reads work while its writes do not restarted
    // the app every verify interval for as long as that lasted - on the one path
    // deliberately exempt from the backoff ladder.
    it('surfaces a failed restart-generation write rather than reporting it recorded', async () => {
      updateStub.rejects(new Error('not enough disk space'));

      let thrown = null;
      await retryState.recordRestartGeneration('www_App', 5).catch((e) => { thrown = e; });

      expect(thrown, 'the caller has to be able to tell the record did not land').to.be.an('error');
      expect(thrown.message).to.match(/disk space/);
    });

    it('propagates a lock-write failure to the caller (API must not report success)', async () => {
      // The stop lock is the contract that the reconciler will not restart the
      // app. Swallowing the write failure makes the API report success while the
      // lock silently never persisted - the reconciler then restarts the app the
      // operator just stopped.
      updateStub.rejects(new Error('db unavailable'));

      let thrown = null;
      await retryState.setOperatorStopped('www_App', true).catch((e) => { thrown = e; });

      expect(thrown).to.be.an('error');
      expect(thrown.message).to.include('db unavailable');
    });
  });

  describe('networkHealRemoval (durable "I removed this container on purpose")', () => {
    it('persists the flag and reads it back', async () => {
      await appsRuntimeState.setNetworkHealRemoval('www_App', true);
      expect(await appsRuntimeState.isNetworkHealRemoval('www_App')).to.be.true;
    });

    it('defaults to false for an unknown component', async () => {
      expect(await appsRuntimeState.isNetworkHealRemoval('nope_App')).to.be.false;
    });

    it('clears the flag', async () => {
      await appsRuntimeState.setNetworkHealRemoval('www_App', true);
      await appsRuntimeState.clearNetworkHeal('www_App');
      expect(await appsRuntimeState.isNetworkHealRemoval('www_App')).to.be.false;
    });

    it('a read failure throws rather than reporting "not a heal removal"', async () => {
      // reading false on a DB blip is the DESTRUCTIVE guess: the reconciler would
      // treat its own removal as a vanished container and can uninstall the app.
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => { throw new Error('db unavailable'); },
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
        '../dockerService': { getBaseAppName: (id) => id },
      });

      let thrown = null;
      await failing.isNetworkHealRemoval('www_App').catch((e) => { thrown = e; });

      expect(thrown, 'must not silently answer false').to.be.an('error');
    });

    it('is dropped with the rest of the component state on uninstall', async () => {
      await appsRuntimeState.setNetworkHealRemoval('www_App', true);
      await appsRuntimeState.remove('www_App');
      expect(await appsRuntimeState.isNetworkHealRemoval('www_App')).to.be.false;
    });

    it('a read failure throws rather than reporting "no image recorded"', async () => {
      // null is "this node recorded no image", and a caller acts on that by
      // searching the disks and trusting what it finds. A database that would
      // not answer has established nothing of the sort.
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => { throw new Error('db unavailable'); },
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
        '../dockerService': { getBaseAppName: (id) => id },
      });

      let thrown = null;
      await failing.getVolumeImage('www_App').catch((e) => { thrown = e; });

      expect(thrown, 'must not silently answer "no image"').to.be.an('error');
    });

    it('survives a process restart: a fresh module instance reads the persisted flag', async () => {
      // this is the whole point of the flag - an in-memory map would lose the fact
      // that the reconciler removed the container itself, and the next process would
      // read the absence as tampering
      await appsRuntimeState.setNetworkHealRemoval('www_App', true);

      const restarted = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async (_db, _coll, query) => store.get(query.identifier) || null,
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
        '../dockerService': { getBaseAppName: (id) => id.replace(/^flux/, '').replace(/^zel/, '') },
      });

      expect(await restarted.isNetworkHealRemoval('www_App')).to.be.true;
    });
  });

  describe('a copy that is coming back', () => {
    it('is coming back once recorded, by the component or by its folder, and not before', async () => {
      expect(await appsRuntimeState.isComingBack('www_App')).to.equal(false);

      await appsRuntimeState.recordComingBack('fluxwww_App');

      expect(await appsRuntimeState.isComingBack('www_App')).to.equal(true);
      expect(await appsRuntimeState.isComingBack('fluxwww_App')).to.equal(true);
    });

    it('is no longer coming back once cleared', async () => {
      await appsRuntimeState.recordComingBack('www_App');

      await appsRuntimeState.clearComingBack('fluxwww_App');

      expect(await appsRuntimeState.isComingBack('www_App')).to.equal(false);
    });

    it('is no longer coming back once an image is recorded for the component', async () => {
      await appsRuntimeState.recordComingBack('www_App');

      await appsRuntimeState.setVolumeImage('www_App', '/dat/fluxwww_AppFLUXFSVOL', 'u-1');

      expect(await appsRuntimeState.isComingBack('www_App')).to.equal(false);
    });

    it('clearing makes no record for a component that has none', async () => {
      await appsRuntimeState.clearComingBack('www_App');

      expect(store.has('www_App')).to.equal(false);
    });

    it('keeps that the folder sent before, once said, until the record is cleared', async () => {
      expect(await appsRuntimeState.cameBackFromSending('www_App')).to.equal(false);
      await appsRuntimeState.recordComingBack('www_App');
      expect(await appsRuntimeState.cameBackFromSending('www_App'), 'a copy that received already').to.equal(false);

      await appsRuntimeState.recordComingBack('www_App', { fromSending: true });
      expect(await appsRuntimeState.cameBackFromSending('fluxwww_App')).to.equal(true);
      await appsRuntimeState.recordComingBack('www_App');
      expect(await appsRuntimeState.cameBackFromSending('www_App'), 'recorded again as a copy that received').to.equal(true);

      await appsRuntimeState.clearComingBack('www_App');
      expect(await appsRuntimeState.cameBackFromSending('www_App')).to.equal(false);
      await appsRuntimeState.recordComingBack('www_App');
      expect(await appsRuntimeState.cameBackFromSending('www_App'), 'a later record, of a copy that received').to.equal(false);
    });

    it('a new volume\'s record clears that the folder sent before', async () => {
      await appsRuntimeState.recordComingBack('www_App', { fromSending: true });
      await appsRuntimeState.setVolumeImage('www_App', '/mnt/appdata/fluxwww_AppFLUXFSVOL', 'uuid-1');
      await appsRuntimeState.recordComingBack('www_App');

      expect(await appsRuntimeState.cameBackFromSending('www_App')).to.equal(false);
    });

    it('leaves a hold on the component\'s data as it is', async () => {
      await appsRuntimeState.recordVolumeLostItsData('www_App');
      await appsRuntimeState.recordComingBack('www_App');
      await appsRuntimeState.clearComingBack('www_App');

      expect((await appsRuntimeState.dataHold('www_App')).reason).to.equal('volumeLostItsData');
    });

    it('a read failure rejects rather than answering "not coming back"', async () => {
      readFails = true;
      const outcome = await appsRuntimeState.isComingBack('www_App').then(() => null, (error) => error);
      expect(outcome, 'an unread record answered false').to.be.an('error');
    });
  });

  describe('a volume FluxOS owes a component', () => {
    it('is owed once recorded, and not before', async () => {
      expect(await appsRuntimeState.isVolumeOwed('www_App')).to.equal(false);
      await appsRuntimeState.setVolumeOwed('fluxwww_App');
      expect(await appsRuntimeState.isVolumeOwed('www_App')).to.equal(true);
    });

    it('is still owed, as is a size, once the disk of its image is recorded', async () => {
      await appsRuntimeState.setVolumeImage('www_App', '/dat/fluxwww_AppFLUXFSVOL', 'u-1');
      await appsRuntimeState.setVolumeOwed('www_App');
      await appsRuntimeState.setResizeOwed('www_App', 40);
      await appsRuntimeState.setVolumeHostFilesystem('fluxwww_App', 'disk-1');
      expect(await appsRuntimeState.isVolumeOwed('www_App')).to.equal(true);
      expect(await appsRuntimeState.getResizeOwed('www_App')).to.equal(40);
      expect(await appsRuntimeState.getVolumeImage('www_App')).to.deep.equal({
        path: '/dat/fluxwww_AppFLUXFSVOL', fsUuid: 'u-1', hostFilesystem: 'disk-1', removedByFluxOs: false,
      });
    });

    it('is no longer owed once an image is recorded for the component', async () => {
      await appsRuntimeState.setVolumeOwed('www_App');
      await appsRuntimeState.setVolumeImage('www_App', '/dat/fluxwww_AppFLUXFSVOL', 'u-1');
      expect(await appsRuntimeState.isVolumeOwed('www_App')).to.equal(false);
    });

    it('a read failure rejects rather than answering "not owed"', async () => {
      readFails = true;
      const outcome = await appsRuntimeState.isVolumeOwed('www_App').then(() => null, (error) => error);
      expect(outcome, 'an unread record answered false').to.be.an('error');
    });

    it('rejects when the mark cannot be written', async () => {
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => null,
          updateOneInDatabase: async () => { throw new Error('db unavailable'); },
          removeDocumentsFromCollection: async () => {},
        },
        '../dockerService': { getBaseAppName: (id) => id },
      });
      const outcome = await failing.setVolumeOwed('www_App').then(() => null, (error) => error);
      expect(outcome, 'an install nothing records as owed would go ahead').to.be.an('error');
    });
  });

  describe('an image FluxOS deletes', () => {
    it('is read back with the path it was deleted from and no stamp', async () => {
      await appsRuntimeState.setVolumeImage('www_App', '/dat/fluxwww_AppFLUXFSVOL', 'u-1', 'disk-1');
      await appsRuntimeState.setVolumeImageRemovedByFluxOs('fluxwww_App', '/dat/fluxwww_AppFLUXFSVOL');

      expect(await appsRuntimeState.getVolumeImage('www_App')).to.deep.equal({
        path: '/dat/fluxwww_AppFLUXFSVOL', fsUuid: null, hostFilesystem: null, removedByFluxOs: true,
      });
    });

    it('is recorded for a component that had no image record', async () => {
      await appsRuntimeState.setVolumeImageRemovedByFluxOs('www_App', '/dat/fluxwww_AppFLUXFSVOL');

      expect((await appsRuntimeState.getVolumeImage('www_App')).removedByFluxOs).to.equal(true);
    });

    it('records the volume owed with it when asked', async () => {
      await appsRuntimeState.setVolumeImage('www_App', '/dat/fluxwww_AppFLUXFSVOL', 'u-1');
      await appsRuntimeState.setVolumeImageRemovedByFluxOs('fluxwww_App', '/dat/fluxwww_AppFLUXFSVOL', { owed: true });

      expect(await appsRuntimeState.isVolumeOwed('www_App')).to.equal(true);
      expect((await appsRuntimeState.getVolumeImage('www_App')).removedByFluxOs).to.equal(true);
    });

    it('does not record the volume owed unless asked', async () => {
      await appsRuntimeState.setVolumeImageRemovedByFluxOs('www_App', '/dat/fluxwww_AppFLUXFSVOL');

      expect(await appsRuntimeState.isVolumeOwed('www_App')).to.equal(false);
    });

    it('ends, with the volume no longer owed, when an image is recorded for the component again', async () => {
      await appsRuntimeState.setVolumeImageRemovedByFluxOs('www_App', '/dat/fluxwww_AppFLUXFSVOL', { owed: true });
      expect(await appsRuntimeState.isVolumeOwed('www_App'), 'fixture: owed').to.equal(true);
      await appsRuntimeState.setVolumeImage('www_App', '/dat/fluxwww_AppFLUXFSVOL', 'u-2');

      expect(await appsRuntimeState.getVolumeImage('www_App')).to.deep.equal({
        path: '/dat/fluxwww_AppFLUXFSVOL', fsUuid: 'u-2', hostFilesystem: null, removedByFluxOs: false,
      });
      expect(await appsRuntimeState.isVolumeOwed('www_App')).to.equal(false);
    });

    it('rejects when the mark cannot be written', async () => {
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => null,
          updateOneInDatabase: async () => { throw new Error('db unavailable'); },
          removeDocumentsFromCollection: async () => {},
        },
        '../dockerService': { getBaseAppName: (id) => id },
      });

      let thrown = null;
      await failing.setVolumeImageRemovedByFluxOs('www_App', '/dat/x').catch((e) => { thrown = e; });

      expect(thrown, 'a delete the record does not cover would go ahead').to.be.an('error');
    });
  });

  describe('rebuilds of a missing container that failed', () => {
    const { BACKOFF_DELAYS_MS } = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
    let clock;
    beforeEach(() => { clock = sinon.useFakeTimers({ now: 1_000_000_000, toFake: ['Date'] }); });
    afterEach(() => clock.restore());

    const failures = async () => (await appsRuntimeState.getState('www_App')).failedRebuilds;

    it('waits a rung longer after each', async () => {
      const waits = [];
      for (let rung = 1; rung <= BACKOFF_DELAYS_MS.length; rung += 1) {
        // eslint-disable-next-line no-await-in-loop
        const wait = await appsRuntimeState.recordRebuildFailure('www_App');
        waits.push(wait);
        clock.tick(wait);
      }
      expect(waits).to.deep.equal([...BACKOFF_DELAYS_MS.slice(1), BACKOFF_DELAYS_MS.at(-1)]);
    });

    it('is unbuildable once every rung has gone by, and not before', async () => {
      for (let rung = 1; rung < BACKOFF_DELAYS_MS.length; rung += 1) {
        // eslint-disable-next-line no-await-in-loop
        clock.tick(await appsRuntimeState.recordRebuildFailure('www_App'));
      }
      expect(await appsRuntimeState.isUnbuildable('www_App')).to.equal(false);

      await appsRuntimeState.recordRebuildFailure('www_App');

      expect(await appsRuntimeState.isUnbuildable('www_App')).to.equal(true);
    });

    // Passes come from the election, sweeps and owners too.
    it('does not count a failure inside the wait of the one before, and answers what is left of it', async () => {
      const wait = await appsRuntimeState.recordRebuildFailure('www_App');
      clock.tick(1000);

      expect(await appsRuntimeState.recordRebuildFailure('www_App')).to.equal(wait - 1000);
      expect(await failures()).to.equal(1);
    });

    it('counts a failure its caller paced', async () => {
      await appsRuntimeState.recordRebuildFailure('www_App', { paced: true });
      await appsRuntimeState.recordRebuildFailure('www_App', { paced: true });

      expect(await failures()).to.equal(2);
    });

    it('lists a component from its first failed rebuild until its container exists', async () => {
      await appsRuntimeState.recordContainerCreated('db_App');
      expect(await appsRuntimeState.failedRebuildIdentifiers()).to.deep.equal([]);
      await appsRuntimeState.recordRebuildFailure('fluxwww_App');
      expect(await appsRuntimeState.failedRebuildIdentifiers()).to.deep.equal(['www_App']);
      await appsRuntimeState.recordContainerCreated('www_App');
      expect(await appsRuntimeState.failedRebuildIdentifiers()).to.deep.equal([]);
    });

    it('a component with no record is buildable', async () => {
      expect(await appsRuntimeState.isUnbuildable('nope_App')).to.equal(false);
    });
  });

  describe('removedByFluxOs (FluxOS took the container down)', () => {
    it('persists the record and reads it back', async () => {
      await appsRuntimeState.setRemovedByFluxOs('fluxwww_App', true);
      expect(await appsRuntimeState.isRemovedByFluxOs('www_App')).to.be.true;
    });

    it('is false for a component FluxOS never took down', async () => {
      expect(await appsRuntimeState.isRemovedByFluxOs('nope_App')).to.be.false;
    });

    it('records a container once it exists, and ends the removal record', async () => {
      await appsRuntimeState.setRemovedByFluxOs('www_App', true);
      await appsRuntimeState.recordContainerCreated('www_App');
      expect(await appsRuntimeState.isRemovedByFluxOs('www_App')).to.be.false;
      expect((await appsRuntimeState.getState('www_App')).containerCreated).to.be.true;
    });

    it('ends the failed rebuilds once the container exists', async () => {
      await appsRuntimeState.recordContainerCreated('www_App');
      await appsRuntimeState.recordRebuildFailure('www_App');

      await appsRuntimeState.recordContainerCreated('www_App');

      expect((await appsRuntimeState.getState('www_App')).failedRebuilds).to.equal(0);
    });

    it('a read failure rejects rather than answering "not FluxOS"', async () => {
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => { throw new Error('db unavailable'); },
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
        '../dockerService': { getBaseAppName: (id) => id },
      });

      let thrown = null;
      await failing.isRemovedByFluxOs('www_App').catch((e) => { thrown = e; });

      expect(thrown, 'an unread record answered false').to.be.an('error');
    });

    it('a record that fails is logged, not thrown', async () => {
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => ({ identifier: 'www_App', removedByFluxOs: true }),
          updateOneInDatabase: async () => { throw new Error('db unavailable'); },
          removeDocumentsFromCollection: async () => {},
        },
        '../dockerService': { getBaseAppName: (id) => id },
      });

      await failing.recordContainerCreated('www_App');

      sinon.assert.calledWithMatch(logStub.error, /that the container of www_App exists was not recorded/);
    });

    it('survives a process restart', async () => {
      await appsRuntimeState.setRemovedByFluxOs('www_App', true);

      const restarted = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async (_db, _coll, query) => store.get(query.identifier) || null,
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
        '../dockerService': { getBaseAppName: (id) => id.replace(/^flux/, '').replace(/^zel/, '') },
      });

      expect(await restarted.isRemovedByFluxOs('www_App')).to.be.true;
    });

    it('is dropped with the rest of the component state on uninstall', async () => {
      await appsRuntimeState.setRemovedByFluxOs('www_App', true);
      await appsRuntimeState.remove('www_App');
      expect(await appsRuntimeState.isRemovedByFluxOs('www_App')).to.be.false;
    });
  });

  describe('network heal ladder (separate from the crash-restart ladder)', () => {
    it('allows the first attempt immediately, then paces the next ones', async () => {
      expect(await appsRuntimeState.networkHealWaitMs('www_App')).to.equal(0);

      await appsRuntimeState.recordNetworkHealAttempt('www_App');
      expect(await appsRuntimeState.networkHealWaitMs('www_App'), 'the second attempt waits').to.be.above(0);
    });

    it('does not touch the crash-restart backoff', async () => {
      // sharing restartHistory would hold down the very container the heal just
      // recreated (a g: component is created, not started, so the next pass reads the
      // ladder the heal grew) - and would block a heal for a crash-looping container
      await appsRuntimeState.recordNetworkHealAttempt('www_App');
      await appsRuntimeState.recordNetworkHealAttempt('www_App');

      expect(await appsRuntimeState.restartWaitMs('www_App'), 'the restart ladder is untouched').to.equal(0);
      expect(store.get('www_App').restartHistory).to.equal(undefined);
    });

    it('is reset once the container is healthy, so a later episode starts from the bottom', async () => {
      await appsRuntimeState.recordNetworkHealAttempt('www_App');
      await appsRuntimeState.recordNetworkHealAttempt('www_App');
      expect(await appsRuntimeState.networkHealWaitMs('www_App')).to.be.above(0);

      await appsRuntimeState.clearNetworkHeal('www_App');

      expect(await appsRuntimeState.networkHealWaitMs('www_App')).to.equal(0);
    });
  });

  describe('prepareCollection (merge-dedupe + unique index)', () => {
    // Fleet nodes wrote into this collection before the unique index existed, so
    // same-identifier twins may exist - and because every later updateOne matched
    // an arbitrary twin, fields SCATTER across them (the lock on one, the backoff
    // history on the other). Dedupe must merge field-wise: dropping a doc whole
    // could drop a real operator lock, whose loss auto-starts a deliberately
    // stopped app. Then the unique index makes twins impossible.
    let docs;
    let removed;
    let upserts;
    let createIndexStub;
    let prepState;

    beforeEach(() => {
      removed = [];
      upserts = [];
      createIndexStub = sinon.stub().resolves();
      prepState = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({ collection: () => ({ createIndex: createIndexStub }) }) }),
          findInDatabase: async () => docs,
          removeDocumentsFromCollection: async (_db, _coll, query) => { removed.push(query.identifier); },
          updateOneInDatabase: async (_db, _coll, query, update) => { upserts.push({ query, set: update.$set }); },
        },
        '../dockerService': { getBaseAppName: (id) => id },
      });
    });

    // The merge names every field this document carries today, so what this
    // pins is what happens to the next one: a field added later and not named
    // here survives only by being carried, from whichever twin holds it. The
    // field names below are deliberately not real ones - a real one would be
    // testing its own named rule instead.
    it('keeps a record of an unfinished restore that any twin holds, though a newer one says none', async () => {
      docs = [
        { _id: 'older', identifier: 'www_App', restoreUnfinished: true, updatedAt: 1000 },
        { _id: 'newer', identifier: 'www_App', restoreUnfinished: false, updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.restoreUnfinished).to.equal(true);
    });

    it('keeps a volume found without its data that any twin holds, with that twin\'s time and scan state', async () => {
      docs = [
        {
          _id: 'older', identifier: 'www_App', dataHoldReason: 'volumeLostItsData', dataHoldAt: 5000, dataHoldScanned: true, updatedAt: 1000,
        },
        {
          _id: 'newer', identifier: 'www_App', dataHoldReason: null, dataHoldAt: null, dataHoldScanned: false, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set).to.include({ dataHoldReason: 'volumeLostItsData', dataHoldAt: 5000, dataHoldScanned: true });
    });

    it('merges twins none of which holds a lost volume to none', async () => {
      docs = [
        { _id: 'older', identifier: 'www_App', restartHistory: [1], updatedAt: 1000 },
        { _id: 'newer', identifier: 'www_App', dataHoldReason: null, updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.dataHoldReason).to.equal(null);
    });

    it('writes the merge onto the newest twin before removing the others, and removes nothing when that write fails', async () => {
      const ops = [];
      let writeFails = false;
      const orderState = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({ collection: () => ({ createIndex: sinon.stub().resolves() }) }) }),
          findInDatabase: async () => [
            { _id: 'older', identifier: 'www_App', operatorStopped: true, updatedAt: 1000 },
            { _id: 'newer', identifier: 'www_App', restartHistory: [5], updatedAt: 9000 },
          ],
          removeDocumentsFromCollection: async (_db, _coll, query) => { ops.push(['remove', query]); },
          updateOneInDatabase: async (_db, _coll, query, update) => {
            if (writeFails) throw new Error('connection timed out');
            ops.push(['write', query, update.$set]);
          },
        },
        '../dockerService': { getBaseAppName: (id) => id },
      });

      await orderState.prepareCollection();

      expect(ops.map(([op]) => op)).to.deep.equal(['write', 'remove']);
      expect(ops[0][1]).to.deep.equal({ _id: 'newer' });
      expect(ops[0][2].operatorStopped, 'the lock on the older twin').to.be.true;
      expect(ops[1][1]).to.deep.equal({ identifier: 'www_App', _id: { $ne: 'newer' } });

      ops.length = 0;
      writeFails = true;
      const error = await orderState.prepareCollection().catch((caught) => caught);
      expect(error, 'boot is told the collection is not prepared').to.be.an('error');
      expect(ops, 'a twin was removed although the merge was never written').to.deep.equal([]);
    });

    it('rejects when the unique index cannot be built, so boot prepares the collection again', async () => {
      docs = [];
      createIndexStub.rejects(new Error('connection timed out'));

      const error = await prepState.prepareCollection().catch((caught) => caught);

      expect(error.message).to.equal('connection timed out');
    });

    it('keeps the latest stop request of any twin', async () => {
      docs = [
        { identifier: 'www_App', lastStopRequestedAt: 9000, updatedAt: 1000 },
        { identifier: 'www_App', lastStopRequestedAt: 5000, updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.lastStopRequestedAt).to.equal(9000);
    });

    it('carries fields the merge does not name, from whichever twin has them', async () => {
      docs = [
        {
          identifier: 'www_App', fieldAddedLater: 'older-twin', updatedAt: 1000,
        },
        {
          identifier: 'www_App', anotherFieldAddedLater: 'newer-twin', updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.fieldAddedLater, 'a field only the older twin carried was dropped').to.equal('older-twin');
      expect(merged.anotherFieldAddedLater).to.equal('newer-twin');
    });

    // The image record is the one pair that must not be merged field-wise: a
    // path from one twin and a stamp from another describe an image that never
    // existed, and ensureAppVolumeMounted refuses such a volume permanently.
    // A start waits on the election only if every locked twin asked for it: a
    // twin locked without the request carries a stop the merge must not lift.
    it('keeps a start request only when no locked twin withholds it', async () => {
      docs = [
        { identifier: 'www_App', operatorStopped: true, operatorStartRequested: true, updatedAt: 1000 },
        { identifier: 'www_App', operatorStopped: true, updatedAt: 9000 },
      ];
      await prepState.prepareCollection();
      expect(upserts[0].set.operatorStopped).to.be.true;
      expect(upserts[0].set.operatorStartRequested, 'a stop without the request was lifted').to.be.false;

      upserts = [];
      docs = [
        { identifier: 'www_App', operatorStopped: true, operatorStartRequested: true, updatedAt: 1000 },
        { identifier: 'www_App', restartHistory: [1], updatedAt: 9000 },
      ];
      await prepState.prepareCollection();
      expect(upserts[0].set.operatorStartRequested, 'the only locked twin asked for the start').to.be.true;

      upserts = [];
      docs = [
        { identifier: 'www_App', operatorStartRequested: true, updatedAt: 1000 },
        { identifier: 'www_App', updatedAt: 9000 },
      ];
      await prepState.prepareCollection();
      expect(upserts[0].set.operatorStartRequested, 'a request with no lock').to.be.false;
    });

    it('takes an unfinished restore\'s time and scan state from the twin that holds it', async () => {
      docs = [
        {
          identifier: 'www_App', restoreUnfinished: true, restoreUnfinishedAt: 5000, restoreScanned: true, updatedAt: 1000,
        },
        // written later, holding no record: its nulls must not erase the held one's time
        {
          identifier: 'www_App', restoreUnfinished: false, restoreUnfinishedAt: null, restoreScanned: false, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.restoreUnfinished).to.equal(true);
      expect(merged.restoreUnfinishedAt, 'the held record lost the time a heal needs').to.equal(5000);
      expect(merged.restoreScanned).to.equal(true);
    });

    it('keeps a removal record any twin holds', async () => {
      docs = [
        { identifier: 'www_App', removedByFluxOs: true, updatedAt: 1000 },
        { identifier: 'www_App', removedByFluxOs: false, updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.removedByFluxOs, 'a removal FluxOS made would read as tampering').to.equal(true);
    });

    it('takes the image path, its stamp and its disk from the same twin', async () => {
      docs = [
        {
          identifier: 'www_App', volumeImagePath: '/mnt/old.img', volumeFsUuid: 'u-old', volumeHostFilesystem: 'disk-old', updatedAt: 1000,
        },
        // a stamp with no path beside it: merged field-wise this newer value
        // lands on the older twin's path, describing an image that never was
        {
          identifier: 'www_App', volumeFsUuid: 'u-orphan', volumeHostFilesystem: 'disk-orphan', updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.volumeImagePath).to.equal('/mnt/old.img');
      expect(merged.volumeFsUuid, 'the stamp came from a twin that named another image').to.equal('u-old');
      expect(merged.volumeHostFilesystem, 'the disk came from a twin that named another image').to.equal('disk-old');
    });

    it('carries a volume owed through the merge', async () => {
      docs = [
        { identifier: 'www_App', volumeOwed: true, updatedAt: 1000 },
        { identifier: 'www_App', operatorStopped: true, updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.volumeOwed, 'the component would wait on its volume forever').to.equal(true);
    });

    it('takes the deletion mark with the image it is about', async () => {
      docs = [
        {
          identifier: 'www_App', volumeImagePath: '/mnt/old.img', volumeFsUuid: null, volumeImageRemovedByFluxOs: true, updatedAt: 1000,
        },
        // a mark with no path beside it describes no image
        {
          identifier: 'www_App', volumeImageRemovedByFluxOs: false, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.volumeImagePath).to.equal('/mnt/old.img');
      expect(merged.volumeImageRemovedByFluxOs, 'an image FluxOS deleted would read as tampering').to.equal(true);
    });

    it('keeps a stamped image over a later twin that names none', async () => {
      docs = [
        {
          identifier: 'www_App', volumeImagePath: '/mnt/only.img', volumeFsUuid: 'u-only', updatedAt: 1000,
        },
        {
          identifier: 'www_App', operatorStopped: true, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.volumeImagePath).to.equal('/mnt/only.img');
      expect(merged.volumeFsUuid).to.equal('u-only');
    });

    it('takes the newest value when both twins carry the same field', async () => {
      docs = [
        { identifier: 'www_App', volumeImagePath: '/mnt/old.img', updatedAt: 1000 },
        { identifier: 'www_App', volumeImagePath: '/mnt/new.img', updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.volumeImagePath).to.equal('/mnt/new.img');
    });

    it('merges twins field-wise: lock is OR, histories union, newest exit wins', async () => {
      docs = [
        {
          identifier: 'www_App', operatorStopped: true, restartHistory: [100, 200], updatedAt: 1000,
        },
        {
          identifier: 'www_App', restartHistory: [200, 300], lastExitCode: 137, lastDiedAt: 5000, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      expect(removed).to.deep.equal(['www_App']);
      expect(upserts).to.have.lengthOf(1);
      const merged = upserts[0].set;
      expect(merged.operatorStopped).to.equal(true); // the lock survives the merge
      expect(merged.restartHistory).to.deep.equal([100, 200, 300]);
      expect(merged.lastExitCode).to.equal(137);
      expect(merged.lastDiedAt).to.equal(5000);
      sinon.assert.called(logStub.warn);
    });

    // The merge builds from an explicit field list, so a field nobody adds here
    // is dropped silently. These two decide whether a container gets bounced and
    // how it gets stopped, and losing either is invisible until it matters.
    it('carries the restart request and the force mode through a merge', async () => {
      docs = [
        {
          identifier: 'www_App', restartGeneration: 7, actuatedRestartGeneration: 7, updatedAt: 1000,
        },
        {
          identifier: 'www_App', operatorStopForce: true, restartGeneration: 4, actuatedRestartGeneration: 2, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      // a kill must never merge down into a graceful stop
      expect(merged.operatorStopForce).to.equal(true);
      // highest request, lowest actuation: a restart asked for on either doc is
      // still owed, so the container bounces once rather than not at all
      expect(merged.restartGeneration).to.equal(7);
      expect(merged.actuatedRestartGeneration).to.equal(2);
    });

    it('trims a merged history to the ladder length', async () => {
      const longA = Array.from({ length: 6 }, (_, i) => i + 1);
      const longB = Array.from({ length: 6 }, (_, i) => i + 100);
      docs = [
        { identifier: 'www_App', restartHistory: longA, updatedAt: 1 },
        { identifier: 'www_App', restartHistory: longB, updatedAt: 2 },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.restartHistory).to.have.lengthOf(prepState.MAX_HISTORY);
      // keeps the newest entries
      expect(merged.restartHistory[merged.restartHistory.length - 1]).to.equal(105);
    });

    it('leaves singleton documents untouched and still creates the unique index', async () => {
      docs = [
        { identifier: 'www_App', operatorStopped: true, updatedAt: 1 },
        { identifier: 'db_App', restartHistory: [1], updatedAt: 2 },
      ];

      await prepState.prepareCollection();

      expect(removed).to.deep.equal([]);
      expect(upserts).to.deep.equal([]);
      sinon.assert.calledOnce(createIndexStub);
      expect(createIndexStub.firstCall.args[0]).to.deep.equal({ identifier: 1 });
      expect(createIndexStub.firstCall.args[1]).to.deep.include({ unique: true });
    });
  });
});
