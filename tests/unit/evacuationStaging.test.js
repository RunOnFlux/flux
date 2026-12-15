const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('node:events');
const proxyquire = require('proxyquire').noCallThru();

const { makeStickyDosDouble } = require('./stickyDosTestDouble');
const { StickyDosOwner } = require('../../ZelBack/src/services/nodeDosState');
const { EVENTS: SYNC_EVENTS } = require('../../ZelBack/src/services/utils/appSyncEvents');
const { resetGlobalState } = require('./fixtures/globalState');

describe('evacuationStaging tests', () => {
  const HOUR = 60 * 60 * 1000;
  const SETTLE_MS = 24 * HOUR;
  const INTERVAL_MS = 6 * HOUR;
  let staging;
  let dosDouble;
  let holds;
  let markerStore;
  let installedApps;
  let installedAppsFn;

  function makeStaging(name, dosOwner) {
    return new staging.EvacuationStaging({
      name,
      markerKey: `${name}Dos`,
      sinceField: 'since',
      dosOwner,
      holdOwner: name,
      holdReason: `${name} hold`,
      dosMessage: `${name} DOS`,
      stagingEvent: `${name}:staging`,
      settleMs: SETTLE_MS,
      checkIntervalMs: HOUR,
      evacuationIntervalMs: INTERVAL_MS,
    });
  }

  function servedWindow(key) {
    const now = Date.now();
    markerStore.set(key, {
      _id: key, since: now - SETTLE_MS, lastConfirmedAt: now, observedMs: SETTLE_MS + 1000,
    });
  }

  // a holder is its collateral; each here signs with a key of its own
  const node = (name) => ({ collateral: `tx-${name}:0`, key: `key-${name}` });
  const OWN = node('own');
  const NAMES = ['own', 'b', 'c'];
  const PASS_MS = 22 * 60 * 1000;
  const holders = () => NAMES.map((name) => ({ ...node(name), ip: `${name}:16127`, expireAt: new Date(4e12) }));
  const ownedPass = () => {
    let turn = 500000;
    while (!staging.ownsTurn(holders(), OWN, turn)) turn += 1;
    const timeMs = (turn * staging.TURN_MS) + PASS_MS + 1;
    return { timeMs, previousTimeMs: timeMs - PASS_MS };
  };

  beforeEach(() => {
    resetGlobalState();
    dosDouble = makeStickyDosDouble();
    holds = new Map();
    markerStore = new Map();
    installedApps = [{ name: 'someapp' }];
    installedAppsFn = sinon.stub().callsFake(async () => ({ status: 'success', data: installedApps }));
    const dbHelper = {
      databaseConnection: sinon.stub().returns({ db: sinon.stub().returns({}) }),
      findOneInDatabase: sinon.stub().callsFake(async (db, coll, query) => markerStore.get(query._id) || null),
      findOneAndUpdateInDatabase: sinon.stub().callsFake(async (db, coll, query, update) => {
        const held = { _id: query._id, ...(markerStore.get(query._id) || {}), ...update.$set };
        Object.entries(update.$max || {}).forEach(([field, value]) => {
          if (held[field] === undefined || value > held[field]) held[field] = value;
        });
        markerStore.set(query._id, held);
      }),
      findOneAndDeleteInDatabase: sinon.stub().callsFake(async (db, coll, query) => { markerStore.delete(query._id); }),
    };
    staging = proxyquire('../../ZelBack/src/services/evacuationStaging', {
      '../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      './dbHelper': dbHelper,
      './nodeDosState': dosDouble,
      './fluxNetworkHelper': {
        setPlacementHold: sinon.stub().callsFake((owner, reason) => { holds.set(owner, reason); }),
        clearPlacementHold: sinon.stub().callsFake((owner) => { holds.delete(owner); }),
      },
      './utils/appSyncEvents': { appSyncEvents: new EventEmitter(), EVENTS: SYNC_EVENTS },
    });
    staging.setNodeReadyForTests(true);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('each staging stands on its own', () => {
    it('holds placement under its own owner and lifts only its own', async () => {
      const one = makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);
      const two = makeStaging('two', StickyDosOwner.LISTED_ADDRESS);

      await one.enforce(installedAppsFn);
      await two.enforce(installedAppsFn);
      await one.release('fixed');

      expect([...holds.keys()]).to.deep.equal(['two']);
    });

    it('DOSes an empty node under its own owner and releases only its own', async () => {
      installedApps = [];
      const one = makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);
      const two = makeStaging('two', StickyDosOwner.LISTED_ADDRESS);

      await one.enforce(installedAppsFn);
      await two.enforce(installedAppsFn);
      await two.release('fixed');

      expect([...dosDouble.holds.entries()]).to.deep.equal([[StickyDosOwner.RESIDENTIAL_DOS, 'one DOS']]);
    });

    it('keeps its own settling window', async () => {
      const one = makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);
      const two = makeStaging('two', StickyDosOwner.LISTED_ADDRESS);
      servedWindow('oneDos');

      await one.enforce(installedAppsFn);
      await two.enforce(installedAppsFn);

      expect(one.getDosStaging()).to.equal('EVACUATE');
      expect(two.getDosStaging()).to.equal('HOLD');
    });
  });

  describe('the node evacuates at one pace whatever the reasons', () => {
    it('is evacuating when any staging is', async () => {
      const one = makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);
      makeStaging('two', StickyDosOwner.LISTED_ADDRESS);
      servedWindow('oneDos');

      await one.enforce(installedAppsFn);

      expect(staging.isEvacuating()).to.equal(true);
    });

    it('refuses while no staging is evacuating', () => {
      makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);

      const result = staging.mayEvacuateApp(holders(), OWN, 3, ownedPass());

      expect(result.code).to.equal('NOT_EVACUATING');
    });

    it('records a departure on every staging that is evacuating', async () => {
      const one = makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);
      const two = makeStaging('two', StickyDosOwner.LISTED_ADDRESS);
      servedWindow('oneDos');
      servedWindow('twoDos');
      await one.enforce(installedAppsFn);
      await two.enforce(installedAppsFn);

      staging.noteEvacuated('someapp', 1000);

      expect(one.departureRefusal(1001).code).to.equal('DEPARTURE_INTERVAL');
      expect(two.departureRefusal(1001).code).to.equal('DEPARTURE_INTERVAL');
    });

    it('waits out every evacuating staging\'s interval, not the shortest', async () => {
      const one = makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);
      const two = makeStaging('two', StickyDosOwner.LISTED_ADDRESS);
      servedWindow('oneDos');
      servedWindow('twoDos');
      await one.enforce(installedAppsFn);
      await two.enforce(installedAppsFn);
      const now = staging.monotonicMs();
      two.noteEvacuated('someapp', now);

      const result = staging.mayEvacuateApp(holders(), OWN, 3, ownedPass(), now + 1);

      expect(result.code).to.equal('DEPARTURE_INTERVAL');
    });

    it('hands back in a turn the node owns once every interval is served', async () => {
      const one = makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);
      servedWindow('oneDos');
      await one.enforce(installedAppsFn);

      const result = staging.mayEvacuateApp(holders(), OWN, 3, ownedPass());

      expect(result.ok).to.equal(true);
    });
  });

  describe('what /flux/info reports', () => {
    it('reports the furthest stage any staging has reached', async () => {
      const one = makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);
      const two = makeStaging('two', StickyDosOwner.LISTED_ADDRESS);
      servedWindow('twoDos');

      await one.enforce(installedAppsFn);
      expect(staging.getDosStaging()).to.equal('HOLD');

      await two.enforce(installedAppsFn);
      expect(staging.getDosStaging()).to.equal('EVACUATE');
    });

    it('reports nothing while no staging enforces', () => {
      makeStaging('one', StickyDosOwner.RESIDENTIAL_DOS);

      expect(staging.getDosStaging()).to.equal(null);
    });
  });
});
