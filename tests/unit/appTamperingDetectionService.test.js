const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('appTamperingDetectionService tests', () => {
  let service;
  let dbHelperStub;
  let logStub;
  let fsReadFileStub;
  let fluxnodeRpcsStub;
  let generalServiceStub;
  let upsertCalls;
  let findResults;
  let lastFindArgs;
  let installedApps;

  const CURRENT_BOOT_ID = 'aaaaaaaa-1111-2222-3333-444444444444';
  const PREVIOUS_BOOT_ID = 'bbbbbbbb-5555-6666-7777-888888888888';
  const NODE_STATUS = {
    status: 'success',
    data: {
      txhash: 'deadbeefcafe',
      outidx: '0', // the daemon RPC returns outidx as a string
      ip: '65.108.1.2:16127',
      pubkey: '04aabbcc',
      payment_address: 't1payout',
      collateral: 'COutPoint(deadbeefcafe, 0)',
    },
  };

  function eventUpserts() {
    return upsertCalls.filter((c) => c.coll === 'apptamperingevents');
  }

  function markerUpdates() {
    return upsertCalls.filter((c) => c.coll === 'nodestartuptracker' && c.query._id === 'lastStartup');
  }

  function historyUpdates() {
    return upsertCalls.filter((c) => c.coll === 'nodestartuptracker' && c.query._id === 'bootHistory');
  }

  beforeEach(() => {
    upsertCalls = [];
    findResults = [];
    lastFindArgs = null;
    installedApps = {}; // name -> { owner, hash }

    dbHelperStub = {
      databaseConnection: sinon.stub().returns({
        db: sinon.stub().callsFake((name) => ({ name })),
      }),
      findOneAndUpdateInDatabase: sinon.stub().callsFake(async (db, coll, query, update, options) => {
        upsertCalls.push({
          db, coll, query, update, options,
        });
        return null; // driver v6 upsert shape: null means a fresh insert
      }),
      findInDatabase: sinon.stub().callsFake(async (db, coll, query, options) => {
        lastFindArgs = {
          db, coll, query, options,
        };
        return findResults;
      }),
      findOneInDatabase: sinon.stub().callsFake(async (db, coll, query) => {
        if (coll === 'zelappsinformation') return installedApps[query.name] || null;
        return null; // startup marker by default absent
      }),
      removeDocumentsFromCollection: sinon.stub().resolves({ deletedCount: 0 }),
      updateInDatabase: sinon.stub().resolves({ modifiedCount: 0 }),
    };

    logStub = {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    };

    fsReadFileStub = sinon.stub().resolves(`${CURRENT_BOOT_ID}\n`);
    fluxnodeRpcsStub = { getFluxNodeStatus: sinon.stub().resolves(NODE_STATUS) };
    generalServiceStub = { getCollateralInfo: sinon.stub().returns({ txhash: 'colTx', txindex: 7 }) };

    service = proxyquire('../../ZelBack/src/services/appTamperingDetectionService', {
      config: {
        database: {
          local: {
            database: 'zelfluxlocal',
            collections: {
              appTamperingEvents: 'apptamperingevents',
              nodeStartupTracker: 'nodestartuptracker',
            },
          },
          appslocal: {
            database: 'localzelappsinformation',
            collections: { appsInformation: 'zelappsinformation' },
          },
        },
        system: {
          bootIdPath: '/proc/sys/kernel/random/boot_id',
        },
      },
      fs: {
        promises: { readFile: fsReadFileStub },
      },
      os: { uptime: () => 3600 },
      './dbHelper': dbHelperStub,
      '../lib/log': logStub,
      './generalService': generalServiceStub,
      './daemonService/daemonServiceFluxnodeRpcs': fluxnodeRpcsStub,
      './utils/appConstants': { localAppsInformation: 'zelappsinformation' },
      './messageHelper': {
        createDataMessage: (d) => ({ status: 'success', data: d }),
        createErrorMessage: (m) => ({ status: 'error', data: { message: m } }),
      },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('isNetworkMissingError', () => {
    it('returns false for null/empty/undefined', () => {
      expect(service.isNetworkMissingError(null)).to.be.false;
      expect(service.isNetworkMissingError('')).to.be.false;
      expect(service.isNetworkMissingError(undefined)).to.be.false;
    });

    it('returns false for messages without "network"', () => {
      expect(service.isNetworkMissingError('container failed to start')).to.be.false;
      expect(service.isNetworkMissingError('disk full')).to.be.false;
    });

    it('returns false for generic network errors that are not "missing"', () => {
      expect(service.isNetworkMissingError('network timeout')).to.be.false;
      expect(service.isNetworkMissingError('network unreachable')).to.be.false;
      expect(service.isNetworkMissingError('network is flaky')).to.be.false;
    });

    it('returns true for "network not found"', () => {
      expect(service.isNetworkMissingError('network foo not found')).to.be.true;
    });

    it('returns true for "no such network"', () => {
      expect(service.isNetworkMissingError('no such network: fluxnet')).to.be.true;
    });

    it('returns true for "network ... does not exist"', () => {
      expect(service.isNetworkMissingError('docker network abc does not exist')).to.be.true;
    });

    it('returns true for "network ... missing"', () => {
      expect(service.isNetworkMissingError('network bridge missing from host')).to.be.true;
    });

    it('is case-insensitive', () => {
      expect(service.isNetworkMissingError('NETWORK Not Found')).to.be.true;
      expect(service.isNetworkMissingError('No Such Network')).to.be.true;
    });

    it('coerces non-string input safely', () => {
      expect(service.isNetworkMissingError({ toString: () => 'network not found' })).to.be.true;
      expect(service.isNetworkMissingError(123)).to.be.false;
    });
  });

  describe('deriveMainAppName', () => {
    it('passes a plain app name through', () => {
      expect(service.deriveMainAppName('MyApp')).to.equal('MyApp');
    });

    it('strips the flux docker prefix', () => {
      expect(service.deriveMainAppName('fluxMyApp')).to.equal('MyApp');
    });

    it('strips the zel docker prefix', () => {
      expect(service.deriveMainAppName('zelMyApp')).to.equal('MyApp');
    });

    it('reduces a component identifier to the main app name', () => {
      expect(service.deriveMainAppName('fluxweb_MyApp')).to.equal('MyApp');
      expect(service.deriveMainAppName('web_MyApp')).to.equal('MyApp');
    });
  });

  describe('recordEvent', () => {
    it('upserts an incident with the full schema on first sight', async () => {
      await service.recordEvent('myapp', 'container_vanished', 'details here');

      expect(eventUpserts()).to.have.lengthOf(1);
      const { query, update, options } = eventUpserts()[0];
      expect(query.appName).to.equal('myapp');
      expect(query.eventType).to.equal('container_vanished');
      expect(query.incidentKey).to.be.a('string');
      expect(options).to.deep.equal({ upsert: true });

      const ins = update.$setOnInsert;
      expect(ins.schemaVersion).to.equal(1);
      expect(ins.severity).to.equal(service.EVENT_SEVERITY.container_vanished);
      expect(ins.firstSeen).to.be.instanceOf(Date);
      expect(ins.detailsSample).to.equal('details here');
      expect(ins.uptimeSecAtEvent).to.equal(3600);
      expect(update.$set.lastSeen).to.be.instanceOf(Date);
      expect(update.$inc).to.deep.equal({ count: 1 });
    });

    // The boot sweep walks docker component identifiers and the reconciler
    // works in app names. Stored as given, the same fault on the same app
    // lands in two rows, and getEvents - which matches the name exactly -
    // finds one of them.
    it('stores one app under one name however the caller addressed it', async () => {
      await service.recordEvent('fluxwp_wordpress123', 'mount_vanished', 'from the boot sweep');
      await service.recordEvent('wordpress123', 'mount_vanished', 'from the reconciler');

      const names = eventUpserts().map((c) => c.query.appName);
      expect(names).to.deep.equal(['wordpress123', 'wordpress123']);
      expect(eventUpserts()[0].update.$setOnInsert.appName).to.equal('wordpress123');
    });

    // An event type absent from the table records at weight zero without
    // saying so, so the weight is pinned where the event is: a substituted
    // image counts for what a missing one counts for, and neither reaches the
    // threshold on its own.
    it('weighs a substituted image the same as a missing one', async () => {
      await service.recordEvent('myapp', 'volume_image_unrecognised', 'x');

      expect(eventUpserts()[0].update.$setOnInsert.severity).to.equal(1);
      expect(service.EVENT_SEVERITY.volume_image_unrecognised)
        .to.equal(service.EVENT_SEVERITY.volume_missing);
    });

    // An operator moving an image to a bigger disk by hand produces exactly
    // this, and nobody has ever counted how often that happens - so it is
    // recorded to be countable and weighs nothing until the fleet data says
    // what it should weigh.
    it('weighs an image that moved at nothing', async () => {
      await service.recordEvent('myapp', 'volume_image_moved', 'x');

      expect(eventUpserts()[0].update.$setOnInsert.severity).to.equal(0);
      expect(service.EVENT_SEVERITY.volume_image_moved).to.equal(0);
    });

    it('leaves a name that is already the app its own', async () => {
      await service.recordEvent('myapp', 'container_vanished', 'x');

      expect(eventUpserts()[0].query.appName).to.equal('myapp');
    });

    it('stamps node and operator identity from the daemon status', async () => {
      await service.recordEvent('myapp', 'container_vanished', 'x');

      const ins = eventUpserts()[0].update.$setOnInsert;
      expect(ins.nodeTxid).to.equal('deadbeefcafe');
      expect(ins.nodeOutidx).to.equal(0);
      expect(ins.nodeIp).to.equal('65.108.1.2:16127');
      expect(ins.pubkey).to.equal('04aabbcc');
      expect(ins.paymentAddress).to.equal('t1payout');
    });

    it('caches node identity across events (one RPC)', async () => {
      await service.recordEvent('a', 'container_vanished', 'x');
      await service.recordEvent('b', 'container_vanished', 'x');

      sinon.assert.calledOnce(fluxnodeRpcsStub.getFluxNodeStatus);
    });

    it('falls back to collateral parsing when status lacks txhash/outidx', async () => {
      fluxnodeRpcsStub.getFluxNodeStatus.resolves({
        status: 'success',
        data: { collateral: 'COutPoint(colTx, 7)', ip: '1.2.3.4' },
      });

      await service.recordEvent('myapp', 'container_vanished', 'x');

      const ins = eventUpserts()[0].update.$setOnInsert;
      expect(ins.nodeTxid).to.equal('colTx');
      expect(ins.nodeOutidx).to.equal(7);
    });

    it('records unattributed when the daemon is unreachable, and backs off', async () => {
      fluxnodeRpcsStub.getFluxNodeStatus.rejects(new Error('daemon down'));

      await service.recordEvent('a', 'container_vanished', 'x');
      await service.recordEvent('b', 'container_vanished', 'x');

      expect(eventUpserts()).to.have.lengthOf(2);
      expect(eventUpserts()[0].update.$setOnInsert.nodeTxid).to.be.null;
      expect(eventUpserts()[0].update.$setOnInsert.pubkey).to.be.null;
      sinon.assert.calledOnce(fluxnodeRpcsStub.getFluxNodeStatus); // backoff, no hammering
    });

    it('uses a concurrently-populated identity cache when its own RPC fails (daemon flap)', async () => {
      // Race: this event enters getNodeIdentity with the cache empty, a
      // concurrent call populates it, then this event's own RPC rejects. The
      // catch must prefer the now-populated cache over writing a null-identity
      // row that the one-shot backfill may already have stopped covering.
      let rejectSecond;
      const secondRpc = new Promise((_, reject) => { rejectSecond = reject; });
      fluxnodeRpcsStub.getFluxNodeStatus = sinon.stub()
        .onFirstCall().resolves(NODE_STATUS)
        .onSecondCall().returns(secondRpc);

      const first = service.recordEvent('a', 'container_vanished', 'x'); // populates cache
      const second = service.recordEvent('b', 'container_vanished', 'x'); // RPC left pending
      await first;
      rejectSecond(new Error('daemon flap'));
      await second;

      const bUpsert = eventUpserts().find((c) => c.query.appName === 'b');
      expect(bUpsert.update.$setOnInsert.nodeTxid).to.equal('deadbeefcafe');
      expect(bUpsert.update.$setOnInsert.pubkey).to.equal('04aabbcc');
    });

    it('attributes the app owner and spec hash by exact name', async () => {
      installedApps.myapp = { owner: '1ownerZelid', hash: 'spechash1' };

      await service.recordEvent('myapp', 'container_vanished', 'x');

      const ins = eventUpserts()[0].update.$setOnInsert;
      expect(ins.ownerZelid).to.equal('1ownerZelid');
      expect(ins.appHash).to.equal('spechash1');
    });

    it('attributes a component identifier via the derived main app name', async () => {
      installedApps.MyApp = { owner: '1ownerZelid', hash: 'spechash1' };

      await service.recordEvent('fluxweb_MyApp', 'mount_vanished', 'x');

      const ins = eventUpserts()[0].update.$setOnInsert;
      expect(ins.ownerZelid).to.equal('1ownerZelid');
      expect(ins.appHash).to.equal('spechash1');
    });

    it('records null attribution for unknown apps', async () => {
      await service.recordEvent('ghostapp', 'container_vanished', 'x');

      expect(eventUpserts()[0].update.$setOnInsert.ownerZelid).to.be.null;
    });

    it('uses the same incidentKey for repeats within the hour bucket', async () => {
      const clock = sinon.useFakeTimers(new Date('2026-07-16T10:00:00Z'));

      await service.recordEvent('myapp', 'mount_vanished', 'a');
      clock.tick(10 * 60 * 1000);
      await service.recordEvent('myapp', 'mount_vanished', 'b');

      expect(eventUpserts()).to.have.lengthOf(2); // both reach the DB: count rolls up
      expect(eventUpserts()[0].query.incidentKey).to.equal(eventUpserts()[1].query.incidentKey);
    });

    it('opens a new incident in the next hour bucket', async () => {
      const clock = sinon.useFakeTimers(new Date('2026-07-16T10:00:00Z'));

      await service.recordEvent('myapp', 'mount_vanished', 'a');
      clock.tick(service.INCIDENT_BUCKET_MS);
      await service.recordEvent('myapp', 'mount_vanished', 'b');

      expect(eventUpserts()[0].query.incidentKey).to.not.equal(eventUpserts()[1].query.incidentKey);
    });

    it('keys under "unknown" and stamps bootId:null before checkNodeReboot has run', async () => {
      // This block never calls checkNodeReboot(), so currentBootId is still
      // null — the same fallback state as a host with an unreadable boot_id.
      // In production serviceManager awaits checkNodeReboot() before any
      // emitter, so this path is a safety net; it must still key deterministically.
      await service.recordEvent('myapp', 'mount_vanished', 'x');

      const { query, update } = eventUpserts()[0];
      expect(query.incidentKey).to.match(/^unknown:\d+$/);
      expect(update.$setOnInsert.bootId).to.be.null;
    });

    it('stamps severity 0 for operational and unknown event types', async () => {
      await service.recordEvent('myapp', 'recreation_failed', 'x');
      await service.recordEvent('myapp', 'some_future_type', 'x');

      expect(eventUpserts()[0].update.$setOnInsert.severity).to.equal(0);
      expect(eventUpserts()[1].update.$setOnInsert.severity).to.equal(0);
    });

    // A volume that would not mount for the host's own reasons is recorded so
    // the population can be counted, and weighs nothing because none of it is
    // the operator's doing. Given any weight it would accumulate in every
    // hourly bucket for as long as the disk stays broken and DOS an honest
    // node - which is exactly why it is recorded rather than acted on.
    it('weighs a host fault at nothing, so a broken disk cannot DOS its operator', async () => {
      await service.recordEvent('myapp', 'volume_host_fault', 'no loop device');

      expect(eventUpserts()[0].update.$setOnInsert.severity).to.equal(0);
      expect(service.EVENT_SEVERITY.volume_host_fault).to.equal(0);
    });

    it('retries once when concurrent upserts race on the unique index', async () => {
      const dupErr = new Error('E11000 duplicate key');
      dupErr.code = 11000;
      dbHelperStub.findOneAndUpdateInDatabase = sinon.stub()
        .onFirstCall().rejects(dupErr)
        .callsFake(async (db, coll, query, update, options) => {
          upsertCalls.push({
            db, coll, query, update, options,
          });
          return { count: 1 };
        });

      await service.recordEvent('myapp', 'container_vanished', 'x');

      expect(eventUpserts()).to.have.lengthOf(1);
      expect(logStub.error.called).to.be.false;
    });

    it('rolls up a repeat (v6 non-null pre-image) as inserted=false, no fresh-insert log', async () => {
      // The real mongodb v6 driver returns the matched pre-image document (not
      // null) when the upsert hits an existing incident; the default mock
      // returns null (insert). Model the repeat and pin the count-rollup branch.
      dbHelperStub.findOneAndUpdateInDatabase = sinon.stub().callsFake(async (db, coll, query, update, options) => {
        upsertCalls.push({
          db, coll, query, update, options,
        });
        return { _id: 'existing', count: 1 }; // v6 pre-image of the matched doc
      });

      await service.recordEvent('myapp', 'container_vanished', 'x');

      expect(eventUpserts()[0].update.$inc).to.deep.equal({ count: 1 });
      expect(logStub.debug.calledWithMatch(/repeated, incident count incremented/)).to.be.true;
      expect(logStub.info.calledWithMatch(/recorded container_vanished/)).to.be.false;
    });

    it('reads insert vs repeat from the legacy { value, lastErrorObject } driver shape', async () => {
      dbHelperStub.findOneAndUpdateInDatabase = sinon.stub()
        .onFirstCall().callsFake(async (db, coll, query, update, options) => {
          upsertCalls.push({
            db, coll, query, update, options,
          });
          return { value: null, lastErrorObject: { updatedExisting: false } }; // insert
        })
        .onSecondCall().callsFake(async (db, coll, query, update, options) => {
          upsertCalls.push({
            db, coll, query, update, options,
          });
          return { value: { _id: 'e', count: 1 }, lastErrorObject: { updatedExisting: true } }; // repeat
        });

      await service.recordEvent('myapp', 'container_vanished', 'insert');
      await service.recordEvent('myapp', 'container_vanished', 'repeat');

      expect(logStub.info.calledWithMatch(/recorded container_vanished/)).to.be.true;
      expect(logStub.debug.calledWithMatch(/repeated, incident count incremented/)).to.be.true;
    });

    it('writes an event once the database is available, under the time it was seen', async () => {
      const clock = sinon.useFakeTimers({ now: new Date('2026-07-16T10:59:50Z'), toFake: ['setTimeout', 'Date'] });
      const connection = dbHelperStub.databaseConnection;
      dbHelperStub.databaseConnection = sinon.stub().returns(null);

      await service.recordEvent('myapp', 'container_vanished', 'x');
      expect(dbHelperStub.findOneAndUpdateInDatabase.called).to.be.false;

      dbHelperStub.databaseConnection = connection;
      await clock.tickAsync(30 * 1000);

      expect(eventUpserts()).to.have.lengthOf(1);
      const { query, update } = eventUpserts()[0];
      expect(query.incidentKey).to.equal(`unknown:${Math.floor(Date.parse('2026-07-16T10:59:50Z') / service.INCIDENT_BUCKET_MS)}`);
      expect(update.$setOnInsert.firstSeen).to.deep.equal(new Date('2026-07-16T10:59:50Z'));
      clock.restore();
    });

    it('writes events that failed again, with a growing delay, until they are written', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      const write = dbHelperStub.findOneAndUpdateInDatabase;
      dbHelperStub.findOneAndUpdateInDatabase = sinon.stub().rejects(new Error('boom'));

      await service.recordEvent('myapp', 'container_vanished', 'x');
      await service.recordEvent('otherapp', 'mount_vanished', 'y');

      sinon.assert.calledTwice(logStub.error);
      expect(logStub.error.firstCall.args[0]).to.include('boom');

      await clock.tickAsync(30 * 1000);
      sinon.assert.calledThrice(dbHelperStub.findOneAndUpdateInDatabase);
      await clock.tickAsync(30 * 1000);
      sinon.assert.calledThrice(dbHelperStub.findOneAndUpdateInDatabase);

      dbHelperStub.findOneAndUpdateInDatabase = write;
      await clock.tickAsync(30 * 1000);

      expect(eventUpserts().map((c) => c.query.appName)).to.deep.equal(['myapp', 'otherapp']);
      clock.restore();
    });

    it('does not write an incident without its owner when the installed apps cannot be read', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      installedApps.myapp = { owner: 'ownerZ', hash: 'hashH' };
      const read = dbHelperStub.findOneInDatabase;
      dbHelperStub.findOneInDatabase = sinon.stub().rejects(new Error('timed out'));

      await service.recordEvent('myapp', 'container_vanished', 'x');
      expect(eventUpserts()).to.have.lengthOf(0);

      dbHelperStub.findOneInDatabase = read;
      await clock.tickAsync(30 * 1000);

      expect(eventUpserts()[0].update.$setOnInsert.ownerZelid).to.equal('ownerZ');
      clock.restore();
    });
  });

  describe('boot context keying', () => {
    it('keys incidents by the current boot_id once checkNodeReboot has run', async () => {
      dbHelperStub.findOneInDatabase = sinon.stub().callsFake(async (db, coll, query) => {
        if (coll === 'nodestartuptracker' && query._id === 'lastStartup') {
          return { _id: 'lastStartup', at: new Date(), bootId: PREVIOUS_BOOT_ID };
        }
        return null;
      });
      await service.checkNodeReboot();

      await service.recordEvent('myapp', 'mount_vanished', 'x');

      const incident = eventUpserts().find((c) => c.query.eventType === 'mount_vanished');
      expect(incident.update.$setOnInsert.bootId).to.equal(CURRENT_BOOT_ID);
      expect(incident.query.incidentKey).to.include(CURRENT_BOOT_ID);
    });
  });

  describe('identity backfill', () => {
    it('stamps identity onto unattributed incidents once the daemon answers, then stops', async () => {
      const clock = sinon.useFakeTimers(new Date('2026-07-16T10:00:00Z'));
      fluxnodeRpcsStub.getFluxNodeStatus.rejects(new Error('daemon starting'));

      await service.checkNodeReboot(); // starts the backfill; immediate attempt fails
      await clock.tickAsync(0);
      expect(dbHelperStub.updateInDatabase.called).to.be.false;

      fluxnodeRpcsStub.getFluxNodeStatus.resolves(NODE_STATUS);
      await clock.tickAsync(service.IDENTITY_BACKFILL_INTERVAL_MS);

      sinon.assert.calledOnce(dbHelperStub.updateInDatabase);
      const call = dbHelperStub.updateInDatabase.firstCall;
      expect(call.args[1]).to.equal('apptamperingevents');
      expect(call.args[2]).to.deep.equal({ schemaVersion: { $gte: 1 }, nodeTxid: null });
      expect(call.args[3].$set.nodeTxid).to.equal('deadbeefcafe');
      expect(call.args[3].$set.pubkey).to.equal('04aabbcc');
      expect(call.args[3].$set.paymentAddress).to.equal('t1payout');

      // stopped for good: further intervals do not fire another update
      await clock.tickAsync(2 * service.IDENTITY_BACKFILL_INTERVAL_MS);
      sinon.assert.calledOnce(dbHelperStub.updateInDatabase);
    });

    it('keeps retrying while the daemon stays unreachable', async () => {
      const clock = sinon.useFakeTimers(new Date('2026-07-16T10:00:00Z'));
      fluxnodeRpcsStub.getFluxNodeStatus.rejects(new Error('daemon down'));

      await service.checkNodeReboot();
      await clock.tickAsync(2 * service.IDENTITY_BACKFILL_INTERVAL_MS);

      expect(dbHelperStub.updateInDatabase.called).to.be.false;
      expect(fluxnodeRpcsStub.getFluxNodeStatus.callCount).to.be.greaterThan(1);
    });

    it('does not start a second timer when called repeatedly', async () => {
      const clock = sinon.useFakeTimers(new Date('2026-07-16T10:00:00Z'));
      fluxnodeRpcsStub.getFluxNodeStatus.rejects(new Error('daemon down'));

      service.startIdentityBackfill();
      service.startIdentityBackfill();
      await clock.tickAsync(service.IDENTITY_BACKFILL_INTERVAL_MS);

      // one immediate attempt + one interval tick — not doubled
      expect(fluxnodeRpcsStub.getFluxNodeStatus.callCount).to.equal(2);
    });
  });

  describe('getEvents', () => {
    function makeRes() {
      const res = {};
      res.json = sinon.stub().returns(res);
      return res;
    }

    it('returns events newest first, keeping _id as the stable paging key', async () => {
      findResults = [
        { _id: 'x', appName: 'a', eventType: 'y' },
      ];
      const req = { params: {}, query: {} };
      const res = makeRes();

      await service.getEvents(req, res);

      expect(lastFindArgs.coll).to.equal('apptamperingevents');
      expect(lastFindArgs.query).to.deep.equal({});
      expect(lastFindArgs.options.sort).to.deep.equal({ lastSeen: -1, detectedAt: -1 });
      expect(lastFindArgs.options.projection).to.equal(undefined);
      sinon.assert.calledWith(res.json, sinon.match({ status: 'success' }));
    });

    it('caps results at the default limit when none is requested', async () => {
      const req = { params: {}, query: {} };
      const res = makeRes();

      await service.getEvents(req, res);

      expect(lastFindArgs.options.limit).to.equal(500);
    });

    it('honours an explicit limit', async () => {
      const req = { params: {}, query: { limit: '50' } };
      const res = makeRes();

      await service.getEvents(req, res);

      expect(lastFindArgs.options.limit).to.equal(50);
    });

    it('clamps the limit to the maximum', async () => {
      const req = { params: {}, query: { limit: '999999' } };
      const res = makeRes();

      await service.getEvents(req, res);

      expect(lastFindArgs.options.limit).to.equal(1000);
    });

    it('clamps a non-positive limit up to 1', async () => {
      const req = { params: {}, query: { limit: '-5' } };
      const res = makeRes();

      await service.getEvents(req, res);

      expect(lastFindArgs.options.limit).to.equal(1);
    });

    it('falls back to the default limit on a non-numeric limit', async () => {
      const req = { params: {}, query: { limit: 'lots' } };
      const res = makeRes();

      await service.getEvents(req, res);

      expect(lastFindArgs.options.limit).to.equal(500);
    });

    it('filters by appname from params', async () => {
      const req = { params: { appname: 'myapp' }, query: {} };
      const res = makeRes();

      await service.getEvents(req, res);

      expect(lastFindArgs.query).to.deep.equal({ appName: 'myapp' });
    });

    it('filters by appname from query string when params missing', async () => {
      const req = { params: {}, query: { appname: 'otherapp' } };
      const res = makeRes();

      await service.getEvents(req, res);

      expect(lastFindArgs.query).to.deep.equal({ appName: 'otherapp' });
    });

    it('coerces an object appname query param to a string (NoSQL operator guard)', async () => {
      // Express extended parser turns ?appname[$gt]= into an object; it must
      // not reach the mongo filter as a field-level operator.
      const req = { params: {}, query: { appname: { $gt: '' } } };
      const res = makeRes();

      await service.getEvents(req, res);

      expect(lastFindArgs.query.appName).to.be.a('string');
      expect(lastFindArgs.query.appName).to.equal('[object Object]');
    });

    it('returns an error message when the query throws', async () => {
      dbHelperStub.findInDatabase = sinon.stub().rejects(new Error('db down'));
      const req = { params: {}, query: {} };
      const res = makeRes();

      await service.getEvents(req, res);

      sinon.assert.calledWith(res.json, sinon.match({ status: 'error' }));
    });
  });

  describe('checkNodeReboot', () => {
    function setMarker(marker) {
      dbHelperStub.findOneInDatabase = sinon.stub().callsFake(async (db, coll, query) => {
        if (coll === 'nodestartuptracker' && query._id === 'lastStartup') return marker;
        return null;
      });
    }

    it('records a reboot only in the boot history, never as an incident', async () => {
      setMarker({ _id: 'lastStartup', at: new Date('2026-07-15T10:00:00Z'), bootId: PREVIOUS_BOOT_ID });

      await service.checkNodeReboot();

      expect(eventUpserts()).to.have.lengthOf(0);
      expect(historyUpdates()).to.have.lengthOf(1);
      expect(markerUpdates()).to.have.lengthOf(1);
    });

    it('does NOT record an incident on a same-boot_id process restart', async () => {
      setMarker({ _id: 'lastStartup', at: new Date(), bootId: CURRENT_BOOT_ID });

      await service.checkNodeReboot();

      expect(eventUpserts()).to.have.lengthOf(0);
      expect(historyUpdates()).to.have.lengthOf(0);
      expect(markerUpdates()).to.have.lengthOf(1);
    });

    it('does NOT record an incident on first-ever startup, but seeds marker and history', async () => {
      setMarker(null);

      await service.checkNodeReboot();

      expect(eventUpserts()).to.have.lengthOf(0);
      expect(historyUpdates()).to.have.lengthOf(1);
      const marker = markerUpdates();
      expect(marker).to.have.lengthOf(1);
      expect(marker[0].update.$set.bootId).to.equal(CURRENT_BOOT_ID);
      expect(marker[0].update.$set.at).to.be.instanceOf(Date);
      expect(marker[0].options).to.deep.equal({ upsert: true });
    });

    it('does NOT record an incident when upgrading from a marker without bootId', async () => {
      // Pre-boot_id marker only carried `at`; reboot vs restart is unknowable.
      setMarker({ _id: 'lastStartup', at: new Date(Date.now() - 1000) });

      await service.checkNodeReboot();

      expect(eventUpserts()).to.have.lengthOf(0);
      expect(historyUpdates()).to.have.lengthOf(1);
      expect(markerUpdates()).to.have.lengthOf(1);
    });

    it('appends the new boot to the rolling history on reboot', async () => {
      setMarker({ _id: 'lastStartup', at: new Date(), bootId: PREVIOUS_BOOT_ID });

      await service.checkNodeReboot();

      const history = historyUpdates();
      expect(history).to.have.lengthOf(1);
      const push = history[0].update.$push.boots;
      expect(push.$each[0].bootId).to.equal(CURRENT_BOOT_ID);
      expect(push.$each[0].at).to.be.instanceOf(Date);
      // bootedAt = FluxOS start minus the stubbed 3600s of machine uptime
      expect(push.$each[0].bootedAt).to.be.instanceOf(Date);
      expect(push.$each[0].at.getTime() - push.$each[0].bootedAt.getTime()).to.equal(3600 * 1000);
      expect(push.$slice).to.equal(-service.BOOT_HISTORY_MAX);
      expect(history[0].options).to.deep.equal({ upsert: true });
    });

    it('purges all pre-schema rows at startup', async () => {
      await service.checkNodeReboot();

      sinon.assert.calledOnce(dbHelperStub.removeDocumentsFromCollection);
      const { args } = dbHelperStub.removeDocumentsFromCollection.firstCall;
      expect(args[1]).to.equal('apptamperingevents');
      expect(args[2]).to.deep.equal({ schemaVersion: { $exists: false } });
    });

    it('still tracks the boot when the legacy purge fails', async () => {
      dbHelperStub.removeDocumentsFromCollection = sinon.stub().rejects(new Error('no permission'));

      await service.checkNodeReboot();

      expect(markerUpdates()).to.have.lengthOf(1);
      sinon.assert.called(logStub.warn);
    });

    it('skips entirely when boot_id cannot be read', async () => {
      fsReadFileStub.rejects(new Error('ENOENT'));

      await service.checkNodeReboot();

      expect(upsertCalls).to.have.lengthOf(0);
      sinon.assert.called(logStub.warn);
    });

    it('skips entirely when boot_id reads empty', async () => {
      fsReadFileStub.resolves('  \n');

      await service.checkNodeReboot();

      expect(upsertCalls).to.have.lengthOf(0);
    });

    it('no-ops when DB is unavailable', async () => {
      dbHelperStub.databaseConnection = sinon.stub().returns(null);

      await service.checkNodeReboot();

      expect(dbHelperStub.findOneInDatabase.called).to.be.false;
      expect(dbHelperStub.findOneAndUpdateInDatabase.called).to.be.false;
      expect(dbHelperStub.removeDocumentsFromCollection.called).to.be.false;
    });

    it('records the boot once the database answers, without throwing meanwhile', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      dbHelperStub.findOneInDatabase = sinon.stub().rejects(new Error('mongo down'));

      await service.checkNodeReboot();

      sinon.assert.calledOnce(logStub.error);
      expect(logStub.error.firstCall.args[0]).to.include('mongo down');
      expect(historyUpdates()).to.have.lengthOf(0);

      setMarker({ _id: 'lastStartup', at: new Date(), bootId: PREVIOUS_BOOT_ID });
      await clock.tickAsync(30 * 1000);

      expect(historyUpdates()).to.have.lengthOf(1);
      expect(markerUpdates()).to.have.lengthOf(1);
      clock.restore();
    });

    it('does not record a boot twice when the marker write after it failed', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      const history = { _id: 'bootHistory', boots: [] };
      dbHelperStub.findOneInDatabase = sinon.stub().callsFake(async (db, coll, query) => {
        if (query._id === 'lastStartup') return { _id: 'lastStartup', bootId: PREVIOUS_BOOT_ID };
        if (query._id === 'bootHistory') return history;
        return null;
      });
      const write = dbHelperStub.findOneAndUpdateInDatabase;
      dbHelperStub.findOneAndUpdateInDatabase = sinon.stub().callsFake(async (db, coll, query, update, options) => {
        if (query._id === 'bootHistory') history.boots.push(...update.$push.boots.$each);
        if (query._id === 'lastStartup' && dbHelperStub.findOneAndUpdateInDatabase.callCount === 2) throw new Error('mongo down');
        return write(db, coll, query, update, options);
      });

      await service.checkNodeReboot();
      await clock.tickAsync(30 * 1000);

      expect(history.boots.map((boot) => boot.bootId)).to.deep.equal([CURRENT_BOOT_ID]);
      expect(markerUpdates()).to.have.lengthOf(1);
      clock.restore();
    });
  });

  describe('prepareIncidentRollup (count-summing merge + unique index)', () => {
    // A rollup carries a `count` recordEvent increments, so twins from before
    // the unique index must have their counts SUMMED, not one dropped - dropping
    // would undercount the incident. Then the unique index makes twins impossible.
    let createIndexStub;
    let removed;
    let upserts;

    beforeEach(() => {
      createIndexStub = sinon.stub().resolves();
      removed = [];
      upserts = [];
      dbHelperStub.databaseConnection.returns({
        db: () => ({ collection: () => ({ createIndex: createIndexStub }) }),
      });
      dbHelperStub.removeDocumentsFromCollection = sinon.stub().callsFake(async (_db, _coll, query) => { removed.push(query); });
      dbHelperStub.updateOneInDatabase = sinon.stub().callsFake(async (_db, _coll, query, update) => { upserts.push({ query, set: update.$set }); });
    });

    it('sums counts and keeps the widest window when merging duplicate rollups', async () => {
      findResults = [
        {
          _id: 'older', appName: 'www', eventType: 'mountReadonly', incidentKey: 'boot:1', count: 2, firstSeen: new Date(2000), lastSeen: new Date(5000), severity: 3,
        },
        {
          _id: 'newer', appName: 'www', eventType: 'mountReadonly', incidentKey: 'boot:1', count: 5, firstSeen: new Date(1000), lastSeen: new Date(9000), severity: 3,
        },
      ];

      await service.prepareIncidentRollup();

      expect(upserts.map(({ query }) => query)).to.deep.equal([{ _id: 'newer' }]);
      expect(removed).to.deep.equal([{
        appName: 'www', eventType: 'mountReadonly', incidentKey: 'boot:1', _id: { $ne: 'newer' },
      }]);
      sinon.assert.callOrder(dbHelperStub.updateOneInDatabase, dbHelperStub.removeDocumentsFromCollection);
      expect(upserts).to.have.lengthOf(1);
      const merged = upserts[0].set;
      expect(merged.count, 'counts were not summed').to.equal(7);
      expect(merged.firstSeen).to.deep.equal(new Date(1000)); // earliest
      expect(merged.lastSeen).to.deep.equal(new Date(9000)); // latest
      expect(merged).to.not.have.property('_id');
      sinon.assert.calledOnce(createIndexStub);
    });

    it('only queries rows the partial index covers, and builds that index', async () => {
      findResults = [];

      await service.prepareIncidentRollup();

      expect(lastFindArgs.query).to.deep.equal({ incidentKey: { $exists: true } });
      const [spec, options] = createIndexStub.firstCall.args;
      expect(spec).to.deep.equal({ appName: 1, eventType: 1, incidentKey: 1 });
      expect(options.unique).to.equal(true);
      expect(options.partialFilterExpression).to.deep.equal({ incidentKey: { $exists: true } });
    });

    it('leaves a singleton rollup untouched and still builds the index', async () => {
      findResults = [{
        appName: 'www', eventType: 'mountReadonly', incidentKey: 'boot:1', count: 4, firstSeen: new Date(1000), lastSeen: new Date(2000),
      }];

      await service.prepareIncidentRollup();

      expect(removed).to.deep.equal([]);
      expect(upserts).to.deep.equal([]);
      sinon.assert.calledOnce(createIndexStub);
    });

    it('removes no duplicate when the merged rollup cannot be written', async () => {
      findResults = [
        { _id: 'a', appName: 'www', eventType: 'mountReadonly', incidentKey: 'boot:1', count: 2 },
        { _id: 'b', appName: 'www', eventType: 'mountReadonly', incidentKey: 'boot:1', count: 5 },
      ];
      dbHelperStub.updateOneInDatabase = sinon.stub().rejects(new Error('connection timed out'));

      await service.prepareIncidentRollup();

      expect(removed).to.deep.equal([]);
    });

    it('logs and does not throw when the merge fails, leaving it for the next boot', async () => {
      dbHelperStub.findInDatabase = sinon.stub().rejects(new Error('mongo mid-election'));

      await service.prepareIncidentRollup();

      sinon.assert.calledOnce(logStub.error);
      expect(logStub.error.firstCall.args[0]).to.include('mongo mid-election');
    });
  });

  describe('classifyVolumeFault', () => {
    // The single mapping both the boot sweep and the reconciler classify a mount
    // fault through. Each reason is pinned to its event and to the severity that
    // decides whether it is laid at the operator, so a reason cannot quietly
    // change class.
    const cases = [
      ['volume_file_missing', 'volume_missing', 1],
      ['volume_image_unrecognised', 'volume_image_unrecognised', 1],
      ['mount_failed: bad superblock', 'volume_image_unrecognised', 1],
      ['mount_point_not_a_directory', 'mount_vanished', 1],
      ['host_filesystem_readonly', 'volume_host_fault', 0],
      ['mount_point_unavailable: EACCES', 'volume_host_fault', 0],
      ['mount_table_unreadable', 'volume_host_fault', 0],
      ['candidate_path_unreadable', 'volume_host_fault', 0],
      ['record_unreadable', 'volume_host_fault', 0],
      ['loop_unavailable', 'volume_host_fault', 0],
      ['mount_host_refused: no free loop device', 'volume_host_fault', 0],
      ['volume_incomplete_install: bad superblock', 'volume_host_fault', 0],
      ['volume_check_failed', 'volume_host_fault', 0],
      ['volume_check_unfinished', 'volume_host_fault', 0],
      ['volume_damaged', 'volume_host_fault', 0],
      ['host_filesystem_absent', 'volume_host_fault', 0],
    ];

    cases.forEach(([reason, event, severity]) => {
      it(`maps ${reason} to ${event} (severity ${severity})`, () => {
        expect(service.classifyVolumeFault(reason)).to.equal(event);
        expect(service.EVENT_SEVERITY[event]).to.equal(severity);
      });
    });

    // A reason nobody has classified is the host's problem to prove, not the
    // operator's; it must not default to an operator-weighted event.
    it('defaults an unknown reason to mount_vanished', () => {
      expect(service.classifyVolumeFault('a_reason_added_later')).to.equal('mount_vanished');
    });

    // An image FluxOS deleted in a teardown a restart cut short is its own doing.
    it('records nothing for an image FluxOS deleted', () => {
      expect(service.classifyVolumeFault('volume_removed_by_fluxos')).to.equal(null);
    });

    it('records nothing for a volume FluxOS owes', () => {
      expect(service.classifyVolumeFault('volume_owed')).to.equal(null);
    });

    it('records nothing for a volume FluxOS is shrinking or checking', () => {
      expect(service.classifyVolumeFault('volume_reshaping')).to.equal(null);
      expect(service.classifyVolumeFault('volume_checking')).to.equal(null);
    });

    it('records nothing for a volume that waits to be judged, and a host fault for a look that did not end', () => {
      expect(service.classifyVolumeFault('volume_data_not_established')).to.equal(null);
      expect(service.classifyVolumeFault('volume_look_not_ended: target is busy')).to.equal('volume_host_fault');
    });

    it('weighs nothing against the operator when a volume\'s top folder could not be fixed', () => {
      expect(service.classifyVolumeFault('top_folder_not_fixed: Operation not supported')).to.equal('volume_host_fault');
    });

    // Every reason ensureAppVolumeMounted can return is named above, so the two
    // callers never meet one this does not classify. A new reason added to the
    // mounter without a mapping is caught here, not in production.
    it('names every mount fault reason the mounter can return', () => {
      const src = require('fs').readFileSync('ZelBack/src/services/utils/volumeService.js', 'utf8');
      const reasons = new Set();
      const re = /reason: (?:`([a-z_]+)|'([a-z_]+)')/g;
      let m = re.exec(src);
      while (m) {
        reasons.add(m[1] || m[2]);
        m = re.exec(src);
      }
      // The blocked reasons are forwarded via variables.
      ['record_unreadable', 'candidate_path_unreadable', 'mount_table_unreadable', 'volume_reshaping', 'volume_check_failed', 'volume_check_unfinished', 'volume_look_not_ended'].forEach((r) => reasons.add(r));
      const classified = {
        volume_file_missing: 1, volume_image_unrecognised: 1, mount_failed: 1, mount_point_not_a_directory: 1,
        host_filesystem_readonly: 1, mount_point_unavailable: 1, mount_table_unreadable: 1,
        candidate_path_unreadable: 1, record_unreadable: 1, loop_unavailable: 1, mount_host_refused: 1,
        volume_incomplete_install: 1, volume_removed_by_fluxos: 1, volume_owed: 1,
        volume_reshaping: 1, volume_check_failed: 1, volume_check_unfinished: 1, volume_checking: 1, volume_damaged: 1, host_filesystem_absent: 1,
        top_folder_not_fixed: 1, volume_data_not_established: 1, volume_look_not_ended: 1,
      };
      const unclassified = [...reasons].filter((r) => !(r in classified));
      expect(unclassified, `unclassified reasons: ${unclassified.join(', ')}`).to.deep.equal([]);
    });
  });
});
