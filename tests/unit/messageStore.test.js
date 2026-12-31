const { expect } = require('chai');
const { specHash } = require('./fixtures/specHash');
const sinon = require('sinon');
const apicache = require('apicache');
const { REGISTRY_CACHE_GROUP } = require('../../ZelBack/src/services/utils/registryCache');
const proxyquire = require('proxyquire').noCallThru();
const fluxService = require('../../ZelBack/src/services/fluxService');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const { MAX_ENTERPRISE_LENGTH, INSTALL_ERROR_MAX_LENGTH } = require('../../ZelBack/src/services/utils/appConstants');

describe('messageStore tests', () => {
  // The pending-message writer, on the same database stub as messageStore.
  const temporaryMessageRecordOn = (dbHelper, config, log) => proxyquire('../../ZelBack/src/services/appMessaging/temporaryMessageRecord', {
    config,
    '../dbHelper': dbHelper,
    '../../lib/log': log,
    '../utils/appConstants': { globalAppsTempMessages: 'appsTempMessages' },
  });
  let messageStore;
  let messageStoreStubs;
  let checkAndDecryptStub;
  let dbHelperStub;
  let serviceHelperStub;
  let messageVerifierStub;
  let logStub;
  let configStub;
  let unpaidAdmissionStub;

  beforeEach(() => {
    unpaidAdmissionStub = {
      admitUnpaid: sinon.stub().resolves({ fields: {} }),
      placeOf: sinon.stub().resolves({}),
    };

    // Stubs
    checkAndDecryptStub = sinon.stub().resolves({});
    dbHelperStub = {
      databaseConnection: sinon.stub(),
      findInDatabase: sinon.stub(),
      findOneInDatabase: sinon.stub(),
      insertOneToDatabase: sinon.stub(),
      updateOneInDatabase: sinon.stub(),
      replaceOneInDatabase: sinon.stub(),
      updateInDatabase: sinon.stub(),
      removeDocumentsFromCollection: sinon.stub(),
      findOneAndDeleteInDatabase: sinon.stub(),
      countInDatabase: sinon.stub(),
    };

    serviceHelperStub = {
      ensureNumber: sinon.stub().returnsArg(0),
    };

    messageVerifierStub = {
      checkAppMessageExistence: sinon.stub(),
      checkAppTemporaryMessageExistence: sinon.stub(),
    };

    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    };

    configStub = {
      database: {
        daemon: {
          database: 'daemondb',
        },
        appsglobal: {
          database: 'appsdb',
          collections: {
            appsLocations: 'appsLocations',
            appStateEvents: 'appStateEvents',
            appsInstallingBroadcasts: 'appsInstallingBroadcasts',
            appsInstallingErrorsBroadcasts: 'appsInstallingErrorsBroadcasts',
          },
        },
      },
      fluxapps: {
        maxAppsPerNode: 200,
      },
    };

    // Proxy require
    messageStoreStubs = {
      config: configStub,
      '../dbHelper': dbHelperStub,
      '../serviceHelper': serviceHelperStub,
      './messageVerifier': messageVerifierStub,
      './unpaidAdmission': unpaidAdmissionStub,
      './temporaryMessageRecord': temporaryMessageRecordOn(dbHelperStub, configStub, logStub),
      '../../lib/log': logStub,
      '../daemonService/daemonServiceMiscRpcs': {
        isDaemonSynced: sinon.stub().returns({ data: { height: 1000 } }),
      },
      '../appRequirements/appValidator': {
        verifyAppSpecifications: sinon.stub().resolves(),
      },
      '../appDatabase/registryManager': {
        // no node in these tests has moved
        currentAddressesOf: async (sayings) => sayings.map(({ ip }) => ip),
        checkApplicationRegistrationNameConflicts: sinon.stub().resolves(),
        getPreviousAppSpecifications: sinon.stub().resolves({ owner: 'owner1' }),
      },
      '../appLifecycle/advancedWorkflows': {
        validateApplicationUpdateCompatibility: sinon.stub().resolves(),
      },
      '../utils/enterpriseHelper': {
        checkAndDecryptAppSpecs: checkAndDecryptStub,
      },
      '../utils/appConstants': {
        globalAppsMessages: 'appsMessages',
        globalAppsTempMessages: 'appsTempMessages',
        globalAppsLocations: 'appsLocations',
        globalAppsInstallingLocations: 'appsInstallingLocations',
        globalAppsInstallingErrorsLocations: 'appsInstallingErrorsLocations',
        globalAppsInstallingErrorsBroadcasts: 'appsInstallingErrorsBroadcasts',
        globalAppStateEvents: 'appStateEvents',
        appsHashesCollection: 'appsHashes',
        GOSSIP_VALIDITY_MS: 5 * 60 * 1000,
        RUNNING_EXPIRY_MS: 125 * 60 * 1000,
        INSTALLING_EXPIRY_MS: 15 * 60 * 1000,
        INSTALLING_ERRORS_EXPIRY_MS: 24 * 60 * 60 * 1000,
        ABSENCE_GRACE_MS: 420 * 1000,
        EVICTED_EXPIRY_MS: 125 * 60 * 1000,
        INSTALL_ERROR_MAX_LENGTH,
      },
      '../utils/appSpecHelpers': {
        specificationFormatter: sinon.stub().returnsArg(0),
      },
    };
    messageStore = proxyquire('../../ZelBack/src/services/appMessaging/messageStore', messageStoreStubs);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('storeAppTemporaryMessage', () => {
    it('should return error for invalid message structure', async () => {
      const invalidMessage = { type: 'test' };

      const result = await messageStore.storeAppTemporaryMessage(invalidMessage);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('Invalid Flux App message');
    });

    it('should return false if message already exists in permanent storage', async () => {
      const message = {
        type: 'fluxappregister',
        version: 1,
        appSpecifications: { name: 'test' },
        hash: specHash('hash123'),
        timestamp: Date.now(),
        signature: 'sig123',
      };

      messageVerifierStub.checkAppMessageExistence.resolves({ hash: specHash('hash123') });
      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);

      const result = await messageStore.storeAppTemporaryMessage(message);

      expect(result).to.be.false;
      expect(dbHelperStub.insertOneToDatabase.called).to.be.false;
    });

    it('should return false if message already exists in temporary storage', async () => {
      const message = {
        type: 'fluxappregister',
        version: 1,
        appSpecifications: { name: 'test' },
        hash: specHash('hash123'),
        timestamp: Date.now(),
        signature: 'sig123',
      };

      messageVerifierStub.checkAppMessageExistence.resolves(null);
      messageVerifierStub.checkAppTemporaryMessageExistence.resolves({ hash: specHash('hash123') });
      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);

      const result = await messageStore.storeAppTemporaryMessage(message);

      expect(result).to.be.false;
      expect(dbHelperStub.insertOneToDatabase.called).to.be.false;
    });

    it('should store new temporary message and return true', async () => {
      const message = {
        type: 'fluxappregister',
        version: 1,
        appSpecifications: { name: 'test' },
        hash: specHash('hash123'),
        timestamp: Date.now(),
        signature: 'sig123',
      };

      messageVerifierStub.checkAppMessageExistence.resolves(null);
      messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);
      dbHelperStub.insertOneToDatabase.resolves({ acknowledged: true });

      const result = await messageStore.storeAppTemporaryMessage(message, { furtherVerification: false });

      expect(result).to.be.true;
      expect(dbHelperStub.insertOneToDatabase.calledOnce).to.be.true;
    });

    describe('how long a temp message is kept', () => {
      const HOUR = 60 * 60 * 1000;
      const fixture = (timestamp) => ({
        type: 'fluxappregister', version: 1, appSpecifications: { name: 'test' }, hash: specHash('hash123'), timestamp, signature: 'sig123',
      });
      const storedExpiry = () => dbHelperStub.insertOneToDatabase.firstCall.args[2].expireAt.getTime();

      beforeEach(() => {
        messageVerifierStub.checkAppMessageExistence.resolves(null);
        messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
        dbHelperStub.findOneInDatabase.resolves(null);
        dbHelperStub.insertOneToDatabase.resolves({ acknowledged: true });
      });

      it('ends an hour after it was signed, however late it reached this node', async () => {
        const signed = Date.now() - 50 * 60 * 1000;
        await messageStore.storeAppTemporaryMessage(fixture(signed), { furtherVerification: false });
        expect(storedExpiry()).to.equal(signed + HOUR);
      });

      it('stores nothing past that hour', async () => {
        const result = await messageStore.storeAppTemporaryMessage(fixture(Date.now() - HOUR - 1000), { furtherVerification: false });
        expect(result).to.equal(false);
        expect(dbHelperStub.insertOneToDatabase.called).to.equal(false);
      });

      it('ends no later than a message signed now, when dated ahead of this node', async () => {
        const before = Date.now();
        await messageStore.storeAppTemporaryMessage(fixture(before + 24 * HOUR), { furtherVerification: false });
        expect(storedExpiry()).to.be.at.most(Date.now() + HOUR);
      });

      it('keeps a paid message for its promotion, whatever its age', async () => {
        dbHelperStub.findOneInDatabase.resolves({ height: 5, value: 1 });
        const before = Date.now();
        await messageStore.storeAppTemporaryMessage(fixture(before - 5 * HOUR), { furtherVerification: false });
        expect(storedExpiry()).to.be.at.least(before + HOUR);
      });

      it('answers false for a copy another check stored first', async () => {
        dbHelperStub.insertOneToDatabase.resolves(undefined);
        const result = await messageStore.storeAppTemporaryMessage(fixture(Date.now()), { furtherVerification: false });
        expect(result).to.equal(false);
      });
    });

    describe('the arcaneSender of a stored temp message', () => {
      const stored = async (fields) => {
        await messageStore.storeAppTemporaryMessage({
          type: 'fluxappregister', version: 1, appSpecifications: { name: 'test' }, hash: specHash('hash123'), timestamp: Date.now(), signature: 'sig123', ...fields,
        }, { furtherVerification: false });
        return dbHelperStub.insertOneToDatabase.firstCall.args[2];
      };

      beforeEach(() => {
        messageVerifierStub.checkAppMessageExistence.resolves(null);
        messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
        dbHelperStub.findOneInDatabase.resolves(null);
        dbHelperStub.insertOneToDatabase.resolves({ acknowledged: true });
      });

      [true, false, null, undefined].forEach((arcaneSender) => {
        it(`is not in the record where the message carries ${arcaneSender}`, async () => {
          expect(await stored({ arcaneSender })).to.not.have.property('arcaneSender');
        });
      });
    });

    it('should handle database errors gracefully', async () => {
      const message = {
        type: 'fluxappregister',
        version: 1,
        appSpecifications: { name: 'test' },
        hash: specHash('hash123'),
        timestamp: Date.now(),
        signature: 'sig123',
      };
      const error = new Error('Database error');

      messageVerifierStub.checkAppMessageExistence.resolves(null);
      messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);
      dbHelperStub.insertOneToDatabase.rejects(error);

      try {
        await messageStore.storeAppTemporaryMessage(message, { furtherVerification: false });
        expect.fail('Should have thrown error');
      } catch (err) {
        expect(err).to.equal(error);
        expect(logStub.error.calledWith(error)).to.be.true;
      }
    });

    describe('unpaid admission', () => {
      const pending = {
        type: 'fluxappregister',
        version: 1,
        appSpecifications: { name: 'test' },
        hash: specHash('hash123'),
        timestamp: Date.now(),
        signature: 'sig123',
      };

      beforeEach(() => {
        messageVerifierStub.checkAppMessageExistence.resolves(null);
        messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
        messageVerifierStub.verifyAppHash = sinon.stub().resolves();
        messageVerifierStub.verifyAppMessageSignature = sinon.stub().resolves();
        messageVerifierStub.checkAndRequestApp = sinon.stub().resolves(true);
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
        dbHelperStub.insertOneToDatabase.resolves({ acknowledged: true });
      });

      describe('on an Arcane node', () => {
        const event = () => fluxEventBusPublished.find(([name]) => name === 'appmessage:admission')?.[1];
        let fluxEventBusPublished;

        beforeEach(() => {
          const before = process.env.FLUXOS_PATH;
          process.env.FLUXOS_PATH = '/flux';
          fluxEventBusPublished = [];
          messageStore = proxyquire('../../ZelBack/src/services/appMessaging/messageStore', {
            ...messageStoreStubs,
            '../utils/fluxEventBus': { publish: (...args) => fluxEventBusPublished.push(args), isMessageWithheld: () => false },
          });
          if (before === undefined) delete process.env.FLUXOS_PATH;
          else process.env.FLUXOS_PATH = before;
        });

        it('refuses an unpaid message that did not arrive over an authenticated link, and says why', async () => {
          dbHelperStub.findOneInDatabase.resolves(null);
          const onRefusal = sinon.stub();

          const result = await messageStore.storeAppTemporaryMessage({ ...pending, clientTag: 'c'.repeat(64) }, { onRefusal });

          expect(result).to.equal(false);
          sinon.assert.notCalled(unpaidAdmissionStub.admitUnpaid);
          sinon.assert.notCalled(dbHelperStub.insertOneToDatabase);
          sinon.assert.calledOnceWithExactly(onRefusal, 'it did not arrive over an authenticated Arcane link');
          expect(event()).to.include({ hash: specHash('hash123'), taken: false, reason: 'it did not arrive over an authenticated Arcane link' });
        });

        it('refuses an untagged unpaid message that did not arrive over an authenticated link', async () => {
          dbHelperStub.findOneInDatabase.resolves(null);

          const result = await messageStore.storeAppTemporaryMessage(pending);

          expect(result).to.equal(false);
          sinon.assert.notCalled(unpaidAdmissionStub.admitUnpaid);
        });

        it('admits an unpaid message that arrived over an authenticated link', async () => {
          dbHelperStub.findOneInDatabase.resolves(null);

          const result = await messageStore.storeAppTemporaryMessage(pending, { authenticated: true });

          expect(result).to.equal(true);
          sinon.assert.calledOnce(unpaidAdmissionStub.admitUnpaid);
          expect(event()).to.include({ taken: true });
        });

        it('takes a paid message from any link', async () => {
          dbHelperStub.findOneInDatabase.resolves({ height: 900, txid: 't', value: 1 });

          await messageStore.storeAppTemporaryMessage(pending);

          sinon.assert.notCalled(unpaidAdmissionStub.admitUnpaid);
          sinon.assert.calledOnce(dbHelperStub.insertOneToDatabase);
        });
      });

      it('takes no message withheld from this node, and says why', async () => {
        dbHelperStub.findOneInDatabase.resolves({ height: 900, txid: 't', value: 1 });
        sinon.stub(fluxEventBus, 'isMessageWithheld').callsFake((hash) => hash === pending.hash);
        const onRefusal = sinon.stub();

        const result = await messageStore.storeAppTemporaryMessage(pending, { onRefusal });

        expect(result).to.equal(false);
        sinon.assert.notCalled(dbHelperStub.insertOneToDatabase);
        sinon.assert.calledOnceWithExactly(onRefusal, 'it is withheld from this node');
      });

      it('takes an unpaid message from any link on a node that is not Arcane', async () => {
        dbHelperStub.findOneInDatabase.resolves(null);

        const result = await messageStore.storeAppTemporaryMessage(pending);

        expect(result).to.equal(true);
        sinon.assert.calledOnce(unpaidAdmissionStub.admitUnpaid);
      });

      it('asks about an unpaid message with the frame it arrived in, before verifying it', async () => {
        dbHelperStub.findOneInDatabase.resolves(null);
        const frame = { version: 1, pubKey: '04aa', data: pending };

        await messageStore.storeAppTemporaryMessage(pending, { frame });

        sinon.assert.calledOnceWithExactly(unpaidAdmissionStub.admitUnpaid, pending, { frame, daemonHeight: 1000 });
        expect(unpaidAdmissionStub.admitUnpaid.calledBefore(messageVerifierStub.verifyAppHash)).to.equal(true);
      });

      it('admits a message held with its admission no second time, and stores what it was admitted with', async () => {
        dbHelperStub.findOneInDatabase.resolves(null);
        const fields = {
          clientTag: 'a'.repeat(64), clientTagHeight: 3081600, origin: { version: 1, timestamp: 1, pubKey: '04aa', signature: 'sig' }, originKey: '04aa',
        };
        const release = sinon.stub();
        unpaidAdmissionStub.placeOf.resolves({ release });
        unpaidAdmissionStub.admitUnpaid.resolves({ refused: 'its admitting operator already has 5 unpaid app messages pending' });

        const result = await messageStore.storeAppTemporaryMessage(pending, { admitted: fields });

        expect(result).to.equal(true);
        sinon.assert.notCalled(unpaidAdmissionStub.admitUnpaid);
        sinon.assert.calledOnceWithExactly(unpaidAdmissionStub.placeOf, pending.hash, fields);
        sinon.assert.calledOnce(release);
      });

      it('neither stores, relays nor verifies a message it refuses', async () => {
        dbHelperStub.findOneInDatabase.resolves(null);
        unpaidAdmissionStub.admitUnpaid.resolves({ refused: 'its client already has 10 unpaid app messages pending' });

        const result = await messageStore.storeAppTemporaryMessage(pending);

        expect(result).to.equal(false);
        sinon.assert.notCalled(dbHelperStub.insertOneToDatabase);
        sinon.assert.notCalled(messageVerifierStub.verifyAppHash);
      });

      it('stores the tag and origin beside the message it takes', async () => {
        dbHelperStub.findOneInDatabase.resolves(null);
        const fields = {
          clientTag: 'a'.repeat(64), clientTagHeight: 3081600, origin: { version: 1, timestamp: 1, pubKey: '04aa', signature: 'sig' }, originKey: '04aa',
        };
        unpaidAdmissionStub.admitUnpaid.resolves({ fields });

        const result = await messageStore.storeAppTemporaryMessage(pending);

        expect(result).to.equal(true);
        expect(dbHelperStub.insertOneToDatabase.firstCall.args[2]).to.include(fields);
      });

      it('gives the message\'s place in its allowances back once it is written', async () => {
        dbHelperStub.findOneInDatabase.resolves(null);
        const release = sinon.stub();
        unpaidAdmissionStub.admitUnpaid.resolves({ fields: {}, release });

        await messageStore.storeAppTemporaryMessage(pending);

        sinon.assert.calledOnce(release);
        sinon.assert.callOrder(dbHelperStub.insertOneToDatabase, release);
      });

      it('gives the place back when the message fails its verification', async () => {
        dbHelperStub.findOneInDatabase.resolves(null);
        const release = sinon.stub();
        unpaidAdmissionStub.admitUnpaid.resolves({ fields: {}, release });
        messageVerifierStub.verifyAppHash.rejects(new Error('hash mismatch'));

        await messageStore.storeAppTemporaryMessage(pending).then(
          () => expect.fail('should have failed'),
          (error) => expect(error.message).to.equal('hash mismatch'),
        );

        sinon.assert.calledOnce(release);
        sinon.assert.notCalled(dbHelperStub.insertOneToDatabase);
      });

      it('holds the place while a proposal waits for its commit, and gives it back when none comes', async () => {
        dbHelperStub.findOneInDatabase.resolves(null);
        const release = sinon.stub();
        unpaidAdmissionStub.admitUnpaid.resolves({ fields: {}, release });
        let answer;
        const beforeWrite = () => new Promise((resolve) => { answer = resolve; });

        const stored = messageStore.storeAppTemporaryMessage(pending, { beforeWrite });
        await new Promise((resolve) => { setImmediate(resolve); });
        expect(answer).to.be.a('function');
        sinon.assert.notCalled(release);
        answer(false);

        expect(await stored).to.equal(false);
        sinon.assert.calledOnce(release);
        sinon.assert.notCalled(dbHelperStub.insertOneToDatabase);
      });

      it('queues an update that arrives before its registration with its origin, for the replay to verify', async () => {
        dbHelperStub.findOneInDatabase.resolves(null);
        const update = { ...pending, type: 'fluxappupdate' };
        const origin = {
          version: 1, timestamp: 1, pubKey: '04aa', signature: 'sig',
        };
        const release = sinon.stub();
        const queueRelease = sinon.stub();
        const keep = sinon.stub().returns(queueRelease);
        unpaidAdmissionStub.admitUnpaid.resolves({ fields: { clientTag: 'a'.repeat(64), origin }, release, keep });
        const queue = sinon.stub(globalState, 'queuePendingUpdate');
        messageStore = proxyquire('../../ZelBack/src/services/appMessaging/messageStore', {
          config: configStub,
          '../dbHelper': dbHelperStub,
          '../serviceHelper': serviceHelperStub,
          './messageVerifier': messageVerifierStub,
          './unpaidAdmission': unpaidAdmissionStub,
          './temporaryMessageRecord': temporaryMessageRecordOn(dbHelperStub, configStub, logStub),
          '../../lib/log': logStub,
          '../daemonService/daemonServiceMiscRpcs': {
            isDaemonSynced: sinon.stub().returns({ data: { height: 1000 } }),
          },
          '../appDatabase/registryManager': {
            getPreviousAppSpecifications: sinon.stub().resolves(null),
          },
          '../utils/appConstants': {
            globalAppsMessages: 'appsMessages',
            globalAppsTempMessages: 'appsTempMessages',
            appsHashesCollection: 'appsHashes',
          },
          '../utils/appSpecHelpers': {
            specificationFormatter: sinon.stub().returnsArg(0),
          },
        });

        const result = await messageStore.storeAppTemporaryMessage(update);

        expect(result).to.equal(false);
        // it waits holding its place in its sender's allowance, which the queue gives back
        sinon.assert.calledOnceWithExactly(queue, 'test', { ...update, origin }, 1000, queueRelease);
        sinon.assert.calledOnce(keep);
        sinon.assert.notCalled(queueRelease);
        sinon.assert.notCalled(dbHelperStub.insertOneToDatabase);
        sinon.assert.calledOnce(release);
      });

      it('takes a paid message without asking', async () => {
        dbHelperStub.findOneInDatabase.resolves({
          message: false, height: 990, txid: 'tx1', value: 1,
        });

        await messageStore.storeAppTemporaryMessage(pending);

        sinon.assert.notCalled(unpaidAdmissionStub.admitUnpaid);
        sinon.assert.calledOnce(dbHelperStub.insertOneToDatabase);
      });
    });

    describe('enterprise registration', () => {
      const enterpriseMessage = (change) => ({
        type: 'fluxappregister',
        version: 1,
        appSpecifications: {
          name: 'entapp', version: 8, owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC', enterprise: 'blob', ...change,
        },
        hash: specHash('hash123'),
        timestamp: Date.now(),
        signature: 'sig123',
      });

      beforeEach(() => {
        sinon.stub(fluxService, 'isSystemSecure').resolves(true);
        messageVerifierStub.checkAppMessageExistence.resolves(null);
        messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
        dbHelperStub.findOneInDatabase.resolves(null);
      });

      [
        ['an invalid app name', { name: 'ent_app' }],
        ['an invalid owner', { owner: 'my-owner' }],
      ].forEach(([description, change]) => {
        it(`should refuse a message with ${description} without decrypting it`, async () => {
          await messageStore.storeAppTemporaryMessage(enterpriseMessage(change)).then(
            () => expect.fail('should have refused'),
            (error) => expect(error.message).to.equal('Invalid app name or owner'),
          );
          sinon.assert.notCalled(checkAndDecryptStub);
          sinon.assert.notCalled(dbHelperStub.insertOneToDatabase);
        });
      });

      it('should refuse an enterprise string over the limit, on a node that cannot decrypt it', async () => {
        fluxService.isSystemSecure.resolves(false);

        await messageStore.storeAppTemporaryMessage(enterpriseMessage({ enterprise: 'A'.repeat(MAX_ENTERPRISE_LENGTH + 1) })).then(
          () => expect.fail('should have refused'),
          (error) => expect(error.message).to.include('Enterprise specification is too long'),
        );
        sinon.assert.notCalled(dbHelperStub.insertOneToDatabase);
      });

      it('should store an enterprise string of exactly the limit on a node that cannot decrypt it', async () => {
        fluxService.isSystemSecure.resolves(false);
        messageVerifierStub.verifyAppHash = sinon.stub().resolves(true);
        messageVerifierStub.verifyAppMessageSignature = sinon.stub().resolves(true);
        dbHelperStub.insertOneToDatabase.resolves({ acknowledged: true });

        await messageStore.storeAppTemporaryMessage(enterpriseMessage({ enterprise: 'A'.repeat(MAX_ENTERPRISE_LENGTH) }));
        sinon.assert.calledOnce(dbHelperStub.insertOneToDatabase);
      });

      it('should decrypt a message with a valid app name and owner', async () => {
        // The stubs end the message after the decrypt; only reaching it matters here.
        await messageStore.storeAppTemporaryMessage(enterpriseMessage({})).catch(() => {});
        sinon.assert.calledOnce(checkAndDecryptStub);
      });

      [
        ['compose', { compose: [{ name: 'web', repotag: 'nginx:latest' }] }],
        ['contacts', { contacts: ['owner@example.com'] }],
      ].forEach(([field, change]) => {
        [true, false].forEach((secure) => {
          it(`should refuse an enterprise message carrying ${field} in plain on a node that ${secure ? 'can' : 'cannot'} decrypt`, async () => {
            fluxService.isSystemSecure.resolves(secure);
            await messageStore.storeAppTemporaryMessage(enterpriseMessage(change)).then(
              () => expect.fail('should have refused'),
              (error) => expect(error.message).to.equal('An enterprise app carries its compose and contacts encrypted in enterprise, and nothing in plain'),
            );
            sinon.assert.notCalled(checkAndDecryptStub);
            sinon.assert.notCalled(dbHelperStub.insertOneToDatabase);
          });
        });
      });

      it('should decrypt an enterprise message whose compose and contacts are empty', async () => {
        await messageStore.storeAppTemporaryMessage(enterpriseMessage({ compose: [], contacts: [] })).catch(() => {});
        sinon.assert.calledOnce(checkAndDecryptStub);
      });
    });

    it('should not enforce version upgrade policy (enforced at API layer)', async () => {
      const message = {
        type: 'fluxappupdate',
        version: 1,
        appSpecifications: { name: 'test', version: 6 },
        hash: specHash('hash123'),
        timestamp: Date.now(),
        signature: 'sig123',
      };

      messageVerifierStub.checkAppMessageExistence.resolves(null);
      messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
      messageVerifierStub.verifyAppHash = sinon.stub().resolves();
      messageVerifierStub.verifyAppMessageUpdateSignature = sinon.stub().resolves();
      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);
      dbHelperStub.insertOneToDatabase.resolves({ acknowledged: true });

      messageStore = proxyquire('../../ZelBack/src/services/appMessaging/messageStore', {
        config: configStub,
        '../dbHelper': dbHelperStub,
        '../serviceHelper': serviceHelperStub,
        './messageVerifier': messageVerifierStub,
        './unpaidAdmission': unpaidAdmissionStub,
        './temporaryMessageRecord': temporaryMessageRecordOn(dbHelperStub, configStub, logStub),
        '../../lib/log': logStub,
        '../daemonService/daemonServiceMiscRpcs': {
          isDaemonSynced: sinon.stub().returns({ data: { height: 1000 } }),
        },
        '../appRequirements/appValidator': {
          verifyAppSpecifications: sinon.stub().resolves(),
        },
        '../appDatabase/registryManager': {
          // no node in these tests has moved
          currentAddressesOf: async (sayings) => sayings.map(({ ip }) => ip),
          checkApplicationRegistrationNameConflicts: sinon.stub().resolves(),
          getPreviousAppSpecifications: sinon.stub().resolves({ owner: 'owner1', version: 5 }),
        },
        '../appLifecycle/advancedWorkflows': {
          validateApplicationUpdateCompatibility: sinon.stub().resolves(),
        },
        '../utils/enterpriseHelper': {
          checkAndDecryptAppSpecs: sinon.stub().resolves({}),
        },
        '../utils/appConstants': {
          globalAppsMessages: 'appsMessages',
          globalAppsTempMessages: 'appsTempMessages',
          globalAppsLocations: 'appsLocations',
          globalAppsInstallingLocations: 'appsInstallingLocations',
          globalAppsInstallingErrorsLocations: 'appsInstallingErrorsLocations',
          appsHashesCollection: 'appsHashes',
        },
        '../utils/appSpecHelpers': {
          specificationFormatter: sinon.stub().returnsArg(0),
        },
      });

      dbHelperStub.insertOneToDatabase.resolves({ acknowledged: true });
      // v5→v6 update should be accepted — version policy is enforced at API layer, not here
      const result = await messageStore.storeAppTemporaryMessage(message);

      expect(result).to.be.true;
      expect(dbHelperStub.insertOneToDatabase.calledOnce).to.be.true;
    });

    [
      ['a live update builds on the newest message', null, undefined],
      ['a message fetched from peers is checked against what was below its block', { message: false, height: 3003381, txid: 'tx1', value: 1 }, 3003381],
    ].forEach(([label, hashRecord, expectedHeight]) => {
      it(`should pick the previous spec by block, not by timestamp: ${label}`, async () => {
        const message = {
          type: 'fluxappupdate',
          version: 1,
          appSpecifications: { name: 'test', version: 6 },
          hash: specHash('hash123'),
          timestamp: Date.now(),
          signature: 'sig123',
        };
        messageVerifierStub.checkAppMessageExistence.resolves(null);
        messageVerifierStub.checkAppTemporaryMessageExistence.resolves(null);
        messageVerifierStub.verifyAppHash = sinon.stub().resolves();
        messageVerifierStub.verifyAppMessageUpdateSignature = sinon.stub().resolves();
        messageVerifierStub.checkAndRequestApp = sinon.stub().resolves(true);
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
        dbHelperStub.findOneInDatabase.resolves(hashRecord);
        dbHelperStub.insertOneToDatabase.resolves({ acknowledged: true });
        const getPrevious = sinon.stub().resolves({ owner: 'owner1', version: 6 });

        messageStore = proxyquire('../../ZelBack/src/services/appMessaging/messageStore', {
          config: configStub,
          '../dbHelper': dbHelperStub,
          '../serviceHelper': serviceHelperStub,
          './messageVerifier': messageVerifierStub,
          './unpaidAdmission': unpaidAdmissionStub,
          './temporaryMessageRecord': temporaryMessageRecordOn(dbHelperStub, configStub, logStub),
          '../../lib/log': logStub,
          '../daemonService/daemonServiceMiscRpcs': {
            isDaemonSynced: sinon.stub().returns({ data: { height: 3008000 } }),
          },
          '../appRequirements/appValidator': {
            verifyAppSpecifications: sinon.stub().resolves(),
          },
          '../appDatabase/registryManager': {
            // no node in these tests has moved
            currentAddressesOf: async (sayings) => sayings.map(({ ip }) => ip),
            checkApplicationRegistrationNameConflicts: sinon.stub().resolves(),
            getPreviousAppSpecifications: getPrevious,
          },
          '../appLifecycle/advancedWorkflows': {
            validateApplicationUpdateCompatibility: sinon.stub().resolves(),
          },
          '../utils/enterpriseHelper': {
            checkAndDecryptAppSpecs: sinon.stub().resolves({}),
          },
          '../utils/appConstants': {
            globalAppsMessages: 'appsMessages',
            globalAppsTempMessages: 'appsTempMessages',
            globalAppsLocations: 'appsLocations',
            globalAppsInstallingLocations: 'appsInstallingLocations',
            globalAppsInstallingErrorsLocations: 'appsInstallingErrorsLocations',
            appsHashesCollection: 'appsHashes',
          },
          '../utils/appSpecHelpers': {
            specificationFormatter: sinon.stub().returnsArg(0),
          },
        });

        await messageStore.storeAppTemporaryMessage(message);

        sinon.assert.calledOnce(getPrevious);
        expect(getPrevious.firstCall.args[1]).to.equal(expectedHeight);
        expect(getPrevious.firstCall.args[2]).to.equal(expectedHeight === undefined ? undefined : message.timestamp);
      });
    });
  });

  describe('storeAppPermanentMessage', () => {
    it('should throw error for invalid message structure', async () => {
      const invalidMessage = { type: 'test' };

      try {
        await messageStore.storeAppPermanentMessage(invalidMessage);
        expect.fail('Should have thrown error');
      } catch (error) {
        expect(error.message).to.include('Invalid Flux App message');
      }
    });

    it('should store valid permanent message', async () => {
      const message = {
        type: 'fluxappregister',
        version: 1,
        appSpecifications: { name: 'test' },
        hash: specHash('hash123'),
        timestamp: Date.now(),
        signature: 'sig123',
        txid: 'txid123',
        height: 1000,
        valueSat: 10000,
      };

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.insertOneToDatabase.resolves({ acknowledged: true });

      const clear = sinon.stub(apicache, 'clear');

      const result = await messageStore.storeAppPermanentMessage(message);

      expect(result).to.be.true;
      expect(dbHelperStub.insertOneToDatabase.calledOnce).to.be.true;
      sinon.assert.calledOnceWithExactly(clear, REGISTRY_CACHE_GROUP);
    });
  });

  describe('storeAppRunningMessage', () => {
    it('should return error for invalid message structure', async () => {
      const invalidMessage = { type: 'fluxapprunning' };

      const result = await messageStore.storeAppRunningMessage(invalidMessage);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('Invalid Flux App Running message');
    });

    it('should return error for unsupported version', async () => {
      const message = {
        type: 'fluxapprunning',
        version: 99,
        broadcastedAt: Date.now(),
        ip: '192.168.1.1',
      };

      const result = await messageStore.storeAppRunningMessage(message);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('Invalid Flux App Running message');
    });

    it('should return false for expired message', async () => {
      const message = {
        type: 'fluxapprunning',
        version: 2,
        apps: [{ name: 'testapp', hash: specHash('hash123'), runningSince: '2026-11-01T00:00:00.000Z' }],
        broadcastedAt: Date.now() - (200 * 60 * 1000), // 200 minutes ago
        ip: '192.168.1.1',
        osUptime: 1000,
        staticIp: true,
      };

      const result = await messageStore.storeAppRunningMessage(message);

      expect(result).to.deep.equal({
        stored: false, rebroadcast: false, written: [], cleared: false,
      });
      expect(logStub.warn.called).to.be.true;
    });

    it('refuses a version 1 running message, storing nothing', async () => {
      const message = {
        type: 'fluxapprunning',
        version: 1,
        name: 'testapp',
        hash: specHash('hash123'),
        broadcastedAt: Date.now(),
        ip: '192.168.1.1',
      };

      const result = await messageStore.storeAppRunningMessage(message);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('Invalid Flux App Running message');
      sinon.assert.notCalled(dbHelperStub.updateOneInDatabase);
    });

    it('should store valid version 2 running message with multiple apps', async () => {
      const message = {
        type: 'fluxapprunning',
        version: 2,
        apps: [
          { name: 'app1', hash: specHash('hash1'), runningSince: '2026-11-01T00:00:00.000Z' },
          { name: 'app2', hash: specHash('hash2'), runningSince: '2026-11-01T00:00:00.000Z' },
        ],
        broadcastedAt: Date.now(),
        ip: '192.168.1.1',
        osUptime: 1000,
        staticIp: true,
      };

      const bulkWrite = sinon.stub().resolves();
      const mockDb = { db: sinon.stub().returns({ collection: sinon.stub().returns({ bulkWrite }) }) };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.updateOneInDatabase.resolves({ modifiedCount: 0, upsertedCount: 1 });
      dbHelperStub.removeDocumentsFromCollection.resolves();

      const result = await messageStore.storeAppRunningMessage(message);

      expect(result).to.deep.equal({
        stored: true, rebroadcast: true, written: message.apps, cleared: false,
      });
      expect(dbHelperStub.updateOneInDatabase.callCount).to.equal(2);
      // Should clean up installing records for each app (location + broadcast per app)
      expect(dbHelperStub.removeDocumentsFromCollection.callCount).to.equal(4);
      // the node's rows for apps it no longer names, reported no later than this message
      sinon.assert.calledOnceWithExactly(bulkWrite, [{
        deleteMany: { filter: { ip: '192.168.1.1', name: { $nin: ['app1', 'app2'] }, broadcastedAt: { $lte: new Date(message.broadcastedAt) } } },
      }], { ordered: false });
    });

    it('should handle version 2 message with empty apps array', async () => {
      const message = {
        type: 'fluxapprunning',
        version: 2,
        apps: [],
        broadcastedAt: Date.now(),
        ip: '192.168.1.1',
        osUptime: 1000,
        staticIp: true,
      };

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findInDatabase.resolves([{ name: 'app1' }]);
      dbHelperStub.removeDocumentsFromCollection.resolves();

      const result = await messageStore.storeAppRunningMessage(message);

      expect(result).to.deep.equal({
        stored: true, rebroadcast: true, written: [], cleared: true,
      });
      // Called three times: locations, installing locations, installing broadcasts
      expect(dbHelperStub.removeDocumentsFromCollection.callCount).to.equal(3);
    });
  });

  describe('storeAppInstallingMessage', () => {
    it('should return error for invalid message structure', async () => {
      const invalidMessage = { type: 'fluxappinstalling' };

      const result = await messageStore.storeAppInstallingMessage(invalidMessage);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('Invalid Flux App Installing message');
    });

    it('should return error for unsupported version', async () => {
      const message = {
        type: 'fluxappinstalling',
        version: 3,
        name: 'testapp',
        broadcastedAt: Date.now(),
        ip: '192.168.1.1',
      };

      const result = await messageStore.storeAppInstallingMessage(message);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('version 3 not supported');
    });

    it('should store valid installing message', async () => {
      const message = {
        type: 'fluxappinstalling',
        version: 1,
        name: 'testapp',
        broadcastedAt: Date.now(),
        ip: '192.168.1.1',
      };

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);
      dbHelperStub.updateOneInDatabase.resolves();

      const result = await messageStore.storeAppInstallingMessage(message);

      expect(result).to.be.true;
      expect(dbHelperStub.updateOneInDatabase.calledOnce).to.be.true;
    });
  });

  // A node claims an app before it knows whether it is needed, so losing the
  // race is ordinary and the claim has to be retractable. Version 2 is that
  // retraction - and it must never be an installing ERROR, which means an
  // install was attempted and failed, and is counted and acted on as such.
  describe('storeAppInstallingMessage - version 2 withdrawal', () => {
    const withdrawal = (overrides = {}) => ({
      type: 'fluxappinstalling',
      version: 2,
      name: 'testapp',
      ip: '192.168.1.1',
      broadcastedAt: Date.now(),
      withdrawn: true,
      ...overrides,
    });

    beforeEach(() => {
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
      dbHelperStub.removeDocumentsFromCollection.resolves();
    });

    it('removes the sender\'s claim and rebroadcasts', async () => {
      dbHelperStub.findOneInDatabase.resolves({ broadcastedAt: new Date(Date.now() - 60000) });

      const result = await messageStore.storeAppInstallingMessage(withdrawal());

      expect(result).to.be.true;
      const targets = dbHelperStub.removeDocumentsFromCollection.getCalls().map((c) => c.args[1]);
      expect(targets).to.have.lengthOf(2); // the claim, and its signed broadcast
      expect(dbHelperStub.updateOneInDatabase.called, 'a withdrawal records nothing').to.be.false;
    });

    it('carries the freshness guard onto both deletes, not just the read', async () => {
      // The read proves the stored claim was older a moment ago. Both deletes are
      // filtered on it too, so a claim that lands between the read and the delete
      // survives - and the broadcast row needs the guard in its own right, being a
      // separate collection written by a separate path.
      const sent = Date.now();
      dbHelperStub.findOneInDatabase.resolves({ broadcastedAt: new Date(sent - 60000) });

      await messageStore.storeAppInstallingMessage(withdrawal({ broadcastedAt: sent }));

      const filters = dbHelperStub.removeDocumentsFromCollection.getCalls().map((c) => c.args[2]);
      expect(filters).to.have.lengthOf(2);
      filters.forEach((filter) => {
        expect(filter.broadcastedAt, 'delete ran unguarded').to.deep.equal({ $lt: new Date(sent) });
      });
    });

    it('never touches the installing errors collection', async () => {
      dbHelperStub.findOneInDatabase.resolves({ broadcastedAt: new Date(Date.now() - 60000) });

      await messageStore.storeAppInstallingMessage(withdrawal());

      const touched = dbHelperStub.removeDocumentsFromCollection.getCalls()
        .concat(dbHelperStub.updateOneInDatabase.getCalls())
        .map((c) => c.args[1]);
      expect(touched.some((col) => String(col).includes('errors'))).to.be.false;
    });

    // a node may claim, stand aside, and claim again - a withdrawal that arrives
    // after the newer claim must not erase it
    it('does not erase a claim broadcast after it', async () => {
      const sent = Date.now() - 60000;
      dbHelperStub.findOneInDatabase.resolves({ broadcastedAt: new Date(Date.now()) });

      const result = await messageStore.storeAppInstallingMessage(withdrawal({ broadcastedAt: sent }));

      expect(result).to.be.false;
      expect(dbHelperStub.removeDocumentsFromCollection.called).to.be.false;
    });

    it('applies when no claim is stored, so a withdrawal is never lost to ordering', async () => {
      dbHelperStub.findOneInDatabase.resolves(null);

      const result = await messageStore.storeAppInstallingMessage(withdrawal());

      expect(result).to.be.true;
      expect(dbHelperStub.removeDocumentsFromCollection.called).to.be.true;
    });

    it('refuses a version 2 message that is not a withdrawal', async () => {
      const result = await messageStore.storeAppInstallingMessage(withdrawal({ withdrawn: undefined }));

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('must be a withdrawal');
      expect(dbHelperStub.removeDocumentsFromCollection.called).to.be.false;
    });

    it('refuses a stale withdrawal', async () => {
      const result = await messageStore.storeAppInstallingMessage(
        withdrawal({ broadcastedAt: Date.now() - (48 * 60 * 60 * 1000) }),
      );

      expect(result).to.be.false;
      expect(dbHelperStub.removeDocumentsFromCollection.called).to.be.false;
    });
  });

  describe('storeBatchAppInstallingMessages - version 2 withdrawal', () => {
    // The batch path carries the same withdrawal rule as the single-message one
    // and had no coverage of its own, which is where the two came apart: the
    // location delete kept its "only if older" guard and the delete of the
    // broadcast backing it did not.
    let writes;

    const withdrawal = (broadcastedAt) => ({
      version: 2,
      timestamp: broadcastedAt,
      pubKey: 'pk',
      signature: 'sig',
      receivedAt: broadcastedAt,
      data: {
        version: 2, name: 'testapp', ip: '1.2.3.4:16127', withdrawn: true, broadcastedAt,
      },
    });

    beforeEach(() => {
      writes = [];
      const collection = (name) => ({
        bulkWrite: async (ops, options) => { writes.push({ name, ops, options }); return {}; },
      });
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns({ collection }) });
    });

    const guardOf = (collectionName) => {
      const write = writes.find((w) => w.name === collectionName);
      expect(write, `nothing was written to ${collectionName}`).to.not.equal(undefined);
      return write.ops[0].deleteOne.filter.broadcastedAt;
    };

    it('guards the broadcast delete exactly as it guards the location delete', async () => {
      // A withdrawal that arrives after its sender has claimed again must erase
      // neither. Guarding only the location leaves the newer claim standing with
      // the signed message behind it gone, and nothing can serve it during sync.
      const sent = Date.now() - 60000;

      const result = await messageStore.storeBatchAppInstallingMessages([withdrawal(sent)]);

      expect(result.stored).to.equal(1);
      const locationGuard = guardOf('appsInstallingLocations');
      const broadcastGuard = guardOf('appsInstallingBroadcasts');
      expect(locationGuard).to.deep.equal({ $lt: new Date(sent) });
      expect(broadcastGuard).to.deep.equal(locationGuard);
    });

    it('addresses the broadcast by its nested name and ip', async () => {
      // The two collections shape their documents differently - the broadcast
      // carries the message under `data` - so the guard has to travel without
      // the rest of the filter travelling with it.
      const sent = Date.now() - 60000;

      await messageStore.storeBatchAppInstallingMessages([withdrawal(sent)]);

      const write = writes.find((w) => w.name === 'appsInstallingBroadcasts');
      expect(write.ops[0].deleteOne.filter['data.name']).to.equal('testapp');
      expect(write.ops[0].deleteOne.filter['data.ip']).to.equal('1.2.3.4:16127');
    });

    it('does not read a version 2 message without withdrawn as a withdrawal', async () => {
      // The single-message path refuses version 2 unless it is a withdrawal.
      // Reading the version alone here would let a message the protocol never
      // emits delete its sender's claim - the same one-rule-two-paths
      // divergence as the guard above, in the other field.
      const msg = withdrawal(Date.now() - 60000);
      delete msg.data.withdrawn;

      const result = await messageStore.storeBatchAppInstallingMessages([msg]);

      expect(result.stored).to.equal(0);
      expect(writes).to.have.length(0);
    });
  });

  describe('storeAppRemovedMessage', () => {
    it('should return error for invalid message structure', async () => {
      const invalidMessage = { type: 'fluxappremoved' };

      const result = await messageStore.storeAppRemovedMessage(invalidMessage);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('Invalid Flux App Removed message');
    });

    it('should return error for empty appName', async () => {
      const message = {
        type: 'fluxappremoved',
        version: 1,
        appName: '',
        broadcastedAt: Date.now(),
        ip: '192.168.1.1',
      };

      const result = await messageStore.storeAppRemovedMessage(message);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('no app named');
    });

    it('refuses a version 2 message naming no app', async () => {
      const result = await messageStore.storeAppRemovedMessage({
        type: 'fluxappremoved', version: 2, apps: [], broadcastedAt: Date.now(), ip: '192.168.1.1',
      });

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('no app named');
    });

    it('should store valid removed message and delete the location broadcast no later than it', async () => {
      const message = {
        type: 'fluxappremoved',
        version: 1,
        appName: 'testapp',
        broadcastedAt: Date.now(),
        ip: '192.168.1.1',
      };

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneAndDeleteInDatabase.resolves();

      const result = await messageStore.storeAppRemovedMessage(message);

      expect(result).to.be.true;
      expect(dbHelperStub.findOneAndDeleteInDatabase.calledOnce).to.be.true;
      expect(dbHelperStub.findOneAndDeleteInDatabase.firstCall.args[2]).to.deep.equal({
        ip: '192.168.1.1', name: 'testapp', broadcastedAt: { $lte: new Date(message.broadcastedAt) },
      });
    });
  });

  describe('storeAppInstallingErrorMessage', () => {
    it('should return error for invalid message structure', async () => {
      const invalidMessage = { type: 'fluxappinstallingerror' };

      const result = await messageStore.storeAppInstallingErrorMessage(invalidMessage);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('Invalid Flux App Installing Error message');
    });

    it('should store valid error message and clean up installing record', async () => {
      const message = {
        type: 'fluxappinstallingerror',
        version: 1,
        name: 'testapp',
        hash: specHash('hash123'),
        ip: '192.168.1.1',
        error: 'Installation failed',
        broadcastedAt: Date.now(),
      };

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);
      dbHelperStub.updateOneInDatabase.resolves();
      dbHelperStub.removeDocumentsFromCollection.resolves();
      dbHelperStub.countInDatabase.resolves(1);

      const result = await messageStore.storeAppInstallingErrorMessage(message);

      expect(result).to.be.true;
      expect(dbHelperStub.updateOneInDatabase.calledOnce).to.be.true;
      // Should clean up installing record since installation failed (location + broadcast)
      expect(dbHelperStub.removeDocumentsFromCollection.callCount).to.equal(2);
      expect(dbHelperStub.removeDocumentsFromCollection.calledWith(
        'database',
        'appsInstallingLocations',
        { name: 'testapp', ip: '192.168.1.1' },
      )).to.be.true;
    });

    it('should update cache settings when error count reaches threshold', async () => {
      const message = {
        type: 'fluxappinstallingerror',
        version: 1,
        name: 'testapp',
        hash: specHash('hash123'),
        ip: '192.168.1.1',
        error: 'Installation failed',
        broadcastedAt: Date.now(),
      };

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);
      dbHelperStub.updateOneInDatabase.resolves();
      dbHelperStub.removeDocumentsFromCollection.resolves();
      dbHelperStub.countInDatabase.resolves(5);
      dbHelperStub.updateInDatabase.resolves();

      const result = await messageStore.storeAppInstallingErrorMessage(message);

      expect(result).to.be.true;
      expect(dbHelperStub.removeDocumentsFromCollection.callCount).to.equal(2);
    });

    [
      [INSTALL_ERROR_MAX_LENGTH, true],
      [INSTALL_ERROR_MAX_LENGTH + 1, false],
    ].forEach(([length, stored]) => {
      it(`${stored ? 'stores' : 'refuses'} an error of ${length} characters`, async () => {
        dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
        dbHelperStub.findOneInDatabase.resolves(null);
        dbHelperStub.updateOneInDatabase.resolves();
        dbHelperStub.removeDocumentsFromCollection.resolves();
        dbHelperStub.countInDatabase.resolves(1);

        const result = await messageStore.storeAppInstallingErrorMessage({
          type: 'fluxappinstallingerror', version: 1, name: 'testapp', hash: specHash('hash123'), ip: '192.168.1.1', error: 'e'.repeat(length), broadcastedAt: Date.now(),
        });

        expect(result === true).to.equal(stored);
        expect(dbHelperStub.updateOneInDatabase.called).to.equal(stored);
      });
    });
  });

  describe('storeIPChangedMessage', () => {
    it('should return error for invalid message structure', async () => {
      const invalidMessage = { type: 'fluxipchanged' };

      const result = await messageStore.storeIPChangedMessage(invalidMessage);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('Invalid Flux IP Changed message');
    });

    it('should return error for empty IPs', async () => {
      const message = {
        type: 'fluxipchanged',
        version: 1,
        oldIP: '',
        newIP: '',
        broadcastedAt: Date.now(),
      };

      const result = await messageStore.storeIPChangedMessage(message);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('oldIP and newIP cannot be empty');
    });

    it('should return error when oldIP equals newIP', async () => {
      const message = {
        type: 'fluxipchanged',
        version: 1,
        oldIP: '192.168.1.1',
        newIP: '192.168.1.1',
        broadcastedAt: Date.now(),
      };

      const result = await messageStore.storeIPChangedMessage(message);

      expect(result).to.be.instanceOf(Error);
      expect(result.message).to.include('oldIP and newIP are the same');
    });

    it('should store valid IP changed message', async () => {
      const message = {
        type: 'fluxipchanged',
        version: 1,
        oldIP: '192.168.1.1',
        newIP: '192.168.1.2',
        broadcastedAt: Date.now(),
      };

      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findInDatabase.resolves([]);
      dbHelperStub.updateInDatabase.resolves({ modifiedCount: 1 });

      const result = await messageStore.storeIPChangedMessage(message);

      expect(result).to.be.true;
      expect(dbHelperStub.updateInDatabase.calledOnce).to.be.true;
    });
  });

  describe('storeAppStateEvent', () => {
    let collectionStub;

    beforeEach(() => {
      collectionStub = { updateOne: sinon.stub().resolves({ modifiedCount: 1 }) };
      const mockDb = { db: sinon.stub().returns({ collection: sinon.stub().returns(collectionStub) }) };
      dbHelperStub.databaseConnection.returns(mockDb);
    });

    [
      ['sigterm', { ip: '1.2.3.4', broadcastedAt: 1000 }],
      ['appremoved', { ip: '1.2.3.4', appName: 'a', broadcastedAt: 1000 }],
      ['ipchanged', { oldIP: '1.2.3.4', newIP: '1.2.3.5', broadcastedAt: 1000 }],
    ].forEach(([type, message]) => {
      it(`stores of a ${type} envelope only what signs it`, async () => {
        const envelope = {
          version: 1, timestamp: 1000, pubKey: 'pk', signature: 'sig', padding: 'added by a peer',
        };

        await messageStore.storeAppStateEvent(type, { message, envelope });

        const written = JSON.stringify(collectionStub.updateOne.firstCall.args[1]);
        expect(written).to.include('"signature":"sig"');
        expect(written).to.not.include('added by a peer');
      });
    });

    it('should store apprunning v2 event with correct dedupKey', async () => {
      const payload = {
        signedBroadcast: {
          version: 1, timestamp: Date.now(), pubKey: 'pk', signature: 'sig',
          data: {
            type: 'fluxapprunning',
            ip: '1.2.3.4',
            version: 2,
            broadcastedAt: Date.now(),
            osUptime: 1000,
            staticIp: false,
            apps: [{ name: 'A', hash: specHash('h'), runningSince: '2026-11-01T00:00:00.000Z' }, { name: 'B', hash: specHash('h2'), runningSince: '2026-11-01T00:00:00.000Z' }],
          },
        },
      };
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, payload);
      expect(collectionStub.updateOne.calledOnce).to.be.true;
      const filter = collectionStub.updateOne.firstCall.args[0];
      expect(filter.ip).to.equal('1.2.3.4');
      expect(filter.type).to.equal('apprunning');
      expect(filter.dedupKey).to.equal('v2');
      // its apps' names, lowercased, which a read for one app matches
      const [{ $set: written }] = collectionStub.updateOne.firstCall.args[1];
      expect(JSON.stringify(written.appNames)).to.include('["a","b"]');
    });

    it('stores no apprunning event that is not exactly a running message', async () => {
      const payload = {
        signedBroadcast: {
          version: 1,
          timestamp: Date.now(),
          pubKey: 'pk',
          signature: 'sig',
          data: {
            ip: '1.2.3.4', version: 2, broadcastedAt: Date.now(), osUptime: 1000, staticIp: false, apps: [],
          },
        },
      };
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, payload);
      sinon.assert.notCalled(collectionStub.updateOne);
    });

    it('stores no version 1 apprunning event', async () => {
      const payload = {
        signedBroadcast: {
          version: 1, timestamp: Date.now(), pubKey: 'pk', signature: 'sig',
          data: {
            ip: '1.2.3.4', version: 1, broadcastedAt: Date.now(), name: 'myapp', hash: specHash('h'),
          },
        },
      };
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, payload);
      sinon.assert.notCalled(collectionStub.updateOne);
    });

    it('should store sigterm event', async () => {
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.SIGTERM, {
        message: { type: 'fluxnodesigterm', version: 1, ip: '1.2.3.4', broadcastedAt: Date.now() },
        envelope: { version: 1, timestamp: Date.now(), pubKey: 'pk', signature: 'sig' },
      });
      expect(collectionStub.updateOne.calledOnce).to.be.true;
      const filter = collectionStub.updateOne.firstCall.args[0];
      expect(filter.type).to.equal('sigterm');
      expect(filter.dedupKey).to.equal('sigterm');
    });

    it('should store appremoved event', async () => {
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPREMOVED, {
        message: { ip: '1.2.3.4', appName: 'myapp', broadcastedAt: Date.now() },
        envelope: { version: 1, timestamp: Date.now(), pubKey: 'pk', signature: 'sig' },
      });
      expect(collectionStub.updateOne.calledOnce).to.be.true;
      const filter = collectionStub.updateOne.firstCall.args[0];
      expect(filter.type).to.equal('appremoved');
      expect(filter.dedupKey).to.equal('appremoved:myapp');
      const [{ $set: written }] = collectionStub.updateOne.firstCall.args[1];
      expect(JSON.stringify(written.removedNames)).to.include('"myapp"');
    });

    it('should store evicted event with createdAt', async () => {
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.EVICTED, { ip: '1.2.3.4' });
      expect(collectionStub.updateOne.calledOnce).to.be.true;
      const filter = collectionStub.updateOne.firstCall.args[0];
      expect(filter.type).to.equal('evicted');
      expect(filter.dedupKey).to.equal('evicted');
      const update = collectionStub.updateOne.firstCall.args[1];
      expect(update.$max.createdAt).to.be.instanceOf(Date);
    });

    it('should reject expired apprunning events', async () => {
      const payload = {
        signedBroadcast: {
          version: 1, timestamp: Date.now(), pubKey: 'pk', signature: 'sig',
          data: { ip: '1.2.3.4', broadcastedAt: Date.now() - (130 * 60 * 1000), apps: [{ name: 'a', hash: specHash('h') }] },
        },
      };
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, payload);
      expect(collectionStub.updateOne.called).to.be.false;
    });
  });
  describe('storeBatchAppRunningMessages batching', () => {
    function buildBroadcasts(nodeCount, appsPerNode) {
      const broadcastedAt = Date.now();
      return Array.from({ length: nodeCount }, (_, n) => ({
        version: 1,
        timestamp: broadcastedAt,
        pubKey: 'pub',
        signature: 'sig',
        data: {
          type: 'fluxapprunning',
          version: 2,
          ip: `10.0.0.${n}:16127`,
          broadcastedAt,
          osUptime: 1000,
          staticIp: false,
          apps: Array.from({ length: appsPerNode }, (_, a) => ({
            name: `app${a}`,
            hash: `hash${n}-${a}`,
            runningSince: new Date(broadcastedAt).toISOString(),
          })),
        },
      }));
    }

    it('should write app locations in bounded batches rather than one giant bulk write', async () => {
      const locationBatches = [];
      const database = {
        collection: (name) => ({
          bulkWrite: (ops) => {
            if (name === 'appsLocations') locationBatches.push(ops);
            return Promise.resolve({});
          },
          updateOne: sinon.stub().resolves({}),
        }),
      };
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns(database) });

      // 30 apps per node does not divide the 500 cap - a per-broadcast check
      // would overrun it
      await messageStore.storeBatchAppRunningMessages(buildBroadcasts(40, 30));

      expect(locationBatches.length).to.be.above(1);
      locationBatches.forEach((batch) => {
        expect(batch.length).to.be.at.most(500);
      });
    });

    it('should still write every location operation across the batches', async () => {
      const locationBatches = [];
      const database = {
        collection: (name) => ({
          bulkWrite: (ops) => {
            if (name === 'appsLocations') locationBatches.push(ops);
            return Promise.resolve({});
          },
          updateOne: sinon.stub().resolves({}),
        }),
      };
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns(database) });

      await messageStore.storeBatchAppRunningMessages(buildBroadcasts(60, 20));

      const upserts = locationBatches.flat().filter((op) => op.updateOne);
      expect(upserts.length).to.equal(1200);
    });
  });

  describe('the expiry windows refuse gossip older than themselves', () => {
    // Each of these constants does double duty: it stamps expireAt onto the
    // stored record AND bounds how stale an incoming broadcast may be. A window
    // shorter than the fleet takes to produce and deliver a message does not
    // make anything faster, it makes peers silently refuse each other - which
    // is why the harness cannot compress them freely. The apprunning half is
    // covered above; these two paths had no coverage at all.
    beforeEach(() => {
      dbHelperStub.databaseConnection.returns({ db: sinon.stub().returns('database') });
      dbHelperStub.replaceOneInDatabase.resolves({});
    });

    function installingBroadcast(ageMs) {
      return {
        version: 1,
        timestamp: Date.now(),
        pubKey: 'pk',
        signature: 'sig',
        data: {
          ip: '1.2.3.4:16127', name: 'someapp', hash: specHash('h'), broadcastedAt: Date.now() - ageMs,
        },
      };
    }

    it('stores an installing claim broadcast inside the window', () => {
      messageStore.storeSignedAppInstallingBroadcast(installingBroadcast(60 * 1000));

      expect(dbHelperStub.replaceOneInDatabase.calledOnce).to.equal(true);
    });

    it('refuses an installing claim broadcast older than the window', () => {
      // INSTALLING_EXPIRY_MS is stubbed at 15 minutes above.
      messageStore.storeSignedAppInstallingBroadcast(installingBroadcast(16 * 60 * 1000));

      expect(dbHelperStub.replaceOneInDatabase.called).to.equal(false);
    });

    it('stores an install-error broadcast inside the window', () => {
      messageStore.storeSignedAppInstallingErrorBroadcast(installingBroadcast(60 * 60 * 1000));

      expect(dbHelperStub.replaceOneInDatabase.calledOnce).to.equal(true);
    });

    [
      [INSTALL_ERROR_MAX_LENGTH, true],
      [INSTALL_ERROR_MAX_LENGTH + 1, false],
    ].forEach(([length, stored]) => {
      it(`${stored ? 'stores' : 'refuses'} an install-error broadcast whose error is ${length} characters`, () => {
        const broadcast = installingBroadcast(60 * 1000);
        broadcast.data.error = 'e'.repeat(length);

        messageStore.storeSignedAppInstallingErrorBroadcast(broadcast);

        expect(dbHelperStub.replaceOneInDatabase.called).to.equal(stored);
      });
    });

    it('refuses an install-error broadcast older than the window', () => {
      // INSTALLING_ERRORS_EXPIRY_MS is stubbed at 24 hours above.
      messageStore.storeSignedAppInstallingErrorBroadcast(installingBroadcast(25 * 60 * 60 * 1000));

      expect(dbHelperStub.replaceOneInDatabase.called).to.equal(false);
    });

    it('expires the stored record at the sender\'s clock, not the receiver\'s', () => {
      // The record must die a fixed time after it was BROADCAST, so a message
      // that took a while to arrive does not get a fresh lease on delivery.
      const broadcastedAt = Date.now() - (5 * 60 * 1000);
      messageStore.storeSignedAppInstallingBroadcast({
        version: 1,
        timestamp: Date.now(),
        pubKey: 'pk',
        signature: 'sig',
        data: {
          ip: '1.2.3.4:16127', name: 'someapp', hash: specHash('h'), broadcastedAt,
        },
      });

      const row = dbHelperStub.replaceOneInDatabase.firstCall.args[3];
      expect(row.expireAt.getTime()).to.equal(broadcastedAt + (15 * 60 * 1000));
    });
  });

  describe('a write that fails is not taken for one that landed', () => {
    let failingCollection;

    beforeEach(() => {
      failingCollection = {
        findOne: sinon.stub().resolves({}),
        updateOne: sinon.stub().rejects(new Error('connection timed out')),
        bulkWrite: sinon.stub().rejects(new Error('connection timed out')),
      };
      dbHelperStub.databaseConnection.returns({ db: () => ({ collection: () => failingCollection }) });
    });

    const now = () => Date.now();
    // Every event a node records once and serves to the peers syncing from it.
    const events = () => [
      ['apprunning', {
        signedBroadcast: {
          data: {
            type: 'fluxapprunning', ip: '1.2.3.4:16127', broadcastedAt: now(), version: 2, osUptime: 1, staticIp: false, apps: [{ name: 'a', hash: specHash('h'), runningSince: '2026-11-01T00:00:00.000Z' }],
          },
        },
      }],
      ['sigterm', { message: { ip: '1.2.3.4:16127', broadcastedAt: now() } }],
      ['appremoved', { message: { ip: '1.2.3.4:16127', appName: 'a', broadcastedAt: now() } }],
      ['evicted', { ip: '1.2.3.4:16127', evictedAt: now() }],
      ['ipchanged', { message: { oldIP: '1.2.3.4:16127', newIP: '5.6.7.8:16127', broadcastedAt: now() } }],
    ];

    it('rejects each state event it could not record', async () => {
      // eslint-disable-next-line no-restricted-syntax
      for (const [type, payload] of events()) {
        // eslint-disable-next-line no-await-in-loop
        const outcome = await messageStore.storeAppStateEvent(type, payload).catch((err) => err);
        expect(outcome, `a ${type} event was taken as recorded`).to.be.an('error');
      }
    });

    it('reports a batch of sync events it could not write', async () => {
      const broadcast = {
        version: 1, timestamp: now(), pubKey: 'k', signature: 's',
        data: { ip: '1.2.3.4:16127', name: 'a', broadcastedAt: now() },
      };

      const installing = await messageStore.storeBatchAppInstallingMessages([broadcast]);
      const errors = await messageStore.storeBatchAppInstallingErrorMessages([broadcast]);

      expect(installing.writeFailed).to.equal(true);
      expect(errors.writeFailed).to.equal(true);
    });

    // A write is attempted, and so fails here, only for an error a node may store.
    [
      [INSTALL_ERROR_MAX_LENGTH, true],
      [INSTALL_ERROR_MAX_LENGTH + 1, false],
    ].forEach(([length, written]) => {
      it(`${written ? 'writes' : 'does not write'} a synced install error of ${length} characters`, async () => {
        const broadcast = {
          version: 1, timestamp: now(), pubKey: 'k', signature: 's',
          data: {
            ip: '1.2.3.4:16127', name: 'a', hash: specHash('h'), error: 'e'.repeat(length), broadcastedAt: now(),
          },
        };

        const { writeFailed } = await messageStore.storeBatchAppInstallingErrorMessages([broadcast]);

        expect(writeFailed).to.equal(written);
      });
    });

    it('rejects a signed claim it could not record', async () => {
      dbHelperStub.replaceOneInDatabase.rejects(new Error('connection timed out'));
      const broadcast = {
        version: 1, timestamp: now(), pubKey: 'k', signature: 's',
        data: {
          ip: '1.2.3.4:16127', name: 'a', hash: specHash('h'), broadcastedAt: now(),
        },
      };

      const claim = await messageStore.storeSignedAppInstallingBroadcast(broadcast).catch((err) => err);
      const error = await messageStore.storeSignedAppInstallingErrorBroadcast(broadcast).catch((err) => err);

      expect(claim).to.be.an('error');
      expect(error).to.be.an('error');
    });
  });
});
