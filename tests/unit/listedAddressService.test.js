const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('node:events');
const proxyquire = require('proxyquire').noCallThru();

const { makeStickyDosDouble } = require('./stickyDosTestDouble');
const { StickyDosOwner } = require('../../ZelBack/src/services/nodeDosState');
const { EVENTS: SYNC_EVENTS } = require('../../ZelBack/src/services/utils/appSyncEvents');
const { resetGlobalState } = require('./fixtures/globalState');

describe('listedAddressService tests', () => {
  const LISTED = '203.0.113.6:16167';
  const OTHER = '203.0.113.14:16167';
  const PEER_A = '198.51.100.139:16127';
  const PEER_B = '192.0.2.57:16127';
  const PEER_A_OTHER_PORT = '198.51.100.139:16137';
  const HOLD_OWNER = 'listedAddress';
  let service;
  let stagingModule;
  let dosDouble;
  let holds;
  let markerStore;
  let installedApps;
  let clock;

  function load() {
    const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    const fluxNetworkHelper = {
      PlacementHoldOwner: Object.freeze({ LISTED_ADDRESS: HOLD_OWNER }),
      setPlacementHold: sinon.stub().callsFake((owner, reason) => { holds.set(owner, reason); }),
      clearPlacementHold: sinon.stub().callsFake((owner) => { holds.delete(owner); }),
    };
    const dbHelper = {
      databaseConnection: sinon.stub().returns({ db: sinon.stub().returns({}) }),
      findOneInDatabase: sinon.stub().callsFake(async (db, coll, query) => markerStore.get(query._id) || null),
      findOneAndUpdateInDatabase: sinon.stub().callsFake(async (db, coll, query, update) => {
        markerStore.set(query._id, { _id: query._id, ...(markerStore.get(query._id) || {}), ...update.$set });
      }),
      findOneAndDeleteInDatabase: sinon.stub().callsFake(async (db, coll, query) => { markerStore.delete(query._id); }),
    };
    stagingModule = proxyquire('../../ZelBack/src/services/evacuationStaging', {
      '../lib/log': log,
      './dbHelper': dbHelper,
      './nodeDosState': dosDouble,
      './fluxNetworkHelper': fluxNetworkHelper,
      './utils/appSyncEvents': { appSyncEvents: new EventEmitter(), EVENTS: SYNC_EVENTS },
    });
    stagingModule.setNodeReadyForTests(true);
    clock = 1e9;
    sinon.stub(stagingModule, 'monotonicMs').callsFake(() => clock);
    return proxyquire('../../ZelBack/src/services/listedAddressService', {
      '../lib/log': log,
      './nodeDosState': dosDouble,
      './fluxNetworkHelper': fluxNetworkHelper,
      './evacuationStaging': stagingModule,
    });
  }

  async function startService() {
    await service.start({
      installedAppsFn: async () => ({ status: 'success', data: installedApps }),
    });
  }

  beforeEach(async () => {
    resetGlobalState();
    dosDouble = makeStickyDosDouble();
    holds = new Map();
    markerStore = new Map();
    installedApps = [{ name: 'someapp' }];
    service = load();
    await startService();
  });

  afterEach(() => {
    service.stop();
    sinon.restore();
  });

  describe('the verdict', () => {
    it('decides nothing on one peer\'s finding', async () => {
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);

      expect(service.currentVerdict().verdict).to.equal(service.Verdict.UNKNOWN);
      expect(holds.has(HOLD_OWNER)).to.equal(false);
    });

    it('holds the node once peers on two addresses found another node there', async () => {
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);

      const verdict = service.currentVerdict();
      expect(verdict.verdict).to.equal(service.Verdict.ANSWERED_BY_ANOTHER);
      expect(verdict.answeredAs).to.deep.equal([OTHER]);
      expect(holds.get(HOLD_OWNER)).to.equal(service.HOLD_REASON);
    });

    it('counts two peers sharing one address once', async () => {
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_A_OTHER_PORT, LISTED, OTHER);

      expect(service.currentVerdict().verdict).to.equal(service.Verdict.UNKNOWN);
      expect(holds.has(HOLD_OWNER)).to.equal(false);
    });

    it('does not count the node found at the listed address as a peer that found it', async () => {
      // Two nodes listed at each other's address: the address this one asks for the
      // other leads back to itself.
      await service.noteAnsweredByAnother(OTHER, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);

      expect(holds.has(HOLD_OWNER)).to.equal(false);

      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);

      expect(holds.has(HOLD_OWNER)).to.equal(true);
    });

    it('releases the node once a peer finds the node itself there', async () => {
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);

      await service.noteReachedItself(LISTED);

      expect(service.currentVerdict().verdict).to.equal(service.Verdict.REACHES_THIS_NODE);
      expect(holds.has(HOLD_OWNER)).to.equal(false);
      expect(markerStore.has('listedAddressDos')).to.equal(false);
    });

    it('needs two fresh findings again after the node was found there', async () => {
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteReachedItself(LISTED);

      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);

      expect(service.currentVerdict().verdict).to.equal(service.Verdict.UNKNOWN);
      expect(holds.has(HOLD_OWNER)).to.equal(false);
    });
  });

  describe('a verdict no finding renews decides nothing', () => {
    beforeEach(async () => {
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);
    });

    it('keeps the hold, and stops the drain, once its findings are older than their life', async () => {
      markerStore.set('listedAddressDos', {
        _id: 'listedAddressDos', lastConfirmedAt: Date.now(), observedMs: service.SETTLE_MS + 1000,
      });
      await service.evaluate();
      expect(service.isEvacuating()).to.equal(true);

      clock += service.READING_LIFE_MS + 1;
      const { decided, decision } = await service.evaluate();

      expect(decision.verdict).to.equal(service.Verdict.UNKNOWN);
      expect(decided).to.equal(false);
      expect(service.isEvacuating()).to.equal(false);
      expect(holds.get(HOLD_OWNER)).to.equal(service.HOLD_REASON);
    });

    it('still counts findings inside their life', async () => {
      clock += service.READING_LIFE_MS - 1;

      const { decision } = await service.evaluate();

      expect(decision.verdict).to.equal(service.Verdict.ANSWERED_BY_ANOTHER);
    });
  });

  describe('the hand-back staging', () => {
    it('does not hand anything back before the window is served', async () => {
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);

      expect(service.getDosStaging()).to.equal('HOLD');
      expect(service.isEvacuating()).to.equal(false);
      expect(service.isDosActive()).to.equal(false);
    });

    it('hands apps back once the window is served', async () => {
      markerStore.set('listedAddressDos', {
        _id: 'listedAddressDos', lastConfirmedAt: Date.now(), observedMs: service.SETTLE_MS + 1000,
      });

      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);

      expect(service.getDosStaging()).to.equal('EVACUATE');
      expect(service.isEvacuating()).to.equal(true);
      expect(service.isDosActive()).to.equal(false);
    });

    it('takes the node out of service only once it holds no app', async () => {
      installedApps = [];

      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);

      expect(dosDouble.holds.has(StickyDosOwner.LISTED_ADDRESS)).to.equal(true);
    });

    it('puts the node back in service once a peer finds the node itself', async () => {
      installedApps = [];
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);

      await service.noteReachedItself(LISTED);

      expect(dosDouble.holds.has(StickyDosOwner.LISTED_ADDRESS)).to.equal(false);
      expect(service.getDosStaging()).to.equal(null);
    });

    it('leaves every other owner\'s DOS standing', async () => {
      installedApps = [];
      dosDouble.setStickyDos(StickyDosOwner.RESIDENTIAL_DOS, 'theirs');
      await service.noteAnsweredByAnother(PEER_A, LISTED, OTHER);
      await service.noteAnsweredByAnother(PEER_B, LISTED, OTHER);

      await service.noteReachedItself(LISTED);

      expect([...dosDouble.holds.keys()]).to.deep.equal([StickyDosOwner.RESIDENTIAL_DOS]);
    });
  });
});
