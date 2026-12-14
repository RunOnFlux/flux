const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const resourceQueryService = require('../../ZelBack/src/services/appQuery/resourceQueryService');
const messageHelper = require('../../ZelBack/src/services/messageHelper');
const generalService = require('../../ZelBack/src/services/generalService');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const hwRequirements = require('../../ZelBack/src/services/appRequirements/hwRequirements');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const admissionControl = require('../../ZelBack/src/services/utils/admissionControl');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const appSwapPoolService = require('../../ZelBack/src/services/appLifecycle/appSwapPoolService');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

describe('resourceQueryService tests', () => {
  after(releaseMongo);

  before(requireMongo);

  afterEach(() => {
    sinon.restore();
  });

  describe('fluxUsage tests', () => {
    it('should return flux usage statistics', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      const installedApps = [
        { name: 'App1', version: 3 },
        { name: 'App2', version: 4 },
        { name: 'App3', version: 3 },
      ];

      sinon.stub(registryManager, 'getInstalledApps').resolves(installedApps);
      sinon.stub(appQueryService, 'listRunningApps').resolves({
        status: 'success',
        data: [
          { name: 'App1' },
          { name: 'App2' },
        ],
      });
      sinon.stub(hwRequirements, 'getNodeSpecs').resolves({
        cpuCores: 8,
        ram: 16000,
        ssdStorage: 500,
      });
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.fluxUsage(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data.totalApps).to.equal(3);
      expect(response.data.runningApps).to.equal(2);
      expect(response.data.stoppedApps).to.equal(1);
      expect(response.data.nodeSpecs.cpuCores).to.equal(8);
    });

    it('should work without response object', async () => {
      sinon.stub(registryManager, 'getInstalledApps').resolves([]);
      sinon.stub(appQueryService, 'listRunningApps').resolves({
        status: 'success',
        data: [],
      });
      sinon.stub(hwRequirements, 'getNodeSpecs').resolves({
        cpuCores: 8,
        ram: 16000,
        ssdStorage: 500,
      });
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      const result = await resourceQueryService.fluxUsage(null, null);

      expect(result.status).to.equal('success');
      expect(result.data.totalApps).to.equal(0);
    });

    it('should handle error gracefully', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(registryManager, 'getInstalledApps').rejects(new Error('Database error'));
      sinon.stub(messageHelper, 'createErrorMessage').returns({ status: 'error' });

      await resourceQueryService.fluxUsage(req, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('should handle missing running apps data', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(registryManager, 'getInstalledApps').resolves([{ name: 'App1' }]);
      sinon.stub(appQueryService, 'listRunningApps').resolves({
        status: 'error',
      });
      sinon.stub(hwRequirements, 'getNodeSpecs').resolves({
        cpuCores: 8,
        ram: 16000,
        ssdStorage: 500,
      });
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.fluxUsage(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data.runningApps).to.equal(0);
    });
  });

  // An enterprise app is stored with its components emptied - they are the
  // customer's decrypted configuration and do not belong in a local database -
  // so counting the stored row credits it with nothing at all. That total is
  // what the node subtracts from its capacity before accepting more work.
  describe('appsResources on an app whose components are not in the stored row', () => {
    const enterpriseRow = {
      name: 'EnterpriseApp',
      version: 8,
      enterprise: 'AAAAencryptedblobAAAA',
      hash: 'deadbeefcafe',
      compose: [],
    };

    const decrypted = {
      ...enterpriseRow,
      compose: [
        {
          name: 'api', cpu: 2, ram: 4000, hdd: 20,
        },
        {
          name: 'db', cpu: 1, ram: 2000, hdd: 10,
        },
      ],
    };

    let database;
    const collection = config.database.appslocal.collections.appsInformation;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      database = dbHelper.databaseConnection().db(config.database.appslocal.database);
      sinon.stub(generalService, 'nodeTier').resolves('stratus');

      try {
        await database.collection(collection).drop();
      } catch (err) { /* collection does not exist */ }
      await dbHelper.insertManyToDatabase(database, collection, [enterpriseRow]);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));
    });

    it('counts what the app really reserves, once its specification is read', async () => {
      sinon.stub(appQueryService, 'decryptEnterpriseApps')
        .resolves({ readable: [decrypted], unreadable: [], inPlace: [decrypted] });

      const result = await resourceQueryService.appsResources();

      expect(result.data.appsCpusLocked).to.equal(3);
      expect(result.data.appsRamLocked).to.equal(6000);
      // 30gb across the two components, plus the fixed overhead each one carries
      expect(result.data.appsHddLocked).to.equal(30 + 2 * (config.fluxapps.hddFileSystemMinimum + config.fluxapps.defaultSwap));
      expect(result.data.unreadable).to.deep.equal([]);
      expect(result.data.componentsLocked).to.equal(2);
    });

    // The whole point of reporting it: an app that contributes nothing because it
    // could not be read is indistinguishable from one that reserves nothing, and
    // the caller has to be able to tell those apart.
    it('names an app it could not read, rather than counting it as nothing', async () => {
      sinon.stub(appQueryService, 'decryptEnterpriseApps')
        .resolves({ readable: [], unreadable: [enterpriseRow], inPlace: [enterpriseRow] });

      const result = await resourceQueryService.appsResources();

      expect(result.data.unreadable).to.deep.equal(['EnterpriseApp']);
      expect(result.data.appsCpusLocked).to.equal(0);
      expect(result.data.componentsLocked).to.equal(0);
    });

    it('does not publish that list to a caller outside the node', async () => {
      sinon.stub(appQueryService, 'decryptEnterpriseApps')
        .resolves({ readable: [], unreadable: [enterpriseRow], inPlace: [enterpriseRow] });
      const res = { json: sinon.stub() };

      await resourceQueryService.appsResourcesApi({}, res);

      expect(Object.keys(res.json.firstCall.args[0].data).sort())
        .to.deep.equal(['appsCpusLocked', 'appsHddLocked', 'appsRamLocked']);
    });
  });

  describe('appsResources tests', () => {
    let db;
    let database;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      db = dbHelper.databaseConnection();
      database = db.db(config.database.appslocal.database);

      sinon.stub(generalService, 'nodeTier').resolves('stratus');
    });

    it('should calculate resources for version 3 non-tiered apps', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      const collection = config.database.appslocal.collections.appsInformation;
      const testApps = [
        {
          name: 'App1',
          version: 3,
          tiered: false,
          cpu: 2,
          ram: 4000,
          hdd: 50,
        },
        {
          name: 'App2',
          version: 3,
          tiered: false,
          cpu: 1,
          ram: 2000,
          hdd: 25,
        },
      ];

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, testApps);

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.appsResourcesApi(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data.appsCpusLocked).to.equal(3);
      expect(response.data.appsRamLocked).to.equal(6000);
      expect(response.data.appsHddLocked).to.be.greaterThan(75); // Base HDD + filesystem overhead
    });

    it('counts one component for each version 3 app, tiered or not', async () => {
      const collection = config.database.appslocal.collections.appsInformation;
      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, [
        {
          name: 'Plain', version: 3, tiered: false, cpu: 1, ram: 1000, hdd: 10,
        },
        {
          name: 'Tiered', version: 3, tiered: true, cpu: 1, ram: 1000, hdd: 10, cpustratus: 2, ramstratus: 2000, hddstratus: 20,
        },
      ]);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      const plainOnly = await resourceQueryService.appsResources({ excludeApp: 'Tiered' });
      const tieredOnly = await resourceQueryService.appsResources({ excludeApp: 'Plain' });

      expect(plainOnly.data.componentsLocked).to.equal(1);
      expect(tieredOnly.data.componentsLocked).to.equal(1);
    });

    it('reports, apart from the disk locked, what the swap pool holds beyond the swap the counted components paid for', async () => {
      const collection = config.database.appslocal.collections.appsInformation;
      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, [
        {
          name: 'Plain', version: 3, tiered: false, cpu: 1, ram: 1000, hdd: 10,
        },
      ]);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));
      const heldBeyondPaid = sinon.stub(appSwapPoolService, 'heldBeyondPaid').returns(3 * appSwapPoolService.GB);

      const usage = await resourceQueryService.appsResources();

      sinon.assert.calledOnceWithExactly(heldBeyondPaid, config.fluxapps.defaultSwap * appSwapPoolService.GB);
      expect(usage.data.swapPoolHddHeld).to.equal(3);
      expect(usage.data.appsHddLocked).to.equal(10 + config.fluxapps.hddFileSystemMinimum + config.fluxapps.defaultSwap);
    });

    // Swap the pool has to spare becomes the arriving app's, which its own footprint
    // already charges it for.
    it('counts the swap of the components arriving as paid for, in what the pool holds alone', async () => {
      const collection = config.database.appslocal.collections.appsInformation;
      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, [
        {
          name: 'Plain', version: 3, tiered: false, cpu: 1, ram: 1000, hdd: 10,
        },
      ]);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));
      const heldBeyondPaid = sinon.stub(appSwapPoolService, 'heldBeyondPaid').returns(0);

      const usage = await resourceQueryService.appsResources({ arrivingComponents: 2 });

      sinon.assert.calledOnceWithExactly(heldBeyondPaid, 3 * config.fluxapps.defaultSwap * appSwapPoolService.GB);
      expect(usage.data.componentsLocked).to.equal(1);
      expect(usage.data.appsHddLocked).to.equal(10 + config.fluxapps.hddFileSystemMinimum + config.fluxapps.defaultSwap);
    });

    describe('an app holding a reservation', () => {
      const collection = config.database.appslocal.collections.appsInformation;
      const rows = [
        {
          name: 'App1', version: 3, tiered: false, cpu: 2, ram: 4000, hdd: 50,
        },
        {
          name: 'App2', version: 3, tiered: false, cpu: 1, ram: 2000, hdd: 25,
        },
      ];
      const reserve = async (name, cpu, ram) => {
        operationRegistry.acquire(name, 'redeploy', 'test');
        await admissionControl.admit(name, async () => {}, async () => ({
          cpu, ram, hdd: 10, components: 3,
        }));
      };

      beforeEach(async () => {
        try {
          await database.collection(collection).drop();
        } catch (err) {
          // Collection doesn't exist
        }
        await dbHelper.insertManyToDatabase(database, collection, rows.map((row) => ({ ...row })));
      });

      afterEach(() => {
        admissionControl.clear();
        operationRegistry.clear();
      });

      // The reservation takes more cpu and components than the row, and less ram and
      // disk: until the operation writes the new row, the old one is still held.
      it('is counted once, at the larger of its reservation and its row', async () => {
        const perVolume = config.fluxapps.hddFileSystemMinimum + config.fluxapps.defaultSwap;
        await reserve('App1', 5, 100);

        const { data } = await resourceQueryService.appsResources();

        expect(data.appsCpusLocked).to.equal(5 + 1);
        expect(data.appsRamLocked).to.equal(4000 + 2000);
        expect(data.appsHddLocked).to.equal(50 + 25 + 2 * perVolume);
        expect(data.componentsLocked).to.equal(3 + 1);
      });

      it('is counted while it has no row', async () => {
        await reserve('App3', 4, 1000);

        const { data } = await resourceQueryService.appsResources();

        expect(data.appsCpusLocked).to.equal(7);
      });

      // Its row is written after the rows are read, and its operation ends before the
      // totals are added up.
      it('is counted when its install ends while the rows are being read', async () => {
        await reserve('App3', 4, 1000);
        const readRows = dbHelper.findInDatabase;
        sinon.stub(dbHelper, 'findInDatabase').callsFake(async (...args) => {
          const read = await readRows(...args);
          admissionControl.release('App3');
          return read;
        });

        const { data } = await resourceQueryService.appsResources();

        expect(data.appsCpusLocked).to.equal(7);
      });

      it('is left out, reservation and row, when it is the app asked to be left out', async () => {
        await reserve('App1', 5, 100);

        const { data } = await resourceQueryService.appsResources({ excludeApp: 'App1' });

        expect(data.appsCpusLocked).to.equal(1);
        expect(data.appsRamLocked).to.equal(2000);
      });
    });

    // A redeploy checks the new specification against the node without the old
    // one, whose row is still installed while its containers are replaced.
    it('leaves out the app it is asked to', async () => {
      const collection = config.database.appslocal.collections.appsInformation;
      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, [
        {
          name: 'App1', version: 3, tiered: false, cpu: 2, ram: 4000, hdd: 50,
        },
        {
          name: 'App2', version: 3, tiered: false, cpu: 1, ram: 2000, hdd: 25,
        },
      ]);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      const all = await resourceQueryService.appsResources();
      const withoutApp1 = await resourceQueryService.appsResources({ excludeApp: 'App1' });

      expect(all.data.appsCpusLocked).to.equal(3);
      expect(withoutApp1.data.appsCpusLocked).to.equal(1);
      expect(withoutApp1.data.appsRamLocked).to.equal(2000);
      expect(withoutApp1.data.appsHddLocked).to.be.lessThan(all.data.appsHddLocked - 49);
      const perVolume = config.fluxapps.hddFileSystemMinimum + config.fluxapps.defaultSwap;
      expect(withoutApp1.data.excludedHdd, 'the disk the app left out holds').to.equal(50 + perVolume);
      expect(all.data.excludedHdd, 'nothing was left out').to.equal(0);
    });

    it('should calculate resources for version 3 tiered apps', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      const collection = config.database.appslocal.collections.appsInformation;
      const testApps = [
        {
          name: 'App1',
          version: 3,
          tiered: true,
          cpu: 1,
          ram: 2000,
          hdd: 25,
          cpustratus: 4,
          ramstratus: 8000,
          hddstratus: 100,
        },
      ];

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, testApps);

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.appsResourcesApi(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data.appsCpusLocked).to.equal(4);
      expect(response.data.appsRamLocked).to.equal(8000);
      expect(response.data.appsHddLocked).to.be.greaterThan(100);
    });

    it('should calculate resources for version 4+ compose apps', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      const collection = config.database.appslocal.collections.appsInformation;
      const testApps = [
        {
          name: 'App1',
          version: 4,
          compose: [
            {
              name: 'Component1', cpu: 1, ram: 2000, hdd: 20,
            },
            {
              name: 'Component2', cpu: 2, ram: 4000, hdd: 30,
            },
          ],
        },
      ];

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, testApps);

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.appsResourcesApi(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data.appsCpusLocked).to.equal(3);
      expect(response.data.appsRamLocked).to.equal(6000);
      expect(response.data.appsHddLocked).to.be.greaterThan(50);
    });

    it('should calculate resources for tiered compose apps', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      const collection = config.database.appslocal.collections.appsInformation;
      const testApps = [
        {
          name: 'App1',
          version: 4,
          compose: [
            {
              name: 'Component1',
              tiered: true,
              cpu: 1,
              ram: 2000,
              hdd: 20,
              cpustratus: 2,
              ramstratus: 4000,
              hddstratus: 40,
            },
            {
              name: 'Component2',
              tiered: false,
              cpu: 1,
              ram: 2000,
              hdd: 20,
            },
          ],
        },
      ];

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, testApps);

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.appsResourcesApi(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data.appsCpusLocked).to.equal(3);
      expect(response.data.appsRamLocked).to.equal(6000);
      expect(response.data.appsHddLocked).to.be.greaterThan(60);
    });

    it('should work without response object', async () => {
      const collection = config.database.appslocal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      const result = await resourceQueryService.appsResources();

      expect(result.status).to.equal('success');
      expect(result.data.appsCpusLocked).to.equal(0);
      expect(result.data.appsRamLocked).to.equal(0);
    });

    it('should handle empty database gracefully', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      const collection = config.database.appslocal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.appsResourcesApi(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data.appsCpusLocked).to.equal(0);
    });

    it('should handle tier error gracefully', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      generalService.nodeTier.restore();
      sinon.stub(generalService, 'nodeTier').rejects(new Error('Tier error'));

      const collection = config.database.appslocal.collections.appsInformation;
      const testApps = [
        {
          name: 'App1',
          version: 3,
          tiered: true,
          cpu: 1,
          ram: 2000,
          hdd: 25,
        },
      ];

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, testApps);

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.appsResourcesApi(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      // Should use fallback values
      expect(response.data.appsCpusLocked).to.equal(1);
    });

    it('should handle database errors', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(dbHelper, 'databaseConnection').throws(new Error('Database connection error'));
      sinon.stub(messageHelper, 'createErrorMessage').returns({ status: 'error' });

      await resourceQueryService.appsResourcesApi(req, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('rejects with the read\'s own error for a caller inside the node', async () => {
      const failure = new Error('connection timed out');
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'findInDatabase').rejects(failure);

      const outcome = await resourceQueryService.appsResources().catch((err) => err);

      expect(outcome, 'a node that cannot count its apps answered totals').to.equal(failure);
    });

    it('should include filesystem overhead for each app/component', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      const collection = config.database.appslocal.collections.appsInformation;
      const testApps = [
        {
          name: 'App1',
          version: 4,
          compose: [
            {
              name: 'Component1', cpu: 1, ram: 2000, hdd: 10,
            },
            {
              name: 'Component2', cpu: 1, ram: 2000, hdd: 10,
            },
          ],
        },
      ];

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, testApps);

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.appsResourcesApi(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];

      // Base HDD (20) + 2 * (filesystem overhead + swap) = 20 + 2*7 = 34
      const expectedMinHdd = 20 + (2 * (config.fluxapps.hddFileSystemMinimum + config.fluxapps.defaultSwap));
      expect(response.data.appsHddLocked).to.equal(expectedMinHdd);
    });

    it('should handle missing cpu/ram/hdd values', async () => {
      const req = {};
      const res = {
        json: sinon.stub(),
      };

      const collection = config.database.appslocal.collections.appsInformation;
      const testApps = [
        {
          name: 'App1',
          version: 3,
          tiered: false,
          // Missing cpu, ram, hdd
        },
      ];

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, testApps);

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await resourceQueryService.appsResourcesApi(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data.appsCpusLocked).to.equal(0);
      expect(response.data.appsRamLocked).to.equal(0);
    });
  });
});
